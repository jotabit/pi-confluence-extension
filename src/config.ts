import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ConfluenceConfigError,
  type ConfigSourceInfo,
  type ConfluenceFileConfig,
  type ResolvedConfluenceConfig,
} from "./types.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function parseBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
}

function parseCsv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function normalizeSpaceList(list: string[] | undefined): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of list) {
    const trimmed = String(item).trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function readJsonConfigFile(filePath: string): ConfluenceFileConfig | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfluenceConfigError(`Failed to read config file ${filePath}: ${msg}`);
  }
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Config root must be a JSON object");
    }
    return parsed as ConfluenceFileConfig;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfluenceConfigError(`Invalid JSON in config file ${filePath}: ${msg}`);
  }
}

export function loadConfig(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): ResolvedConfluenceConfig {
  const globalPath = path.join(homeDir, ".pi", "agent", "confluence.json");
  const projectPath = path.join(cwd, ".pi", "confluence.json");

  const globalCfg = readJsonConfigFile(globalPath);
  const projectCfg = readJsonConfigFile(projectPath);

  const merged: ConfluenceFileConfig = {
    ...(globalCfg ?? {}),
    ...(projectCfg ?? {}),
  };

  const sources: ConfigSourceInfo = {
    globalConfigPath: globalCfg ? globalPath : undefined,
    projectConfigPath: projectCfg ? projectPath : undefined,
    envOverrides: [],
  };

  const trackEnv = (name: string) => {
    if (env[name] !== undefined && env[name] !== "") {
      sources.envOverrides.push(name);
    }
  };

  let url = merged.url ? normalizeUrl(merged.url) : "";
  if (env.CONFLUENCE_URL !== undefined && env.CONFLUENCE_URL.trim() !== "") {
    url = normalizeUrl(env.CONFLUENCE_URL);
    trackEnv("CONFLUENCE_URL");
  }

  let pat = merged.pat ? merged.pat.trim() : "";
  if (env.CONFLUENCE_PAT !== undefined && env.CONFLUENCE_PAT.trim() !== "") {
    pat = env.CONFLUENCE_PAT.trim();
    trackEnv("CONFLUENCE_PAT");
  }

  let defaultSpace = merged.defaultSpace?.trim() || undefined;
  if (env.CONFLUENCE_DEFAULT_SPACE !== undefined && env.CONFLUENCE_DEFAULT_SPACE.trim() !== "") {
    defaultSpace = env.CONFLUENCE_DEFAULT_SPACE.trim();
    trackEnv("CONFLUENCE_DEFAULT_SPACE");
  }

  let allowedSpaces = normalizeSpaceList(merged.allowedSpaces);
  const envAllowed = parseCsv(env.CONFLUENCE_ALLOWED_SPACES);
  if (envAllowed !== undefined && env.CONFLUENCE_ALLOWED_SPACES !== undefined) {
    allowedSpaces = normalizeSpaceList(envAllowed);
    trackEnv("CONFLUENCE_ALLOWED_SPACES");
  }

  let excludedSpaces = normalizeSpaceList(merged.excludedSpaces);
  const envExcluded = parseCsv(env.CONFLUENCE_EXCLUDED_SPACES);
  if (envExcluded !== undefined && env.CONFLUENCE_EXCLUDED_SPACES !== undefined) {
    excludedSpaces = normalizeSpaceList(envExcluded);
    trackEnv("CONFLUENCE_EXCLUDED_SPACES");
  }

  let excludePersonalSpaces = merged.excludePersonalSpaces ?? true;
  const envExcludePersonal = parseBool(env.CONFLUENCE_EXCLUDE_PERSONAL_SPACES);
  if (envExcludePersonal !== undefined) {
    excludePersonalSpaces = envExcludePersonal;
    trackEnv("CONFLUENCE_EXCLUDE_PERSONAL_SPACES");
  }

  let readOnly = merged.readOnly ?? false;
  const envReadOnly = parseBool(env.CONFLUENCE_READ_ONLY);
  if (envReadOnly !== undefined) {
    readOnly = envReadOnly;
    trackEnv("CONFLUENCE_READ_ONLY");
  }

  let confirmWrites = merged.confirmWrites ?? true;
  const envConfirmWrites = parseBool(env.CONFLUENCE_CONFIRM_WRITES);
  if (envConfirmWrites !== undefined) {
    confirmWrites = envConfirmWrites;
    trackEnv("CONFLUENCE_CONFIRM_WRITES");
  }

  let allowHeadlessWrites = merged.allowHeadlessWrites ?? false;
  const envAllowHeadless = parseBool(env.CONFLUENCE_ALLOW_HEADLESS_WRITES);
  if (envAllowHeadless !== undefined) {
    allowHeadlessWrites = envAllowHeadless;
    trackEnv("CONFLUENCE_ALLOW_HEADLESS_WRITES");
  }

  let timeoutMs =
    typeof merged.timeoutMs === "number" && merged.timeoutMs > 0
      ? merged.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const envTimeout = parsePositiveInt(env.CONFLUENCE_TIMEOUT_MS);
  if (envTimeout !== undefined && envTimeout > 0) {
    timeoutMs = envTimeout;
    trackEnv("CONFLUENCE_TIMEOUT_MS");
  }

  let maxRetries =
    typeof merged.maxRetries === "number" && merged.maxRetries >= 0
      ? merged.maxRetries
      : DEFAULT_MAX_RETRIES;
  const envRetries = parsePositiveInt(env.CONFLUENCE_MAX_RETRIES);
  if (envRetries !== undefined) {
    maxRetries = envRetries;
    trackEnv("CONFLUENCE_MAX_RETRIES");
  }

  let caCertPath = merged.caCertPath?.trim() || undefined;
  if (env.CONFLUENCE_CA_CERT_PATH !== undefined && env.CONFLUENCE_CA_CERT_PATH.trim() !== "") {
    caCertPath = env.CONFLUENCE_CA_CERT_PATH.trim();
    trackEnv("CONFLUENCE_CA_CERT_PATH");
  }

  let insecureSkipVerify = merged.insecureSkipVerify ?? false;
  const envInsecure = parseBool(env.CONFLUENCE_INSECURE_SKIP_VERIFY);
  if (envInsecure !== undefined) {
    insecureSkipVerify = envInsecure;
    trackEnv("CONFLUENCE_INSECURE_SKIP_VERIFY");
  }

  let maxDownloadBytes =
    typeof merged.maxDownloadBytes === "number" && merged.maxDownloadBytes > 0
      ? merged.maxDownloadBytes
      : DEFAULT_MAX_DOWNLOAD_BYTES;
  const envMaxDownload = parsePositiveInt(env.CONFLUENCE_MAX_DOWNLOAD_BYTES);
  if (envMaxDownload !== undefined && envMaxDownload > 0) {
    maxDownloadBytes = envMaxDownload;
    trackEnv("CONFLUENCE_MAX_DOWNLOAD_BYTES");
  }

  return {
    url,
    pat,
    defaultSpace,
    allowedSpaces,
    excludedSpaces,
    excludePersonalSpaces,
    readOnly,
    confirmWrites,
    allowHeadlessWrites,
    timeoutMs,
    maxRetries,
    caCertPath,
    insecureSkipVerify,
    maxDownloadBytes,
    sources,
  };
}

export function validateConnectionConfig(config: ResolvedConfluenceConfig): void {
  const missing: string[] = [];
  if (!config.url) missing.push("CONFLUENCE_URL (or url in confluence.json)");
  if (!config.pat) missing.push("CONFLUENCE_PAT (or pat in confluence.json)");

  if (missing.length > 0) {
    throw new ConfluenceConfigError(
      `Missing Confluence configuration: ${missing.join(", ")}. Set environment variables or configure ~/.pi/agent/confluence.json / .pi/confluence.json.`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(config.url);
  } catch {
    throw new ConfluenceConfigError(`Invalid Confluence URL: "${config.url}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfluenceConfigError(
      `Unsupported Confluence URL protocol "${parsed.protocol}". Expected http: or https:.`,
    );
  }
}

export function maskSecret(secret: string): string {
  if (!secret) return "(not set)";
  if (secret.length <= 4) return "****";
  return `***${secret.slice(-4)} (len ${secret.length})`;
}

export function formatSafeConfig(config: ResolvedConfluenceConfig): string {
  const lines = [
    `url: ${config.url || "(not set)"}`,
    `pat: ${maskSecret(config.pat)}`,
    `defaultSpace: ${config.defaultSpace ?? "(none)"}`,
    `allowedSpaces: ${config.allowedSpaces.length > 0 ? config.allowedSpaces.join(", ") : "(all)"}`,
    `excludedSpaces: ${config.excludedSpaces.length > 0 ? config.excludedSpaces.join(", ") : "(none)"}`,
    `excludePersonalSpaces: ${config.excludePersonalSpaces}`,
    `readOnly: ${config.readOnly}`,
    `confirmWrites: ${config.confirmWrites}`,
    `allowHeadlessWrites: ${config.allowHeadlessWrites}`,
    `timeoutMs: ${config.timeoutMs}`,
    `maxRetries: ${config.maxRetries}`,
    `caCertPath: ${config.caCertPath ?? "(default / NODE_EXTRA_CA_CERTS)"}`,
    `insecureSkipVerify: ${config.insecureSkipVerify}`,
    `maxDownloadBytes: ${config.maxDownloadBytes}`,
    `sources:`,
    `  global: ${config.sources.globalConfigPath ?? "(none)"}`,
    `  project: ${config.sources.projectConfigPath ?? "(none)"}`,
    `  env: ${config.sources.envOverrides.length > 0 ? config.sources.envOverrides.join(", ") : "(none)"}`,
  ];
  return lines.join("\n");
}
