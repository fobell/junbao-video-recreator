# 镜头、表演与报价工作流

用于新建 Junbao 复刻任务。已有任务在原运行目录按原计划和任务 ID 恢复。命令均以 `node <skill-directory>/scripts/cli.mjs` 开头。

## 1. 先做本地拆解

1. 运行 `doctor`、`prepare VIDEO --run DIR` 和 `extract-media VIDEO --run DIR`。查看关键帧、候选切点、局部声音和字幕。先核对硬切，分析用的 60 秒分片或口头说的场次名称只是导航。查证单次出现的机关、变形、特写或关键动作，用 `capture --run DIR --at ORIGINAL_MS` 补帧。
2. 在 [分析记录](analysis.md) 的镜头里用 `focus` 写实际视觉焦点，`evidenceMs` 填该镜头内已抽取的**切片相对毫秒**。以下例子仅作格式参考，应按当前原片填具体状态。

   ```json
   {
     "speakers": ["princess-palace"],
     "focus": [{
       "assetId": "pop-up-castle",
       "kind": "transformation",
       "state": {"zh":"蓝白蕾丝纸页展开，微缩纸塔立起。","en":"The blue-white lace foldout opens and its miniature paper towers rise."},
       "evidenceMs": [3100]
     }],
     "cinematography": {
       "lighting": {"zh":"窗侧软日光，粉白墙反射暖光。","en":"Soft window daylight and warm bounce from the pink-and-white wall."},
       "composition": {"zh":"手和折页居中，后景稍虚。","en":"Center the hands and foldout against a slightly soft background."}
     }
   }
   ```

3. `kind` 可用 `subject`、`detail`、`transformation` 或 `interaction`。焦点对象、有台词的角色和跨两个独立镜头的角色或道具会进入必需清单。用 `identity: {zh,en}` 固定人物辨识特征，用 `appearance: {zh,en}` 描述当前服装。同一人物多套服装共用 `entityId`，每套服装有独立 `variantId`。角色或道具的特定状态只在实际出镜的镜头绑定。
4. `cinematography` 还支持双语 `environment`、`performance`、`style` 和 `constraints`。说明画面尺度、机位、光向、景深、发色与服装，以及有证据的动作先后。焦距和色温只有已知时才填显式数值。电影级写实 CG 用 `build --run DIR --style cinematic-cg`。`recreation-units --run DIR` 显示实际生成镜头和成片净时长。

### 官方教程如何用于 Junbao

- **固定人物身份**。把最能辨识人物的一两句描述原样用于后续镜头。审核一张基础参考后，按需要选角度、表情或姿势帧。短暂出现的道具留在相应镜头描述里。生成后把结果和验收参考并排比对。 [Higgsfield 角色一致性教程](https://higgsfield.ai/blog/consistent-brand-mascot-ai)
- **每镜头确定观看焦点**。用构图把目光引向人物或道具，再指定实拍到的光影和运镜。连续源镜头应维持同一机位或连续运动，有切换的原片按实测切点分开制作。每次重试优先改变一个变量，便于验证效果差异。 [Higgsfield 电影感视频教程](https://higgsfield.ai/blog/cinema-studio-3.5-full-tutorial)
- **先验收外观，再验收表演**。优先选择朝向与源镜头一致、脸部清楚的参考。提供可对齐的台词音频，逐句核对演员开口、视线和动作。参考视频可分开承担构图、动作与表情用途。 [Higgsfield 角色与口型流程](https://higgsfield.ai/blog/how-to-put-yourself-in-ai-video) · [Higgsfield 数字人教程](https://higgsfield.ai/blog/how-to-make-ai-avatar-2026)
- **按实际节点查价**。模型、分辨率、时长或数量改变后，重新读取对应配置的价格。Higgsfield 教程中的历史示例仅供理解流程。本次 LibTV 报价取自当前账号的实际节点或接口。 [Higgsfield 数字人教程](https://higgsfield.ai/blog/how-to-make-ai-avatar-2026)

## 2. 逐句跟原声核对

- 运行 `dialogue --run DIR`。用稳定行 ID 显示源时间码、OCR/ASR 或内嵌字幕证据、建议演员和关联动作。把不确定词、说话者或切换边界标为待核对。源画面文字和实际朗读可在不同时间出现。
- 用户明确保留原版时，用 `dialogue --run DIR --keep-original` 接受原声，跳过逐句编辑。驱动口型的可见台词依然需要真实语音、确定演员及可用人声轨。合唱、歌词或已核验的歌唱字幕，用 `prepare-recreation ... --lyrics-only --reviewed-lyrics FILE`，跳过对白提取。纯视觉片按实际无对白走分镜。
- 改动或核对用 `dialogue --run DIR --review FILE`。JSON 为 `{ "lines": [...] }`，每行带报告里的 `id` 和 `confirm: true`。可另填 `startMs`、`endMs`、`speakerId`、`text`（按语言键）及 `performance` 内双语 `action`、`expression`、`gaze`、`mouth`、`emotion`。听看原片后核对识别错字时，写 `evidenceVerified: true` 与 `evidenceNote`；核实实际朗读的行还写 `speechVerified: true` 和 `spokenLanguage`。非对白可填 `discard: true` 和原因。
- 改写实际台词或改语种时，提交该句联系动作、演员、实说语言和按同一时间窗录好的 `audioFile`。路径相对于审核 JSON。脚本验证声音非静音、未超时、且未与另一行重叠。翻译供对照时，不更改实说语言。只有选原声或人声轨时，终剪才会把已审改词的录音放回原时间线。
- 分镜或深度及音轨选择见 [动作与配乐](recreation.md)。有对白时 `prepare-recreation` 默认 `--lip-sync driven`，仅向支持相应能力的模型递交分离人声。若需要先用无声素材再做口型，选择 `--lip-sync post`。只按动作和原时长近似时，须用户明确选择 `--lip-sync approximate`。用 `plan` 检查缺项。

## 3. 展示待运行清单、模型依据和积分

1. 拆解完成先运行 `plan --run DIR --stage images`，按人物、场景和道具列全部候选项与待审核的来源。选模型时读取账号的实时模型目录和 `inputContract`。每条显示模型、选择原因、引用类型、画幅和实际单项报价。用已验收角色图保持身份，用原片帧保持脸、手、纸结构、空间和光线；模型选型看能力和费用。可以列出通过同样检查的替代模型。
2. 图片阶段询问生成全部还是挑几张先试。若只试一批，`budget.experiment.ids` 和待运行节点的 ID 必须一致。实际提交按所选项执行，满意后再准备余项。
3. 在明确项目中建立待运行画布节点，使用 `run: false`。不得用先生成一次的方法探价。用实际参数现查总价和余额。直接按 LibTV 官方工具查询，或回读当前可见画布及账号金额。缺失项明确写未知。 [LibTV 官方 MCP 约定](https://github.com/liblib-ai/marketplace/blob/main/plugins/libtv/skills/libtv-use/SKILL.md)
4. `stage --run DIR --stage STAGE --draft FILE` 绑定实际草稿。顶层 `projectId`、可选 `canvasUrl`、`budget` 和 `items`。预算字段为 `{approval:"chat"|"canvas",balance:null或实际读数,experiment?:{ids:[...]}}`，余额读数含 `credits`、`source`、`reference`、`observedAt`、可选 `expiresAt`。每项包含 `id`、`nodeId`、`model`、`count:1`、有效 `settings`、`requestHash`、有序 `inputs: [{id,nodeId,kind?}]`、其 `aspectRatio` 和 `durationMs`（按阶段）、实际 `quote`。视频还填选中的 `referenceVariant`。报价结构为 `{credits,source,reference,expiresAt?}`，可填 `null` 表示未知。来源限定 `libtv-mcp` 或 `libtv-canvas`。模型依据写入 `modelSelection: {reason:{zh,en},contractRef,capabilities,alternatives?}`。
5. `capabilities` 根据实时契约取证。图片、首帧或主体绑定使用 `reference-image`，深度或口型后处理原视频使用 `reference-video`，音轨用 `reference-audio`。明确能按输入语音驱动指定演员时再附 `mouth-sync`。视频选 `plan` 返回的完整变体，`*-start` 另绑已核对的首帧，`*-speech` 绑人声驱动，`*-audio` 是节拍参考。若是修改画幅或模型，展示报价前先复核实际裁切、时长和参考上限。模型输出声音的功能与按输入音轨驱动属于不同的契约能力。
6. **对话确认**。展示逐项报价、总费用、最近余额和本地已承诺金额。用户明确确认当前计划后，运行 `approve --run DIR --stage STAGE --plan PLAN_ID --credits N`，金额用 `pendingCredits`。仅在 `reserve` 返回本次应提交时执行，并标记待回读。过期或变更时先更新计划和报价。**画布确认**。缺价格、缺余额或对话提交不可用时，保留待运行项目，请用户打开画布自行生成。读取真实任务 ID 后使用 `--observed --job JOB_ID` 收录，沿用该任务。

### 各阶段提交和收录

| 阶段 | 何时准备 | 命令 |
| --- | --- | --- |
| `images` | 拆解完和选定试图项后 | `reserve --asset ID --provider libtv-mcp --plan PLAN_ID`，再 `record --asset ID --job JOB_ID`，`review --asset ID --pass` 或 `--fail REASON` |
| `music` | 用户明确要求生成配乐时 | `reserve-music --plan PLAN_ID`，再 `record-music --job JOB_ID --file AUDIO`，重跑原准备命令收录 |
| `videos` | 图片与台词通过核对、依赖音轨就绪后 | `reserve-video --segment ID --plan PLAN_ID`，再 `record-video --segment ID --job JOB_ID --file MP4` |
| `lipsync` | 用户选 `post`，该段无声基础画面已验收后 | `reserve-lipsync --segment ID --plan PLAN_ID`，再 `record-lipsync --segment ID --job JOB_ID --file MP4` |

始终传 `--run DIR`。任务提交后立即记录其 ID。只对已确认终止的失败按用户指示重新报价重试。收费或退款能从服务核实时，用 `settle --run DIR --file VERIFIED_BILLING.json` 记录 `{stage,jobId,chargedCredits,refundCredits?,source,reference,outcome?}`，`outcome` 可用 `completed`、`failed`、`review-blocked` 或 `pending`。余额、报价、实扣/退款和 WorkBuddy 用量分别报告。没有可查账单时保留未核对状态。

用其他提供商生成图片时也先核对模型、报价和余额，单次选择一个资产。Higgsfield MCP 使用 `reserve --asset ID --provider higgsfield-mcp --approval FILE`，Key 路径使用 `generate --asset ID --approval FILE`。从 `requests` 读取当前请求摘要，批准文件随当前请求、配置和报价留档。[外部生图服务说明](providers.md)

## 4. 核对画面和音画衔接后交付

- 审核各段时逐句看开口和闭口时间、对应表情和眼神、关键动作先后及声音同步。比较人物参考图、原开场帧和道具状态。带对白的后处理结果先收录口型修正版；关键道具模型缺失或片段发生额外切换时，标出具体时间和画面。
- 已完成一段可用 `assemble VIDEO --run DIR --segment UNIT_ID` 单独成片。审核齐全后调用 `assemble VIDEO --run DIR`，或在相应的 `record-video` / `record-lipsync` 收录最后一个审核结果时附 `--source VIDEO`，自动尝试全片合并。LibTV 时间线导出文件可经 `--timeline-export MP4` 进入同一终剪。统一源画幅和帧率，将选定音轨及核验字幕按源时间对齐。
- `package --run DIR` 交付已完成的成片、分析、字幕、音轨、报价与结算报告。仍受账号能力、媒体、复核或预算限制的阶段列明实际缺项。
