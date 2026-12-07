# Design Plan: Pi Agent Extension for Atlassian Confluence Server API

## 1. Overview & Goals

This package (`pi-confluence-server`) provides an installable [Pi coding agent](https://pi.dev) extension and bundled skill for interacting with **Atlassian Confluence Server / Data Center (7.9+)** via REST API v1 (`/rest/api/...`).

**Primary Focus — Knowledge Lookup:**
Confluence Server's built-in Lucene search is keyword-based and often returns noisy, stale, or macro-obscured results. This extension is optimized for AI-assisted knowledge discovery:
- Enriched search results with breadcrumbs, recency, author, labels, and highlighted excerpts.
- Structured CQL filters (`titleOnly`, `spaceKeys`, `ancestorId`, `labels`, `updatedAfter`, `types` including `comment` and `attachment`, `sortBy`) alongside raw `cql`.
- Default exclusion of personal spaces (`~username`) and configurable `excludedSpaces`.
- Rendering `body.export_view` on read by default so dynamic macros (`include`, `excerpt-include`, `detailssummary`, `children`, `jira`) appear with their actual content rather than empty macro placeholders.
- Bounded page-tree browsing (`confluence_get_children` supporting both `pageId` and `spaceKey` with `depth` 1–4) for hierarchy exploration when keyword search misses.
- Heading outline (ToC) and `section` slicing for large pages, paired with Pi's ~50 KB / 2000-line truncation convention and temp-file spill.
- A bundled `skills/confluence/SKILL.md` playbook teaching multi-strategy lookup and citation hygiene.

**Secondary Focus — Safe Writes (No Destructive Deletes):**
- Create pages, update pages, add footer comments, and add labels.
- No delete operations are exposed for pages, comments, labels, or attachments.
- Strong guardrails: `expectedVersion` optimistic locking, macro-overwrite protection, `allowedSpaces`, `readOnly`, interactive `ctx.ui.confirm` prompts with diff/preview, and headless write refusal by default.

**Architectural Invariants:**
- **Zero external runtime dependencies**: `src/` uses only Node.js built-in modules (`node:http`, `node:https`, `node:net`, `node:tls`, `node:fs`, `node:path`, `node:os`, `node:crypto`). Only `extensions/confluence.ts` imports Pi host-provided peer packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `typebox`).
- **Erasable TypeScript**: Explicit `.ts` import extensions, `import type` for type-only imports, no TypeScript `enum`/`namespace`/parameter-properties, so both Pi's `jiti` loader and Bun/Node TypeScript runners execute directly without a build step.

---

## 2. Package Structure

```text
/home/axeemb/dev/pi/confluence/
├── DESIGN.md
├── README.md
├── package.json              # "pi" manifest declaring extension + skill; zero runtime deps
├── tsconfig.json
├── extensions/
│   └── confluence.ts         # Pi ExtensionAPI adapter: registers 9 tools + /confluence command
├── skills/
│   └── confluence/
│       └── SKILL.md          # Multi-strategy lookup & safe-editing playbook
├── src/
│   ├── types.ts              # Config, API, ToolContext, and typed error classes
│   ├── config.ts             # Layered config loader & PAT redaction
│   ├── url.ts                # Context-path-safe URLs, URL parser, tiny-link decoder
│   ├── http.ts               # HTTP/HTTPS/CONNECT-proxy/TLS client, retries, SSO detection, download
│   ├── cql.ts                # Structured CQL builder & escaping
│   ├── converter.ts          # Zero-dep Storage/export_view HTML <-> Markdown, macro & section helpers
│   ├── truncation.ts         # 50 KB / 2000-line head truncation + temp-file spill
│   ├── guardrails.ts         # Write policy, confirmation prompts, macro protection, targeted edits
│   ├── client.ts             # Confluence Server REST API v1 client
│   └── handlers.ts           # Pure tool handlers + /confluence command handler
└── test/
    ├── config.test.ts
    ├── url.test.ts
    ├── cql.test.ts
    ├── converter.test.ts
    ├── truncation.test.ts
    ├── guardrails.test.ts
    ├── http.test.ts
    ├── client-and-handlers.test.ts
    └── live.smoke.ts         # Opt-in live check gated by CONFLUENCE_LIVE_TEST=1
```

---

## 3. Configuration & Authentication

### Authentication
- **PAT (Bearer token) only**, targeting Confluence Server / Data Center 7.9+:
  - Header: `Authorization: Bearer <CONFLUENCE_PAT>`
- Secrets are never logged or printed in full; `/confluence config` masks PATs as `***<last4>`.

### Layered Precedence
1. Built-in defaults
2. Global config: `~/.pi/agent/confluence.json`
3. Project config: `<cwd>/.pi/confluence.json`
4. Environment variables (highest precedence)

### Configuration Schema
| Option | Env Var | Default | Purpose |
|---|---|---|---|
| `url` | `CONFLUENCE_URL` | `""` | Base URL including any context path (e.g. `https://wiki.corp/confluence`) |
| `pat` | `CONFLUENCE_PAT` | `""` | Personal Access Token |
| `defaultSpace` | `CONFLUENCE_DEFAULT_SPACE` | `undefined` | Default space key used when creating pages or optionally scoping |
| `allowedSpaces` | `CONFLUENCE_ALLOWED_SPACES` | `[]` | Optional allowlist of space keys for write operations |
| `excludedSpaces` | `CONFLUENCE_EXCLUDED_SPACES` | `[]` | Space keys excluded from default searches |
| `excludePersonalSpaces` | `CONFLUENCE_EXCLUDE_PERSONAL_SPACES` | `true` | Exclude `~username` personal spaces via `space.type = "global"` in default search |
| `readOnly` | `CONFLUENCE_READ_ONLY` | `false` | Block all write operations globally |
| `confirmWrites` | `CONFLUENCE_CONFIRM_WRITES` | `true` | Prompt via `ctx.ui.confirm` before every write |
| `allowHeadlessWrites` | `CONFLUENCE_ALLOW_HEADLESS_WRITES` | `false` | Allow writes when `!ctx.hasUI` |
| `timeoutMs` | `CONFLUENCE_TIMEOUT_MS` | `30000` | HTTP request timeout in milliseconds |
| `maxRetries` | `CONFLUENCE_MAX_RETRIES` | `3` | Retry attempts on `429` and `502`/`503`/`504` |
| `caCertPath` | `CONFLUENCE_CA_CERT_PATH` | `undefined` | Custom CA PEM bundle path (also honors `NODE_EXTRA_CA_CERTS`) |
| `insecureSkipVerify` | `CONFLUENCE_INSECURE_SKIP_VERIFY` | `false` | Opt-in TLS verification bypass for self-signed dev servers |
| `maxDownloadBytes` | `CONFLUENCE_MAX_DOWNLOAD_BYTES` | `26214400` | Attachment download cap (25 MiB) |

---

## 4. Corporate / On-Prem Networking (`src/http.ts` & `src/url.ts`)

- **Context-path preservation**: Joining `/rest/api/...` onto `https://wiki.corp/confluence` produces `https://wiki.corp/confluence/rest/api/...` without stripping `/confluence`. Web UI links (`_links.webui`) are similarly joined without duplicating the context path.
- **Explicit Proxy Support**:
  - Honors `HTTPS_PROXY` / `https_proxy`, `HTTP_PROXY` / `http_proxy`, and `NO_PROXY` / `no_proxy` (wildcard `*`, exact host, `.domain` / `domain` suffix, optional port).
  - For HTTPS targets behind an HTTP proxy, opens a TCP socket to the proxy, performs `HTTP CONNECT host:port` (with `Proxy-Authorization: Basic ...` if proxy credentials are present), upgrades the socket via `tls.connect`, and sends the HTTPS request over the tunnel.
- **TLS Trust**:
  - Combines Node's built-in root CAs (`tls.rootCertificates`) with PEM certificates loaded from `caCertPath` and/or `NODE_EXTRA_CA_CERTS`.
  - Supports `insecureSkipVerify: true` as an explicit opt-in.
- **Retries, Timeouts & Cancellation**:
  - Propagates `AbortSignal` from Pi tool execution and applies `timeoutMs`.
  - Retries `429` and `502`/`503`/`504` (plus transient network resets on idempotent `GET`/`HEAD` requests), respecting `Retry-After` headers (seconds or HTTP-date) with capped exponential backoff.
- **SSO / HTML Login Redirect Detection**:
  - If a response returns `content-type: text/html` (e.g., corporate SSO gateway intercepting API calls with a `200` or `302` login page), throws `ConfluenceAuthError` with an actionable message rather than failing with an opaque JSON parse error.

---

## 5. LLM Tool Surface (9 Focused Tools)

### Read & Discovery Tools
1. **`confluence_search`**
   - Parameters: `query?`, `cql?`, `titleOnly?`, `spaceKeys?`, `ancestorId?`, `labels?`, `updatedAfter?` (`YYYY-MM-DD`, ISO date, or relative `-30d` / `-12w`), `types?` (`page | blogpost | comment | attachment`, default `["page", "blogpost"]`), `sortBy?` (`relevance | lastmodified`), `includePersonalSpaces?`, `start?`, `limit?`.
   - Calls `/rest/api/search?cql=...&excerpt=highlight&expand=content.space,content.version,content.ancestors,content.metadata.labels`.
   - Formats each hit with title, ID, content type, space key, breadcrumb path (`Ancestors`), last-modified timestamp & author, labels, clickable URL, and highlighted excerpt.

2. **`confluence_get_page`**
   - Parameters: `pageId?`, `spaceKey?`, `title?`, `url?`, `format?` (`"markdown" | "storage"`, default `"markdown"`), `section?` (heading filter), `includeLabels?` (default `true`).
   - Resolves IDs, `(spaceKey, title)`, or pasted Confluence URLs (`/pages/viewpage.action?pageId=...`, `/spaces/SPACE/pages/12345`, `/display/SPACE/Title`, `/x/<tinyLink>` with little-endian base64url decode + HTTP redirect fallback).
   - Supports both `page` and `blogpost`.
   - On `format: "markdown"`, requests `body.export_view` (plus `body.storage` for macro inspection) so dynamic macros (`include`, `excerpt-include`, `detailssummary`, `children`, `jira`) render their actual content, automatically falling back to `body.storage` if `export_view` is empty or unsupported.
   - Returns metadata header: title, ID, type, version number, space, ancestor breadcrumbs, child page count, labels, last modified date & author, detected macros/layouts warning, and clickable URL.
   - Supports `section` filtering to return a specific heading subtree directly, and when output exceeds ~50 KB / 2000 lines, truncates cleanly, includes a heading outline (ToC), and spills the full body to a temp file for Pi's `read` tool.

3. **`confluence_list_spaces`**
   - Parameters: `type?` (`"global" | "personal" | "all"`), `start?`, `limit?`.
   - Returns space key, name, type, homepage ID, and plain-text description.

4. **`confluence_get_children`**
   - Parameters: `pageId?`, `spaceKey?`, `depth?` (1–4, default 1), `maxNodes?` (default 100, max 250), `start?`, `limit?`.
   - Accepts either `pageId` or `spaceKey` (starting at the space's homepage).
   - For `depth = 1`, returns paginated direct children + ancestor breadcrumbs. For `depth > 1`, performs bounded breadth-first traversal up to `maxNodes` and renders an indented tree with page IDs and URLs.

### Write & Engagement Tools (No Deletes)
5. **`confluence_create_page`**
   - Parameters: `spaceKey?` (defaults to `config.defaultSpace`), `title`, `body`, `format?` (`"markdown" | "storage"`, default `"markdown"`), `parentId?`.
   - Enforces write guardrails and returns the created page ID, version `1`, and clickable URL.

6. **`confluence_update_page`**
   - Parameters: `pageId`, `expectedVersion`, `title?`, `body?`, `format?` (`"markdown" | "storage"`, default `"markdown"`), `edits?` (`Array<{ find, replace, replaceAll? }>`), `versionMessage?`, `minorEdit?`, `force?`.
   - Fetches current page first:
     - Rejects stale writes (`currentVersion !== expectedVersion`) with `ConfluenceConflictError` (also handles HTTP `409`).
     - Supports either full-body replacement (`body`) or targeted `edits` (`find`/`replace`) directly on raw Storage XHTML.
     - Protects macro-rich / layout pages (`<ac:structured-macro>`, `<ac:layout>`, `<ri:...>`) from accidental Markdown overwrite unless `format: "storage"`, `edits` mode, or `force: true` is specified.
   - Prompts via `ctx.ui.confirm` with space, title, version bump, and compact diff preview.

7. **`confluence_comments`**
   - Parameters: `action` (`"list" | "add"`), `pageId`, `body?`, `format?` (`"markdown" | "storage"`), `start?`, `limit?`.
   - `list`: returns both footer and inline comments (location, selection context if inline, author, timestamp, body).
   - `add`: creates a new footer comment (with write guardrails).

8. **`confluence_labels`**
   - Parameters: `action` (`"list" | "add"`), `pageId`, `labels?`, `start?`, `limit?`.
   - Lists or adds labels (validated non-empty strings); no label deletion.

9. **`confluence_attachments`**
   - Parameters: `action` (`"list" | "download"`), `pageId`, `attachmentId?`, `filename?`, `destinationPath?`, `start?`, `limit?`.
   - `list`: lists attachment ID, filename, media type, file size, version, and download URL.
   - `download`: streams attachment safely to `destinationPath` enforcing `maxDownloadBytes` and cleaning up partial files on failure/abort (no upload).

---

## 6. Slash Command & Bundled Skill

- **`/confluence [status|whoami|config|help]`**: Displays active URL, masked PAT, config sources, guardrails, and optionally tests `/rest/api/user/current` connectivity.
- **`skills/confluence/SKILL.md`**: Instructs the agent to treat Confluence Server as a keyword-indexed wiki (multi-query synonyms/acronyms, `titleOnly` first, recency sorting, `spaceKey` tree fallback, comment/attachment checks, section slicing, and source citations) and to follow read-before-edit discipline on macro-rich pages.

---

## 7. Testing Strategy

- Zero external test dependencies using `node:test` and `node:assert/strict` (runnable via `BUN_BE_BUN=1 pi test test/*.test.ts` or `node --test test/*.test.ts`):
  - Unit tests for config layering, URL/tiny-link parsing, CQL construction, HTML/Storage↔Markdown conversion, truncation spill, and write guardrails.
  - Local `node:http`, `node:https`, and `HTTP CONNECT` proxy mock servers verifying TLS custom CA, `insecureSkipVerify`, proxy routing/`NO_PROXY`, `429`/`5xx` retries, SSO HTML detection, download size caps, and full end-to-end mock Confluence Server REST API interactions for all 9 tools and `/confluence`.
  - Opt-in live smoke test (`test/live.smoke.ts`) gated by `CONFLUENCE_LIVE_TEST=1` for read-only verification against a real Confluence Server instance.
