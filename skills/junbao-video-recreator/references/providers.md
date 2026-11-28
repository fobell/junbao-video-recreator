# External image providers

Select each asset's profile from `roles` in the user's configuration. Preserve the selected model and the requested aspect ratio. Check support for source images and the planned number of references before calling the provider. Use the selected evidence frames for this asset and keep the source video local. Provider availability and model parameters are determined by the user's account and the provider's current schema.

For initial setup and the WorkBuddy connector entry point, see [First-run setup](setup.md). The default configuration is `~/.config/junbao-video-recreator/config.json`. Pass `--config <file>` consistently to diagnostics and generation when using another location.

For a staged WorkBuddy + LibTV video recreation, use the [separate image and video approval workflow](workbuddy-libtv.md).

## API profiles

For `higgsfield-api`, `libtv-api`, and `images-edits`, call `generate --run <run-dir>`. Add `--config <config-file>` to use a custom configuration file or `--asset <id>` to work on a single asset. Use `doctor` for local configuration and credential presence checks. Inspect resulting images and record visual review before exporting.

- `higgsfield-api` uses the complete copied API credential in `HF_API_KEY` by default. Set `model` to the model's API endpoint path, `referenceField` and `aspectField` to the documented input field names, and set `maxReferences` and `supportedAspectRatios` from the selected model's contract. `extraParams` may contain documented model options. The example profile shows Seedream 5.0 Pro Edit. [Higgsfield API quick start](https://open.higgsfield.ai/quick-start) · [Example model contract](https://open.higgsfield.ai/models/bytedance/seedream/v5.0/pro/edit/api-reference)
- `libtv-api` uses `LIBTV_ACCESS_KEY` by default for the documented legacy Agent-IM route. This interface accepts a natural-language model request and leaves selection to LibTV. Use the typed MCP route when an exact model is required. Verify that the access key still works with LibTV. Junbao serializes Key jobs within each run because the account may reuse a session. Run one Junbao Key job at a time per LibTV account across separate runs. [LibTV Agent-IM](https://github.com/libtv-labs/libtv-skills)
- `images-edits` uses `IMAGE_API_KEY` by default. Set `baseUrl` to the provider's API root including its version prefix when applicable, `model` to its model ID, and `sizes` to the accepted output-size token for each requested ratio. `referenceField` defaults to `image[]` and `sizeField` to `size`. Set `maxReferences` to the model's actual multipart reference limit. This adapter targets APIs that accept multipart uploads at `<baseUrl>/images/edits`.

Each API profile accepts an optional `keyEnv` to select a different local environment variable. Set it in the environment or in `~/.config/junbao-video-recreator/credentials.env` with POSIX permissions `0600`. Environment values take precedence. Use the [example configuration](config.example.json) as a field reference, replacing example domains, identifiers, and model capabilities with the selected providers' values.

## MCP profiles

Use the agent host's currently connected MCP tools. Run `requests --run <run-dir>` to read generated image prompts and the local paths of their reference frames. Apply every reference with its visual purpose intact. If the connector offers no supported upload route from the current host, report the blocked asset and complete the other outputs.

For each asset, start with `reserve --run <run-dir> --asset <id> --provider <profile-type>` immediately before attempting generation. Submit only if the reservation returns `submit: true`. If a job ID is returned, immediately run `record --run <run-dir> --asset <id> --job <id>` and query that job to completion. Download the result to a local path supported by the host and run `record --run <run-dir> --asset <id> --image <path>`, or use `--url <https-result-url>` when the provider delivers an authorized direct download. Optionally pass `--model <id>` when the provider identifies the applied model. Inspect the image and record `review`. For a confirmed terminal remote failure use `record --run <run-dir> --asset <id> --failure <reason>`. Resume a known job from its saved ID or provider idempotency ID. If a submit outcome is unknown, reconcile it before reporting a terminal failure or using `retry`.

### Higgsfield MCP

1. Connect the official Higgsfield tool and use `models_get` or the connector's model details tool to inspect the requested image model. Check aspect ratios, reference roles, counts, and model-specific fields.
2. Resolve the evidence images to confirmed media IDs. Use the current connector's media slot, signed-byte upload, and confirmation flow for files written by Junbao. `media_upload_and_confirm` in Codex accepts user attachments and is suitable only for that host upload form. Read the upload tool schema before choosing it.
3. Preflight the exact model, one output, aspect ratio and `medias` references with `estimate_image_cost` where offered. Follow the connected tool's spend requirements and preserve the quoted parameters. Submit with `generate_image` and capture its job ID before waiting.
4. Query through `jobs_wait` or the connector's current job lookup. Use the terminal result URL or job-provided download. If the provider reports applied adjustments, verify whether the result still meets the request and record the actual outcome. [Higgsfield MCP](https://higgsfield.ai/creator-hub/help-center/integrations/what-is-higgsfield-mcp)

### LibTV MCP

1. Use `doctor` and bind the authorized project with `target_project` per the MCP's live instructions. Find the selected model through `search_models` and read `get_model`. Use the exact `inputContract.model` and supported parameters.
2. Upload each required reference with `upload_ticket`, then transfer its bytes, call `upload_complete`, and attach it with `upload_media`. Use the resulting node references in the current image-generation or canvas-node route prescribed by the live schema. Supply the stable idempotency key when the tool supports it.
3. Use `create_node` or `update_node` with the schema's reference links when the selected model requires image inputs from canvas nodes. Some connections allow preparation with `run=false` and require the user to start execution in LibTV. Preserve the prepared nodes and report their exact status in that case.
4. Query `task_status` or the applicable node status and verify the result with `read_node` or `inspect_media` before recording the downloadable image. [LibTV MCP setup](https://github.com/liblib-ai/marketplace) · [LibTV image and media workflow](https://github.com/liblib-ai/marketplace/blob/main/plugins/libtv/skills/libtv-use/SKILL.md)
