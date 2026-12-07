import assert from "node:assert/strict";
import test from "node:test";
import { buildWebUrl, decodeTinyLink, joinConfluenceUrl, parseConfluenceUrl } from "../src/url.ts";

test("joinConfluenceUrl preserves context path and avoids duplication", () => {
  assert.equal(
    joinConfluenceUrl("https://wiki.corp.local/confluence", "/rest/api/search", { limit: 10, cql: "type=page" }),
    "https://wiki.corp.local/confluence/rest/api/search?limit=10&cql=type%3Dpage",
  );
  assert.equal(
    joinConfluenceUrl("https://wiki.corp.local/confluence/", "/confluence/display/ENG/Runbook"),
    "https://wiki.corp.local/confluence/display/ENG/Runbook",
  );
  assert.equal(
    buildWebUrl("https://wiki.corp.local/confluence", "/display/ENG/Home", "42"),
    "https://wiki.corp.local/confluence/display/ENG/Home",
  );
  assert.equal(
    buildWebUrl("https://wiki.corp.local/confluence", undefined, "42"),
    "https://wiki.corp.local/confluence/pages/viewpage.action?pageId=42",
  );
});

test("decodeTinyLink decodes Confluence little-endian base64url slugs", () => {
  // Encode 123456789 (0x075BCD15) in little-endian 4 bytes -> [0x15, 0xCD, 0x5B, 0x07] -> base64 "Fc1bBw==" -> "Fc1bBw"
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(123456789, 0);
  const slug = buf.toString("base64").replace(/\//g, "-").replace(/\+/g, "_").replace(/=+$/, "");
  assert.equal(decodeTinyLink(slug), "123456789");

  // Single-byte ID 42
  const buf2 = Buffer.from([42, 0, 0, 0]);
  assert.equal(decodeTinyLink(buf2.toString("base64").replace(/=+$/, "")), "42");
});

test("parseConfluenceUrl parses viewpage, spaces, display, blogpost, and tiny links", () => {
  assert.deepEqual(parseConfluenceUrl("https://wiki.corp.local/confluence/pages/viewpage.action?pageId=98765"), {
    kind: "id",
    pageId: "98765",
  });

  assert.deepEqual(
    parseConfluenceUrl("https://wiki.corp.local/confluence/spaces/ENG/pages/54321/Incident+Runbook"),
    {
      kind: "id",
      spaceKey: "ENG",
      pageId: "54321",
    },
  );

  assert.deepEqual(
    parseConfluenceUrl("https://wiki.corp.local/confluence/display/ENG/Deployment+Guide"),
    {
      kind: "spaceTitle",
      spaceKey: "ENG",
      title: "Deployment Guide",
      contentType: "page",
    },
  );

  assert.deepEqual(
    parseConfluenceUrl("https://wiki.corp.local/confluence/display/ENG/2026/05/12/Release+Notes"),
    {
      kind: "spaceTitle",
      spaceKey: "ENG",
      title: "Release Notes",
      contentType: "blogpost",
    },
  );

  const tiny = parseConfluenceUrl("https://wiki.corp.local/confluence/x/KgAAAA");
  assert.equal(tiny?.kind, "tinyLink");
  if (tiny?.kind === "tinyLink") {
    assert.equal(tiny.decodedPageId, "42");
  }
});
