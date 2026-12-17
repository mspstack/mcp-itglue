# mcp-itglue

MCP server for the IT Glue API. TypeScript, ESM, Node ≥20. Transports: stdio (local) and streamable HTTP (shared deployments).

## Commands

- `npm run build` — tsc → `dist/` (tests are excluded from the build)
- `npm test` — vitest, test files live beside sources (`src/**/*.test.ts`)
- `npm run dev` / `npm run dev:http` — run from source via tsx

## Architecture

- `src/index.ts` — CLI entry; `src/config.ts` — env/flag parsing (`ConfigError` on bad input)
- `src/itglue/client.ts` — fetch-based JSON:API client. Wire format is kebab-case; deserialization converts **top-level attribute keys only** to snake_case so user-defined keys (flexible-asset traits) survive untouched
- `src/auth/tokens.ts` — role tokens (`MCP_TOKENS_VIEWER/EDITOR/ADMIN`, `label:token,…` lists, timing-safe compare)
- `src/auth/roles.ts` — `ToolRegistrar`: tools are tiered read/write/destructive (derived from MCP annotations, with an explicit `tier` override where RBAC intent differs — e.g. `itglue_delete_document_section` is annotated destructive but tiered write). Disallowed tools are never registered (invisible in tools/list) AND handlers re-check the role at call time
- `src/server.ts` — `createServer(config, {role, label, apiKey})`, one McpServer per session
- `src/http/app.ts` — Express app: `/mcp` (sessions bound to principal = role + label + SHA-256 of any client key; mismatch → 403), `/health`, `/webhook/itglue` (HMAC), `/index/refresh` (shared secret or admin token). BYOK policy via `CLIENT_ITGLUE_KEYS` (disabled | with-token | open)
- `src/vector/` — embeddings (OpenAI/AzureOpenAI), JSON-file index with cosine search, `indexer.ts` shared by the build tool, webhook, manual refresh, and post-write self-refresh (`queueDocumentRefresh`). Webhook and post-write refreshes go through `indexDocumentOrOrganization`: an event for an organization with no index entries starts a full background `reindexOrganization` (one per org; later events for it refresh after the build) instead of adding a lone entry that would make the org look indexed
- `src/tools/advanced.ts` — opt-in escape hatch (`ITGLUE_ADVANCED_TOOLSET=true` / `--advanced`, off by default): `itglue_get` (read-only GET on any path via the verb-locked `ITGlueClient.rawGet`; password paths and `show_password` params are hard-blocked so credentials never enter model context) and `itglue_find_endpoint` (lexical search over `src/reference/itglue-endpoints.ts`). The catalog is **hand-maintained** (IT Glue has no OpenAPI spec); the search functions are kept in sync with mcp-connectwise-psa's `src/tools/advanced.ts`

## Conventions

- Tool responses go through `src/tools/shared.ts` helpers (`text`/`failure`/`json`); errors are returned as `isError` text via `describeError`, never thrown to the SDK
- All log output uses `console.error` (stdout is reserved for the stdio transport)
- Never log token values or API keys — labels and key-hash prefixes only
- IT Glue documents API is partially undocumented: the documents relationship endpoint returns root-level docs only, and IT Glue **stopped honouring** `filter[document-folder-id][ne]=null` (seen 2026-12-17 — it silently returns the root docs again, which hid every foldered doc from listing and the vector index, bug #1631). `src/itglue/document-crawl.ts` lists the org's folders and queries each with an exact `filter[document-folder-id]=<id>`; listing and indexing both go through it. Flexible-asset trait updates replace the whole traits object
- Attachments (files) upload as **base64 inside ordinary `application/vnd.api+json` JSON** — no multipart — via `POST /:resource/:id/relationships/attachments` with a nested `attachment: { content, file_name }` attribute; delete is a bulk body on the collection endpoint, not id-in-path (`src/tools/attachments.ts`). Attachments land in the record's side panel and **never render inside a document**
- Pictures *inside* documents go through **`POST /document_images`** (`src/tools/document-images.ts`): attributes `target: { type: "document" | "gallery", id }` + `image: { content, "file-name" }` (nested keys are not case-converted by the client, so spell them as the API documents them — verified live 2026-09-14: `file-name` is accepted and preserved as the image name). The response's `inline_resource_url` (e.g. `/6255696/docs/17772862/images/27211966`) is the only `<img src>` IT Glue keeps in Text/Step section HTML — `data:` URIs and the presigned S3 URLs from `rendered_content` are stripped. Gallery/Step sections expose `document_gallery_id` (the gallery target) and a nested `document_images` array. Shared byte-source resolution (`content_base64` / `url` / `file_path` / `upload_id`) lives in `src/tools/binary-input.ts`, which also sniffs magic bytes + end-of-image markers (`assertRenderableImage`) so truncated/synthesized base64 fails with a real message instead of IT Glue's `NotIdentifiedByImageMagickError`
- **Staged uploads** (`src/uploads/`): tool args flow through the model, so real files reach the server via `itglue_request_upload` → client `PUT`s the bytes → `upload_id` source. `UploadStore` has two backends chosen by `UPLOAD_STAGING`: `memory` (PUT to this server's `/upload/:id`, same auth as `/mcp`, needs `PUBLIC_BASE_URL`) and `azure-blob` (client PUTs to a 15-min SAS; server downloads with its own creds; SDKs are lazy-imported). Tickets are bound to the principal `role|label|keyHash` (`principalFor` in `src/http/app.ts`), consumed once, expire after 15 min. Default: `memory` on http, `off` on stdio
