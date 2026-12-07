# Pi Confluence on-prem API extension

Zero-dependency [Pi coding agent](https://pi.dev) extension and skill for **Atlassian Confluence Server / Data Center (7.9+)** REST API v1 (`/rest/api/...`), optimized for AI-assisted knowledge lookup and safe page editing.

See [DESIGN.md](./DESIGN.md) for the full architecture and specification.

## Features

- **Knowledge Lookup First**:
  - Enriched CQL & structured search (`confluence_search`) with breadcrumbs, recency, author, labels, and highlighted excerpts.
  - Default exclusion of personal spaces (`~user`) and configurable `excludedSpaces`.
  - Dynamic macro rendering (`body.export_view`) on read so `Include`, `Excerpt Include`, `Page Properties Report`, and `Children` macros show real content.
  - Bounded space/page tree browsing (`confluence_get_children` with `spaceKey` or `pageId` and `depth` 1–4).
  - Heading outline (ToC), `section` slicing, and ~50 KB / 2000-line truncation with temp-file spill for Pi's `read` tool.
  - Lookup by `pageId`, `(spaceKey, title)`, or pasted Confluence URLs (`/pages/viewpage.action`, `/display/SPACE/Title`, `/spaces/...`, `/x/<tinyLink>`).
- **Safe Writes (No Deletes)**:
  - Create pages, update pages (`expectedVersion` optimistic locking + macro-clobbering protection + targeted `find`/`replace` Storage XHTML edits), post footer comments, and add labels.
  - Interactive `ctx.ui.confirm` prompts, `allowedSpaces` allowlisting, `readOnly` mode, and headless write refusal by default.
- **On-Prem / Corporate Networking (Zero Dependencies)**:
  - Personal Access Token (`Authorization: Bearer ...`) auth.
  - Context-path-safe URLs (e.g. `https://wiki.corp.local/confluence`).
  - `HTTP_PROXY` / `HTTPS_PROXY` (via HTTP `CONNECT` tunneling) / `NO_PROXY`.
  - Custom CA support (`caCertPath` / `NODE_EXTRA_CA_CERTS`) and opt-in `insecureSkipVerify`.
  - `429` / `5xx` retries with `Retry-After`, timeout & `AbortSignal` support, and SSO HTML login redirect detection.

## Installation

Install directly from this local directory in Pi:

```bash
pi install /home/axeemb/dev/pi/confluence
```

Or run Pi with the extension directly:

```bash
pi -e /home/axeemb/dev/pi/confluence/extensions/confluence.ts
```

## Configuration

Configure via environment variables or JSON config files (`~/.pi/agent/confluence.json` and project `<cwd>/.pi/confluence.json`). Environment variables take highest precedence.

### Required

```bash
export CONFLUENCE_URL="https://wiki.corp.local/confluence"
export CONFLUENCE_PAT="your-personal-access-token"
```

### Example `.pi/confluence.json`

```json
{
  "url": "https://wiki.corp.local/confluence",
  "defaultSpace": "ENG",
  "allowedSpaces": ["ENG", "DOCS"],
  "excludedSpaces": ["ARCHIVE"],
  "excludePersonalSpaces": true,
  "confirmWrites": true,
  "readOnly": false,
  "timeoutMs": 30000,
  "caCertPath": "/etc/ssl/certs/corp-root-ca.pem"
}
```

Verify connectivity inside Pi using `/confluence` (or `/confluence whoami`, `/confluence config`).

## Tools Provided

| Tool | Purpose |
|---|---|
| `confluence_search` | Keyword, structured filter, or raw CQL search across pages, blogposts, comments, and attachments |
| `confluence_get_page` | Read page/blogpost by ID, space+title, or URL; supports `markdown` (`export_view`), `storage`, and `section` slicing |
| `confluence_list_spaces` | List accessible spaces with homepage IDs and descriptions |
| `confluence_get_children` | Browse child pages or full space/section trees (`depth` 1–4) |
| `confluence_create_page` | Create a page from Markdown or Storage XHTML |
| `confluence_update_page` | Update a page with `expectedVersion`, macro protection, and full-replace or targeted `edits` |
| `confluence_comments` | List footer & inline comments, or add a footer comment |
| `confluence_labels` | List or add labels on a page |
| `confluence_attachments` | List attachments or download an attachment locally (with size cap) |

## Testing

All tests use `node:test` / `node:assert/strict` with zero external dependencies (runnable via Pi's embedded Bun runtime or Node 22.6+):

```bash
BUN_BE_BUN=1 pi test test/*.test.ts
# or with Node 22.6+:
node --test test/*.test.ts
```

Opt-in read-only smoke test against a live Confluence Server instance:

```bash
CONFLUENCE_URL=... CONFLUENCE_PAT=... BUN_BE_BUN=1 pi test test/live.smoke.ts
```
