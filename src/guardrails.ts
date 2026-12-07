import { detectMacros } from "./converter.ts";
import {
  ConfluenceConfigError,
  ConfluencePermissionError,
  type PageReadFormat,
  type ResolvedConfluenceConfig,
  type StorageEdit,
  type ToolContext,
} from "./types.ts";

export interface WriteGuardParams {
  spaceKey: string;
  title: string;
  action: string;
  preview: string;
}

export async function assertWriteAllowed(
  config: ResolvedConfluenceConfig,
  params: WriteGuardParams,
  ctx: ToolContext,
): Promise<void> {
  if (config.readOnly) {
    throw new ConfluencePermissionError(
      `Write blocked: Confluence extension is configured in readOnly mode (action: ${params.action}).`,
    );
  }

  if (config.allowedSpaces.length > 0) {
    const allowed = new Set(config.allowedSpaces.map((s) => s.toUpperCase()));
    if (!allowed.has(params.spaceKey.toUpperCase())) {
      throw new ConfluencePermissionError(
        `Write blocked: space "${params.spaceKey}" is not in allowedSpaces (${config.allowedSpaces.join(", ")}).`,
      );
    }
  }

  if (!config.confirmWrites) {
    return;
  }

  if (!ctx.hasUI || !ctx.confirm) {
    if (config.allowHeadlessWrites) {
      return;
    }
    throw new ConfluencePermissionError(
      `Write blocked in non-interactive/headless mode (${params.action} on [${params.spaceKey}] "${params.title}"). Set allowHeadlessWrites: true or confirmWrites: false to allow.`,
    );
  }

  const confirmTitle = `Confluence ${params.action}`;
  const confirmBody = [
    `Space: ${params.spaceKey}`,
    `Page: ${params.title}`,
    "",
    params.preview,
  ].join("\n");

  const ok = await ctx.confirm(confirmTitle, confirmBody);
  if (!ok) {
    throw new ConfluencePermissionError(`Write cancelled by user (${params.action}).`);
  }
}

export function assertMacroSafeOverwrite(
  existingStorage: string,
  format: PageReadFormat,
  force: boolean,
): void {
  if (format !== "markdown" || force) {
    return;
  }
  const inspection = detectMacros(existingStorage);
  if (!inspection.hasProtectedContent) {
    return;
  }

  const features: string[] = [];
  if (inspection.macroNames.length > 0) {
    features.push(`macros (${inspection.macroNames.join(", ")})`);
  }
  if (inspection.hasLayouts) {
    features.push("Confluence page layouts (<ac:layout>)");
  }
  if (inspection.hasResourceLinks) {
    features.push("Confluence resource links/attachments (<ri:...>)");
  }

  throw new ConfluencePermissionError(
    `Refusing Markdown full-body overwrite because this page contains ${features.join(", ")} that Markdown conversion cannot round-trip losslessly. Re-read with format: "storage" and update using either targeted \`edits\` or \`format: "storage"\`, or pass \`force: true\` to intentionally replace them.`,
  );
}

export function applyStorageEdits(
  storageXhtml: string,
  edits: StorageEdit[],
): { updated: string; summary: string[] } {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new ConfluenceConfigError("edits array must contain at least one { find, replace } item.");
  }

  let current = storageXhtml;
  const summary: string[] = [];

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    if (!edit.find || edit.find.length === 0) {
      throw new ConfluenceConfigError(`Edit #${i + 1} has an empty \`find\` string.`);
    }

    const firstIdx = current.indexOf(edit.find);
    if (firstIdx === -1) {
      throw new ConfluenceConfigError(
        `Edit #${i + 1} could not find target text in storage XHTML: ${JSON.stringify(edit.find.slice(0, 120))}`,
      );
    }

    const secondIdx = current.indexOf(edit.find, firstIdx + edit.find.length);
    if (secondIdx !== -1 && !edit.replaceAll) {
      throw new ConfluenceConfigError(
        `Edit #${i + 1} matched multiple occurrences of ${JSON.stringify(edit.find.slice(0, 120))}. Provide more surrounding context or set replaceAll: true.`,
      );
    }

    if (edit.replaceAll) {
      const count = current.split(edit.find).length - 1;
      current = current.split(edit.find).join(edit.replace);
      summary.push(`Replaced ${count} occurrence(s) of ${JSON.stringify(edit.find.slice(0, 60))}`);
    } else {
      current =
        current.slice(0, firstIdx) + edit.replace + current.slice(firstIdx + edit.find.length);
      summary.push(`Replaced ${JSON.stringify(edit.find.slice(0, 60))}`);
    }
  }

  return { updated: current, summary };
}

export function buildCompactDiffPreview(before: string, after: string, maxLines = 18): string {
  if (before === after) return "(no body changes)";
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  const out: string[] = [];

  let i = 0;
  while (i < beforeLines.length && i < afterLines.length && beforeLines[i] === afterLines[i]) {
    i++;
  }

  const contextStart = Math.max(0, i - 1);
  if (contextStart > 0) out.push("...");
  for (let k = contextStart; k < i; k++) {
    out.push(`  ${beforeLines[k]}`);
  }

  const removed = beforeLines.slice(i, i + Math.ceil(maxLines / 2));
  const added = afterLines.slice(i, i + Math.ceil(maxLines / 2));

  for (const line of removed) {
    if (out.length >= maxLines) break;
    out.push(`- ${line.slice(0, 160)}`);
  }
  for (const line of added) {
    if (out.length >= maxLines) break;
    out.push(`+ ${line.slice(0, 160)}`);
  }
  if (beforeLines.length - i > removed.length || afterLines.length - i > added.length) {
    out.push("... (truncated preview)");
  }

  return out.join("\n");
}
