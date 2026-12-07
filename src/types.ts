export type ContentType = "page" | "blogpost" | "comment" | "attachment";
export type PageReadFormat = "markdown" | "storage";
export type SearchSortBy = "relevance" | "lastmodified";

export interface ConfluenceFileConfig {
  url?: string;
  pat?: string;
  defaultSpace?: string;
  allowedSpaces?: string[];
  excludedSpaces?: string[];
  excludePersonalSpaces?: boolean;
  readOnly?: boolean;
  confirmWrites?: boolean;
  allowHeadlessWrites?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  caCertPath?: string;
  insecureSkipVerify?: boolean;
  maxDownloadBytes?: number;
}

export interface ConfigSourceInfo {
  globalConfigPath?: string;
  projectConfigPath?: string;
  envOverrides: string[];
}

export interface ResolvedConfluenceConfig {
  url: string;
  pat: string;
  defaultSpace?: string;
  allowedSpaces: string[];
  excludedSpaces: string[];
  excludePersonalSpaces: boolean;
  readOnly: boolean;
  confirmWrites: boolean;
  allowHeadlessWrites: boolean;
  timeoutMs: number;
  maxRetries: number;
  caCertPath?: string;
  insecureSkipVerify: boolean;
  maxDownloadBytes: number;
  sources: ConfigSourceInfo;
}

export interface ToolContext {
  cwd: string;
  hasUI: boolean;
  signal?: AbortSignal;
  confirm?: (title: string, message: string) => Promise<boolean>;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  onUpdate?: (text: string) => void;
}

export interface ToolOutput {
  text: string;
  details: Record<string, unknown>;
}

export interface ConfluenceUser {
  type?: string;
  username?: string;
  userKey?: string;
  displayName?: string;
  email?: string;
  profilePicture?: { path?: string };
}

export interface ConfluenceSpace {
  id?: number;
  key: string;
  name: string;
  type?: string;
  homepage?: { id?: string; title?: string };
  description?: { plain?: { value?: string } };
  _links?: { webui?: string };
}

export interface ConfluenceAncestor {
  id: string;
  title: string;
  type?: string;
}

export interface ConfluenceLabel {
  prefix?: string;
  name: string;
  id?: string;
}

export interface ConfluenceVersion {
  number: number;
  when?: string;
  message?: string;
  minorEdit?: boolean;
  by?: {
    displayName?: string;
    username?: string;
    userKey?: string;
  };
}

export interface ConfluencePage {
  id: string;
  type: "page" | "blogpost" | string;
  status?: string;
  title: string;
  space?: {
    key?: string;
    name?: string;
    type?: string;
  };
  version?: ConfluenceVersion;
  ancestors?: ConfluenceAncestor[];
  children?: {
    page?: {
      results?: Array<{ id: string; title: string }>;
      size?: number;
    };
  };
  metadata?: {
    labels?: {
      results?: ConfluenceLabel[];
      size?: number;
    };
  };
  body?: {
    storage?: { value: string; representation?: string };
    export_view?: { value: string; representation?: string };
    view?: { value: string; representation?: string };
  };
  _links?: {
    webui?: string;
    tinyui?: string;
    self?: string;
  };
}

export interface ConfluenceSearchItem {
  content?: ConfluencePage & {
    container?: { id?: string; title?: string; type?: string };
  };
  title?: string;
  excerpt?: string;
  url?: string;
  lastModified?: string;
  friendlyLastModified?: string;
  resultParentContainer?: { title?: string; displayUrl?: string };
}

export interface ConfluenceSearchResponse {
  results: ConfluenceSearchItem[];
  start: number;
  limit: number;
  size: number;
  totalSize?: number;
  cqlQuery?: string;
}

export interface ConfluenceComment {
  id: string;
  title?: string;
  type?: string;
  version?: ConfluenceVersion;
  body?: {
    storage?: { value: string };
    view?: { value: string };
  };
  extensions?: {
    location?: "footer" | "inline" | string;
    inlineProperties?: {
      originalSelection?: string;
      markerRef?: string;
    };
    resolution?: {
      status?: string;
    };
  };
  _links?: { webui?: string };
}

export interface ConfluenceAttachment {
  id: string;
  title: string;
  type?: string;
  metadata?: {
    mediaType?: string;
    comment?: string;
  };
  extensions?: {
    mediaType?: string;
    fileSize?: number;
    comment?: string;
  };
  version?: ConfluenceVersion;
  _links?: {
    download?: string;
    webui?: string;
  };
}

export interface PageTreeNode {
  id: string;
  title: string;
  url: string;
  hasChildren?: boolean;
  children: PageTreeNode[];
}

export interface MacroInspection {
  macroNames: string[];
  hasLayouts: boolean;
  hasResourceLinks: boolean;
  hasProtectedContent: boolean;
  hasDynamicTransclusion: boolean;
}

export type ParsedPageRef =
  | { kind: "id"; pageId: string; spaceKey?: string }
  | { kind: "spaceTitle"; spaceKey: string; title: string; contentType?: "page" | "blogpost" }
  | { kind: "tinyLink"; slug: string; decodedPageId: string | null; url: string };

export interface StorageEdit {
  find: string;
  replace: string;
  replaceAll?: boolean;
}

export class ConfluenceError extends Error {
  readonly statusCode?: number;
  readonly code: string;

  constructor(message: string, code = "CONFLUENCE_ERROR", statusCode?: number) {
    super(message);
    this.name = "ConfluenceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ConfluenceConfigError extends ConfluenceError {
  constructor(message: string) {
    super(message, "CONFLUENCE_CONFIG_ERROR");
    this.name = "ConfluenceConfigError";
  }
}

export class ConfluenceAuthError extends ConfluenceError {
  constructor(message: string, statusCode?: number) {
    super(message, "CONFLUENCE_AUTH_ERROR", statusCode);
    this.name = "ConfluenceAuthError";
  }
}

export class ConfluenceNotFoundError extends ConfluenceError {
  constructor(message: string) {
    super(message, "CONFLUENCE_NOT_FOUND", 404);
    this.name = "ConfluenceNotFoundError";
  }
}

export class ConfluenceConflictError extends ConfluenceError {
  constructor(message: string) {
    super(message, "CONFLUENCE_CONFLICT", 409);
    this.name = "ConfluenceConflictError";
  }
}

export class ConfluencePermissionError extends ConfluenceError {
  constructor(message: string, statusCode?: number) {
    super(message, "CONFLUENCE_PERMISSION_ERROR", statusCode);
    this.name = "ConfluencePermissionError";
  }
}
