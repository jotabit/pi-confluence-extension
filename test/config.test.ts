import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatSafeConfig, loadConfig, maskSecret, validateConnectionConfig } from "../src/config.ts";
import { ConfluenceConfigError } from "../src/types.ts";

test("loadConfig applies defaults, global config, project config, and env overrides in order", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conf-cfg-"));
  const homeDir = path.join(tmpRoot, "home");
  const cwd = path.join(tmpRoot, "project");
  fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });

  fs.writeFileSync(
    path.join(homeDir, ".pi", "agent", "confluence.json"),
    JSON.stringify({
      url: "https://wiki.global.local/confluence/",
      pat: "global-secret-1234",
      defaultSpace: "GLOBAL",
      allowedSpaces: ["GLOBAL"],
      excludePersonalSpaces: true,
      timeoutMs: 15000,
    }),
  );

  fs.writeFileSync(
    path.join(cwd, ".pi", "confluence.json"),
    JSON.stringify({
      defaultSpace: "PROJ",
      excludedSpaces: ["ARCHIVE", "OLD"],
      confirmWrites: false,
    }),
  );

  const cfg = loadConfig(
    cwd,
    {
      CONFLUENCE_URL: "https://wiki.env.local/confluence///",
      CONFLUENCE_PAT: "env-pat-9876",
      CONFLUENCE_ALLOWED_SPACES: "ENG, DOCS",
      CONFLUENCE_EXCLUDE_PERSONAL_SPACES: "false",
      CONFLUENCE_READ_ONLY: "true",
    },
    homeDir,
  );

  assert.equal(cfg.url, "https://wiki.env.local/confluence");
  assert.equal(cfg.pat, "env-pat-9876");
  assert.equal(cfg.defaultSpace, "PROJ");
  assert.deepEqual(cfg.allowedSpaces, ["ENG", "DOCS"]);
  assert.deepEqual(cfg.excludedSpaces, ["ARCHIVE", "OLD"]);
  assert.equal(cfg.excludePersonalSpaces, false);
  assert.equal(cfg.confirmWrites, false);
  assert.equal(cfg.readOnly, true);
  assert.equal(cfg.timeoutMs, 15000);
  assert.ok(cfg.sources.globalConfigPath?.endsWith("confluence.json"));
  assert.ok(cfg.sources.projectConfigPath?.endsWith("confluence.json"));
  assert.ok(cfg.sources.envOverrides.includes("CONFLUENCE_PAT"));

  const safeText = formatSafeConfig(cfg);
  assert.ok(!safeText.includes("env-pat-9876"));
  assert.ok(safeText.includes("***9876"));

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("validateConnectionConfig rejects missing or invalid url/pat", () => {
  const empty = loadConfig("/tmp/nonexistent-dir", {}, "/tmp/nonexistent-home");
  assert.throws(() => validateConnectionConfig(empty), ConfluenceConfigError);

  assert.throws(
    () => validateConnectionConfig({ ...empty, url: "ftp://bad.local", pat: "abc" }),
    ConfluenceConfigError,
  );

  assert.doesNotThrow(() =>
    validateConnectionConfig({ ...empty, url: "https://wiki.local/confluence", pat: "token" }),
  );
  assert.equal(maskSecret("abcdef1234"), "***1234 (len 10)");
  assert.equal(maskSecret("ab"), "****");
});
