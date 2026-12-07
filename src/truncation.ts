import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;

export interface TruncationOptions {
  maxLines?: number;
  maxBytes?: number;
  prefix?: string;
  extension?: string;
  headingOutline?: string;
  tempDir?: string;
}

export interface TruncationResult {
  content: string;
  truncated: boolean;
  totalLines: number;
  shownLines: number;
  totalBytes: number;
  shownBytes: number;
  tempFilePath?: string;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function truncateWithSpill(text: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = text.split("\n");
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content: text,
      truncated: false,
      totalLines,
      shownLines: totalLines,
      totalBytes,
      shownBytes: totalBytes,
    };
  }

  const keptLines: string[] = [];
  let currentBytes = 0;

  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const line = lines[i]!;
    const separatorBytes = i === 0 ? 0 : 1; // "\n"
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (currentBytes + separatorBytes + lineBytes > maxBytes) {
      if (i === 0) {
        // First line alone exceeds maxBytes: slice cleanly by UTF-8 bytes
        const buf = Buffer.from(line, "utf8").subarray(0, maxBytes);
        const sliced = buf.toString("utf8");
        keptLines.push(sliced);
        currentBytes = Buffer.byteLength(sliced, "utf8");
      }
      break;
    }
    keptLines.push(line);
    currentBytes += separatorBytes + lineBytes;
  }

  const baseTempDir = options.tempDir ?? path.join(os.tmpdir(), "pi-confluence");
  fs.mkdirSync(baseTempDir, { recursive: true });
  const prefix = (options.prefix ?? "output").replace(/[^a-zA-Z0-9_-]/g, "-");
  const ext = (options.extension ?? "md").replace(/[^a-zA-Z0-9]/g, "");
  const suffix = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tempFilePath = path.join(baseTempDir, `${prefix}-${suffix}.${ext}`);
  fs.writeFileSync(tempFilePath, text, "utf8");

  const shownLines = keptLines.length;
  const footerParts = [
    "",
    "---",
    `[Output truncated: showing ${shownLines}/${totalLines} lines (${formatBytes(currentBytes)}/${formatBytes(totalBytes)}).]`,
    `[Full content saved to: ${tempFilePath} — use the \`read\` tool with offset/limit to inspect further.]`,
  ];
  if (options.headingOutline) {
    footerParts.push("", "### Heading Outline", options.headingOutline);
  }

  return {
    content: keptLines.join("\n") + "\n" + footerParts.join("\n"),
    truncated: true,
    totalLines,
    shownLines,
    totalBytes,
    shownBytes: currentBytes,
    tempFilePath,
  };
}
