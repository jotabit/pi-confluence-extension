import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { handleListSpaces, handleSearch, handleSlashCommand } from "../src/handlers.ts";
import type { ToolContext } from "../src/types.ts";

const enabled = process.env.CONFLUENCE_LIVE_TEST === "1";

test("live Confluence Server smoke test (read-only)", { skip: !enabled }, async () => {
  const config = loadConfig(process.cwd());
  const ctx: ToolContext = { cwd: process.cwd(), hasUI: false };

  const whoami = await handleSlashCommand("whoami", config, ctx);
  assert.ok(whoami.startsWith("Authenticated to "), whoami);

  const spaces = await handleListSpaces({ limit: 5 }, config, ctx);
  assert.ok(spaces.text.includes("## Confluence Spaces"));

  const search = await handleSearch({ query: "a", limit: 3 }, config, ctx);
  assert.ok(search.text.includes("## Confluence Search Results"));
});
