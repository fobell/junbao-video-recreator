# 动作、配乐与歌词

适用于 WorkBuddy 成片，也可只输出本地分镜、深度参考、音轨和中英文提示词。以下命令都通过 `node <skill-directory>/scripts/cli.mjs` 运行。

## 1. 先整理时间线，再确认选择

1. 本地运行 `prepare`、`extract-media`，完成全片分析并运行 `build`。核对真实硬切、机位、动作发起者和反应，标出已核实的片尾广告或平台卡。使用 `recreation-units --run DIR` 查看每个独立生成段和成片净时长。原片没有切换时保留长镜头。分析切片连续处不另造切点。
2. 一次询问已有答案以外的选择。动作选 **A 深度动作参考**，或 **B 分镜关键帧**（推荐）。声音选 **A 完整原声**、**B 仅原人声**，或 **C 换音轨**。选 C 时再确认**上传配乐、AI 配乐、静音**。报出实际所需的净时长。保留原声适用于纯音乐或混合音轨。仅原人声使用估计分轨，应允许用户试听，人声分轨不可用时请用户另选。
3. 按需要写一份动作提示 JSON。使用源绝对毫秒，手势、接触、受力、反应等各自落在实际时刻。剪切处可用 `kind: "cut"`，音乐重音可用 `kind: "accent"`。自动分析给出音频起音候选，画面和听感用于确认。只有推断的动作应在文字里说明。

```json
{"cues":[{"atMs":6100,"kind":"action","zh":"女方先牵引，绸带开始绷紧。","en":"She initiates the pull and the silk goes taut."}]}
```

4. 核对内嵌字幕及真实画面上的 OCR。以可见歌词为准，使用字幕出现和消失的时间。若显字晚于演唱，歌词文件保留显字时间，演唱提示单独注明实测位置。写入核验文件 `{"cues":[{"startMs":700,"endMs":4400,"text":"原片所示文字","source":"ocr"}]}`。来源可填 `ocr`、`embedded` 或 `user`。只有经确认的词进入提示词和歌词字幕。换配乐或静音时隐藏原片歌词。

## 2. 准备引用及收费阶段

```sh
node <skill-directory>/scripts/cli.mjs prepare-recreation VIDEO --run DIR \
  --motion storyboard --audio original --action-cues ACTIONS.json --reviewed-lyrics LYRICS.json
```

- 纯本地拆解可选 `--motion storyboard`，有原声用 `--audio original`，无原声用 `--audio none`。成片使用用户确认值。角色有互动时应把决定动作的双方设为必要资产。每段都有分镜图和精选帧，遵循从左到右、从上到下的顺序。
- 深度使用 `--motion depth --depth SILENT_DEPTH.mp4`。`--depth-start MS` 标明该文件第一帧对应的源时间，默认 0。`--depth-units u002,u003` 仅指定困难段。自行生成时把 `JUNBAO_DEPTH_REPO` 指向装好依赖的 Video Depth Anything 仓库，使用 Small 权重，解释器和权重可用 `JUNBAO_DEPTH_PYTHON` 与 `JUNBAO_DEPTH_WEIGHTS` 指定。检查相同画幅、时长和动作覆盖。若选择的深度不可用，展示缺项并请用户决定是否改用分镜。 [Video Depth Anything](https://github.com/DepthAnything/Video-Depth-Anything)
- `--audio custom --audio-file MUSIC` 使用用户提供配乐，长度至少覆盖净时长。`--audio vocals` 使用分轨。`--audio none` 输出静音。终剪用同一组保留区间处理画面、混音与人声，`soundtrack/` 为实际使用素材。原始提取的混音和分轨留在本地运行目录作为证据。
- `--audio generated` 可附 `--music-brief FILE`，文件含 `zh`、`en`。如需实际生成，先用 `plan --stage music`，按 [LibTV 报价流程](workbuddy-libtv.md#2-分开准备并审批生图和生视频) 准备纯音乐节点。使用 `stage` 及 `approve` 的 `--stage music`，草稿项为 `bgm`，填写模型、时长、`requestHash`、`inputs: []`、报价。审批后使用 `reserve-music --plan PLAN_ID`，回写 `record-music --job JOB_ID`，再用同 ID 及 `--file DOWNLOADED_AUDIO` 收录实际付费任务的结果。重新运行原 `prepare-recreation` 命令会收录该音轨。出错时记录该 ID 和 `--failure REASON`，明确要求重跑才用 `retry-music`，再报价确认。音频能力或价格不明时保留草稿，用户也可改用自传或静音。
- 视频阶段从 `plan --stage videos` 选择模型实际支持的引用组合。目标草稿项填写对应的 `referenceVariant` 和 `requestHash`，按返回顺序绑定全部 `inputs`。分镜可选 `storyboard` 或 `keyframes`，深度可选 `depth` 或带精选帧的 `depth-keyframes`，带音频版本以 `-audio` 结尾。仅在实时契约能按时间驱动时绑定音频，未支持时展示近似口型和本地终剪路径。画布实际引用、时长、模型和价格逐项复查。

## 3. 审核后交付实际成片

- 预览动作顺序、事件位置、源切点、遮挡和生成结果中的文字。歌词作为表演时间提示，最终字幕由 Junbao 叠加。若模型已烧入无法接受的文字，记录审核问题并由用户确认重跑。
- 运行 `assemble VIDEO --run DIR`，LibTV 时间线导出的成片通过 `--timeline-export MP4` 进入同一终剪。已有本地素材的修复可用 `--clips FILE`，其中数组中的 `{path,startMs,endMs}` 必须与已确认生成段一致。字幕烧录使用 libass 或本机 Pillow 环境，可通过 `JUNBAO_SUBTITLES_PYTHON` 和 `JUNBAO_SUBTITLE_FONT` 配置合适的解释器和字体。若两种烧录方式均不可用，交付可切换字幕轨和 SRT。最终音轨和字幕以合成报告为准。
- 运行 `package --run DIR`，交付成片、动作参考、音轨、歌词字幕、提示词和时间表。运行目录里原有的任务可按原 ID 查询。v0.2 已提交的任务照原计划续跑，若采用新的动作或音轨制作路线，保留旧任务记录和已核验素材。
