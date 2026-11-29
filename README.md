# Junbao Video Recreator

中文 · [English](#english)

把一条参考视频整理成角色三视图、无人场景图、方形道具图和逐段中英提示词。人物、场景和道具在全片共用素材编号，提示词附参考图上传顺序和原片时间码。

- **人物三视图（16:9）**。左栏正脸特写，只有这栏露脸。中栏正面身体，从颈根到鞋底，完整头部和下巴裁出画面。右栏为从后脑到鞋底的纯背面全身。三栏使用同一人物、服装和浅灰背景。明显换装时独立出图。
- **场景与道具**。独立地点生成无人场景图，默认 16:9，可选 21:9。普通陈设保留在场景内。独立道具图为 1:1。一次性剧情焦点也可进入必需清单，并附镜头内准确的状态证据。
- **视频分段**。超过 60 秒的视频先在本地切成 60 秒一段，尾段保留剩余时长。按顺序分析后统一合并人物、地点和道具。中英提示词从全片镜头表另行分段，默认每段最长 15 秒，可选 30 秒，优先在镜头切点分段。
- **动作与剪辑**。交付带时间码的分镜板、精选关键帧、逐镜头光影和表演描述。可对指定镜头使用静音灰度深度参考。成片按确认的源切点剪辑。
- **对白和音频**。本地提取原声、内嵌字幕、可用人声、OCR 和 ASR。逐行核对说话人、时间、台词与动作。改写对白时按时间窗收录已确认的录音。根据实时模型能力选人声驱动或单独报价的口型后处理。

## 安装

适用于带视觉、文件和终端能力的 Agent Skills 宿主。运行需要 Node.js 22.20+、FFmpeg 和 FFprobe。

```bash
npx skills add fobell/junbao-video-recreator --skill junbao-video-recreator
```

安装时选择 Codex、Claude Code 或 Cursor。WorkBuddy 在「添加技能 → 上传技能」导入 [Release ZIP](https://github.com/fobell/junbao-video-recreator/releases)。 [Agent Skills 安装工具](https://github.com/vercel-labs/skills) · [WorkBuddy 导入](https://indonesia.tencentcloud.com/document/product/1316/84503)

**安装后的第一步**。在新对话中发送「使用 junbao-video-recreator 检查配置，告诉我下一步」，无需上传视频。`setup` 会分别显示本地分析和外部生图的状态。若尚未设置生图，可连接 Higgsfield 或 LibTV MCP、配置 API Key，或先做本地分析。 [安装后配置指南](skills/junbao-video-recreator/references/setup.md)

在对话中调用 `$junbao-video-recreator` 并附上视频，例如「用 Junbao 拆解这条视频，用我的外部生图配置，输出 21:9 场景图和 30 秒中英提示词」。可另附版式示例。宿主负责看图和给镜头做语义标注，本地脚本负责视频切片、抽帧、校验、续跑和打包。

## 配置生图

让 Skill 运行 `setup --init`，在 `~/.config/junbao-video-recreator/config.json` 创建配置模板。填入模型实际支持的字段和画幅，让 `roles` 指向每类素材使用的 profile。各类别可以使用不同的模型。完成后再运行 `setup`，检查是否缺少配置或凭据。MCP 连接和模型的实际可用性由当前宿主验证。 [配置示例](skills/junbao-video-recreator/references/config.example.json)

| 路径 | 凭据来源 |
| --- | --- |
| `higgsfield-mcp` / `libtv-mcp` | 在宿主连接服务后使用账号授权，并选择 MCP 模型目录里的实际 ID。 |
| `higgsfield-api` | 环境变量 `HF_API_KEY`，填写选定模型的文档 endpoint 及参考图参数。 |
| `libtv-api` | 环境变量 `LIBTV_ACCESS_KEY`，用于恢复已有 Agent-IM 任务。新任务使用 LibTV MCP 或画布确认。 |
| `images-edits` | 环境变量 `IMAGE_API_KEY`，填写兼容服务的 `baseUrl`、模型 ID 及支持的输出尺寸。 |

API 也可从 `~/.config/junbao-video-recreator/credentials.env` 读取凭据。文件以 `KEY=value` 格式保存，在 POSIX 上设为 `0600`。同名环境变量优先。项目配置中只填凭据变量名。详细的上传、任务恢复和模型能力检查见 [外部生图服务说明](skills/junbao-video-recreator/references/providers.md)。

运行结果 ZIP 包含已审核的 PNG、中英提示词、素材索引和缺项清单，以及准备好的分镜、动作参考、音轨、字幕和成片。每件素材记录原片时间码和需要补画的部分。只向选定服务上传本次使用的参考。未配置服务时仍可交付本地分析、提示词和已提取媒体，其余图片在 `missing.json` 里标明。

## 在 WorkBuddy 里做成片

连接 LibTV MCP 后，可以在新对话中附上视频并发送「用 Junbao 拆解这条视频并在 LibTV 做成片。先试分镜关键帧，保留完整原声，准备草稿并等我确认报价」。

1. Junbao 本地核对切点、镜头焦点和逐句表演。选择分镜或深度动作参考，以及完整原声、人声、上传配乐、AI 配乐或静音。台词若需要修改，在对应时间窗更新文本、动作和录音。
2. WorkBuddy 先列图片清单，说明模型依据和费用，可任选几张试图。图片、AI 配乐、视频和可选口型后处理分别报价。对话内提交需要可核实的报价和余额，以及你对当前计划的明确确认。报价或余额未知时保留待运行画布，供你自行启动。
3. 核对实际片段后可以先合成单段。全部就绪后按源镜头顺序合并，统一画幅及帧率，并恢复选定音轨和核验字幕。已提交的任务按原 ID 恢复，实扣和退款从可核实账单记录。

参考图、首帧、深度、音频输入和指定演员驱动取决于当前 LibTV 模型契约。候选模型、参数、价格与应用理由随实际草稿核对。 [镜头、表演与报价工作流](skills/junbao-video-recreator/references/performance-workflow.md) · [动作与音轨](skills/junbao-video-recreator/references/recreation.md)

## English

Junbao turns one reference video into three-view character sheets, empty location images, isolated prop images, and paired Chinese and English video prompts.

- **Character sheet (16:9).** Three horizontal panels on pale gray. The left is a frontal face close-up and is the only panel with a face. The center shows the front body from the base of the neck to the soles, with the entire head and chin cropped out. The right shows the full rear view from the back of the head to the soles. Distinct costumes get their own sheets under the same character ID.
- **Locations and props.** Empty locations use 16:9 by default or 21:9 when requested. Isolate props in 1:1 views, including one-off story-critical mechanisms supported by in-shot evidence.
- **Timing.** Videos longer than 60 seconds are cut locally into 60-second files with a shorter tail. The host reviews each file in order and merges the inventory. A separate, cut-aware timeline produces paired prompts in segments up to 15 or 30 seconds.
- **Performance and editing.** Motion references include timestamped storyboards, keyframes, and action cues. Selected shots can use silent grayscale depth references. Prompts record lighting, camera, continuity, and checked dialogue and performance. Assembly follows the confirmed source cut points.
- **Audio and subtitles.** Local extraction uses available audio, embedded captions, stem separation, speech transcription, and OCR. Review lines against their source evidence and pair rewritten lines with a timed recording and updated action. Choose speech-driven video or a separately priced lip-sync pass using the live provider contract.

### Install and run

Use a host with vision, filesystem, and terminal access. Requires Node.js 22.20+, FFmpeg, and FFprobe.

```bash
npx skills add fobell/junbao-video-recreator --skill junbao-video-recreator
```

Choose Codex, Claude Code, or Cursor in the installer. In WorkBuddy use **Add Skill → Upload Skill** to import the [release ZIP](https://github.com/fobell/junbao-video-recreator/releases). [Skills installer](https://github.com/vercel-labs/skills) · [WorkBuddy import](https://indonesia.tencentcloud.com/document/product/1316/84503)

**First step after installation**. Open a new chat and ask, “Use junbao-video-recreator to check setup and tell me what to do next.” No video is required. The check reports local analysis and external generation separately. Choose Higgsfield or LibTV MCP, an API Key profile, or local analysis only. [First-run setup guide](skills/junbao-video-recreator/references/setup.md#english)

Invoke `$junbao-video-recreator`, attach a video, and specify the configuration and any format overrides. For example, “Recreate this video's asset references with my external provider. Use 21:9 location images and 30-second prompts.” Follow the [skill workflow](skills/junbao-video-recreator/SKILL.md) for local commands. The host handles semantic frame analysis and visual approval. The scripts manage video slicing, evidence, provider tasks, and delivery files.

### Choose a provider

Run `setup --init` to create a template at `~/.config/junbao-video-recreator/config.json`, then assign profiles to `character`, `location`, and `prop`. Select models and limits supported by your account. Connect the selected Higgsfield or LibTV MCP in your host, or set the relevant API key in the local environment. The default key names are `HF_API_KEY`, `LIBTV_ACCESS_KEY`, and `IMAGE_API_KEY`. The CLI also reads `~/.config/junbao-video-recreator/credentials.env` in `KEY=value` format with POSIX permissions `0600`. Existing environment variables take precedence. Rerun `setup` to check the configuration. [Example configuration](skills/junbao-video-recreator/references/config.example.json) · [Provider guide](skills/junbao-video-recreator/references/providers.md)

Delivery includes approved PNGs, paired prompts, `manifest.json`, `missing.json`, and available motion references, audio, subtitles, and assembled video. With no connected image provider, the host can still deliver the local analysis, prompts, and extracted media. The asset index identifies areas inferred from limited source visibility.

### Finished video in WorkBuddy

Connect LibTV MCP, attach a video, and ask Junbao to prepare an editable recreation. Choose storyboard keyframes or depth references and the source mix, vocals, uploaded music, generated music, or silence. Review the image inventory, model rationales and quoted costs. Trial a chosen subset before extending the batch. Images, generated music, video and a lip-sync pass each have separate approvals. Missing pricing or balance leaves a draft on the canvas for the user to start. After visual review, Junbao can assemble a single decided segment or all approved segments with matched source timing, soundtrack and verified captions. Existing jobs resume by ID. [Shots, performance and budget](skills/junbao-video-recreator/references/performance-workflow.md) · [Motion and audio](skills/junbao-video-recreator/references/recreation.md)

## Development

```bash
node skills/junbao-video-recreator/scripts/cli.mjs doctor
node --test
```

External generation validation

| Route | Verified |
| --- | --- |
| Higgsfield MCP | Prior live lookup, quote, reference upload, and Seedream 5.0 Lite image generation on a synthetic sheet. |
| LibTV MCP | Local tests cover drafts, budget, typed references, reservation, recovery and review. Confirm live contract, balance, price and lip-sync behavior with the connected account. |
| Higgsfield Key API, LibTV Key API, Images Edits API | Mocked requests and responses for upload, generation, and results. Live runs require the respective credentials. |

Installation was tested in a clean project for Codex, Claude Code, and Cursor, and the release archive runs independently after extraction. A user confirmed WorkBuddy desktop import and the local environment check.

The frame-analysis and bilingual prompting workflow takes inspiration from [FFmpeg Video Recreator](https://github.com/ninemouth/ffmpeg-video-recreator) and [Video Prompt Reverse](https://github.com/LunarXuan/video-prompt-reverse). [MIT license](LICENSE)
