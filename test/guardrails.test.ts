import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { applyStorageEdits, assertMacroSafeOverwrite, assertWriteAllowed } from "../src/guardrails.ts";
import { ConfluenceConfigError, ConfluencePermissionError, type ToolContext } from "../src/types.ts";

test("assertWriteAllowed enforces readOnly, allowedSpaces, confirmWrites, and headless safety", async () => {
  const baseCfg = loadConfig("/tmp/none", {}, "/tmp/none");

  const interactiveAccept: ToolContext = {
    cwd: "/tmp",
    hasUI: true,
    confirm: async () => true,
  };
  const interactiveDecline: ToolContext = {
    cwd: "/tmp",
    hasUI: true,
    confirm: async () => false,
  };
  const headless: ToolContext = { cwd: "/tmp", hasUI: false };

  await assert.rejects(
    () =>
      assertWriteAllowed(
        { ...baseCfg, readOnly: true },
        { spaceKey: "ENG", title: "Doc", action: "create page", preview: "..." },
        interactiveAccept,
      ),
    ConfluencePermissionError,
  );

  await assert.rejects(
    () =>
      assertWriteAllowed(
        { ...baseCfg, allowedSpaces: ["DOCS"] },
        { spaceKey: "ENG", title: "Doc", action: "create page", preview: "..." },
        interactiveAccept,
      ),
    ConfluencePermissionError,
  );

  await assert.doesNotThrow(async () =>
    assertWriteAllowed(
      { ...baseCfg, allowedSpaces: ["eng"] },
      { spaceKey: "ENG", title: "Doc", action: "create page", preview: "..." },
      interactiveAccept,
    ),
  );

  await assert.rejects(
    () =>
      assertWriteAllowed(
        baseCfg,
        { spaceKey: "ENG", title: "Doc", action: "create page", preview: "..." },
        interactiveDecline,
      ),
    ConfluencePermissionError,
  );

  await assert.rejects(
    () =>
      assertWriteAllowed(
        baseCfg,
        { spaceKey: "ENG", title: "Doc", action: "create page", preview: "..." },
        headless,
      ),
    ConfluencePermissionError,
  );

  await assert.doesNotThrow(async () =>
    assertWriteAllowed(
      { ...baseCfg, allowHeadlessWrites: true },
      { spaceKey: "ENG", title: "Doc", action: "create page", preview: "..." },
      headless,
    ),
  );
});

test("assertMacroSafeOverwrite blocks Markdown overwrite of macro pages unless forced or storage format", () => {
  const macroPage = '<p>Hello</p><ac:structured-macro ac:name="jira"></ac:structured-macro>';
  assert.throws(() => assertMacroSafeOverwrite(macroPage, "markdown", false), ConfluencePermissionError);
  assert.doesNotThrow(() => assertMacroSafeOverwrite(macroPage, "markdown", true));
  assert.doesNotThrow(() => assertMacroSafeOverwrite(macroPage, "storage", false));
});

test("applyStorageEdits validates unique matches and supports replaceAll", () => {
  const xml = "<p>foo</p><p>bar</p><p>foo</p>";
  assert.throws(
    () => applyStorageEdits(xml, [{ find: "<p>missing</p>", replace: "<p>x</p>" }]),
    ConfluenceConfigError,
  );
  assert.throws(
    () => applyStorageEdits(xml, [{ find: "<p>foo</p>", replace: "<p>baz</p>" }]),
    ConfluenceConfigError,
  );

  const unique = applyStorageEdits(xml, [{ find: "<p>bar</p>", replace: "<p>BAR</p>" }]);
  assert.equal(unique.updated, "<p>foo</p><p>BAR</p><p>foo</p>");

  const all = applyStorageEdits(xml, [{ find: "<p>foo</p>", replace: "<p>baz</p>", replaceAll: true }]);
  assert.equal(all.updated, "<p>baz</p><p>bar</p><p>baz</p>");
});
