import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import {
  ConfluenceAuthError,
  ConfluenceConflictError,
  ConfluenceError,
  ConfluenceNotFoundError,
  ConfluencePermissionError,
  type ResolvedConfluenceConfig,
} from "./types.ts";

export interface HttpRequestOptions {
  method?: "GET" | "POST" | "PUT" | "HEAD";
  url: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
  followRedirects?: boolean;
}

export interface HttpResponseData {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function loadCustomCaCertificates(
  config: Pick<ResolvedConfluenceConfig, "caCertPath">,
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  const paths: string[] = [];
  if (config.caCertPath) paths.push(config.caCertPath);
  if (env.NODE_EXTRA_CA_CERTS) paths.push(env.NODE_EXTRA_CA_CERTS);

  if (paths.length === 0) return undefined;

  const extraCerts: string[] = [];
  for (const certPath of paths) {
    const trimmed = certPath.trim();
    if (!trimmed) continue;
    if (!fs.existsSync(trimmed)) {
      throw new ConfluenceError(`CA certificate file not found: ${trimmed}`, "CONFLUENCE_TLS_ERROR");
    }
    extraCerts.push(fs.readFileSync(trimmed, "utf8"));
  }
  if (extraCerts.length === 0) return undefined;
  return [...tls.rootCertificates, ...extraCerts];
}

export function shouldBypassProxy(targetUrl: URL, noProxyRaw?: string): boolean {
  if (!noProxyRaw || noProxyRaw.trim() === "") return false;
  const host = targetUrl.hostname.toLowerCase();
  const port = targetUrl.port || (targetUrl.protocol === "https:" ? "443" : "80");

  const entries = noProxyRaw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  for (const entry of entries) {
    if (entry === "*") return true;
    const [entryHostRaw, entryPort] = entry.split(":");
    if (entryPort && entryPort !== port) continue;
    const entryHost = entryHostRaw ?? "";
    if (!entryHost) continue;

    if (entryHost.startsWith(".")) {
      const bare = entryHost.slice(1);
      if (host === bare || host.endsWith(entryHost)) return true;
    } else if (host === entryHost || host.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

export function getProxyForUrl(targetUrl: URL, env: NodeJS.ProcessEnv = process.env): URL | null {
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (shouldBypassProxy(targetUrl, noProxy)) return null;

  const rawProxy =
    targetUrl.protocol === "https:"
      ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy);

  if (!rawProxy || rawProxy.trim() === "") return null;
  try {
    return new URL(rawProxy.trim());
  } catch {
    throw new ConfluenceError(`Invalid proxy URL: "${rawProxy}"`, "CONFLUENCE_PROXY_ERROR");
  }
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function openConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ConfluenceError("Request aborted", "CONFLUENCE_ABORTED"));
      return;
    }

    const proxyPort = proxyUrl.port
      ? Number.parseInt(proxyUrl.port, 10)
      : proxyUrl.protocol === "https:"
        ? 443
        : 80;

    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };

    const socket = net.connect({ host: proxyUrl.hostname, port: proxyPort });
    const timer = setTimeout(() => {
      finishError(new ConfluenceError(`Proxy CONNECT timed out after ${timeoutMs}ms`, "CONFLUENCE_TIMEOUT"));
    }, timeoutMs);

    const onAbort = () => {
      finishError(new ConfluenceError("Request aborted", "CONFLUENCE_ABORTED"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const authority = targetHost.includes(":") ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
    const proxyAuth = buildProxyAuthHeader(proxyUrl);
    if (proxyAuth) {
      lines.push(`Proxy-Authorization: ${proxyAuth}`);
    }
    lines.push("", "");

    let responseBuffer = Buffer.alloc(0);

    const onData = (chunk: Buffer) => {
      responseBuffer = Buffer.concat([responseBuffer, chunk]);
      const headerEnd = responseBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (responseBuffer.length > 16 * 1024) {
          finishError(new ConfluenceError("Proxy CONNECT response headers too large", "CONFLUENCE_PROXY_ERROR"));
        }
        return;
      }

      const headerText = responseBuffer.subarray(0, headerEnd).toString("latin1");
      const statusLine = headerText.split("\r\n")[0] ?? "";
      const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})\s*(.*)$/);
      const status = match ? Number.parseInt(match[1]!, 10) : 0;

      socket.removeListener("data", onData);
      socket.removeListener("error", onSocketError);

      if (status !== 200) {
        finishError(
          new ConfluenceError(
            `HTTP proxy CONNECT failed for ${authority}: ${statusLine || "unknown response"}`,
            "CONFLUENCE_PROXY_ERROR",
            status || undefined,
          ),
        );
        return;
      }

      // Push any extra bytes back if server pipelined TLS data immediately
      const remainder = responseBuffer.subarray(headerEnd + 4);
      if (remainder.length > 0) {
        socket.unshift(remainder);
      }

      if (!settled) {
        settled = true;
        cleanup();
        resolve(socket);
      }
    };

    const onSocketError = (err: Error) => {
      finishError(new ConfluenceError(`Proxy connection error: ${err.message}`, "CONFLUENCE_PROXY_ERROR"));
    };

    socket.on("data", onData);
    socket.on("error", onSocketError);
    socket.on("connect", () => {
      socket.write(lines.join("\r\n"));
    });
  });
}

async function createTransportRequest(
  targetUrl: URL,
  reqOptions: {
    method: string;
    headers: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal;
    ca?: string[];
    rejectUnauthorized: boolean;
    env: NodeJS.ProcessEnv;
  },
  onResponse: (res: http.IncomingMessage) => void,
  onError: (err: Error) => void,
): Promise<http.ClientRequest> {
  const proxyUrl = getProxyForUrl(targetUrl, reqOptions.env);
  const isHttps = targetUrl.protocol === "https:";
  const targetPort = targetUrl.port
    ? Number.parseInt(targetUrl.port, 10)
    : isHttps
      ? 443
      : 80;

  if (!proxyUrl) {
    const baseOpts: https.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetPort,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: reqOptions.method,
      headers: reqOptions.headers,
      timeout: reqOptions.timeoutMs,
      signal: reqOptions.signal,
    };
    if (isHttps) {
      baseOpts.ca = reqOptions.ca;
      baseOpts.rejectUnauthorized = reqOptions.rejectUnauthorized;
      baseOpts.agent = false;
      return https.request(baseOpts, onResponse).on("error", onError);
    }
    return http.request(baseOpts, onResponse).on("error", onError);
  }

  if (isHttps) {
    const rawSocket = await openConnectTunnel(
      proxyUrl,
      targetUrl.hostname,
      targetPort,
      reqOptions.timeoutMs,
      reqOptions.signal,
    );
    const tlsSocket = tls.connect({
      socket: rawSocket,
      host: targetUrl.hostname,
      servername: net.isIP(targetUrl.hostname) ? undefined : targetUrl.hostname,
      ca: reqOptions.ca,
      rejectUnauthorized: reqOptions.rejectUnauthorized,
    });
    const agent = new https.Agent({
      keepAlive: false,
      ca: reqOptions.ca,
      rejectUnauthorized: reqOptions.rejectUnauthorized,
    });
    agent.createConnection = () => tlsSocket;

    const req = https.request(
      {
        hostname: targetUrl.hostname,
        port: targetPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: reqOptions.method,
        headers: reqOptions.headers,
        timeout: reqOptions.timeoutMs,
        signal: reqOptions.signal,
        ca: reqOptions.ca,
        rejectUnauthorized: reqOptions.rejectUnauthorized,
        agent,
      },
      onResponse,
    );
    req.on("error", onError);
    req.on("close", () => agent.destroy());
    return req;
  }

  // Plain HTTP via HTTP proxy: send full URL as request path
  const proxyPort = proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : 80;
  const headers = { ...reqOptions.headers, Host: targetUrl.host };
  const proxyAuth = buildProxyAuthHeader(proxyUrl);
  if (proxyAuth) {
    headers["Proxy-Authorization"] = proxyAuth;
  }

  return http
    .request(
      {
        hostname: proxyUrl.hostname,
        port: proxyPort,
        path: targetUrl.toString(),
        method: reqOptions.method,
        headers,
        timeout: reqOptions.timeoutMs,
        signal: reqOptions.signal,
      },
      onResponse,
    )
    .on("error", onError);
}

function parseRetryAfterMs(headerVal: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (!raw) return undefined;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 30_000);
  }
  const dateMs = Date.parse(raw);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.min(dateMs - Date.now(), 30_000));
  }
  return undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ConfluenceError("Request aborted", "CONFLUENCE_ABORTED"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ConfluenceError("Request aborted", "CONFLUENCE_ABORTED"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function extractConfluenceErrorMessage(body: string, status: number): string {
  const trimmed = body.trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const json = JSON.parse(trimmed) as {
      message?: string;
      data?: { errors?: Array<{ message?: { translation?: string } }>; authorized?: boolean };
      errorMessages?: string[];
    };
    if (json.message) return json.message;
    if (Array.isArray(json.errorMessages) && json.errorMessages.length > 0) {
      return json.errorMessages.join("; ");
    }
    const nested = json.data?.errors
      ?.map((e) => e.message?.translation)
      .filter(Boolean)
      .join("; ");
    if (nested) return nested;
  } catch {
    // Non-JSON error body
  }
  return trimmed.slice(0, 400);
}

function isHtmlContentType(headers: http.IncomingHttpHeaders): boolean {
  const ct = headers["content-type"];
  const val = Array.isArray(ct) ? ct.join(";") : (ct ?? "");
  return val.toLowerCase().includes("text/html") || val.toLowerCase().includes("application/xhtml+xml");
}

function isSsoLoginRedirect(status: number, headers: http.IncomingHttpHeaders, body: string): boolean {
  if (status >= 300 && status < 400) {
    const loc = String(headers.location ?? "").toLowerCase();
    if (loc.includes("login") || loc.includes("sso") || loc.includes("oauth") || loc.includes("saml")) {
      return true;
    }
  }
  if (isHtmlContentType(headers)) {
    const sample = body.slice(0, 2000).toLowerCase();
    if (
      sample.includes("<html") ||
      sample.includes("<!doctype html") ||
      sample.includes("login") ||
      sample.includes("sign in") ||
      sample.includes("saml")
    ) {
      return true;
    }
  }
  return false;
}

export class ConfluenceHttpClient {
  private readonly config: ResolvedConfluenceConfig;
  private readonly env: NodeJS.ProcessEnv;
  private cachedCa?: string[] | null;

  constructor(config: ResolvedConfluenceConfig, env: NodeJS.ProcessEnv = process.env) {
    this.config = config;
    this.env = env;
  }

  private getCa(): string[] | undefined {
    if (this.cachedCa === undefined) {
      this.cachedCa = loadCustomCaCertificates(this.config, this.env) ?? null;
    }
    return this.cachedCa ?? undefined;
  }

  private async executeOnce(options: HttpRequestOptions): Promise<HttpResponseData> {
    const targetUrl = new URL(options.url);
    const method = options.method ?? "GET";
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.pat}`,
      Accept: "application/json",
      "User-Agent": "pi-confluence-server/0.1.0",
      ...(options.headers ?? {}),
    };
    if (options.body !== undefined) {
      if (!headers["Content-Type"]) {
        headers["Content-Type"] = "application/json; charset=utf-8";
      }
      headers["Content-Length"] = String(Buffer.byteLength(options.body, "utf8"));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      createTransportRequest(
        targetUrl,
        {
          method,
          headers,
          timeoutMs,
          signal: options.signal,
          ca: this.getCa(),
          rejectUnauthorized: !this.config.insecureSkipVerify,
          env: this.env,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            if (settled) return;
            settled = true;
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
          res.on("error", (err) => {
            fail(new ConfluenceError(`Response error: ${err.message}`, "CONFLUENCE_NETWORK_ERROR"));
          });
        },
        (err) => {
          if (err instanceof ConfluenceError) {
            fail(err);
          } else if (err.name === "AbortError") {
            fail(new ConfluenceError("Request aborted", "CONFLUENCE_ABORTED"));
          } else {
            fail(new ConfluenceError(`Network request failed: ${err.message}`, "CONFLUENCE_NETWORK_ERROR"));
          }
        },
      )
        .then((req) => {
          req.on("timeout", () => {
            req.destroy(new ConfluenceError(`Request timed out after ${timeoutMs}ms`, "CONFLUENCE_TIMEOUT"));
          });
          if (options.body !== undefined) {
            req.write(options.body);
          }
          req.end();
        })
        .catch(fail);
    });
  }

  async requestRaw(options: HttpRequestOptions): Promise<HttpResponseData> {
    const maxRetries = options.maxRetries ?? this.config.maxRetries;
    const method = options.method ?? "GET";
    const followRedirects = options.followRedirects ?? true;

    let currentUrl = options.url;
    let redirectHops = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let res: HttpResponseData;
      try {
        res = await this.executeOnce({ ...options, url: currentUrl });
      } catch (err) {
        const canRetryNetwork =
          (method === "GET" || method === "HEAD") &&
          attempt < maxRetries &&
          err instanceof ConfluenceError &&
          (err.code === "CONFLUENCE_NETWORK_ERROR" || err.code === "CONFLUENCE_TIMEOUT");
        if (canRetryNetwork) {
          const delay = Math.min(300 * 2 ** attempt, 5000);
          await sleep(delay, options.signal);
          continue;
        }
        throw err;
      }

      if (followRedirects && (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308)) {
        if (isSsoLoginRedirect(res.status, res.headers, res.body)) {
          throw new ConfluenceAuthError(
            `Confluence redirected to an SSO/login page (${res.headers.location ?? "unknown"}). Check CONFLUENCE_PAT or whether your instance blocks PATs behind an SSO proxy.`,
            res.status,
          );
        }
        const location = res.headers.location;
        if (location && redirectHops < 5) {
          currentUrl = new URL(String(location), currentUrl).toString();
          redirectHops++;
          attempt--; // redirect hop doesn't consume retry budget
          continue;
        }
      }

      if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxRetries) {
        const retryAfterMs = parseRetryAfterMs(res.headers["retry-after"]);
        const backoffMs = retryAfterMs ?? Math.min(400 * 2 ** attempt, 8000);
        await sleep(backoffMs, options.signal);
        continue;
      }

      return res;
    }

    throw new ConfluenceError("Exhausted HTTP retries", "CONFLUENCE_RETRY_EXHAUSTED");
  }

  async requestJson<T>(options: HttpRequestOptions): Promise<T> {
    const res = await this.requestRaw(options);

    if (res.status === 401) {
      throw new ConfluenceAuthError(
        `Authentication failed (HTTP 401): ${extractConfluenceErrorMessage(res.body, res.status)}. Verify CONFLUENCE_PAT.`,
        401,
      );
    }
    if (res.status === 403) {
      throw new ConfluencePermissionError(
        `Permission denied (HTTP 403): ${extractConfluenceErrorMessage(res.body, res.status)}`,
        403,
      );
    }
    if (res.status === 404) {
      throw new ConfluenceNotFoundError(
        `Confluence resource not found (HTTP 404): ${extractConfluenceErrorMessage(res.body, res.status)}`,
      );
    }
    if (res.status === 409) {
      throw new ConfluenceConflictError(
        `Version conflict (HTTP 409): ${extractConfluenceErrorMessage(res.body, res.status)}`,
      );
    }

    if (isSsoLoginRedirect(res.status, res.headers, res.body)) {
      throw new ConfluenceAuthError(
        "Confluence returned an HTML login/SSO page instead of JSON. Check CONFLUENCE_URL (including context path) and CONFLUENCE_PAT.",
        res.status,
      );
    }

    if (res.status < 200 || res.status >= 300) {
      throw new ConfluenceError(
        `Confluence API error (HTTP ${res.status}): ${extractConfluenceErrorMessage(res.body, res.status)}`,
        "CONFLUENCE_API_ERROR",
        res.status,
      );
    }

    if (!res.body.trim()) {
      return {} as T;
    }

    try {
      return JSON.parse(res.body) as T;
    } catch {
      throw new ConfluenceError(
        `Expected JSON response from Confluence but received invalid JSON (HTTP ${res.status}): ${res.body.slice(0, 200)}`,
        "CONFLUENCE_INVALID_JSON",
        res.status,
      );
    }
  }

  async resolveRedirectLocation(url: string, signal?: AbortSignal): Promise<string | null> {
    const res = await this.requestRaw({
      method: "GET",
      url,
      signal,
      followRedirects: false,
      maxRetries: 1,
    });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      return new URL(String(res.headers.location), url).toString();
    }
    return null;
  }

  async downloadToFile(
    url: string,
    destinationPath: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ path: string; bytesWritten: number; contentType?: string }> {
    if (!destinationPath || destinationPath.includes("\0")) {
      throw new ConfluenceError("Invalid destination path.", "CONFLUENCE_INVALID_PATH");
    }

    const resolvedPath = path.isAbsolute(destinationPath)
      ? path.normalize(destinationPath)
      : path.resolve(cwd, destinationPath);

    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    const tempPath = `${resolvedPath}.part-${process.pid}-${Date.now()}`;
    const maxBytes = this.config.maxDownloadBytes;

    const doDownload = async (currentUrl: string, hops = 0): Promise<{ path: string; bytesWritten: number; contentType?: string }> => {
      const targetUrl = new URL(currentUrl);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.config.pat}`,
        "User-Agent": "pi-confluence-server/0.1.0",
      };

      return new Promise((resolve, reject) => {
        let settled = false;
        let outStream: fs.WriteStream | null = null;

        const cleanupPartial = () => {
          try {
            outStream?.destroy();
          } catch {
            // ignore
          }
          try {
            if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
          } catch {
            // ignore
          }
        };

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanupPartial();
          reject(err);
        };

        createTransportRequest(
          targetUrl,
          {
            method: "GET",
            headers,
            timeoutMs: this.config.timeoutMs,
            signal,
            ca: this.getCa(),
            rejectUnauthorized: !this.config.insecureSkipVerify,
            env: this.env,
          },
          (res) => {
            const status = res.statusCode ?? 0;

            if (status === 301 || status === 302 || status === 307 || status === 308) {
              res.resume();
              if (isSsoLoginRedirect(status, res.headers, "")) {
                fail(
                  new ConfluenceAuthError(
                    "Attachment download redirected to an SSO/login page. Check CONFLUENCE_PAT.",
                    status,
                  ),
                );
                return;
              }
              const location = res.headers.location;
              if (location && hops < 5) {
                const nextUrl = new URL(String(location), currentUrl).toString();
                settled = true;
                doDownload(nextUrl, hops + 1).then(resolve, reject);
                return;
              }
            }

            if (status === 401) {
              res.resume();
              fail(new ConfluenceAuthError("Attachment download unauthorized (HTTP 401).", 401));
              return;
            }
            if (status === 403) {
              res.resume();
              fail(new ConfluencePermissionError("Attachment download forbidden (HTTP 403).", 403));
              return;
            }
            if (status === 404) {
              res.resume();
              fail(new ConfluenceNotFoundError("Attachment not found (HTTP 404)."));
              return;
            }
            if (status < 200 || status >= 300) {
              res.resume();
              fail(new ConfluenceError(`Attachment download failed (HTTP ${status}).`, "CONFLUENCE_API_ERROR", status));
              return;
            }

            const contentLenRaw = res.headers["content-length"];
            const contentLen = contentLenRaw ? Number.parseInt(String(contentLenRaw), 10) : NaN;
            if (Number.isFinite(contentLen) && contentLen > maxBytes) {
              res.destroy();
              fail(
                new ConfluenceError(
                  `Attachment size (${contentLen} bytes) exceeds maxDownloadBytes (${maxBytes} bytes).`,
                  "CONFLUENCE_DOWNLOAD_TOO_LARGE",
                ),
              );
              return;
            }

            outStream = fs.createWriteStream(tempPath);
            let bytesWritten = 0;

            res.on("data", (chunk: Buffer) => {
              bytesWritten += chunk.length;
              if (bytesWritten > maxBytes) {
                res.destroy();
                fail(
                  new ConfluenceError(
                    `Attachment download exceeded maxDownloadBytes (${maxBytes} bytes) and was aborted.`,
                    "CONFLUENCE_DOWNLOAD_TOO_LARGE",
                  ),
                );
                return;
              }
              outStream?.write(chunk);
            });

            res.on("end", () => {
              if (settled) return;
              outStream?.end(() => {
                if (settled) return;
                try {
                  fs.renameSync(tempPath, resolvedPath);
                  settled = true;
                  const ct = res.headers["content-type"];
                  resolve({
                    path: resolvedPath,
                    bytesWritten,
                    contentType: ct ? String(ct) : undefined,
                  });
                } catch (err) {
                  fail(
                    new ConfluenceError(
                      `Failed to move downloaded file into place: ${err instanceof Error ? err.message : String(err)}`,
                      "CONFLUENCE_IO_ERROR",
                    ),
                  );
                }
              });
            });

            res.on("error", (err) => {
              fail(new ConfluenceError(`Download stream error: ${err.message}`, "CONFLUENCE_NETWORK_ERROR"));
            });
            outStream.on("error", (err) => {
              fail(new ConfluenceError(`File write error: ${err.message}`, "CONFLUENCE_IO_ERROR"));
            });
          },
          (err) => fail(err instanceof ConfluenceError ? err : new ConfluenceError(err.message, "CONFLUENCE_NETWORK_ERROR")),
        )
          .then((req) => {
            req.on("timeout", () => {
              req.destroy(new ConfluenceError(`Download timed out after ${this.config.timeoutMs}ms`, "CONFLUENCE_TIMEOUT"));
            });
            req.end();
          })
          .catch(fail);
      });
    };

    return doDownload(url);
  }
}
