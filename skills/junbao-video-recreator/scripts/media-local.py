"""Optional local engines used by media.mjs. Inputs and outputs are local files."""

import argparse
from collections import Counter
from difflib import SequenceMatcher
from importlib.util import find_spec
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import unicodedata


def unavailable(detail):
    return {"status": "unavailable", "detail": detail}


def separate_audio(source, directory):
    if find_spec("demucs"):
        model = os.environ.get("JUNBAO_DEMUCS_MODEL", "htdemucs")
        output = directory / "demucs"
        completed = subprocess.run(
            [sys.executable, "-m", "demucs.separate", "--two-stems=vocals", "-d", "cpu",
             "-n", model, "-o", str(output), str(source)], capture_output=True, text=True, check=False,
        )
        if completed.returncode:
            raise RuntimeError(completed.stderr.strip().splitlines()[-1] if completed.stderr.strip()
                               else f"Demucs exited with status {completed.returncode}.")
        stems = output / model / source.stem
        shutil.move(stems / "vocals.wav", directory / "vocals.wav")
        shutil.move(stems / "no_vocals.wav", directory / "accompaniment.wav")
        return {"status": "ready", "engine": "demucs", "model": model}
    if find_spec("rea_video") and find_spec("onnxruntime"):
        from rea_video.stems import MODEL_NAME, load_stereo, save_wav, separate

        mix = load_stereo(source)
        if mix is None:
            return {"status": "not-found"}
        vocals, accompaniment = separate(mix)
        save_wav(vocals, directory / "vocals.wav")
        save_wav(accompaniment, directory / "accompaniment.wav")
        return {"status": "ready", "engine": "rea-video / UVR MDX-Net", "model": MODEL_NAME}
    return unavailable("Install Demucs or rea-video with ONNX Runtime in the selected Python environment for stems.")


def make_transcript(source, requested_language):
    language = None if not requested_language or requested_language == "auto" else requested_language
    if find_spec("mlx_whisper"):
        import mlx_whisper

        model = os.environ.get("JUNBAO_MLX_WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")
        result = mlx_whisper.transcribe(str(source), path_or_hf_repo=model, language=language,
                                        verbose=None, condition_on_previous_text=False)
        segments = result["segments"]
        detected = result.get("language")
        engine = "mlx-whisper"
    elif find_spec("faster_whisper"):
        from faster_whisper import WhisperModel

        model = os.environ.get("JUNBAO_FASTER_WHISPER_MODEL", "small")
        whisper = WhisperModel(model, device="cpu", compute_type="int8")
        rows, metadata = whisper.transcribe(str(source), language=language, vad_filter=True,
                                            condition_on_previous_text=False)
        segments = [{"start": row.start, "end": row.end, "text": row.text} for row in rows]
        detected = metadata.language
        engine = "faster-whisper"
    elif find_spec("rea_video") and find_spec("sherpa_onnx"):
        from rea_video.speech import transcribe

        result = transcribe(source, language=language)
        if not result.get("ok"):
            return {"status": "failed", "detail": result.get("reason", "SenseVoice transcription failed.")}
        segments = result.get("lines", [])
        detected = result.get("language")
        engine = result.get("engine", "SenseVoice")
    else:
        return unavailable("Install mlx-whisper, faster-whisper, or rea-video[asr] in the selected Python environment.")
    cues = [{"startMs": round(row["start"] * 1000), "endMs": round(row["end"] * 1000), "text": row["text"]}
            for row in segments if row["text"].strip()]
    return {"status": "ready", "engine": engine, "language": detected, "cues": cues}


def normalize(text):
    return "".join(char for char in unicodedata.normalize("NFKC", text).casefold() if char.isalnum())


def similar_text(a, b):
    a_lines = [normalize(line) for line in a.splitlines()]
    b_lines = [normalize(line) for line in b.splitlines()]
    if a_lines == b_lines:
        return True
    # Comparing corresponding lines avoids merging near-identical adjacent phrases across languages.
    return len(a_lines) == len(b_lines) and all(
        x == y or (min(len(x), len(y)) >= 8 and SequenceMatcher(None, x, y).ratio() >= 0.90)
        for x, y in zip(a_lines, b_lines)
    )


def merge_frames(frames, interval_ms, duration_ms):
    turns = []
    readings = Counter()
    start = last = None
    for at, text in frames:
        if readings and (at - last > 2 * interval_ms or (text and not similar_text(readings.most_common(1)[0][0], text))):
            if readings.total() >= 2:
                best = max(readings, key=lambda value: (readings[value], len(value)))
                turns.append({"startMs": start, "endMs": min(duration_ms, last + interval_ms, at), "text": best})
            readings.clear()
        if text:
            if not readings:
                start = at
            readings[text] += 1
            last = at
    if readings.total() >= 2:
        best = max(readings, key=lambda value: (readings[value], len(value)))
        turns.append({"startMs": start, "endMs": min(duration_ms, last + interval_ms), "text": best})
    return turns


def remove_platform_ui(rows, width):
    ui_markers = {"抖音搜索页扫一扫", "截图保存到相册", "打开抖音扫一扫", "扫码打开抖音"}
    normalized = [(y, x, text, normalize(text)) for y, x, text in rows]
    if any(value in ui_markers for _, _, _, value in normalized):
        return []
    watermarks = [x for _, x, _, value in normalized
                  if (x < width * 0.25 or x > width * 0.75) and
                  (value in {"抖音", "douyin", "tiktok"} or value.startswith(("抖音号", "快手号", "小红书号")))]
    return [(y, x, text) for y, x, text, value in normalized
            if not (value.startswith(("抖音号", "快手号", "小红书号")) or
                    any(abs(mark - x) < width * 0.12 for mark in watermarks))]


def read_burned_subtitles(source):
    if not find_spec("rapidocr") or not find_spec("cv2") or not find_spec("onnxruntime"):
        return unavailable("Install RapidOCR, OpenCV and ONNX Runtime in the selected Python environment for hard subtitles.")
    import cv2
    import numpy as np
    from rapidocr import RapidOCR

    engine = RapidOCR(params={"EngineConfig.onnxruntime.intra_op_num_threads": 2,
                              "EngineConfig.onnxruntime.inter_op_num_threads": 1})
    sampling_ms = 250
    video = cv2.VideoCapture(str(source))
    if not video.isOpened():
        raise RuntimeError("OpenCV could not open the source for subtitle OCR.")
    frames = []
    next_sample = 0
    last_stamp = 0
    previous_roi = None
    previous_text = ""
    frame_count = video.get(cv2.CAP_PROP_FRAME_COUNT)
    fps = video.get(cv2.CAP_PROP_FPS)
    try:
        while video.grab():
            at = max(0, round(video.get(cv2.CAP_PROP_POS_MSEC)))
            last_stamp = max(last_stamp, at)
            if at < next_sample:
                continue
            next_sample = (at // sampling_ms + 1) * sampling_ms
            ok, frame = video.retrieve()
            if not ok:
                continue
            height, width = frame.shape[:2]
            roi = frame[round(height * 0.60):, round(width * 0.035):round(width * 0.965)]
            if roi.shape[1] > 960:
                roi = cv2.resize(roi, (960, max(1, round(roi.shape[0] * 960 / roi.shape[1]))),
                                 interpolation=cv2.INTER_AREA)
            preview = cv2.resize(cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY), (96, 40), interpolation=cv2.INTER_AREA)
            if previous_roi is not None and np.mean(cv2.absdiff(preview, previous_roi)) < 0.8:
                text = previous_text
            else:
                result = engine(np.ascontiguousarray(roi), use_cls=False)
                rows = []
                if result.txts is not None:
                    for box, value, confidence in zip(result.boxes, result.txts, result.scores):
                        value = str(value).strip()
                        if confidence >= 0.55 and normalize(value):
                            rows.append((float(box[:, 1].mean()), float(box[:, 0].mean()), value))
                rows = remove_platform_ui(rows, roi.shape[1])
                rows.sort()
                lines = []
                for y, x, text in rows:
                    if lines and abs(lines[-1][0] - y) <= max(3, roi.shape[0] * 0.015):
                        lines[-1][1].append((x, text))
                    else:
                        lines.append((y, [(x, text)]))
                text = "\n".join(" ".join(value for _, value in sorted(row)) for _, row in lines)
                previous_roi = preview
                previous_text = text
            frames.append((at, text))
    finally:
        video.release()
    duration = max(last_stamp + 1, round(frame_count * 1000 / fps) if fps > 0 else 0)
    cues = merge_frames(frames, sampling_ms + 35, duration)
    return {"status": "ready", "engine": "RapidOCR", "samplingMs": sampling_ms, "cues": cues}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["stems", "asr", "ocr"])
    parser.add_argument("source", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--language")
    args = parser.parse_args()
    try:
        if args.action == "stems":
            result = separate_audio(args.source, args.directory)
        elif args.action == "asr":
            result = make_transcript(args.source, args.language)
        else:
            result = read_burned_subtitles(args.source)
    except Exception as error:
        result = {"status": "failed", "detail": re.sub(r"\s+", " ", str(error))[-750:]}
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
