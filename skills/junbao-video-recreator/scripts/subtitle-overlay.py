"""Rasterize reviewed SRT captions for FFmpeg builds without libass."""

from collections import defaultdict
import os
from pathlib import Path
import re
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont


def timestamp(value):
    hours, minutes, seconds, milliseconds = (int(part) for part in re.split('[:,]', value))
    return hours * 3600000 + minutes * 60000 + seconds * 1000 + milliseconds


def captions(file):
    for record in file.read_text(encoding='utf-8').strip().split('\n\n'):
        _, span, *body = record.split('\n')
        start, end = (timestamp(value) for value in span.split(' --> '))
        yield start, end, '\n'.join(body)


def font_candidates():
    preferred = os.environ.get('JUNBAO_SUBTITLE_FONT')
    if preferred:
        yield preferred
        return
    yield '/System/Library/Fonts/Hiragino Sans GB.ttc'
    yield '/System/Library/Fonts/STHeiti Medium.ttc'
    yield '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
    try:
        result = subprocess.run(['fc-match', ':lang=zh', '-f', '%{file}'], capture_output=True, check=True, text=True)
        yield result.stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        pass
    yield 'DejaVuSans.ttf'


def has_glyphs(font, text):
    missing = bytes(font.getmask('\U000F0000'))
    return all(bytes(font.getmask(character)) != missing for character in set(text) if not character.isspace())


def choose_font(text, size):
    for candidate in font_candidates():
        try:
            font = ImageFont.truetype(candidate, size)
            if has_glyphs(font, text):
                return font
        except OSError:
            pass
    raise RuntimeError('No local font can render the reviewed caption characters. Set JUNBAO_SUBTITLE_FONT to a compatible font.')


def caption_intervals(cues, duration):
    start_events = defaultdict(list)
    end_events = defaultdict(list)
    for index, (start, end, text) in enumerate(cues):
        start_events[start].append((index, text))
        end_events[end].append(index)
    boundaries = sorted({0, duration, *start_events, *end_events})
    active = {}
    for start, end in zip(boundaries, boundaries[1:]):
        for index in end_events[start]:
            active.pop(index, None)
        active.update(start_events[start])
        yield '\n'.join(active[index] for index in sorted(active)), end - start


def wrap_lines(text, font, available_width):
    for row in text.splitlines():
        line = ''
        for character in row:
            if line and font.getlength(line + character) > available_width:
                yield line.strip()
                line = character
            else:
                line += character
        yield line.strip()


def render(text, font, width, band, destination):
    image = Image.new('RGBA', (width, band))
    if text:
        draw = ImageDraw.Draw(image)
        lines = '\n'.join(wrap_lines(text, font, width * 0.9))
        stroke = max(1, round(font.size * 0.08))
        padding = max(2, stroke * 2)
        bounds = draw.multiline_textbbox((width // 2, 0), lines, font=font,
                                         anchor='ma', align='center', stroke_width=stroke)
        if bounds[3] - bounds[1] + padding > band:
            raise RuntimeError('Caption lines exceed the local render area.')
        draw.multiline_text((width // 2, band - bounds[3] - padding), lines, font=font,
                            anchor='ma', align='center', fill='white', stroke_width=stroke, stroke_fill='black')
    image.save(destination)


def main():
    subtitle_file, directory, width, height, duration = sys.argv[1:]
    width, height, duration = int(width), int(height), int(duration)
    directory = Path(directory)
    cues = list(captions(Path(subtitle_file)))
    font = choose_font(''.join(cue[2] for cue in cues), max(13, round(height * 0.035)))
    band = max(1, round(height * 0.30))
    names = {'': 'caption-00000.png'}
    render('', font, width, band, directory / names[''])
    entries = ['ffconcat version 1.0']
    for text, span in caption_intervals(cues, duration):
        if text not in names:
            name = f'caption-{len(names):05}.png'
            render(text, font, width, band, directory / name)
            names[text] = name
        entries += [f"file '{names[text]}'", 'option framerate 1000', f'duration {span / 1000:.6f}']
    entries += [f"file '{names['']}'", 'option framerate 1000']
    (directory / 'caption-overlay.ffconcat').write_text('\n'.join(entries) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
