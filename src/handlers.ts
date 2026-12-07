import { ConfluenceClient } from "./client.ts";
import { formatSafeConfig, validateConnectionConfig } from "./config.ts";
import {
  detectMacros,
  extractHeadingOutline,
  extractSection,
  formatHeadingOutline,
  htmlToMarkdown,
} from "./converter.ts";
import type { SearchQueryInput } from "./cql.ts";
import { formatBytes, truncateWithSpill } from "./truncation.ts";
import type {
  ContentType,
  PageReadFormat,
  PageTreeNode,
  ResolvedConfluenceConfig,
  SearchSortBy,
  StorageEdit,
  ToolContext,
  ToolOutput,
} from "./types.ts";
import { buildWebUrl, joinConfluenceUrl } from "./url.ts";

function stripHighlightTags(raw: string): string {
  return raw
    .replace(/@@@hl@@@/g, "**")
    .replace(/@@@endhl@@@/g, "**")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatDateShort(iso?: string): string {
  if (!iso) return "unknown";
  return iso.slice(0, 10);
}

export async function handleSearch(
  params: SearchQueryInput & { start?: number; limit?: number },
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<ToolOutput> {
  validateConnectionConfig(config);
  const client = new ConfluenceClient(config);
  ctx.onUpdate?.("Searching Confluence...");

  const { cql, response } = await client.search(params, ctx.signal);
  const lines: string[] = [
    `## Confluence Search Results`,
    `CQL: \`${cql}\``,
    `Showing ${response.results.length} result(s) (start=${response.start}, limit=${response.limit}${response.totalSize !== undefined ? `, total=${response.totalSize}` : ""})`,
    "",
  ];

  if (response.results.length === 0) {
    lines.push("No matching results found. Try broader keywords, synonyms, `titleOnly: false`, or browsing spaces/page trees.");
  }

  for (let i = 0; i < response.results.length; i++) {
    const item = response.results[i]!;
    const content = item.content;
    const id = content?.id ?? "?";
    const type = content?.type ?? "page";
    const title = content?.title ?? item.title ?? "(untitled)";
    const spaceKey = content?.space?.key ?? "";
    const spaceName = content?.space?.name;
    const ancestors = (content?.ancestors ?? []).map((a) => a.title).filter(Boolean);
    const breadcrumb =
      ancestors.length > 0
        ? `${spaceKey} > ${ancestors.join(" > ")}`
        : spaceKey || item.resultParentContainer?.title || "(unknown space)";
    const lastMod = formatDateShort(content?.version?.when ?? item.lastModified);
    const author = content?.version?.by?.displayName ?? content?.version?.by?.username ?? "";
    const labels = (content?.metadata?.labels?.results ?? []).map((l) => l.name);
    const webUrl = buildWebUrl(config.url, content?._links?.webui ?? item.url, id !== "?" ? id : undefined);
    const excerpt = item.excerpt ? stripHighlightTags(item.excerpt) : "";

    lines.push(`### ${i + 1}. ${title} (ID: ${id})`);
    lines.push(
      `- **Type:** ${type} | **Space:** ${spaceKey}${spaceName ? ` (${spaceName})` : ""} | **Updated:** ${lastMod}${author ? ` by ${author}` : ""}`,
    );
    lines.push(`- **Breadcrumb:** ${breadcrumb}`);
    if (labels.length > 0) {
      lines.push(`- **Labels:** ${labels.join(", ")}`);
    }
    lines.push(`- **URL:** ${webUrl}`);
    if (excerpt) {
      lines.push(`- **Excerpt:** ${excerpt}`);
    }
    lines.push("");
  }

  const rawText = lines.join("\n");
  const truncated = truncateWithSpill(rawText, { prefix: "search", extension: "md" });

  return {
    text: truncated.content,
    details: {
      cql,
      count: response.results.length,
      totalSize: response.totalSize,
      truncated: truncated.truncated,
      tempFilePath: truncated.tempFilePath,
    },
  };
}

export interface GetPageParams {
  pageId?: string;
  spaceKey?: string;
  title?: string;
  url?: string;
  format?: PageReadFormat;
  section?: string;
  includeLabels?: boolean;
}

export async function handleGetPage(
  params: GetPageParams,
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<ToolOutput> {
  validateConnectionConfig(config);
  const client = new ConfluenceClient(config);
  const format: PageReadFormat = params.format ?? "markdown";

  ctx.onUpdate?.("Fetching Confluence page...");
  const page = await client.resolvePage(
    { pageId: params.pageId, spaceKey: params.spaceKey, title: params.title, url: params.url },
    { format, includeLabels: params.includeLabels ?? true, signal: ctx.signal },
  );

  const storageVal = page.body?.storage?.value ?? "";
  const exportViewVal = page.body?.export_view?.value ?? "";
  const macroInfo = detectMacros(storageVal);

  let renderedBody: string;
  let renderedFrom: string;
  if (format === "storage") {
    renderedBody = storageVal;
    renderedFrom = "storage";
  } else {
    const sourceHtml = exportViewVal.trim() !== "" ? exportViewVal : storageVal;
    renderedFrom = exportViewVal.trim() !== "" ? "export_view" : "storage";
    renderedBody = htmlToMarkdown(sourceHtml);
  }

  const headings = format === "markdown" ? extractHeadingOutline(renderedBody) : [];
  let sectionNote = "";
  if (params.section && params.section.trim() !== "") {
    if (format !== "markdown") {
      sectionNote = `Note: \`section\` filter applies to format="markdown"; returning full storage body.\n`;
    } else {
      const sliced = extractSection(renderedBody, params.section);
      if (sliced.found && sliced.content !== undefined) {
        renderedBody = sliced.content;
        sectionNote = `**Section Slice:** ${sliced.heading}\n`;
      } else {
        renderedBody = [
          `Section matching "${params.section}" was not found.`,
          "",
          "Available headings:",
          ...sliced.availableHeadings.map((h) => `- ${h}`),
        ].join("\n");
      }
    }
  }

  const spaceKey = page.space?.key ?? "";
  const ancestors = (page.ancestors ?? []).map((a) => `${a.title} (${a.id})`);
  const childCount = page.children?.page?.size ?? page.children?.page?.results?.length ?? 0;
  const labels = (page.metadata?.labels?.results ?? []).map((l) => l.name);
  const versionNum = page.version?.number ?? 1;
  const updatedWhen = page.version?.when ?? "unknown";
  const updatedBy = page.version?.by?.displayName ?? page.version?.by?.username ?? "unknown";
  const webUrl = buildWebUrl(config.url, page._links?.webui, page.id);

  const headerLines = [
    `# ${page.title}`,
    "",
    `- **Page ID:** ${page.id} | **Type:** ${page.type} | **Version:** ${versionNum}`,
    `- **Space:** ${spaceKey}${page.space?.name ? ` (${page.space.name})` : ""}`,
    `- **Breadcrumbs:** ${ancestors.length > 0 ? ancestors.join(" > ") : "(space root)"}`,
    `- **Child Pages:** ${childCount}`,
    `- **Last Updated:** ${updatedWhen} by ${updatedBy}`,
    `- **URL:** ${webUrl}`,
    `- **Format:** ${format} (source: ${renderedFrom})`,
  ];

  if (labels.length > 0) {
    headerLines.push(`- **Labels:** ${labels.join(", ")}`);
  }
  if (macroInfo.hasProtectedContent) {
    const notes: string[] = [];
    if (macroInfo.macroNames.length > 0) notes.push(`macros: ${macroInfo.macroNames.join(", ")}`);
    if (macroInfo.hasLayouts) notes.push("page layouts");
    if (macroInfo.hasResourceLinks) notes.push("Confluence resource links");
    headerLines.push(
      `- **Editing Notice:** Contains ${notes.join("; ")}. Use \`format: "storage"\` and \`edits\` when modifying this page.`,
    );
  }
  if (sectionNote) {
    headerLines.push(`- ${sectionNote.trim()}`);
  }
  headerLines.push("", "---", "", renderedBody);

  const fullOutput = headerLines.join("\n");
  const outlineStr =
    headings.length > 0 ? formatHeadingOutline(headings) : undefined;
  const truncated = truncateWithSpill(fullOutput, {
    prefix: `page-${page.id}`,
    extension: format === "storage" ? "xml" : "md",
    headingOutline: outlineStr,
  });

  return {
    text: truncated.content,
    details: {
      pageId: page.id,
      title: page.title,
      spaceKey,
      version: versionNum,
      childCount,
      hasProtectedContent: macroInfo.hasProtectedContent,
      macroNames: macroInfo.macroNames,
      url: webUrl,
      truncated: truncated.truncated,
      tempFilePath: truncated.tempFilePath,
    },
  };
}

export async function handleListSpaces(
  params: { type?: "global" | "personal" | "all"; start?: number; limit?: number },
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<ToolOutput> {
  validateConnectionConfig(config);
  const client = new ConfluenceClient(config);
  ctx.onUpdate?.("Listing Confluence spaces...");

  const res = await client.listSpaces(params, ctx.signal);
  const lines = [
    `## Confluence Spaces`,
    `Showing ${res.results.length} space(s) (start=${res.start}, limit=${res.limit})`,
    "",
  ];

  for (const s of res.results) {
    const desc = s.description?.plain?.value?.trim();
    const home = s.homepage?.id ? `homepage ID: ${s.homepage.id}` : "no homepage";
    const url = buildWebUrl(config.url, s._links?.webui);
    lines.push(`- **${s.key}** — ${s.name} (${s.type ?? "unknown"}, ${home}) — ${url}`);
    if (desc) lines.push(`  ${desc.slice(0, 200)}`);
  }

  const truncated = truncateWithSpill(lines.join("\n"), { prefix: "spaces", extension: "md" });
  return {
    text: truncated.content,
    details: { count: res.results.length, start: res.start, limit: res.limit },
  };
}

function renderTreeNodes(nodes: PageTreeNode[], indent = 0): string[] {
  const out: string[] = [];
  const pad = "  ".repeat(indent);
  for (const n of nodes) {
    const marker = n.hasChildren && n.children.length === 0 ? " [+]" : "";
    out.push(`${pad}- **${n.title}** (ID: ${n.id})${marker} — ${n.url}`);
    if (n.children.length > 0) {
      out.push(...renderTreeNodes(n.children, indent + 1));
    }
  }
  return out;
}

export async function handleGetChildren(
  params: {
    pageId?: string;
    spaceKey?: string;
    depth?: number;
    maxNodes?: number;
    start?: number;
    limit?: number;
  },
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<ToolOutput> {
  validateConnectionConfig(config);
  const client = new ConfluenceClient(config);
  ctx.onUpdate?.("Fetching Confluence page tree...");

  const tree = await client.getPageTree(params, ctx.signal);
  const breadcrumb =
    tree.root.ancestors.length > 0
      ? tree.root.ancestors.map((a) => `${a.title} (${a.id})`).join(" > ")
      : "(space root)";

  const lines = [
    `## Page Tree under: ${tree.root.title} (ID: ${tree.root.id})`,
    `- **Space:** ${tree.root.spaceKey ?? "(unknown)"} | **Breadcrumbs:** ${breadcrumb}`,
    `- **URL:** ${tree.root.url}`,
    `- **Returned nodes:** ${tree.totalReturned}${tree.truncatedByMaxNodes ? " (capped by maxNodes)" : ""}`,
  ];
  if (tree.pagination) {
    lines.push(`- **Pagination:** start=${tree.pagination.start}, limit=${tree.pagination.limit}`);
  }
  lines.push("");

  if (tree.nodes.length === 0) {
    lines.push("(No child pages)");
  } else {
    lines.push(...renderTreeNodes(tree.nodes, 0));
  }

  const truncated = truncateWithSpill(lines.join("\n"), {
    prefix: `children-${tree.root.id}`,
    extension: "md",
  });

  return {
    text: truncated.content,
    details: {
      rootId: tree.root.id,
      totalReturned: tree.totalReturned,
      truncatedByMaxNodes: tree.truncatedByMaxNodes,
    },
  };
}

export async function handleCreatePage(
  params: { spaceKey?: string; title: string; body: string; format?: PageReadFormat; parentId?: string },
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<ToolOutput> {
  validateConnectionConfig(config);
  const client = new ConfluenceClient(config);
  ctx.onUpdate?.("Creating Confluence page...");

  const created = await client.createPage(params, ctx);
  const webUrl = buildWebUrl(config.url, created._links?.webui, created.id);
  const spaceKey = created.space?.key ?? params.spaceKey ?? config.defaultSpace ?? "";

  return {
    text: [
      `Created Confluence page **${created.title}**`,
      `- **Page ID:** ${created.id}`,
      `- **Space:** ${spaceKey}`,
      `- **Version:** ${created.version?.number ?? 1}`,
      `- **URL:** ${webUrl}`,
    ].join("\n"),
    details: {
      pageId: created.id,
      title: created.title,
      spaceKey,
      version: created.version?.number ?? 1,
      url: webUrl,
    },
  };
}

export async function handleUpdatePage(
  params: {
    pageId: string;
    expectedVersion: number;
    title?: string;
    body?: string;
    format?: PageReadFormat;
    edits?: StorageEdit[];
    versionMessage?: string;
    minorEdit?: boolean;
    force?: boolean;
  },
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<ToolOutput> {
  validateConnectionConfig(config);
  const client = new ConfluenceClient(config);
  ctx.onUpdate?.("Updating Confluence page...");

  const updated = await client.updatePage(params, ctx);
  const webUrl = buildWebUrl(config.url, updated._links?.webui, updated.id);

  return {
    text: [
      `Updated Confluence page **${updated.title}**`,
      `- **Page ID:** ${updated.id}`,
      `- **Space:** ${updated.space?.key ?? ""}`,
      `- **New Version:** ${updated.version?.number ?? params.expectedVersion + 1}`,
      `- **URL:** ${webUrl}`,
    ].join("\n"),
    details: {
      pageId: updated.id,
      title: updated.title,
      spaceKey: updated.space?.key ?? "",
      version: updated.version?.number ?? params.expectedVersion + 1,
      url: webUrl,
    },
  };
}

export async function handleComments(
  params: {
    action: "list" | "add";
    pageId: string;
    body?: string;
    format?: PageReadFormat;
    start?: number;
    limit?: number;
  },
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<ToolOutput> {
  validateConnectionConfig(config);
  const client = new ConfluenceClient(config);

  if (params.action === "add") {
    if (!params.body || !params.body.trim()) {
      throw new Error("`body` is required when action=\"add\".");
    }
    ctx.onUpdate?.("Posting Confluence comment...");
    const comment = await client.addFooterComment(
      { pageId: params.pageId, body: params.body, format: params.format },
      ctx,
    );
    return {
      text: `Added footer comment (ID: ${comment.id}) to page ${params.pageId}.`,
      details: { commentId: comment.id, pageId: params.pageId },
    };
  }

  ctx.onUpdate?.("Fetching Confluence comments...");
  const res = await client.getComments(
    params.pageId,
    { start: params.start, limit: params.limit },
    ctx.signal,
  );

  const lines = [
    `## Comments on Page ${params.pageId}`,
    `Showing ${res.results.length} comment(s) (start=${res.start}, limit=${res.limit})`,
    "",
  ];

  if (res.results.length === 0) {
    lines.push("(No comments)");
  } else {
    for (const c of res.results) {
      const loc = c.extensions?.location ?? "footer";
      const author = c.version?.by?.displayName ?? c.version?.by?.username ?? "unknown";
      const when = c.version?.when ?? "unknown";
      const rawHtml = c.body?.view?.value ?? c.body?.storage?.value ?? "";
      const md = htmlToMarkdown(rawHtml);
      const inlineSel = c.extensions?.inlineProperties?.originalSelection;

      lines.push(`### Comment ${c.id} (${loc}) — ${author} on ${when}`);
      if (inlineSel) {
        lines.push(`> Highlighted text: "${inlineSel}"`);
      }
      lines.push(md || "(empty)");
      lines.push("");
    }
  }

  const truncated = truncateWithSpill(lines.join("\n"), {
    prefix: `comments-${params.pageId}`,
    extension: "md",
  });

  return {
    text: truncated.content,
    details: { pageId: params.pageId, count: res.results.length },
  };
}

export async function handleLabels(
  params: { action: "list" | "add"; pageId: string; labels?: string[]; start?: number; limit?: number },
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<ToolOutput> {
  validateConnectionConfig(config);
  const client = new ConfluenceClient(config);

  if (params.action === "add") {
    ctx.onUpdate?.("Adding labels to Confluence page...");
    const res = await client.addLabels(
      { pageId: params.pageId, labels: params.labels ?? [] },
      ctx,
    );
    const names = (res.results ?? []).map((l) => l.name);
    return {
      text: `Labels on page ${params.pageId}: ${names.join(", ") || "(added)"}`,
      details: { pageId: params.pageId, labels: names },
    };
  }

  ctx.onUpdate?.("Fetching Confluence labels...");
  const res = await client.getLabels(
    params.pageId,
    { start: params.start, limit: params.limit },
    ctx.signal,
  );
  const names = res.results.map((l) => l.name);
  return {
    text:
      names.length > 0
        ? `Labels on page ${params.pageId}: ${names.join(", ")}`
        : `Page ${params.pageId} has no labels.`,
    details: { pageId: params.pageId, labels: names },
  };
}

export async function handleAttachments(
  params: {
    action: "list" | "download";
    pageId: string;
    attachmentId?: string;
    filename?: string;
    destinationPath?: string;
    start?: number;
    limit?: number;
  },
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<ToolOutput> {
  validateConnectionConfig(config);
  const client = new ConfluenceClient(config);

  if (params.action === "download") {
    ctx.onUpdate?.("Downloading Confluence attachment...");
    const result = await client.downloadAttachment(
      {
        pageId: params.pageId,
        attachmentId: params.attachmentId,
        filename: params.filename,
        destinationPath: params.destinationPath ?? "",
      },
      ctx.cwd,
      ctx.signal,
    );
    return {
      text: [
        `Downloaded attachment **${result.attachment.title}** (ID: ${result.attachment.id})`,
        `- **Saved to:** ${result.path}`,
        `- **Size:** ${formatBytes(result.bytesWritten)} (${result.bytesWritten} bytes)`,
        result.contentType ? `- **Content-Type:** ${result.contentType}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      details: {
        attachmentId: result.attachment.id,
        filename: result.attachment.title,
        path: result.path,
        bytesWritten: result.bytesWritten,
      },
    };
  }

  ctx.onUpdate?.("Listing Confluence attachments...");
  const res = await client.listAttachments(
    params.pageId,
    { start: params.start, limit: params.limit },
    ctx.signal,
  );

  const lines = [
    `## Attachments on Page ${params.pageId}`,
    `Showing ${res.results.length} attachment(s) (start=${res.start}, limit=${res.limit})`,
    "",
  ];

  if (res.results.length === 0) {
    lines.push("(No attachments)");
  } else {
    for (const att of res.results) {
      const size = att.extensions?.fileSize;
      const mediaType = att.metadata?.mediaType ?? att.extensions?.mediaType ?? "unknown";
      const dlUrl = att._links?.download ? joinConfluenceUrl(config.url, att._links.download) : "(no link)";
      lines.push(
        `- **${att.title}** (ID: ${att.id}) — ${mediaType}${size !== undefined ? `, ${formatBytes(size)}` : ""} — ${dlUrl}`,
      );
    }
  }

  const truncated = truncateWithSpill(lines.join("\n"), {
    prefix: `attachments-${params.pageId}`,
    extension: "md",
  });

  return {
    text: truncated.content,
    details: { pageId: params.pageId, count: res.results.length },
  };
}

export async function handleSlashCommand(
  args: string,
  config: ResolvedConfluenceConfig,
  ctx: ToolContext,
): Promise<string> {
  const sub = args.trim().split(/\s+/)[0]?.toLowerCase() || "status";

  if (sub === "help") {
    return [
      "Usage: /confluence [status|whoami|config|help]",
      "  status  - Show active configuration and verify connectivity (default)",
      "  whoami  - Verify PAT and show authenticated Confluence user",
      "  config  - Print resolved configuration with masked PAT",
    ].join("\n");
  }

  if (sub === "config") {
    return `Confluence Configuration:\n${formatSafeConfig(config)}`;
  }

  if (sub === "whoami" || sub === "status") {
    const safeCfg = formatSafeConfig(config);
    if (!config.url || !config.pat) {
      return `Confluence is not configured yet.\n\n${safeCfg}`;
    }
    try {
      validateConnectionConfig(config);
      const client = new ConfluenceClient(config);
      const user = await client.getCurrentUser(ctx.signal);
      const identity = `${user.displayName ?? user.username ?? "unknown"}${user.username ? ` (@${user.username})` : ""}`;
      if (sub === "whoami") {
        return `Authenticated to ${config.url} as: ${identity}`;
      }
      return `Connected to ${config.url} as ${identity}\n\n${safeCfg}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Connection check failed: ${msg}\n\n${safeCfg}`;
    }
  }

  return `Unknown subcommand "${sub}". Run /confluence help for usage.`;
}

export type { ContentType, SearchSortBy };
