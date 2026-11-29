# Evidence, inventory, and visual review

## Analyze the prepared video

- Open `video.json` and process its slices in order. Use the supplied evidence frames and candidate cuts. Where a transient insert, new prop, costume change, entrance, exit, or cut is unclear, inspect individual frames near the relevant time with FFmpeg or use the host's video viewer. Prefer each shot's start, middle, and end when identifying objects or motion. A detector threshold change is evidence to inspect, especially on moving foregrounds or lighting changes.
- Track identities, clothing, locations, and props across all slices. Reuse the same asset `id` for recurring views of the same asset. Characters with meaningfully different looks have different asset IDs and a common `entityId`. Deduplicate camera angles of the same location. Give visually distinct day/night states their own location asset. Inventory recognizable characters, including identified supporting characters, and individually reusable props. Everyday fixed decor stays in the location. An ambiguous glimpse belongs in the shot observations until there is enough evidence to identify it.
- Record `variantId` for recurrence of the same outfit or scene state under a shared entity. Use `required: false` for optional assets and keep the assets necessary for recognizable action, identity, or scene continuity in the default set. For asset style, choose the supported `photographic`, `anime`, or `cartoon3d` value from visible evidence. With `--style auto` these observations retain the source style. Use the user's explicit override when supplied.
- Write both languages from the same observations. Describe visible action, camera movement, and relevant sound separately. Use concise image and timing descriptions, including whose motion is visible. Describe audio as observed and avoid inventing dialogue or mechanics. Preserve reference facts even when the style is animated or a character is nonhuman.
- Check the last frames of one slice and first frames of the next against each other. Set `continuesPrevious: true` only when they are visibly the same continuous shot. Keep local slice times in each analysis record. The builder offsets them to source time and builds a separate prompt timeline.
- Mark a confirmed platform end screen with `exclude: true` on its shot while retaining its original timing in the analysis. Inspect ambiguous overlays or outros in context before deciding whether they belong in the recreated narrative.

## Slice record

Write `analysis/<slice-id>.json` in UTF-8, using the slice ID from `video.json`. All timestamps in a slice record are integer milliseconds relative to that slice. Cover the slice from `0` to its duration with consecutive, nonempty shots. For each asset, cite extracted frames where it is visible. Convert a frame's `evidence.atMs` in `video.json` to slice time by subtracting `startMs`. Use `capture --run <run-dir> --at <original-ms>` to capture evidence between existing frames. This command adds evidence to the manifest and reports its original-video timestamp. Mark out-of-frame or occluded details that a generation may infer. For a source focal object, use `focus: [{assetId, kind, state: {zh,en}, evidenceMs: [...] }]`. Kinds include `detail`, `transformation`, `interaction`, and `subject`. Cite exact extracted frames from that shot. A closed envelope and an opened architecture pop-up may need separately named states and reference targets. Use `speakers` for verified character IDs and put fixed visual descriptors in `identity: {zh,en}`; costume variants keep one character identity. Record observed `cinematography` fields `environment`, `composition`, `lighting`, `performance`, `style`, and `constraints` in both languages. Prefer visual observations for framing and lighting, with lens and color-temperature figures only when supported. Below is an abbreviated one-shot example for a 4-second slice.

```json
{
  "assets": [
    {
      "id": "character-princess-winter",
      "entityId": "character-princess",
      "variantId": "winter",
      "type": "character",
      "style": "photographic",
      "name": { "zh": "公主·冬装", "en": "Princess, winter outfit" },
      "appearance": { "zh": "酒红色毛边斗篷，珍珠发饰。", "en": "Burgundy fur-trimmed cloak and pearl hair ornaments." },
      "evidenceMs": [80, 3200],
      "inferred": ["完整背面和鞋底 / full back view and soles"]
    }
  ],
  "shots": [
    {
      "startMs": 0,
      "endMs": 4000,
      "visual": { "zh": "雪地露台上的公主。", "en": "The princess on a snowy terrace." },
      "action": { "zh": "她抬起戴手套的手。", "en": "She raises her gloved hand." },
      "camera": { "zh": "中近景，稳定机位。", "en": "Medium close-up, fixed camera." },
      "audio": { "zh": "轻风声。", "en": "Soft wind." },
      "assets": ["character-princess-winter"]
    }
  ]
}
```

Allowed asset types are `character`, `location`, and `prop`. In a later slice set top-level `continuesPrevious` for a verified continuing shot, and refer to stable earlier IDs where appropriate. `audio` is optional. Give outfit variants of the same person a shared `entityId` and use the same `variantId` each time the same outfit returns. For exact frame selection, use `evidence: [{atMs, rank}]` with slice-relative times from the evidence manifest. Lower nonnegative integer ranks give clearer or more informative frames priority. Existing `evidenceMs` arrays remain valid. If the scene viewpoint, costume or prop structure still needs clarification, set `needsReview: true` to keep that asset in the inventory and pause generation for it.

For every video run, use `media.json` to find available source audio, subtitle, ASR, and OCR artifacts. Each extraction has its own availability and provenance. Preserve timing and speaker attribution from the source. Label uncertain speech or visuals as uncertain. A finished-video assembly keeps the source mix by default.

## Approve images for delivery

- **Character** — Verify the left frontal close-up matches the visible identity, and only the left panel shows a face. The center shows the frontal silhouette from the base of the neck to the soles, with the entire head and chin outside the frame. The right shows the back of the head, body, and shoes in the same costume, with the face fully turned away. Match style and distinguishing shapes, including hair, wings, or other nonhuman features. Adapt limb descriptions to the actual character.
- **Location** — Verify the selected 16:9 or 21:9 view is empty of people, retains the scene's recognizable layout and lighting state, and includes any outpainted region required for the requested framing. Fixed decor may remain.
- **Prop** — Verify the 1:1 view shows the entire isolated object, recognizable materials and structure, and no person, hand, unrelated object, or blocked portion masquerading as a finished view.
- All three — Open and inspect the generated image. A raw reference frame or a provider job with no downloadable result cannot pass review. If the result misses an acceptance criterion, record a specific reason. For a staged LibTV run, make any paid retry only after an explicit request and a new priced plan approval. Review the new result before packaging.
