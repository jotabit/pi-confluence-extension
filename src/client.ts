import { htmlToMarkdown, markdownToStorage } from "./converter.ts";
import { buildSearchCql, type SearchQueryInput } from "./cql.ts";
import {
  applyStorageEdits,
  assertMacroSafeOverwrite,
  assertWriteAllowed,
  buildCompactDiffPreview,
} from "./guardrails.ts";
import { ConfluenceHttpClient } from "./http.ts";
import {
  ConfluenceConfigError,
  ConfluenceConflictError,
  ConfluenceNotFoundError,
  type ConfluenceAttachment,
  type ConfluenceComment,
  type ConfluenceLabel,
  type ConfluencePage,
  type ConfluenceSearchResponse,
  type ConfluenceSpace,
  type ConfluenceUser,
  type PageReadFormat,
  type PageTreeNode,
  type ResolvedConfluenceConfig,
  type StorageEdit,
  type ToolContext,
} from "./types.ts";
import { buildWebUrl, joinConfluenceUrl, parseConfluenceUrl } from "./url.ts";

export interface PageLookupInput {
  pageId?: string;
  spaceKey?: string;
  title?: string;
  url?: string;
}

export interface CreatePageInput {
  spaceKey?: string;
  title: string;
  body: string;
  format?: PageReadFormat;
  parentId?: string;
}

export interface UpdatePageInput {
  pageId: string;
  expectedVersion: number;
  title?: string;
  body?: string;
  format?: PageReadFormat;
  edits?: StorageEdit[];
  versionMessage?: string;
  minorEdit?: boolean;
  force?: boolean;
}

export class ConfluenceClient {
  readonly config: ResolvedConfluenceConfig;
  readonly http: ConfluenceHttpClient;

  constructor(config: ResolvedConfluenceConfig, env: NodeJS.ProcessEnv = process.env) {
    this.config = config;
    this.http = new ConfluenceHttpClient(config, env);
  }

  async getCurrentUser(signal?: AbortSignal): Promise<ConfluenceUser> {
    const url = joinConfluenceUrl(this.config.url, "/rest/api/user/current");
    return this.http.requestJson<ConfluenceUser>({ url, signal });
  }

  async search(
    input: SearchQueryInput & { start?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<{ cql: string; response: ConfluenceSearchResponse }> {
    const cql = buildSearchCql(input, this.config);
    const start = Math.max(0, input.start ?? 0);
    const limit = Math.min(Math.max(1, input.limit ?? 20), 50);

    const url = joinConfluenceUrl(this.config.url, "/rest/api/search", {
      cql,
      start,
      limit,
      excerpt: "highlight",
      expand: "content.space,content.version,content.ancestors,content.metadata.labels",
    });

    const response = await this.http.requestJson<ConfluenceSearchResponse>({ url, signal });
    return { cql, response };
  }

  private async fetchPageById(
    pageId: string,
    expand: string,
    signal?: AbortSignal,
  ): Promise<ConfluencePage> {
    const url = joinConfluenceUrl(this.config.url, `/rest/api/content/${encodeURIComponent(pageId)}`, {
      expand,
    });
    return this.http.requestJson<ConfluencePage>({ url, signal });
  }

  private async fetchPageBySpaceTitle(
    spaceKey: string,
    title: string,
    expand: string,
    contentType?: "page" | "blogpost",
    signal?: AbortSignal,
  ): Promise<ConfluencePage> {
    const typesToTry: Array<"page" | "blogpost"> = contentType ? [contentType] : ["page", "blogpost"];

    for (const type of typesToTry) {
      const url = joinConfluenceUrl(this.config.url, "/rest/api/content", {
        spaceKey,
        title,
        type,
        expand,
      });
      const res = await this.http.requestJson<{ results?: ConfluencePage[] }>({ url, signal });
      if (res.results && res.results.length > 0) {
        return res.results[0]!;
      }
    }

    throw new ConfluenceNotFoundError(`No page or blogpost found in space "${spaceKey}" with title "${title}".`);
  }

  async resolvePage(
    lookup: PageLookupInput,
    options: { format?: PageReadFormat; includeLabels?: boolean; signal?: AbortSignal } = {},
  ): Promise<ConfluencePage> {
    const format = options.format ?? "markdown";
    const includeLabels = options.includeLabels ?? true;

    const buildExpand = (includeExportView: boolean): string => {
      const parts = ["space", "version", "ancestors", "children.page", "body.storage"];
      if (includeExportView) parts.push("body.export_view");
      if (includeLabels) parts.push("metadata.labels");
      return parts.join(",");
    };

    const runWithExportFallback = async (fetcher: (expand: string) => Promise<ConfluencePage>): Promise<ConfluencePage> => {
      const wantExport = format === "markdown";
      try {
        return await fetcher(buildExpand(wantExport));
      } catch (err) {
        // Some older/locked-down Confluence configs reject body.export_view expansion; fall back cleanly to body.storage
        if (wantExport && !(err instanceof ConfluenceNotFoundError)) {
          return fetcher(buildExpand(false));
        }
        throw err;
      }
    };

    if (lookup.pageId && lookup.pageId.trim() !== "") {
      return runWithExportFallback((expand) => this.fetchPageById(lookup.pageId!.trim(), expand, options.signal));
    }

    if (lookup.url && lookup.url.trim() !== "") {
      const parsed = parseConfluenceUrl(lookup.url);
      if (!parsed) {
        throw new ConfluenceConfigError(`Unrecognized Confluence URL format: "${lookup.url}"`);
      }
      if (parsed.kind === "id") {
        return runWithExportFallback((expand) => this.fetchPageById(parsed.pageId, expand, options.signal));
      }
      if (parsed.kind === "spaceTitle") {
        return runWithExportFallback((expand) =>
          this.fetchPageBySpaceTitle(parsed.spaceKey, parsed.title, expand, parsed.contentType, options.signal),
        );
      }
      // tinyLink: try decoded pageId first; if not found or null, follow redirect Location header
      if (parsed.decodedPageId) {
        try {
          return await runWithExportFallback((expand) =>
            this.fetchPageById(parsed.decodedPageId!, expand, options.signal),
          );
        } catch (err) {
          if (!(err instanceof ConfluenceNotFoundError)) throw err;
        }
      }
      const redirected = await this.http.resolveRedirectLocation(parsed.url, options.signal);
      if (redirected) {
        const ref2 = parseConfluenceUrl(redirected);
        if (ref2 && ref2.kind === "id") {
          return runWithExportFallback((expand) => this.fetchPageById(ref2.pageId, expand, options.signal));
        }
        if (ref2 && ref2.kind === "spaceTitle") {
          return runWithExportFallback((expand) =>
            this.fetchPageBySpaceTitle(ref2.spaceKey, ref2.title, expand, ref2.contentType, options.signal),
          );
        }
      }
      throw new ConfluenceNotFoundError(`Could not resolve Confluence tiny link: ${lookup.url}`);
    }

    if (lookup.spaceKey && lookup.title) {
      return runWithExportFallback((expand) =>
        this.fetchPageBySpaceTitle(lookup.spaceKey!.trim(), lookup.title!.trim(), expand, undefined, options.signal),
      );
    }

    throw new ConfluenceConfigError("Provide pageId, url, or both spaceKey and title to fetch a Confluence page.");
  }

  async listSpaces(
    options: { type?: "global" | "personal" | "all"; start?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ results: ConfluenceSpace[]; start: number; limit: number; size: number }> {
    const start = Math.max(0, options.start ?? 0);
    const limit = Math.min(Math.max(1, options.limit ?? 25), 100);
    const typeParam = options.type && options.type !== "all" ? options.type : undefined;

    const url = joinConfluenceUrl(this.config.url, "/rest/api/space", {
      type: typeParam,
      start,
      limit,
      expand: "homepage,description.plain",
    });

    return this.http.requestJson<{ results: ConfluenceSpace[]; start: number; limit: number; size: number }>({
      url,
      signal,
    });
  }

  async getSpace(spaceKey: string, signal?: AbortSignal): Promise<ConfluenceSpace> {
    const url = joinConfluenceUrl(this.config.url, `/rest/api/space/${encodeURIComponent(spaceKey)}`, {
      expand: "homepage,description.plain",
    });
    return this.http.requestJson<ConfluenceSpace>({ url, signal });
  }

  async getDirectChildPages(
    pageId: string,
    options: { start?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ results: ConfluencePage[]; start: number; limit: number; size: number }> {
    const start = Math.max(0, options.start ?? 0);
    const limit = Math.min(Math.max(1, options.limit ?? 50), 100);
    const url = joinConfluenceUrl(
      this.config.url,
      `/rest/api/content/${encodeURIComponent(pageId)}/child/page`,
      {
        start,
        limit,
        expand: "children.page",
      },
    );
    return this.http.requestJson<{ results: ConfluencePage[]; start: number; limit: number; size: number }>({
      url,
      signal,
    });
  }

  async getPageTree(
    options: { pageId?: string; spaceKey?: string; depth?: number; maxNodes?: number; start?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<{
    root: { id: string; title: string; spaceKey?: string; ancestors: Array<{ id: string; title: string }>; url: string };
    nodes: PageTreeNode[];
    totalReturned: number;
    truncatedByMaxNodes: boolean;
    pagination?: { start: number; limit: number; size: number };
  }> {
    const depth = Math.min(Math.max(1, options.depth ?? 1), 4);
    const maxNodes = Math.min(Math.max(1, options.maxNodes ?? 100), 250);

    let rootPageId = options.pageId?.trim();
    if (!rootPageId) {
      if (!options.spaceKey || !options.spaceKey.trim()) {
        throw new ConfluenceConfigError("Provide either pageId or spaceKey to browse child pages.");
      }
      const space = await this.getSpace(options.spaceKey.trim(), signal);
      if (!space.homepage?.id) {
        throw new ConfluenceNotFoundError(`Space "${options.spaceKey}" does not have a homepage.`);
      }
      rootPageId = space.homepage.id;
    }

    const rootPage = await this.fetchPageById(rootPageId, "space,ancestors", signal);
    const rootInfo = {
      id: rootPage.id,
      title: rootPage.title,
      spaceKey: rootPage.space?.key,
      ancestors: (rootPage.ancestors ?? []).map((a) => ({ id: a.id, title: a.title })),
      url: buildWebUrl(this.config.url, rootPage._links?.webui, rootPage.id),
    };

    if (depth === 1) {
      const pageRes = await this.getDirectChildPages(
        rootPage.id,
        { start: options.start ?? 0, limit: Math.min(options.limit ?? 50, maxNodes) },
        signal,
      );
      const nodes: PageTreeNode[] = pageRes.results.map((p) => ({
        id: p.id,
        title: p.title,
        url: buildWebUrl(this.config.url, p._links?.webui, p.id),
        hasChildren: (p.children?.page?.size ?? p.children?.page?.results?.length ?? 0) > 0,
        children: [],
      }));
      return {
        root: rootInfo,
        nodes,
        totalReturned: nodes.length,
        truncatedByMaxNodes: false,
        pagination: { start: pageRes.start, limit: pageRes.limit, size: pageRes.size },
      };
    }

    // Bounded BFS for depth 2..4
    const rootChildren: PageTreeNode[] = [];
    const queue: Array<{ parentId: string; level: number; targetArray: PageTreeNode[] }> = [
      { parentId: rootPage.id, level: 1, targetArray: rootChildren },
    ];
    let totalReturned = 0;
    let truncatedByMaxNodes = false;

    while (queue.length > 0 && !truncatedByMaxNodes) {
      const current = queue.shift()!;
      const res = await this.getDirectChildPages(current.parentId, { start: 0, limit: 100 }, signal);
      for (const child of res.results) {
        if (totalReturned >= maxNodes) {
          truncatedByMaxNodes = true;
          break;
        }
        const hasChildren = (child.children?.page?.size ?? child.children?.page?.results?.length ?? 0) > 0;
        const node: PageTreeNode = {
          id: child.id,
          title: child.title,
          url: buildWebUrl(this.config.url, child._links?.webui, child.id),
          hasChildren,
          children: [],
        };
        current.targetArray.push(node);
        totalReturned++;
        if (current.level < depth && hasChildren) {
          queue.push({ parentId: child.id, level: current.level + 1, targetArray: node.children });
        }
      }
    }

    return {
      root: rootInfo,
      nodes: rootChildren,
      totalReturned,
      truncatedByMaxNodes,
    };
  }

  async createPage(input: CreatePageInput, ctx: ToolContext): Promise<ConfluencePage> {
    const spaceKey = (input.spaceKey?.trim() || this.config.defaultSpace || "").trim();
    if (!spaceKey) {
      throw new ConfluenceConfigError("spaceKey is required (or set defaultSpace in config / CONFLUENCE_DEFAULT_SPACE).");
    }
    const title = input.title.trim();
    if (!title) {
      throw new ConfluenceConfigError("title cannot be empty.");
    }

    const format = input.format ?? "markdown";
    const storageBody = format === "storage" ? input.body : markdownToStorage(input.body);

    const previewLines = [
      `Action: Create new page (${format} -> storage)`,
      input.parentId ? `Parent ID: ${input.parentId}` : "Parent: Space root",
      `Body preview:\n${input.body.slice(0, 500)}${input.body.length > 500 ? "\n..." : ""}`,
    ];

    await assertWriteAllowed(
      this.config,
      {
        spaceKey,
        title,
        action: "create page",
        preview: previewLines.join("\n"),
      },
      ctx,
    );

    const payload: Record<string, unknown> = {
      type: "page",
      title,
      space: { key: spaceKey },
      body: {
        storage: {
          value: storageBody,
          representation: "storage",
        },
      },
    };
    if (input.parentId && input.parentId.trim() !== "") {
      payload.ancestors = [{ id: input.parentId.trim() }];
    }

    const url = joinConfluenceUrl(this.config.url, "/rest/api/content");
    return this.http.requestJson<ConfluencePage>({
      method: "POST",
      url,
      body: JSON.stringify(payload),
      signal: ctx.signal,
    });
  }

  async updatePage(input: UpdatePageInput, ctx: ToolContext): Promise<ConfluencePage> {
    const pageId = input.pageId.trim();
    if (!pageId) {
      throw new ConfluenceConfigError("pageId is required.");
    }
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new ConfluenceConfigError("expectedVersion must be a positive integer matching the current page version.");
    }
    if (input.body === undefined && (!input.edits || input.edits.length === 0)) {
      throw new ConfluenceConfigError("Provide either `body` (full replace) or `edits` (targeted find/replace).");
    }

    const existing = await this.fetchPageById(pageId, "space,version,ancestors,body.storage", ctx.signal);
    const currentVersion = existing.version?.number ?? 0;
    if (currentVersion !== input.expectedVersion) {
      throw new ConfluenceConflictError(
        `Page ${pageId} ("${existing.title}") is at version ${currentVersion}, not expectedVersion ${input.expectedVersion}. Re-read the page before updating.`,
      );
    }

    const spaceKey = existing.space?.key ?? "";
    const newTitle = input.title?.trim() || existing.title;
    const existingStorage = existing.body?.storage?.value ?? "";

    let nextStorage: string;
    let preview: string;

    if (input.edits && input.edits.length > 0) {
      const applied = applyStorageEdits(existingStorage, input.edits);
      nextStorage = applied.updated;
      preview = [
        `Version: ${currentVersion} -> ${currentVersion + 1}`,
        `Edits: ${applied.summary.join("; ")}`,
        "",
        buildCompactDiffPreview(existingStorage, nextStorage),
      ].join("\n");
    } else {
      const format = input.format ?? "markdown";
      assertMacroSafeOverwrite(existingStorage, format, Boolean(input.force));
      nextStorage = format === "storage" ? input.body! : markdownToStorage(input.body!);
      const beforePreview = format === "storage" ? existingStorage : htmlToMarkdown(existingStorage);
      const afterPreview = format === "storage" ? nextStorage : input.body!;
      preview = [
        `Version: ${currentVersion} -> ${currentVersion + 1}`,
        `Mode: Full body replace (${format})`,
        "",
        buildCompactDiffPreview(beforePreview, afterPreview),
      ].join("\n");
    }

    await assertWriteAllowed(
      this.config,
      {
        spaceKey,
        title: newTitle,
        action: "update page",
        preview,
      },
      ctx,
    );

    const payload: Record<string, unknown> = {
      id: existing.id,
      type: existing.type || "page",
      title: newTitle,
      space: spaceKey ? { key: spaceKey } : undefined,
      version: {
        number: currentVersion + 1,
        message: input.versionMessage ?? "",
        minorEdit: Boolean(input.minorEdit),
      },
      body: {
        storage: {
          value: nextStorage,
          representation: "storage",
        },
      },
    };

    const url = joinConfluenceUrl(this.config.url, `/rest/api/content/${encodeURIComponent(pageId)}`);
    return this.http.requestJson<ConfluencePage>({
      method: "PUT",
      url,
      body: JSON.stringify(payload),
      signal: ctx.signal,
    });
  }

  async getComments(
    pageId: string,
    options: { start?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ results: ConfluenceComment[]; start: number; limit: number; size: number }> {
    const start = Math.max(0, options.start ?? 0);
    const limit = Math.min(Math.max(1, options.limit ?? 25), 100);
    const url = joinConfluenceUrl(
      this.config.url,
      `/rest/api/content/${encodeURIComponent(pageId)}/child/comment`,
      {
        start,
        limit,
        depth: "all",
        expand: "body.view,body.storage,version,extensions.location,extensions.inlineProperties",
      },
    );
    return this.http.requestJson<{ results: ConfluenceComment[]; start: number; limit: number; size: number }>({
      url,
      signal,
    });
  }

  async addFooterComment(
    input: { pageId: string; body: string; format?: PageReadFormat },
    ctx: ToolContext,
  ): Promise<ConfluenceComment> {
    const pageId = input.pageId.trim();
    const page = await this.fetchPageById(pageId, "space,version", ctx.signal);
    const spaceKey = page.space?.key ?? "";
    const format = input.format ?? "markdown";
    const storageBody = format === "storage" ? input.body : markdownToStorage(input.body);

    await assertWriteAllowed(
      this.config,
      {
        spaceKey,
        title: page.title,
        action: "add footer comment",
        preview: `Comment preview:\n${input.body.slice(0, 500)}${input.body.length > 500 ? "\n..." : ""}`,
      },
      ctx,
    );

    const payload = {
      type: "comment",
      container: {
        id: page.id,
        type: page.type || "page",
      },
      body: {
        storage: {
          value: storageBody,
          representation: "storage",
        },
      },
    };

    const url = joinConfluenceUrl(this.config.url, "/rest/api/content");
    return this.http.requestJson<ConfluenceComment>({
      method: "POST",
      url,
      body: JSON.stringify(payload),
      signal: ctx.signal,
    });
  }

  async getLabels(
    pageId: string,
    options: { start?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ results: ConfluenceLabel[]; start: number; limit: number; size: number }> {
    const start = Math.max(0, options.start ?? 0);
    const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
    const url = joinConfluenceUrl(
      this.config.url,
      `/rest/api/content/${encodeURIComponent(pageId)}/label`,
      { start, limit },
    );
    return this.http.requestJson<{ results: ConfluenceLabel[]; start: number; limit: number; size: number }>({
      url,
      signal,
    });
  }

  async addLabels(
    input: { pageId: string; labels: string[] },
    ctx: ToolContext,
  ): Promise<{ results: ConfluenceLabel[] }> {
    const cleanLabels = input.labels
      .map((l) => l.trim().toLowerCase())
      .filter((l) => l.length > 0);
    if (cleanLabels.length === 0) {
      throw new ConfluenceConfigError("Provide at least one non-empty label.");
    }

    const page = await this.fetchPageById(input.pageId.trim(), "space,version", ctx.signal);
    const spaceKey = page.space?.key ?? "";

    await assertWriteAllowed(
      this.config,
      {
        spaceKey,
        title: page.title,
        action: "add labels",
        preview: `Labels to add: ${cleanLabels.join(", ")}`,
      },
      ctx,
    );

    const payload = cleanLabels.map((name) => ({ prefix: "global", name }));
    const url = joinConfluenceUrl(
      this.config.url,
      `/rest/api/content/${encodeURIComponent(page.id)}/label`,
    );
    return this.http.requestJson<{ results: ConfluenceLabel[] }>({
      method: "POST",
      url,
      body: JSON.stringify(payload),
      signal: ctx.signal,
    });
  }

  async listAttachments(
    pageId: string,
    options: { start?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ results: ConfluenceAttachment[]; start: number; limit: number; size: number }> {
    const start = Math.max(0, options.start ?? 0);
    const limit = Math.min(Math.max(1, options.limit ?? 25), 100);
    const url = joinConfluenceUrl(
      this.config.url,
      `/rest/api/content/${encodeURIComponent(pageId)}/child/attachment`,
      {
        start,
        limit,
        expand: "version,metadata.mediaType",
      },
    );
    return this.http.requestJson<{ results: ConfluenceAttachment[]; start: number; limit: number; size: number }>({
      url,
      signal,
    });
  }

  async downloadAttachment(
    input: { pageId: string; attachmentId?: string; filename?: string; destinationPath: string },
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ attachment: ConfluenceAttachment; path: string; bytesWritten: number; contentType?: string }> {
    if (!input.attachmentId && !input.filename) {
      throw new ConfluenceConfigError("Provide either attachmentId or filename to download an attachment.");
    }
    if (!input.destinationPath || !input.destinationPath.trim()) {
      throw new ConfluenceConfigError("destinationPath is required to download an attachment.");
    }

    let match: ConfluenceAttachment | undefined;
    let start = 0;
    const limit = 50;

    while (!match) {
      const page = await this.listAttachments(input.pageId.trim(), { start, limit }, signal);
      for (const att of page.results) {
        if (input.attachmentId && att.id === input.attachmentId.trim()) {
          match = att;
          break;
        }
        if (input.filename && att.title === input.filename.trim()) {
          match = att;
          break;
        }
      }
      if (match || page.results.length < limit) break;
      start += limit;
    }

    if (!match) {
      throw new ConfluenceNotFoundError(
        `Attachment ${input.attachmentId ?? input.filename} not found on page ${input.pageId}.`,
      );
    }

    const downloadPath = match._links?.download;
    if (!downloadPath) {
      throw new ConfluenceNotFoundError(`Attachment "${match.title}" has no download link.`);
    }

    const fullUrl = joinConfluenceUrl(this.config.url, downloadPath);
    const downloaded = await this.http.downloadToFile(fullUrl, input.destinationPath.trim(), cwd, signal);
    return {
      attachment: match,
      ...downloaded,
    };
  }
}
