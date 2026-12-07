import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { truncateWithSpill } from "../src/truncation.ts";

test("truncateWithSpill passes through short text and spills large text to temp file", () => {
  const small = truncateWithSpill("hello\nworld", { maxLines: 10, maxBytes: 1024 });
  assert.equal(small.truncated, false);
  assert.equal(small.content, "hello\nworld");
  assert.equal(small.tempFilePath, undefined);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conf-trunc-"));
  const bigLines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}: ${"x".repeat(40)}`);
  const bigText = bigLines.join("\n");

  const res = truncateWithSpill(bigText, {
    maxLines: 20,
    maxBytes: 1000,
    prefix: "page-123",
    extension: "md",
    headingOutline: "- # Title (line 1)",
    tempDir: tmpDir,
  });

  assert.equal(res.truncated, true);
  assert.ok(res.shownLines <= 20);
  assert.ok(res.shownBytes <= 1000);
  assert.ok(res.tempFilePath && fs.existsSync(res.tempFilePath));
  assert.equal(fs.readFileSync(res.tempFilePath, "utf8"), bigText);
  assert.ok(res.content.includes("### Heading Outline"));
  assert.ok(res.content.includes(res.tempFilePath));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
