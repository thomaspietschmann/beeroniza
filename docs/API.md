# Beeroniza REST API

Generate images from templates programmatically. The API is designed to be
consumed by scripts **and by LLM agents** — there is a machine-readable
OpenAPI 3.1 spec and a classic API reference:

- **OpenAPI spec:** `GET /api/v1/openapi.json`
- **API reference:** `/api-docs`

Base URL: your instance, e.g. `https://banners.example.com`.

## Authentication

Create an API key in the dashboard (**API Keys** → *Create key*). Send it as a
Bearer token on every request:

```
Authorization: Bearer bnz_xxxxxxxxxxxxxxxxxxxxxxxx
```

Keys can be given an expiration date and rotated/revoked from the dashboard.
They are read-only for templates by default; tick *Allow creating and changing
templates* when creating a key for an agent that designs templates.

## The flow (for agents)

1. **Discover templates and their placeholders** — `GET /api/v1/templates`.
   Each template lists `placeholders`: named, typed slots (`text`, `image`,
   `color`) you can fill. All templates of an instance are shared across all
   users and API keys — there is no per-user visibility.
2. **Provide image bytes** (only if a placeholder is of type `image`):
   - pass a public `image_url`, **or**
   - pass an inline `data:image/...;base64,...` URL directly in the
     modification, **or**
   - `POST /api/v1/uploads` and use the returned `url`.
3. **Submit a generation** — `POST /api/v1/images`. Returns `202` with a
   generation `id` and `status: "queued"`.
4. **Get the result** — poll `GET /api/v1/images/{id}` until `status` is
   `completed` (then `image_url` is set) or `failed`. Or pass `webhook_url` in
   step 3 to be notified.

## Endpoints

### List templates
```bash
curl -H "Authorization: Bearer $BNZ_KEY" \
  https://banners.example.com/api/v1/templates
```
```json
{
  "templates": [
    {
      "id": "ckxyz123",
      "name": "OpenGraph author card",
      "width": 1200,
      "height": 630,
      "placeholders": [
        { "key": "title", "type": "text", "label": "Headline" },
        { "key": "author_name", "type": "text", "label": "Author name" },
        { "key": "avatar", "type": "image", "label": "Author avatar" },
        { "key": "background", "type": "color", "label": "Background color" }
      ]
    }
  ]
}
```

### Generate an image
```bash
curl -X POST https://banners.example.com/api/v1/images \
  -H "Authorization: Bearer $BNZ_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "template_id": "ckxyz123",
    "modifications": [
      { "name": "title", "text": "Hello from an AI agent" },
      { "name": "author_name", "text": "Ada Lovelace" },
      { "name": "avatar", "image_url": "https://example.com/ada.png" },
      { "name": "background", "color": "#0b0b1a" }
    ],
    "format": "png",
    "webhook_url": "https://my.app/hooks/beeroniza"
  }'
```
`format` is one of `png` (default), `jpg`, or `webp`.
Response `202`:
```json
{ "id": "gen_abc", "status": "queued", "image_url": null, "...": "..." }
```

A **modification** targets one placeholder by `name` (the placeholder `key`) and
sets the field matching its type:
- `text` → `"text": "…"`
- `image` → `"image_url": "https://…"` or `"image_url": "data:image/png;base64,…"`
- `color` → `"color": "#RRGGBB"`

### Poll the result
```bash
curl -H "Authorization: Bearer $BNZ_KEY" \
  https://banners.example.com/api/v1/images/gen_abc
```
```json
{
  "id": "gen_abc",
  "status": "completed",
  "image_url": "https://banners.example.com/api/files/file_789",
  "width": 1200, "height": 630, "format": "png",
  "created_at": "…", "completed_at": "…"
}
```

### Upload an image
Multipart:
```bash
curl -X POST https://banners.example.com/api/v1/uploads \
  -H "Authorization: Bearer $BNZ_KEY" \
  -F "file=@avatar.png"
```
or JSON with base64:
```bash
curl -X POST https://banners.example.com/api/v1/uploads \
  -H "Authorization: Bearer $BNZ_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "file_base64": "iVBORw0KGgo…", "mime_type": "image/png" }'
```
Response `201`: `{ "id": "file_123", "url": "https://…/api/files/file_123" }`.
Use that `url` as an `image_url` in a modification.

## Designing templates

| Endpoint | Purpose |
|---|---|
| `GET /api/v1/templates/{id}` | A template including its layers (`objects`) |
| `POST /api/v1/previews` | Render a saved template or an unsaved draft, returns the image |
| `POST /api/v1/templates` | Create a template (write access) |
| `PATCH /api/v1/templates/{id}` | Change a template (write access) |
| `GET /api/v1/fonts` | Font families usable in layers |

The usual loop is: preview a draft, look at it, adjust, then create it.

```bash
curl -X POST https://banners.example.com/api/v1/previews \
  -H "Authorization: Bearer $BNZ_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "width": 1200, "height": 630, "background_color": "#0e2a33",
    "objects": [
      { "type": "Circle", "left": 80, "top": 80, "radius": 60, "fill": "#d9d9df",
        "bnzName": "avatar", "bnzPlaceholder": { "kind": "image", "label": "Avatar" } },
      { "type": "Textbox", "left": 80, "top": 240, "width": 1040, "text": "Your quote",
        "fontFamily": "Inter", "fontSize": 72, "fontWeight": "700", "fill": "#ffffff",
        "bnzName": "quote", "bnzMaxHeight": 300,
        "bnzPlaceholder": { "kind": "text", "label": "Quote" } }
    ]
  }' -o preview.png
```

Send the same body plus a `name` to `POST /api/v1/templates` to save it. The
layer format is described in the OpenAPI spec under *Create a template*.

- A preview stores nothing. Pass `template_id` to preview a saved template, with
  any other field to try a change on it, and `modifications` for sample values.
- `max_width` (default 1000) scales the preview down. `format` is `png`, `jpg` or `webp`.
- The `X-Beeroniza-Warnings` header is a JSON array of problems such as unknown
  fonts or images that could not be loaded.
- In a `PATCH`, `objects` replaces **all** layers. Pass `expected_updated_at` to
  get a `409` instead of overwriting someone else's change. Templates open in the
  editor of another user are locked and also return `409`.

### MCP

Agents that speak the Model Context Protocol can use the same functions as tools
(Streamable HTTP, same API key), and get previews as images:

```bash
claude mcp add --transport http beeroniza https://banners.example.com/api/mcp \
  --header "Authorization: Bearer $BNZ_KEY"
```

Tools: `list_templates`, `get_template`, `list_fonts`, `preview_template`, and with
write access `create_template` and `update_template`. Use the REST API for
automated image generation.

## Notes

- Generation is **asynchronous**; a render takes a few seconds. Always poll or
  use a webhook. Only previews are synchronous.
- The webhook receives `POST { "id", "status", "url" }` when the job finishes.
- Result images are served from `/api/files/{id}` and carry no font-license
  restrictions (see `THIRD_PARTY_LICENSES.md`).
