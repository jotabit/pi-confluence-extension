import type { ParsedPageRef } from "./types.ts";

/**
 * Joins an API or resource path onto a Confluence Server base URL while preserving
 * any context path (e.g. https://wiki.corp/confluence + /rest/api/search).
 */
export function joinConfluenceUrl(
  baseUrl: string,
  apiPath: string,
  query?: Record<string, string | number | boolean | undefined>,
): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const parsed = new URL(cleanBase);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const cleanApiPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;

  // Avoid duplicating the context path if apiPath already starts with it (e.g. _links.webui)
  if (basePath && basePath !== "/" && (cleanApiPath === basePath || cleanApiPath.startsWith(`${basePath}/`))) {
    parsed.pathname = cleanApiPath;
  } else {
    parsed.pathname = `${basePath}${cleanApiPath}`;
  }

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") {
        parsed.searchParams.set(key, String(value));
      }
    }
  }

  return parsed.toString();
}

export function buildWebUrl(baseUrl: string, webuiPath?: string, pageId?: string): string {
  if (webuiPath) {
    return joinConfluenceUrl(baseUrl, webuiPath);
  }
  if (pageId) {
    return joinConfluenceUrl(baseUrl, "/pages/viewpage.action", { pageId });
  }
  return baseUrl;
}

/**
 * Confluence Server tiny links (`/x/<slug>`) encode the numeric page ID as a
 * little-endian unsigned integer in URL-safe base64 (using '-' for '/' and '_' for '+').
 */
export function decodeTinyLink(slug: string): string | null {
  const clean = slug.trim().replace(/[^A-Za-z0-9_-]/g, "");
  if (!clean) return null;

  try {
    // Confluence tiny-link encoding replaces '+' with '_' and '/' with '-' (or vice versa in some versions;
    // standard Confluence TinyUrl replaces '/' -> '-', '+' -> '_' and trims '=' padding).
    let b64 = clean.replace(/-/g, "/").replace(/_/g, "+");
    while (b64.length % 4 !== 0) {
      b64 += "=";
    }
    const buf = Buffer.from(b64, "base64");
    if (buf.length === 0 || buf.length > 8) return null;

    let value = 0n;
    for (let i = 0; i < buf.length; i++) {
      value += BigInt(buf[i]!) << (8n * BigInt(i));
    }
    if (value <= 0n) return null;
    return value.toString(10);
  } catch {
    return null;
  }
}

function decodeTitleSegment(segment: string): string {
  const plusAsSpace = segment.replace(/\+/g, " ");
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    return plusAsSpace;
  }
}

export function parseConfluenceUrl(rawUrl: string): ParsedPageRef | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  // 1. /pages/viewpage.action?pageId=12345
  const pageIdParam = parsed.searchParams.get("pageId");
  if (pageIdParam && /^\d+$/.test(pageIdParam)) {
    return { kind: "id", pageId: pageIdParam };
  }

  // Also check spaceKey + title query form: /pages/viewpage.action?spaceKey=ENG&title=Foo
  const spaceKeyParam = parsed.searchParams.get("spaceKey");
  const titleParam = parsed.searchParams.get("title");
  if (spaceKeyParam && titleParam) {
    return {
      kind: "spaceTitle",
      spaceKey: spaceKeyParam,
      title: decodeTitleSegment(titleParam),
    };
  }

  const pathname = parsed.pathname;

  // 2. /spaces/SPACE/pages/12345(/Title) or /spaces/SPACE/blog/YYYY/MM/DD/12345(/Title)
  const spacePagesMatch = pathname.match(/\/spaces\/([^/]+)\/(?:pages|blog\/\d{4}\/\d{2}\/\d{2})\/(\d+)(?:\/|$)/);
  if (spacePagesMatch) {
    return {
      kind: "id",
      spaceKey: decodeURIComponent(spacePagesMatch[1]!),
      pageId: spacePagesMatch[2]!,
    };
  }

  // 3. /x/<tinySlug>
  const tinyMatch = pathname.match(/\/x\/([^/?#]+)\/?$/);
  if (tinyMatch) {
    const slug = tinyMatch[1]!;
    return {
      kind: "tinyLink",
      slug,
      decodedPageId: decodeTinyLink(slug),
      url: parsed.toString(),
    };
  }

  // 4. /display/SPACE/YYYY/MM/DD/Blog+Title or /display/SPACE/Page+Title
  const displayBlogMatch = pathname.match(/\/display\/([^/]+)\/\d{4}\/\d{2}\/\d{2}\/([^/?#]+)\/?$/);
  if (displayBlogMatch) {
    return {
      kind: "spaceTitle",
      spaceKey: decodeURIComponent(displayBlogMatch[1]!),
      title: decodeTitleSegment(displayBlogMatch[2]!),
      contentType: "blogpost",
    };
  }

  const displayMatch = pathname.match(/\/display\/([^/]+)\/([^/?#]+)\/?$/);
  if (displayMatch) {
    return {
      kind: "spaceTitle",
      spaceKey: decodeURIComponent(displayMatch[1]!),
      title: decodeTitleSegment(displayMatch[2]!),
      contentType: "page",
    };
  }

  return null;
}
