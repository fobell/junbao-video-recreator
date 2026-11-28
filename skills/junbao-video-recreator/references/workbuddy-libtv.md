# WorkBuddy + LibTV 成片流程

此流程用于用户明确要求从参考视频做成片。素材分析仍在本地进行。WorkBuddy 负责查看证据、组织提示词和调用已授权的 LibTV MCP。CLI 命令均通过 `node <skill-directory>/scripts/cli.mjs` 执行。已有运行目录优先续用。

## 1. 本地分析与预检

- 先运行 Junbao 的 `doctor`。按 LibTV 当前连接的 `initialize` 与工具说明调用 `doctor` 检查授权和工具能力，再用 `target_project` 绑定用户授权的目标项目。进画布前确认项目 ID，恢复时复用原项目、节点和任务。缺少外部连接时继续本地分析。
- 每次开启新的视频运行都执行 `prepare VIDEO --run DIR` 和 `extract-media VIDEO --run DIR`，仅做拆解时也一样。续跑时复用已有报告，缺失时补提取。媒体提取保留原音轨和可读取的内嵌字幕，默认尝试本地拆分人声与伴奏、语音识别和画面字幕 OCR。用 `media.json` 核对实际得到的项目及时间。可选依赖或模型缺失时报告该项缺失，继续使用现有证据。若用户需要，可用 `--no-stems`、`--no-asr`、`--no-ocr` 或 `--language LANG`。
- 按 [分析与验收](analysis.md) 写切片记录，使用 `build --run DIR` 汇总。默认自动识别画风并选必要资产。可用 `--style auto|photographic|anime|cartoon3d`、`--segment 15|30`、`--scene-aspect 16:9|21:9`。按用户要求用 `--include-optional` 纳入可选资产，或用 `--select-asset ID,ID` 指定资产。
- 视频模型优先查找 MAGI-2。用 `search_models` 和 `get_model` 读取账号实际可用的模型 ID 和 `inputContract`。根据实时字段检查参考图数量、比例、分辨率、生成时长和音频参数。若 MAGI-2 不可用或参数不合规，在本阶段的确认中展示具体限制、拟用的替代模型或参数和新报价。上线公告提供的是模型能力，当前连接决定本次可用能力。 [LibTV 工具说明](https://github.com/liblib-ai/marketplace/blob/main/plugins/libtv/skills/libtv-use/SKILL.md) · [MAGI-2 官方说明](https://sand.ai/blog/magi-2/)

可选媒体能力使用本地 Python 环境。分轨可用 Demucs 或 Rea Video 搭配 ONNX Runtime。语音识别可用 MLX Whisper、faster-whisper，或 Rea Video 搭配 sherpa-onnx。画面字幕 OCR 使用 RapidOCR、OpenCV、NumPy 和 ONNX Runtime。用 `JUNBAO_MEDIA_PYTHON` 指定解释器，或以 `JUNBAO_STEMS_PYTHON`、`JUNBAO_ASR_PYTHON`、`JUNBAO_OCR_PYTHON` 分别指定。默认也会查找 PATH 中 Rea Video 自带的 Python。首次运行某些引擎可能需要下载模型权重，媒体处理在本地执行。

## 2. 分开准备并审批生图和生视频

按 **图片 → 画面验收 → 视频 → 视频验收** 进行。每个阶段都独立报价和确认。

1. 运行 `plan --run DIR --stage images` 读取图片项、提示词和证据引用。优先恢复 `existing` 中的任务，解决 `blocked` 中的缺项。只上传本次必要的参考素材，按 LibTV 的上传与确认流程获取素材节点。查阅当前连接的工具参数，按已选模型建立带引用的草稿节点并明确传 `run: false`。从当前接口或经授权查看的画布读取本次报价。
2. 写一份实际节点与报价的绑定 JSON。顶层包含 `projectId`、可选的 `canvasUrl` 和 `items`。每项都带 `id`、`nodeId`、`model`、`aspectRatio`、`inputs: [{id, nodeId}]`。按 `plan` 给出的引用 ID 和顺序绑定每个输入。每节点 `count: 1`。将实际设置中的分辨率、音频选项等影响本次生成的额外参数保存为 `settings`，回读时逐项核对。视频项还需填 `durationMs`，为符合实时模型限制且覆盖源分段的正整数毫秒。每项 `quote` 填实际读取的 `{credits, source, reference, expiresAt?}`，其中 `source` 为 `libtv-mcp` 或 `libtv-canvas`。若当前工具和可见画布都没有实价，填 `null`。价格参考指向本次节点的实价凭据，平台宣传起价不作为报价。
3. 运行 `stage --run DIR --stage images --draft FILE` 固定计划。展示计划 ID、项目、模型、项数、已确认项目 `previouslyApproved` 和本次待确认金额 `pendingCredits`，以及可用的计划总价 `totalCredits`。仅在用户明确确认本次待确认金额后运行 `approve --run DIR --stage images --plan PLAN_ID --credits N`，以 `pendingCredits` 填入 `N`。已有审批的原样节点沿用原审批。报价缺失、过期，或节点、模型、参数、引用、金额等发生变化时，更新受影响的草稿和报价再取得新确认。**报价未知的项目保持为待报价草稿。**
4. 图片获批后，逐项回读画布节点，核对实际模型、画幅、引用和报价，再运行 `reserve --run DIR --asset ID --provider libtv-mcp --plan PLAN_ID`。仅在返回可提交时运行该绑定节点，立即用 `record` 保存任务 ID，随后查询结果。仅在服务给出实际扣费时传入 `--actual-credits N`。按 [图片验收](analysis.md#approve-images-for-delivery) 审核并记录接受或拒绝。
5. 图片通过后执行 `plan --run DIR --stage videos`。按分段的中英提示词、原片时间码和已审核素材准备视频节点。确认引用节点顺序和每段实际生成时长。运行 `stage --run DIR --stage videos --draft FILE`，单独展示本阶段的待确认金额和已有审批。经用户明确确认后，用 `approve --run DIR --stage videos --plan PLAN_ID --credits N` 记录。逐段回读已绑定的草稿，再通过 `reserve-video --run DIR --segment ID --plan PLAN_ID` 预留。用 `record-video --run DIR --segment ID --job JOB_ID` 保存任务，再把核验过的结果下载并通过 `record-video --run DIR --segment ID --job JOB_ID --file FILE` 收录。每次记录使用同一任务 ID。可按服务实账加 `--actual-credits N`。

优先在已授权的画布及宿主能力范围内运行原绑定节点。若当前连接只支持草稿，交付相应节点链接和待执行状态。用户已在画布自行启动时，先查询实际任务，在对应的 `reserve` 或 `reserve-video` 命令上附加 `--observed --job JOB_ID`，再沿用该任务。待确认或处理中仅查询已有任务。确认终止失败后，用 `record` 或 `record-video` 带原 `--job JOB_ID` 和 `--failure REASON` 记录。只有用户明确要求重跑时才使用 `retry` 或 `retry-video` 并重新报价、确认、预留。未知提交结果先按原任务 ID 或幂等键对账，避免重复扣费。 [画布运行和任务恢复](https://github.com/liblib-ai/marketplace/blob/main/plugins/libtv/skills/libtv-use/SKILL.md)

## 3. 合成并交付

- 逐段确认视频可播放、顺序正确、画幅一致并覆盖原片分段时长。若当前连接支持 LibTV 时间线编辑、预检和导出，按保留区间排序和裁切，核对已保存的时间线并下载实际 MP4。用 `assemble VIDEO --run DIR --timeline-export DOWNLOADED.mp4` 校验导出时长，保留已剪画面并在本地恢复原片对应混音。 [LibTV 时间线和导出](https://github.com/liblib-ai/marketplace/blob/main/plugins/libtv/skills/libtv-use/SKILL.md#3-画布编排资产剧本与导出交付)
- 本地路径运行 `assemble VIDEO --run DIR [--out MP4]`。它按原片保留镜头的时间线拼接已验收视频，默认把原片混音对齐到这些镜头。原片缺少音轨时输出静音成片。默认保存至运行目录下的 `video/recreated.mp4`。若指定输出路径且需要打包，把文件保存在运行目录内。用 `assembly.json` 核对时长和音频来源，并报告缺失片段。
- 分开报告 LibTV 图片和视频的报价、可证实的实际扣费，以及 WorkBuddy 界面显示的用量。用 `usage --run DIR --workbuddy-credits N` 记录看到的 WorkBuddy 积分。可另用 `--workbuddy-ms N`、`--libtv-queue-ms N` 和 `--libtv-generation-ms N` 记录实际观察到的对应时长。用 `package --run DIR` 打包可用成片、素材和媒体提取结果，并指出失败、待审批或待用户运行的项目。
