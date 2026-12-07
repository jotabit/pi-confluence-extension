---
name: confluence
description: Search, browse, read, and safely update documentation on Atlassian Confluence Server / Data Center using the confluence_* tools.
---

# Confluence Server Knowledge Lookup & Safe Editing Playbook

Confluence Server uses keyword-based (Lucene/CQL) search rather than semantic embeddings. Follow this workflow to find accurate, up-to-date answers quickly and edit pages without breaking macros.

## 1. Multi-Strategy Knowledge Lookup

When answering a user question from Confluence:

1. **Start with targeted, parallel keyword searches**:
   - Search with `titleOnly: true` first for exact topic names, then run a broader full-text `query` with **synonyms, acronyms, and shorter root terms** (e.g., `"deploy"` AND `"release"`, `"k8s"` AND `"kubernetes"`).
   - Use `sortBy: "lastmodified"` when the user needs current procedures, runbooks, or configs.
   - Use `updatedAfter` (e.g. `"-90d"` or `"2025-01-01"`) if stale docs are cluttering results.

2. **Use breadcrumbs and recency to skip noise**:
   - Every `confluence_search` hit shows its **Breadcrumb**, **Updated** date, and **Labels**.
   - Skip pages under `Archive`, `Deprecated`, `Old`, or outdated year folders unless specifically requested.
   - Personal spaces (`~username`) are excluded by default; pass `includePersonalSpaces: true` only if team spaces don't have the answer.

3. **Fall back to space & tree browsing when search misses**:
   - Call `confluence_list_spaces` to discover relevant space keys.
   - Call `confluence_get_children` with `spaceKey` and `depth: 2` or `depth: 3` to scan the page hierarchy in a single call, then drill into promising branches.

4. **Handle large pages and dynamic macros efficiently**:
   - `confluence_get_page` defaults to `format: "markdown"` rendered from `export_view`, which expands dynamic macros (`include`, `excerpt-include`, `detailssummary`, `children`).
   - If a page is truncated, inspect the **Heading Outline** in the footer and either re-call `confluence_get_page` with `section: "<Heading Name>"` or use Pi's `read` tool on the spilled temp file path.
   - Check the **Child Pages** count in the header; answers often live in a subpage.

5. **Don't miss comments and attachments**:
   - If the page body lacks the answer (e.g., error details, workarounds, diagrams, PDFs, or spreadsheets), run:
     - `confluence_search` with `types: ["comment", "attachment"]`, or
     - `confluence_comments` (`action: "list"`) to read both footer and inline discussions, and
     - `confluence_attachments` (`action: "list"` / `"download"`) to inspect relevant files locally.

6. **Always cite your sources**:
   - Include the **Page Title**, **Space**, **Last Updated date**, and **clickable Confluence URL** for every fact you report.

## 2. CQL Quick Reference (for `confluence_search` `cql` parameter)

- Exact phrase in text: `text ~ "\"connection refused\""`
- Title prefix/word: `title ~ "Runbook"`
- Specific space + label: `space = "ENG" AND label = "runbook"`
- Under a subtree: `ancestor = 123456`
- Modified recently: `lastModified >= "2026-01-01"`
- Sort newest first: `order by lastmodified desc`

## 3. Safe Editing Workflow

1. **Always read before writing**: call `confluence_get_page` first to get the current `version` (`expectedVersion`) and check the **Editing Notice**.
2. **Preserve macros & layouts**:
   - If the page has macros, page layouts, or `<ri:...>` links, re-read with `format: "storage"` and pass targeted `edits: [{ find, replace }]` (or full `format: "storage"` XHTML) to `confluence_update_page`.
   - Avoid `format: "markdown"` full-body overwrites on macro-rich pages unless intentionally replacing them (`force: true`).
3. **Provide clear audit metadata**: always pass a concise `versionMessage` describing what changed.
4. **No deletes**: deleting pages, comments, labels, or attachments is intentionally unsupported.
