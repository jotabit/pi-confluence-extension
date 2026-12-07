import { ConfluenceConfigError, type ContentType, type ResolvedConfluenceConfig, type SearchSortBy } from "./types.ts";

export interface SearchQueryInput {
  query?: string;
  cql?: string;
  titleOnly?: boolean;
  spaceKeys?: string[];
  ancestorId?: string;
  labels?: string[];
  updatedAfter?: string;
  types?: ContentType[];
  sortBy?: SearchSortBy;
  includePersonalSpaces?: boolean;
}

const VALID_TYPES = new Set<ContentType>(["page", "blogpost", "comment", "attachment"]);

export function escapeCqlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatCqlStringList(values: string[]): string {
  return values.map((v) => `"${escapeCqlString(v)}"`).join(", ");
}

/**
 * Normalizes `updatedAfter` inputs (`YYYY-MM-DD`, ISO 8601 timestamp, or relative
 * offsets like `-30d`, `-12w`, `-6m`, `-1y`) to a `YYYY-MM-DD` date string that
 * Confluence Server CQL `lastModified >= "..."` evaluates reliably.
 */
export function resolveUpdatedAfterDate(raw: string, now: Date = new Date()): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  const relMatch = trimmed.match(/^-(\d+)([dwmy])$/i);
  if (relMatch) {
    const amount = Number.parseInt(relMatch[1]!, 10);
    const unit = relMatch[2]!.toLowerCase();
    const dt = new Date(now.getTime());
    if (unit === "d") dt.setUTCDate(dt.getUTCDate() - amount);
    else if (unit === "w") dt.setUTCDate(dt.getUTCDate() - amount * 7);
    else if (unit === "m") dt.setUTCMonth(dt.getUTCMonth() - amount);
    else if (unit === "y") dt.setUTCFullYear(dt.getUTCFullYear() - amount);
    return dt.toISOString().slice(0, 10);
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new ConfluenceConfigError(
      `Invalid updatedAfter date "${raw}". Use YYYY-MM-DD, ISO date, or relative offset like -30d / -12w.`,
    );
  }
  return parsed.toISOString().slice(0, 10);
}

export function buildSearchCql(
  input: SearchQueryInput,
  config: ResolvedConfluenceConfig,
  now: Date = new Date(),
): string {
  const sortBy = input.sortBy ?? "relevance";

  if (input.cql && input.cql.trim() !== "") {
    const raw = input.cql.trim();
    if (sortBy === "lastmodified" && !/\border\s+by\b/i.test(raw)) {
      return `${raw} order by lastmodified desc`;
    }
    return raw;
  }

  const clauses: string[] = [];

  // 1. Content types
  const types = (input.types && input.types.length > 0 ? input.types : ["page", "blogpost"]).filter(
    (t) => VALID_TYPES.has(t),
  );
  if (types.length === 0) {
    throw new ConfluenceConfigError("At least one valid content type (page, blogpost, comment, attachment) is required.");
  }
  if (types.length === 1) {
    clauses.push(`type = ${types[0]}`);
  } else {
    clauses.push(`type in (${types.join(", ")})`);
  }

  // 2. Text / title query
  const q = input.query?.trim();
  if (q) {
    const escaped = escapeCqlString(q);
    if (input.titleOnly) {
      clauses.push(`title ~ "${escaped}"`);
    } else {
      clauses.push(`(title ~ "${escaped}" OR text ~ "${escaped}")`);
    }
  }

  // 3. Space scoping & noise filtering
  const spaceKeys = input.spaceKeys?.map((s) => s.trim()).filter(Boolean) ?? [];
  if (spaceKeys.length === 1) {
    clauses.push(`space = "${escapeCqlString(spaceKeys[0]!)}"`);
  } else if (spaceKeys.length > 1) {
    clauses.push(`space in (${formatCqlStringList(spaceKeys)})`);
  } else {
    const excludePersonal =
      input.includePersonalSpaces !== undefined
        ? !input.includePersonalSpaces
        : config.excludePersonalSpaces;
    if (excludePersonal) {
      clauses.push(`space.type = "global"`);
    }
    if (config.excludedSpaces.length === 1) {
      clauses.push(`space != "${escapeCqlString(config.excludedSpaces[0]!)}"`);
    } else if (config.excludedSpaces.length > 1) {
      clauses.push(`space not in (${formatCqlStringList(config.excludedSpaces)})`);
    }
  }

  // 4. Ancestor subtree filter
  if (input.ancestorId && input.ancestorId.trim() !== "") {
    const cleanId = input.ancestorId.trim();
    if (!/^\d+$/.test(cleanId)) {
      throw new ConfluenceConfigError(`Invalid ancestorId "${input.ancestorId}": expected numeric page ID.`);
    }
    clauses.push(`ancestor = ${cleanId}`);
  }

  // 5. Labels filter
  const labels = input.labels?.map((l) => l.trim()).filter(Boolean) ?? [];
  if (labels.length === 1) {
    clauses.push(`label = "${escapeCqlString(labels[0]!)}"`);
  } else if (labels.length > 1) {
    clauses.push(`label in (${formatCqlStringList(labels)})`);
  }

  // 6. Recency filter
  if (input.updatedAfter && input.updatedAfter.trim() !== "") {
    const dateStr = resolveUpdatedAfterDate(input.updatedAfter, now);
    clauses.push(`lastModified >= "${dateStr}"`);
  }

  let cql = clauses.join(" AND ");
  if (sortBy === "lastmodified") {
    cql += " order by lastmodified desc";
  }
  return cql;
}
