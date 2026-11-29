# WorkBuddy + LibTV 成片流程

此流程用于用户明确要求从参考视频做成片。素材分析仍在本地进行。WorkBuddy 负责查看证据、组织提示词和调用已授权的 LibTV MCP。CLI 命令均通过 `node <skill-directory>/scripts/cli.mjs` 执行。已有运行目录优先续用。

## 1. 本地分析与预检

- 先运行 Junbao 的 `doctor`。按 LibTV 当前连接的 `initialize` 与工具说明调用 `doctor` 检查授权和工具能力，再用 `target_project` 绑定用户授权的目标项目。进画布前确认项目 ID，恢复时复用原项目、节点和任务。缺少外部连接时继续本地分析。
- 每次开启新的视频运行都执行 `prepare VIDEO --run DIR` 和 `extract-media VIDEO --run DIR`，仅做拆解时也一样。续跑时复用已有报告，缺失时补提取。媒体提取保留原音轨和可读取的内嵌字幕，默认尝试本地拆分人声与伴奏、语音识别和画面字幕 OCR。用 `media.json` 核对实际得到的项目及时间。可选依赖或模型缺失时报告该项缺失，继续使用现有证据。若用户需要，可用 `--no-stems`、`--no-asr`、`--no-ocr` 或 `--language LANG`。
- 按 [分析与验收](analysis.md) 写切片记录，使用 `build --run DIR` 汇总。默认自动识别画风并选必要资产。可用 `--style auto|photographic|anime|cartoon3d|cinematic-cg`、`--segment 15|30`、`--scene-aspect 16:9|21:9`。按用户要求用 `--include-optional` 纳入可选资产，或用 `--select-asset ID,ID` 指定资产。
- 先按 [台词与表演](performance-workflow.md) 整理逐句表演和保留或修改决定，再确认用户选择的动作路线和音轨，按 [动作、配乐与歌词](recreation.md) 准备分镜、深度参考、净时长、动作时间和已核对歌词。已有 v0.2 任务在原目录沿用已有计划和原任务 ID；如果要改变复刻路线，先保留原运行记录及已审核素材。
- 根据 `modelNeeds` 比较模型。连续表演优先核实隔离人声是否能驱动主体口型，再比较原片所需的主体、首帧、分镜和深度参考。用 `search_models` 和 `get_model` 读取账号实际可用的模型 ID 和 `inputContract`，检查参考类型、数量、画幅、时长和音频控时。候选参数变化时展示新模型、有效引用和本次报价，再由用户确认。 [LibTV 工具说明](https://github.com/liblib-ai/marketplace/blob/main/plugins/libtv/skills/libtv-use/SKILL.md) · [MAGI-2 官方说明](https://sand.ai/blog/magi-2/)

可选媒体能力使用本地 Python 环境。分轨可用 Demucs 或 Rea Video 搭配 ONNX Runtime。语音识别可用 MLX Whisper、faster-whisper，或 Rea Video 搭配 sherpa-onnx。画面字幕 OCR 使用 RapidOCR、OpenCV、NumPy 和 ONNX Runtime。用 `JUNBAO_MEDIA_PYTHON` 指定解释器，或以 `JUNBAO_STEMS_PYTHON`、`JUNBAO_ASR_PYTHON`、`JUNBAO_OCR_PYTHON` 分别指定。默认也会查找 PATH 中 Rea Video 自带的 Python。首次运行某些引擎可能需要下载模型权重，媒体处理在本地执行。

## 2. 分开准备并审批生图和生视频

按 **图片 → 画面验收 → 视频 → 视频验收** 进行。AI 配乐使用独立的 `--stage music` 报价和 `reserve-music` / `record-music`，成品音轨收录后再报价视频。 [配乐阶段命令](recreation.md#2-准备引用及收费阶段)

1. 运行 `plan --run DIR --stage images` 读取图片项、提示词和证据引用。优先恢复 `existing` 中的任务，解决 `blocked` 中的缺项。只上传本次必要的参考素材，按 LibTV 的上传与确认流程获取素材节点。查阅当前连接的工具参数，按已选模型建立带引用的草稿节点并明确传 `run: false`。先展示必要资产总数及分类、建议模型与理由、已审核缺项。询问先做哪 1–N 张实验图，或是否做全量；草稿只放选定范围。用当前有权限的工具或可见画布核实报价和余额。
2. 写一份实际节点与报价的绑定 JSON。顶层包含 `projectId`、可选的 `canvasUrl`、`items` 和 `budget`。图片试跑使用 `budget.experiment.ids`，只列本次实际报价的资产 ID。每项填写 `id`、`nodeId`、`model`、选中方案的原样 `requestHash`、`modelSelection: {reason: {zh, en}, contractRef, capabilities, alternatives?}`、按计划排序的 `inputs: [{id, nodeId}]`，每节点 `count: 1`。图片、视频及口型后处理填写 `aspectRatio`。视频、口型与音乐填写实际模型的 `durationMs`，覆盖所需时长。将分辨率、音频等实际参数写入 `settings` 并在回读时核对。每项 `quote` 填实际读取的 `{credits, source, reference, expiresAt?}`，其中 `source` 为 `libtv-mcp` 或 `libtv-canvas`。若当前工具和可见画布都没有实价，填 `null`。价格参考指向本次节点的实价凭据。给每个候选说明能力、当前报价或未报价。风格主要由参考与提示词设定；选型记录模型能支持的画幅、时长、参考组合和口型方式。
3. 运行 `stage --run DIR --stage images --draft FILE` 固定计划。展示计划 ID、项目、模型、项数、已确认项目 `previouslyApproved` 和本次待确认金额 `pendingCredits`，以及可用的计划总价 `totalCredits`。仅在用户明确确认本次待确认金额后运行 `approve --run DIR --stage images --plan PLAN_ID --credits N`，以 `pendingCredits` 填入 `N`。已有审批的原样节点沿用原审批。报价缺失、过期，或节点、模型、参数、引用、金额等发生变化时，更新受影响的草稿和报价再取得新确认。**报价未知的项目保持为待报价草稿。**
4. 图片获批后，逐项回读画布节点，核对实际模型、画幅、引用和报价，再运行 `reserve --run DIR --asset ID --provider libtv-mcp --plan PLAN_ID`。仅在返回可提交时运行该绑定节点，立即用 `record` 保存任务 ID，随后查询结果。仅在服务给出实际扣费时传入 `--actual-credits N`。按 [图片验收](analysis.md#approve-images-for-delivery) 审核并记录接受或拒绝。
5. 图片通过后执行 `plan --run DIR --stage videos`。新流程按支持的参考类型选 `variants[]` 中的一项，填其 `id` 为 `referenceVariant`，同时带原样 `requestHash` 和全部引用绑定。素材图传外观，分镜、关键帧或深度视频控制动作。能力支持且用户同意时可选带 `-audio` 的组合，并标明口型仍需审核。画幅使用原片比例为首选，若选择不同的可用模型画幅，预览重构取景并确认实际画幅和价格。运行 `stage --run DIR --stage videos --draft FILE` 并由用户确认待付金额后，使用 `approve` 记录。逐段回读已绑定的草稿、模型能力、参数、有效报价和余额，再通过 `reserve-video --run DIR --segment ID --plan PLAN_ID` 预留。用 `record-video --run DIR --segment ID --job JOB_ID` 保存任务，验收并下载后带原任务 ID 和 `--file FILE --source VIDEO` 收录。需要单独的口型后处理时，按 [口型阶段](performance-workflow.md) 单独报价与确认。

**余额与放行。** `budget.approval` 设 `chat` 或 `canvas`。`budget.balance` 记录 `{credits,source,reference,observedAt,expiresAt?}`，来源只能为 `libtv-mcp` 或 `libtv-canvas`。无法核实写 `null`。对话代提交需有效报价、可核实且足够余额，以及用户对此计划金额明确回复「确认生成」。若账号未公开查询工具，说明待核实，不用广告起价、历史账单或估算冒充当前报价。此时交付 `run: false` 画布由用户操作。余额不足时可缩小试跑范围并重新确认。

优先在已授权的画布及宿主能力范围内运行原绑定节点。若当前连接只支持草稿，交付相应节点链接和待执行状态。用户已在画布启动时，先查询实际任务，在对应的 `reserve`、`reserve-video` 、`reserve-music` 或 `reserve-lipsync` 上附加 `--observed --job JOB_ID`，再沿用该任务。处理中仅查询已有任务。确认终止失败后用相应的记录命令保存原任务 ID 和失败原因，再按用户明确指示重试、报价、确认及预留。提交结果未知时先按原任务 ID 或幂等键对账，避免重复扣费。 [画布运行和任务恢复](https://github.com/liblib-ai/marketplace/blob/main/plugins/libtv/skills/libtv-use/SKILL.md)

## 3. 合成并交付

- 逐段确认视频可播放且覆盖时长，核对硬切、动作顺序和造字情况。若连接支持 LibTV 时间线编辑和导出，先确认已保存的剪辑，再下载实际 MP4。用 `assemble VIDEO --run DIR --timeline-export DOWNLOADED.mp4` 核验成片时长并恢复选定音轨。 [LibTV 时间线和导出](https://github.com/liblib-ai/marketplace/blob/main/plugins/libtv/skills/libtv-use/SKILL.md#3-画布编排资产剧本与导出交付)
- 单段使用 `assemble VIDEO --run DIR --segment ID`。全部结果通过审核后，最后一次 `record-video` 或 `record-lipsync` 带 `--source VIDEO` 自动合并。本地也可以运行 `assemble VIDEO --run DIR [--out MP4]`，按计划切点拼接，用选定音轨替换生成音轨，并在干净画面上叠加已核对的歌词。成片统一为原片画幅，画幅不同的片段等比适配。已有源分段匹配的本地结果做音轨修复时，可用 `--clips FILE`。旧 v0.2 运行仍使用原片混音。用 `assembly.json` 核对时长和音频来源。
- 分开报告 LibTV 图片、配乐、视频及口型后处理报价、账单实扣与退款、净额差异，以及 WorkBuddy 的用量。用 `settle --run DIR --file VERIFIED_BILLING.json` 收录支付回读。填写 `{stage,jobId,chargedCredits,refundCredits,source,reference,outcome?}`。未知实扣、退款写 `null`。审核拦截与失败状态按真实账单核对。用 `usage --run DIR --workbuddy-credits N` 记录看到的 WorkBuddy 积分。可另用 `--workbuddy-ms N`、`--libtv-queue-ms N` 和 `--libtv-generation-ms N` 记录实际观察到的对应时长。用 `package --run DIR` 打包可用成片、素材和媒体提取结果，并指出失败、待审批或待用户运行的项目。
