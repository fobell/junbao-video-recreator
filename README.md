# Junbao Video Recreator

中文 · [English](#english)

把一条参考视频整理成角色三视图、无人场景图、方形道具图和逐段中英提示词。人物、场景和道具在全片共用素材编号，提示词附参考图上传顺序和原片时间码。

- **人物三视图（16:9）**。左栏正脸特写，只有这栏露脸。中栏正面身体，从颈根到鞋底，完整头部和下巴裁出画面。右栏为从后脑到鞋底的纯背面全身。三栏使用同一人物、服装和浅灰背景。明显换装时独立出图。
- **场景与道具**。独立地点生成无人场景图，默认 16:9，可选 21:9。普通陈设保留在场景内。可复用的独立道具生成完整单品图，比例 1:1。
- **视频分段**。超过 60 秒的视频先在本地切成 60 秒一段，尾段保留剩余时长。按顺序分析后统一合并人物、地点和道具。中英提示词从全片镜头表另行分段，默认每段最长 15 秒，可选 30 秒，优先在镜头切点分段。
- **音频和字幕**。本地分析时提取可用的原音轨和内嵌字幕。默认还尝试拆分人声和伴奏、转录对白、读取画面字幕。各项结果以本地引擎和原片为准。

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
| `libtv-api` | 环境变量 `LIBTV_ACCESS_KEY`，走 LibTV Agent-IM。此接口的模型选择由服务处理。固定模型时使用 LibTV MCP。 |
| `images-edits` | 环境变量 `IMAGE_API_KEY`，填写兼容服务的 `baseUrl`、模型 ID 及支持的输出尺寸。 |

API 也可从 `~/.config/junbao-video-recreator/credentials.env` 读取凭据。文件以 `KEY=value` 格式保存，在 POSIX 上设为 `0600`。同名环境变量优先。项目配置中只填凭据变量名。详细的上传、任务恢复和模型能力检查见 [外部生图服务说明](skills/junbao-video-recreator/references/providers.md)。

运行结果 ZIP 包含已审核的 PNG、中英提示词、素材索引和缺项清单，以及可用的音频、字幕和本地合成成片。每件素材记录原片时间码和需要补画的部分。只向选定服务上传该素材所需的参考帧。未配置服务时仍可交付本地分析、提示词和已提取媒体，其余图片在 `missing.json` 里标明。

## 在 WorkBuddy 里做成片

连接 LibTV MCP 后，可以在新对话中附上视频并发送「用 Junbao 拆解这条视频并在 LibTV 做成片，优先用 MAGI-2，保留原片混音」。

1. Junbao 本地拆片，默认自动识别画风、选必要资产并尝试提取音轨、字幕和画面文字。
2. WorkBuddy 在 LibTV 建图片草稿，按本次实际报价生成**生图审批**。图片验收通过后，再建分段视频草稿并单独生成**生视频审批**。未知价格的节点可以保留为待审核草稿。
3. 获批并验收后，按镜头顺序合成。可用 LibTV 时间线导出，或用本地 FFmpeg 拼接并保留原片混音。交付成片、素材、提示词和已知用量。中途恢复时沿用原运行目录和已有任务。

MAGI-2 的账号可用性、模型参数和积分以实际连接为准。 [WorkBuddy + LibTV 流程与命令](skills/junbao-video-recreator/references/workbuddy-libtv.md)

## English

Junbao turns one reference video into three-view character sheets, empty location images, isolated prop images, and paired Chinese and English video prompts.

- **Character sheet (16:9).** Three horizontal panels on pale gray. The left is a frontal face close-up and is the only panel with a face. The center shows the front body from the base of the neck to the soles, with the entire head and chin cropped out. The right shows the full rear view from the back of the head to the soles. Distinct costumes get their own sheets under the same character ID.
- **Locations and props.** Empty locations use 16:9 by default or 21:9 when requested. Reusable props use isolated 1:1 views.
- **Timing.** Videos longer than 60 seconds are cut locally into 60-second files with a shorter tail. The host reviews each file in order and merges the inventory. A separate, cut-aware timeline produces paired prompts in segments up to 15 or 30 seconds.
- **Audio and subtitles.** Local analysis extracts the available original audio and embedded subtitles. By default it also attempts vocal separation, speech transcription, and on-screen subtitle recognition with the available local engines.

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

Delivery includes approved PNGs, the paired prompt files, `manifest.json`, `missing.json`, and available audio, subtitles, and locally assembled video. With no connected image provider, the host can still deliver the local analysis, prompts, and extracted media. The asset index identifies areas inferred from limited source visibility.

### Finished video in WorkBuddy

Connect LibTV MCP, then attach a video and ask Junbao to recreate it as a finished film. Junbao analyzes the source locally, matches the observed style, and selects the assets required for the recreation. It preserves the original audio mix by default. WorkBuddy drafts LibTV image and video nodes, then asks for separate approvals based on the live price for each stage. MAGI-2 is preferred when the connected account exposes a compatible model. After review, export with the LibTV timeline or assemble locally with FFmpeg. [Workflow and commands](skills/junbao-video-recreator/references/workbuddy-libtv.md)

## Development

```bash
node skills/junbao-video-recreator/scripts/cli.mjs doctor
node --test
```

External generation validation for this release:

| Route | Verified |
| --- | --- |
| Higgsfield MCP | Live lookup, quote, reference upload, and Seedream 5.0 Lite generation. An original synthetic 16:9 character sheet passed visual review and was packaged. |
| LibTV MCP | Official workflow and local reservation, recovery, and review tests. A connected LibTV account is required for a live run. |
| Higgsfield Key API, LibTV Key API, Images Edits API | Mocked requests and responses for upload, generation, and results. Live runs require the respective credentials. |

Installation was tested in a clean project for Codex, Claude Code, and Cursor, and the release archive runs independently after extraction. A user confirmed WorkBuddy desktop import and the local environment check.

The frame-analysis and bilingual prompting workflow takes inspiration from [FFmpeg Video Recreator](https://github.com/ninemouth/ffmpeg-video-recreator) and [Video Prompt Reverse](https://github.com/LunarXuan/video-prompt-reverse). [MIT license](LICENSE)
