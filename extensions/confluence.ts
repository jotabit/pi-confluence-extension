import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadConfig } from "../src/config.ts";
import {
  handleAttachments,
  handleComments,
  handleCreatePage,
  handleGetChildren,
  handleGetPage,
  handleLabels,
  handleListSpaces,
  handleSearch,
  handleSlashCommand,
  handleUpdatePage,
} from "../src/handlers.ts";
import type { ToolContext, ToolOutput } from "../src/types.ts";

function buildToolContext(
  ctx: ExtensionContext,
  signal?: AbortSignal,
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }> }) => void,
): ToolContext {
  return {
    cwd: ctx.cwd,
    hasUI: ctx.hasUI,
    signal,
    confirm: ctx.hasUI ? (title, message) => ctx.ui.confirm(title, message) : undefined,
    notify: ctx.hasUI ? (message, level) => ctx.ui.notify(message, level) : undefined,
    onUpdate: onUpdate
      ? (text) => onUpdate({ content: [{ type: "text", text }] })
      : undefined,
  };
}

async function runTool(
  fn: () => Promise<ToolOutput>,
): Promise<{
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}> {
  try {
    const out = await fn();
    return {
      content: [{ type: "text", text: out.text }],
      details: out.details,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "ERROR";
    return {
      content: [{ type: "text", text: `Error (${code}): ${message}` }],
      details: { error: message, code },
      isError: true,
    };
  }
}

export default function confluenceExtension(pi: ExtensionAPI) {
  // 1. confluence_search
  pi.registerTool({
    name: "confluence_search",
    label: "Confluence Search",
    description:
      "Search Confluence Server using keywords, structured filters, or CQL. Returns enriched results with breadcrumbs, recency, author, labels, excerpts, and URLs.",
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({ description: "Search keywords (used unless raw cql is provided)" }),
      ),
      cql: Type.Optional(
        Type.String({ description: "Raw CQL query (overrides structured query/filter fields)" }),
      ),
      titleOnly: Type.Optional(
        Type.Boolean({ description: "Match query against page titles only (great for precision)" }),
      ),
      spaceKeys: Type.Optional(
        Type.Array(Type.String(), { description: "Limit search to specific space keys" }),
      ),
      ancestorId: Type.Optional(
        Type.String({ description: "Limit search to descendants of this numeric page ID" }),
      ),
      labels: Type.Optional(
        Type.Array(Type.String(), { description: "Filter by one or more Confluence labels" }),
      ),
      updatedAfter: Type.Optional(
        Type.String({
          description: "Filter pages modified on/after date (YYYY-MM-DD or relative like -30d, -12w)",
        }),
      ),
      types: Type.Optional(
        Type.Array(StringEnum(["page", "blogpost", "comment", "attachment"] as const), {
          description: "Content types to include (default: ['page', 'blogpost'])",
        }),
      ),
      sortBy: Type.Optional(
        StringEnum(["relevance", "lastmodified"] as const, {
          description: "Sort order (default: relevance)",
        }),
      ),
      includePersonalSpaces: Type.Optional(
        Type.Boolean({ description: "Include personal (~user) spaces in search (overrides config)" }),
      ),
      start: Type.Optional(Type.Number({ description: "Pagination offset (default 0)" })),
      limit: Type.Optional(Type.Number({ description: "Max results 1-50 (default 20)" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx, signal, onUpdate);
      return runTool(() => handleSearch(params, config, tctx));
    },
  });

  // 2. confluence_get_page
  pi.registerTool({
    name: "confluence_get_page",
    label: "Confluence Get Page",
    description:
      "Read a Confluence page or blogpost by pageId, (spaceKey + title), or pasted URL (including tiny /x/ links). Defaults to clean Markdown rendered from export_view so dynamic macros are visible; use format='storage' for lossless edits.",
    parameters: Type.Object({
      pageId: Type.Optional(Type.String({ description: "Numeric Confluence page or blogpost ID" })),
      spaceKey: Type.Optional(Type.String({ description: "Space key (must be paired with title)" })),
      title: Type.Optional(Type.String({ description: "Exact page/blogpost title (paired with spaceKey)" })),
      url: Type.Optional(
        Type.String({
          description: "Pasted Confluence URL (/pages/viewpage.action, /display/SPACE/Title, /spaces/..., or /x/tinyLink)",
        }),
      ),
      format: Type.Optional(
        StringEnum(["markdown", "storage"] as const, {
          description: "Output format: 'markdown' (default, renders macros) or 'storage' (raw XHTML)",
        }),
      ),
      section: Type.Optional(
        Type.String({
          description: "Optional heading text to return only that section (when format='markdown')",
        }),
      ),
      includeLabels: Type.Optional(
        Type.Boolean({ description: "Include page labels in metadata (default true)" }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx, signal, onUpdate);
      return runTool(() => handleGetPage(params, config, tctx));
    },
  });

  // 3. confluence_list_spaces
  pi.registerTool({
    name: "confluence_list_spaces",
    label: "Confluence List Spaces",
    description: "List accessible Confluence spaces with their keys, homepage IDs, and descriptions.",
    parameters: Type.Object({
      type: Type.Optional(
        StringEnum(["global", "personal", "all"] as const, {
          description: "Filter spaces by type (default: all)",
        }),
      ),
      start: Type.Optional(Type.Number({ description: "Pagination offset (default 0)" })),
      limit: Type.Optional(Type.Number({ description: "Max spaces 1-100 (default 25)" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx, signal, onUpdate);
      return runTool(() => handleListSpaces(params, config, tctx));
    },
  });

  // 4. confluence_get_children
  pi.registerTool({
    name: "confluence_get_children",
    label: "Confluence Page Tree",
    description:
      "Browse a bounded hierarchy of child pages under a pageId or spaceKey (from the space homepage). Supports depth 1-4.",
    parameters: Type.Object({
      pageId: Type.Optional(Type.String({ description: "Parent numeric page ID" })),
      spaceKey: Type.Optional(
        Type.String({ description: "Space key to browse starting from its homepage (used if pageId omitted)" }),
      ),
      depth: Type.Optional(
        Type.Number({ description: "Tree traversal depth 1-4 (default 1)" }),
      ),
      maxNodes: Type.Optional(
        Type.Number({ description: "Maximum tree nodes to return 1-250 (default 100)" }),
      ),
      start: Type.Optional(Type.Number({ description: "Pagination offset for depth=1 (default 0)" })),
      limit: Type.Optional(Type.Number({ description: "Page size for depth=1 (default 50)" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx, signal, onUpdate);
      return runTool(() => handleGetChildren(params, config, tctx));
    },
  });

  // 5. confluence_create_page
  pi.registerTool({
    name: "confluence_create_page",
    label: "Confluence Create Page",
    description:
      "Create a new Confluence page (subject to confirmation & space guardrails). Accepts Markdown or Storage XHTML.",
    parameters: Type.Object({
      spaceKey: Type.Optional(
        Type.String({ description: "Target space key (defaults to configured defaultSpace)" }),
      ),
      title: Type.String({ description: "Title for the new page" }),
      body: Type.String({ description: "Page body content in Markdown or Storage XHTML" }),
      format: Type.Optional(
        StringEnum(["markdown", "storage"] as const, {
          description: "Input body format (default: markdown)",
        }),
      ),
      parentId: Type.Optional(Type.String({ description: "Optional parent page ID" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx, signal, onUpdate);
      return runTool(() => handleCreatePage(params, config, tctx));
    },
  });

  // 6. confluence_update_page
  pi.registerTool({
    name: "confluence_update_page",
    label: "Confluence Update Page",
    description:
      "Update an existing Confluence page with optimistic locking (expectedVersion). Supports full body replacement or targeted Storage XHTML find/replace edits; guards against accidentally overwriting macros with Markdown.",
    parameters: Type.Object({
      pageId: Type.String({ description: "Numeric page ID to update" }),
      expectedVersion: Type.Number({
        description: "Current version number of the page (must match server version)",
      }),
      title: Type.Optional(Type.String({ description: "Optional new page title" })),
      body: Type.Optional(Type.String({ description: "Full replacement body (omit if using edits)" })),
      format: Type.Optional(
        StringEnum(["markdown", "storage"] as const, {
          description: "Format of replacement body (default: markdown)",
        }),
      ),
      edits: Type.Optional(
        Type.Array(
          Type.Object({
            find: Type.String({ description: "Exact substring in Storage XHTML to replace" }),
            replace: Type.String({ description: "Replacement Storage XHTML" }),
            replaceAll: Type.Optional(Type.Boolean({ description: "Replace all occurrences" })),
          }),
          { description: "Targeted find/replace edits applied directly to existing Storage XHTML" },
        ),
      ),
      versionMessage: Type.Optional(Type.String({ description: "Short summary for page version history" })),
      minorEdit: Type.Optional(Type.Boolean({ description: "Mark update as a minor edit (default false)" })),
      force: Type.Optional(
        Type.Boolean({
          description: "Allow Markdown full-body overwrite even if the page contains Confluence macros/layouts",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx, signal, onUpdate);
      return runTool(() => handleUpdatePage(params, config, tctx));
    },
  });

  // 7. confluence_comments
  pi.registerTool({
    name: "confluence_comments",
    label: "Confluence Comments",
    description:
      "List footer and inline comments on a page, or add a new footer comment (subject to write confirmation).",
    parameters: Type.Object({
      action: StringEnum(["list", "add"] as const, {
        description: "'list' to read footer/inline comments, or 'add' to post a footer comment",
      }),
      pageId: Type.String({ description: "Numeric page ID" }),
      body: Type.Optional(Type.String({ description: "Comment content (required when action='add')" })),
      format: Type.Optional(
        StringEnum(["markdown", "storage"] as const, {
          description: "Format of comment body when adding (default: markdown)",
        }),
      ),
      start: Type.Optional(Type.Number({ description: "Pagination offset for list (default 0)" })),
      limit: Type.Optional(Type.Number({ description: "Max comments 1-100 (default 25)" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx, signal, onUpdate);
      return runTool(() => handleComments(params, config, tctx));
    },
  });

  // 8. confluence_labels
  pi.registerTool({
    name: "confluence_labels",
    label: "Confluence Labels",
    description: "List labels on a page or add new labels (no delete).",
    parameters: Type.Object({
      action: StringEnum(["list", "add"] as const, {
        description: "'list' or 'add'",
      }),
      pageId: Type.String({ description: "Numeric page ID" }),
      labels: Type.Optional(
        Type.Array(Type.String(), { description: "Label names to add (required when action='add')" }),
      ),
      start: Type.Optional(Type.Number({ description: "Pagination offset for list (default 0)" })),
      limit: Type.Optional(Type.Number({ description: "Max labels 1-200 (default 50)" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx, signal, onUpdate);
      return runTool(() => handleLabels(params, config, tctx));
    },
  });

  // 9. confluence_attachments
  pi.registerTool({
    name: "confluence_attachments",
    label: "Confluence Attachments",
    description:
      "List attachments on a Confluence page or download a specific attachment to a local file path (enforces maxDownloadBytes).",
    parameters: Type.Object({
      action: StringEnum(["list", "download"] as const, {
        description: "'list' or 'download'",
      }),
      pageId: Type.String({ description: "Numeric page ID" }),
      attachmentId: Type.Optional(Type.String({ description: "Attachment ID to download" })),
      filename: Type.Optional(Type.String({ description: "Attachment filename to download (if ID unknown)" })),
      destinationPath: Type.Optional(
        Type.String({ description: "Local file path to save downloaded attachment (required for download)" }),
      ),
      start: Type.Optional(Type.Number({ description: "Pagination offset for list (default 0)" })),
      limit: Type.Optional(Type.Number({ description: "Max attachments 1-100 (default 25)" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx, signal, onUpdate);
      return runTool(() => handleAttachments(params, config, tctx));
    },
  });

  // Slash command: /confluence [status|whoami|config|help]
  pi.registerCommand("confluence", {
    description: "Inspect Confluence Server extension configuration and verify PAT connectivity",
    handler: async (args, ctx) => {
      const config = loadConfig(ctx.cwd);
      const tctx = buildToolContext(ctx);
      const output = await handleSlashCommand(args, config, tctx);
      if (ctx.hasUI) {
        const level = output.startsWith("Connection check failed") ? "error" : "info";
        ctx.ui.notify(output, level);
      } else {
        console.log(output);
      }
    },
  });
}
