# 安装后配置 · First-run setup

## WorkBuddy 安装后

在新对话中发送 **「使用 junbao-video-recreator 检查配置，告诉我下一步」**。这一步无需视频。也可以在终端运行以下命令。若安装在其他目录，用实际安装路径替换。

```bash
node "$HOME/.workbuddy/skills/junbao-video-recreator/scripts/cli.mjs" setup
```

`setup` 和 `doctor` 分别报告本地分析和外部生图的状态。Node.js、FFmpeg、FFprobe 检查通过后，就可以拆解视频、提取可用音频和字幕并导出双语提示词。完整的三视图、场景图和道具图需要再选一条生图路径。分轨、转录和画面字幕识别依赖可选的本地引擎。

## 选择生图路径

先运行 `setup --init`，生成 `~/.config/junbao-video-recreator/config.json`。文件包含五种 profile 示例，`roles` 留空供你选择。已有文件会保留。使用自定义路径时，在 `setup`、`doctor` 和 `generate` 中都传入 `--config <file>`。

### A. 使用 MCP

1. 在 WorkBuddy 左侧打开「连接器」，点击「自定义连接器」。选择远程 HTTP 或 Streamable HTTP，并填入下面其中一个地址。按连接器提示完成账号授权。 [WorkBuddy 连接器指南](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector)
2. 在当前宿主确认连接器能列出所选模型。为人物、场景和道具选择支持参考图和所需画幅的模型。把实际模型 ID 填到对应 profile 的 `model` 字段。
3. 在配置的 `roles` 中，把 `character`、`location`、`prop` 指向实际使用的 profile。三个角色类型可以共用一个 profile。

| 服务 | 远程 MCP 地址 | profile 示例 |
| --- | --- | --- |
| Higgsfield | `https://mcp.higgsfield.ai/mcp` | `higgsfieldMcp` [官方接入](https://higgsfield.ai/mcp) |
| LibTV | `https://mcp.liblib.tv/mcp` | `libtvMcp` [官方接入](https://github.com/liblib-ai/marketplace) |

如果当前宿主无法完成该服务的授权或读取模型，使用下方 API 路径，或先交付本地分析。

如果目标是在 WorkBuddy 交付成片，选择 LibTV MCP，先确认账号能访问目标画布、模型和草稿工具，再走两次独立审批。 [WorkBuddy + LibTV 成片流程](workbuddy-libtv.md)

### B. 使用 API Key

1. 选择 `higgsfieldKey`、`libtvKey` 或 `compatible` profile。在 `roles` 中，把需要出图的类型指向它。按服务文档填入实际模型、参考图限制和画幅。兼容服务还需要 `baseUrl` 和对应的尺寸参数。 [模型和参数说明](providers.md)
2. 将对应凭据保存在本机环境变量，或用本地编辑器写入 `~/.config/junbao-video-recreator/credentials.env`。使用 `KEY=value` 格式，macOS 或 Linux 上将权限设为 `0600`。同名环境变量优先。

| 服务 | 默认环境变量 |
| --- | --- |
| Higgsfield API | `HF_API_KEY` |
| LibTV API | `LIBTV_ACCESS_KEY` |
| 兼容 Images Edits API | `IMAGE_API_KEY` |

再次运行 `setup`。如果显示缺少 Key，按提示补齐本地变量。配置检查只确认凭据存在，服务授权和模型支持情况仍需验证。检查配置时，请只报告缺失的变量名，把实际 Key 留在本机。

### C. 先拆解视频

对 WorkBuddy 说 **「用 Junbao 只做本地拆解和中英文提示词，暂不生图」**，然后附上视频。本地输出包含资产索引、缺项清单和可用的音频及字幕。配置完成后，用相同的运行目录接着生成。

## 诊断结果怎么读

| 状态 | 下一步 |
| --- | --- |
| 本地分析受阻 | 补齐诊断指出的运行依赖，再附视频。 |
| 未找到配置 / 某类素材未选 profile | 运行 `setup --init`，选择一条生图路径并填好 `roles`。 |
| 缺少 API Key | 按提示把变量加入本地环境或凭据文件，再运行 `setup`。 |
| MCP 待宿主确认 | 在当前宿主授权连接，并检查模型列表和画幅。 |
| API 配置已找到，服务待验证 | 核对账户权限、模型和参考图参数。 |

初始化和配置检查都在本地执行。宿主确认 MCP 时，只读取连接和模型能力；媒体上传和生图在用户选定服务并授权生成后进行。

## English

After installation, ask your host to **use junbao-video-recreator to check setup and explain the next step**. No video is required. Run `node <installed-skill>/scripts/cli.mjs setup` to check local analysis and external image generation separately.

- Run `setup --init` to create a template at `~/.config/junbao-video-recreator/config.json`. Choose one or more profiles in `roles`. Keep your existing file if the command finds one. Use `--config <file>` if you work with a custom path.
- **MCP**. In WorkBuddy, open **Connectors → Custom Connector** and add the provider's remote endpoint from the table above. Complete the provider authorization in your host. Confirm the model can accept evidence images and the required aspect ratio. Put the actual model ID in the chosen profile. [WorkBuddy connector guide](https://indonesia.tencentcloud.com/document/product/1316/84494)
- **API**. Choose a Key or compatible API profile and set the corresponding local environment variable, or use `~/.config/junbao-video-recreator/credentials.env` in `KEY=value` format with POSIX permissions `0600`. Keep keys local. Rerun `setup` before generation. Credential presence alone leaves provider access and model capabilities to be verified. [Provider guide](providers.md)
- **Local analysis**. Ask for analysis and bilingual prompts if you want to start before connecting a provider. The delivery also includes any available extracted audio and subtitles. The same run can be resumed after setup.
- **Finished video**. Connect LibTV MCP in WorkBuddy and verify project and model access. Follow the [staged workflow](workbuddy-libtv.md) for separate image and video approvals.
