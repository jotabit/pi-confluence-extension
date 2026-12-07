import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
import { ConfluenceConflictError, ConfluencePermissionError, type ToolContext } from "../src/types.ts";

interface MockPage {
  id: string;
  type: "page" | "blogpost";
  title: string;
  spaceKey: string;
  spaceName: string;
  version: number;
  ancestors: Array<{ id: string; title: string }>;
  storage: string;
  exportView?: string;
  labels: string[];
  parentId?: string;
}

function createMockConfluenceServer() {
  const pages = new Map<string, MockPage>([
    [
      "100",
      {
        id: "100",
        type: "page",
        title: "Engineering Home",
        spaceKey: "ENG",
        spaceName: "Engineering",
        version: 1,
        ancestors: [],
        storage: "<p>Welcome to ENG</p>",
        labels: ["home"],
      },
    ],
    [
      "101",
      {
        id: "101",
        type: "page",
        title: "Runbooks",
        spaceKey: "ENG",
        spaceName: "Engineering",
        version: 2,
        ancestors: [{ id: "100", title: "Engineering Home" }],
        parentId: "100",
        storage: '<p>See children:</p><ac:structured-macro ac:name="children"></ac:structured-macro>',
        exportView: "<ul><li>Payments On-Call</li></ul>",
        labels: ["runbooks"],
      },
    ],
    [
      "102",
      {
        id: "102",
        type: "page",
        title: "Payments On-Call",
        spaceKey: "ENG",
        spaceName: "Engineering",
        version: 3,
        ancestors: [
          { id: "100", title: "Engineering Home" },
          { id: "101", title: "Runbooks" },
        ],
        parentId: "101",
        storage:
          '<h1>Overview</h1><p>Current status:</p><ac:structured-macro ac:name="include"><ac:parameter ac:name="page">Status</ac:parameter></ac:structured-macro><h2>Troubleshooting</h2><p>Restart gateway.</p>',
        exportView:
          "<h1>Overview</h1><p>Current status: <strong>Included live status</strong></p><h2>Troubleshooting</h2><p>Restart gateway.</p>",
        labels: ["payments", "oncall"],
      },
    ],
  ]);

  const commentsByPage = new Map<
    string,
    Array<{ id: string; location: "footer" | "inline"; body: string; author: string; selection?: string }>
  >([
    [
      "102",
      [
        {
          id: "501",
          location: "inline",
          body: "<p>Check Redis first</p>",
          author: "Alice",
          selection: "Restart gateway.",
        },
      ],
    ],
  ]);

  let nextId = 200;

  const toApiPage = (p: MockPage, expandSet: Set<string>) => {
    const childPages = [...pages.values()].filter((c) => c.parentId === p.id);
    const out: Record<string, unknown> = {
      id: p.id,
      type: p.type,
      title: p.title,
      _links: { webui: `/display/${p.spaceKey}/${encodeURIComponent(p.title).replace(/%20/g, "+")}` },
    };
    if (expandSet.has("space") || expandSet.has("content.space")) {
      out.space = { key: p.spaceKey, name: p.spaceName, type: "global" };
    }
    if (expandSet.has("version") || expandSet.has("content.version")) {
      out.version = {
        number: p.version,
        when: "2026-06-01T10:00:00.000Z",
        by: { displayName: "Bob Builder", username: "bob" },
      };
    }
    if (expandSet.has("ancestors") || expandSet.has("content.ancestors")) {
      out.ancestors = p.ancestors;
    }
    if (expandSet.has("children.page")) {
      out.children = {
        page: {
          size: childPages.length,
          results: childPages.map((c) => ({ id: c.id, title: c.title })),
        },
      };
    }
    if (expandSet.has("metadata.labels") || expandSet.has("content.metadata.labels")) {
      out.metadata = { labels: { results: p.labels.map((name) => ({ prefix: "global", name })) } };
    }
    const body: Record<string, unknown> = {};
    if (expandSet.has("body.storage")) {
      body.storage = { value: p.storage, representation: "storage" };
    }
    if (expandSet.has("body.export_view")) {
      body.export_view = { value: p.exportView ?? p.storage, representation: "export_view" };
    }
    if (Object.keys(body).length > 0) out.body = body;
    return out;
  };

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer test-pat-1234") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized" }));
      return;
    }

    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname.replace(/^\/confluence/, "");
    const expandRaw = reqUrl.searchParams.get("expand") ?? "";
    const expandSet = new Set(expandRaw.split(",").filter(Boolean));

    const readBody = (): Promise<string> =>
      new Promise((resolve) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });

    // GET /rest/api/user/current
    if (req.method === "GET" && pathname === "/rest/api/user/current") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ username: "bob", displayName: "Bob Builder" }));
      return;
    }

    // GET /rest/api/search
    if (req.method === "GET" && pathname === "/rest/api/search") {
      const cql = reqUrl.searchParams.get("cql") ?? "";
      const matches = [...pages.values()].filter(
        (p) => !cql.includes("Payments") || p.title.includes("Payments") || p.storage.includes("Payments"),
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          start: 0,
          limit: 20,
          size: matches.length,
          totalSize: matches.length,
          cqlQuery: cql,
          results: matches.map((p) => ({
            content: toApiPage(p, expandSet),
            excerpt: "Restart @@@hl@@@gateway@@@endhl@@@ if timeouts occur.",
            lastModified: "2026-06-01T10:00:00.000Z",
          })),
        }),
      );
      return;
    }

    // GET /rest/api/space and /rest/api/space/ENG
    if (req.method === "GET" && pathname === "/rest/api/space") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          start: 0,
          limit: 25,
          size: 1,
          results: [
            {
              key: "ENG",
              name: "Engineering",
              type: "global",
              homepage: { id: "100", title: "Engineering Home" },
              description: { plain: { value: "Engineering documentation" } },
              _links: { webui: "/display/ENG" },
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "GET" && pathname === "/rest/api/space/ENG") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          key: "ENG",
          name: "Engineering",
          type: "global",
          homepage: { id: "100", title: "Engineering Home" },
        }),
      );
      return;
    }

    // Tiny link redirect fallback (/x/zz)
    if (req.method === "GET" && pathname === "/x/zz") {
      res.writeHead(302, { Location: "/confluence/pages/viewpage.action?pageId=102" });
      res.end();
      return;
    }

    // GET /rest/api/content (spaceKey + title)
    if (req.method === "GET" && pathname === "/rest/api/content") {
      const sk = reqUrl.searchParams.get("spaceKey");
      const title = reqUrl.searchParams.get("title");
      const found = [...pages.values()].filter((p) => p.spaceKey === sk && p.title === title);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results: found.map((p) => toApiPage(p, expandSet)) }));
      return;
    }

    // POST /rest/api/content (create page or footer comment)
    if (req.method === "POST" && pathname === "/rest/api/content") {
      void readBody().then((raw) => {
        const payload = JSON.parse(raw) as {
          type: string;
          title?: string;
          space?: { key: string };
          ancestors?: Array<{ id: string }>;
          container?: { id: string };
          body: { storage: { value: string } };
        };
        const id = String(++nextId);
        if (payload.type === "comment") {
          const pid = payload.container!.id;
          const list = commentsByPage.get(pid) ?? [];
          list.push({ id, location: "footer", body: payload.body.storage.value, author: "Bob Builder" });
          commentsByPage.set(pid, list);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id, type: "comment" }));
          return;
        }
        const parentId = payload.ancestors?.[0]?.id;
        const parent = parentId ? pages.get(parentId) : undefined;
        const page: MockPage = {
          id,
          type: "page",
          title: payload.title!,
          spaceKey: payload.space!.key,
          spaceName: payload.space!.key,
          version: 1,
          parentId,
          ancestors: parent ? [...parent.ancestors, { id: parent.id, title: parent.title }] : [],
          storage: payload.body.storage.value,
          labels: [],
        };
        pages.set(id, page);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(toApiPage(page, new Set(["space", "version"]))));
      });
      return;
    }

    // /rest/api/content/:id/...
    const contentMatch = pathname.match(/^\/rest\/api\/content\/(\d+)(\/.*)?$/);
    if (contentMatch) {
      const id = contentMatch[1]!;
      const sub = contentMatch[2] ?? "";
      const page = pages.get(id);
      if (!page) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: `No content found with id ${id}` }));
        return;
      }

      if (req.method === "GET" && sub === "") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(toApiPage(page, expandSet)));
        return;
      }

      if (req.method === "PUT" && sub === "") {
        void readBody().then((raw) => {
          const payload = JSON.parse(raw) as {
            title: string;
            version: { number: number };
            body: { storage: { value: string } };
          };
          if (payload.version.number !== page.version + 1) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ message: "Version conflict" }));
            return;
          }
          page.title = payload.title;
          page.version = payload.version.number;
          page.storage = payload.body.storage.value;
          page.exportView = payload.body.storage.value;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(toApiPage(page, new Set(["space", "version"]))));
        });
        return;
      }

      if (req.method === "GET" && sub === "/child/page") {
        const children = [...pages.values()].filter((p) => p.parentId === id);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            start: 0,
            limit: 50,
            size: children.length,
            results: children.map((c) => toApiPage(c, expandSet)),
          }),
        );
        return;
      }

      if (req.method === "GET" && sub === "/child/comment") {
        const list = commentsByPage.get(id) ?? [];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            start: 0,
            limit: 25,
            size: list.length,
            results: list.map((c) => ({
              id: c.id,
              version: { by: { displayName: c.author }, when: "2026-06-02T09:00:00.000Z" },
              body: { view: { value: c.body } },
              extensions: {
                location: c.location,
                inlineProperties: c.selection ? { originalSelection: c.selection } : undefined,
              },
            })),
          }),
        );
        return;
      }

      if (req.method === "GET" && sub === "/label") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            start: 0,
            limit: 50,
            size: page.labels.length,
            results: page.labels.map((name) => ({ prefix: "global", name })),
          }),
        );
        return;
      }

      if (req.method === "POST" && sub === "/label") {
        void readBody().then((raw) => {
          const items = JSON.parse(raw) as Array<{ name: string }>;
          for (const item of items) {
            if (!page.labels.includes(item.name)) page.labels.push(item.name);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ results: page.labels.map((name) => ({ prefix: "global", name })) }));
        });
        return;
      }

      if (req.method === "GET" && sub === "/child/attachment") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            start: 0,
            limit: 25,
            size: 1,
            results: [
              {
                id: "901",
                title: "diagram.txt",
                metadata: { mediaType: "text/plain" },
                extensions: { fileSize: 19 },
                _links: { download: "/download/attachments/102/diagram.txt" },
              },
            ],
          }),
        );
        return;
      }
    }

    if (req.method === "GET" && pathname === "/download/attachments/102/diagram.txt") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("architecture-v1.txt");
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: `Unhandled mock route: ${req.method} ${pathname}` }));
  });

  return server;
}

test("All 9 handlers and /confluence command work end-to-end against mock Confluence Server", async () => {
  const server = createMockConfluenceServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as net.AddressInfo;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conf-e2e-"));

  const config = {
    ...loadConfig(tmpDir, {}, tmpDir),
    url: `http://127.0.0.1:${addr.port}/confluence`,
    pat: "test-pat-1234",
  };

  const confirmCalls: string[] = [];
  const ctx: ToolContext = {
    cwd: tmpDir,
    hasUI: true,
    confirm: async (title) => {
      confirmCalls.push(title);
      return true;
    },
  };

  try {
    // Slash command
    const whoami = await handleSlashCommand("whoami", config, ctx);
    assert.ok(whoami.includes("Bob Builder"));
    const cfgOut = await handleSlashCommand("config", config, ctx);
    assert.ok(cfgOut.includes("***1234"));

    // 1. Search
    const searchRes = await handleSearch({ query: "Payments", sortBy: "lastmodified" }, config, ctx);
    assert.ok(searchRes.text.includes("Payments On-Call"));
    assert.ok(searchRes.text.includes("ENG > Engineering Home > Runbooks"));
    assert.ok(searchRes.text.includes("payments, oncall"));

    // 2. Get page by URL (export_view + section slicing)
    const pageRes = await handleGetPage(
      { url: `${config.url}/display/ENG/Payments+On-Call`, section: "Troubleshooting" },
      config,
      ctx,
    );
    assert.ok(pageRes.text.includes("## Troubleshooting"));
    assert.ok(pageRes.text.includes("Restart gateway."));
    assert.ok(!pageRes.text.includes("Included live status"));

    const fullPageRes = await handleGetPage({ pageId: "102" }, config, ctx);
    assert.ok(fullPageRes.text.includes("Included live status"));
    assert.ok(fullPageRes.text.includes("Child Pages:** 0"));

    // 3. List spaces & 4. Page tree (depth 2 from spaceKey)
    const spacesRes = await handleListSpaces({}, config, ctx);
    assert.ok(spacesRes.text.includes("**ENG** — Engineering"));

    const treeRes = await handleGetChildren({ spaceKey: "ENG", depth: 2 }, config, ctx);
    assert.ok(treeRes.text.includes("**Runbooks** (ID: 101)"));
    assert.ok(treeRes.text.includes("**Payments On-Call** (ID: 102)"));

    // 5. Create page
    const createRes = await handleCreatePage(
      { spaceKey: "ENG", title: "New Guide", body: "# Hello\n\nWorld", parentId: "101" },
      config,
      ctx,
    );
    assert.ok(createRes.text.includes("New Guide"));
    assert.ok(confirmCalls.includes("Confluence create page"));

    // 6. Update page: version conflict, macro guard, and targeted edit
    await assert.rejects(
      () =>
        handleUpdatePage(
          { pageId: "102", expectedVersion: 99, body: "nope" },
          config,
          ctx,
        ),
      ConfluenceConflictError,
    );

    await assert.rejects(
      () =>
        handleUpdatePage(
          { pageId: "102", expectedVersion: 3, body: "# Overwrite", format: "markdown" },
          config,
          ctx,
        ),
      ConfluencePermissionError,
    );

    const updateRes = await handleUpdatePage(
      {
        pageId: "102",
        expectedVersion: 3,
        edits: [{ find: "Restart gateway.", replace: "Restart gateway and flush cache." }],
        versionMessage: "Clarify Redis step",
      },
      config,
      ctx,
    );
    assert.ok(updateRes.text.includes("New Version:** 4"));

    // 7. Comments (list inline + add footer)
    const listComments = await handleComments({ action: "list", pageId: "102" }, config, ctx);
    assert.ok(listComments.text.includes("(inline)"));
    assert.ok(listComments.text.includes("Check Redis first"));

    const addComment = await handleComments(
      { action: "add", pageId: "102", body: "Verified today." },
      config,
      ctx,
    );
    assert.ok(addComment.text.includes("Added footer comment"));

    // 8. Labels (list + add)
    const addLabels = await handleLabels(
      { action: "add", pageId: "102", labels: ["verified"] },
      config,
      ctx,
    );
    assert.ok(addLabels.text.includes("verified"));

    // 9. Attachments (list + download)
    const listAtt = await handleAttachments({ action: "list", pageId: "102" }, config, ctx);
    assert.ok(listAtt.text.includes("diagram.txt"));

    const dlPath = path.join(tmpDir, "downloads", "diagram.txt");
    const dlRes = await handleAttachments(
      { action: "download", pageId: "102", filename: "diagram.txt", destinationPath: dlPath },
      config,
      ctx,
    );
    assert.ok(dlRes.text.includes("Downloaded attachment **diagram.txt**"));
    assert.equal(fs.readFileSync(dlPath, "utf8"), "architecture-v1.txt");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
