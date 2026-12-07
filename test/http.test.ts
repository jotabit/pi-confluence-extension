import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { ConfluenceHttpClient, getProxyForUrl, shouldBypassProxy } from "../src/http.ts";
import { ConfluenceAuthError, ConfluenceError } from "../src/types.ts";

function hasOpenSsl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("proxy resolution and NO_PROXY matching work properly", () => {
  const target = new URL("https://wiki.internal.corp/confluence/rest/api/user/current");
  assert.equal(shouldBypassProxy(target, "localhost,.internal.corp"), true);
  assert.equal(shouldBypassProxy(target, "other.corp"), false);
  assert.equal(shouldBypassProxy(target, "*"), true);

  const proxy = getProxyForUrl(target, {
    HTTPS_PROXY: "http://proxy.corp:8080",
    NO_PROXY: "localhost",
  });
  assert.equal(proxy?.toString(), "http://proxy.corp:8080/");

  const bypassed = getProxyForUrl(target, {
    HTTPS_PROXY: "http://proxy.corp:8080",
    NO_PROXY: "internal.corp",
  });
  assert.equal(bypassed, null);
});

test("ConfluenceHttpClient handles 429 Retry-After, 503 retries, and SSO HTML redirect detection", async () => {
  let attempts429 = 0;
  let attempts503 = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/confluence/retry-429") {
      attempts429++;
      if (attempts429 === 1) {
        res.writeHead(429, { "Retry-After": "0", "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Too Many Requests" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, attempts: attempts429 }));
      return;
    }

    if (req.url === "/confluence/retry-503") {
      attempts503++;
      if (attempts503 < 2) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === "/confluence/sso-html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body><h1>Sign in with SSO</h1></body></html>");
      return;
    }

    if (req.url === "/confluence/sso-redirect") {
      res.writeHead(302, { Location: "https://sso.corp.local/login?next=/confluence" });
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as net.AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}/confluence`;

  try {
    const cfg = { ...loadConfig("/tmp/none", {}, "/tmp/none"), url: baseUrl, pat: "tok", maxRetries: 2 };
    const client = new ConfluenceHttpClient(cfg, {});

    const r1 = await client.requestJson<{ ok: boolean; attempts: number }>({ url: `${baseUrl}/retry-429` });
    assert.equal(r1.ok, true);
    assert.equal(r1.attempts, 2);

    const r2 = await client.requestJson<{ ok: boolean }>({ url: `${baseUrl}/retry-503` });
    assert.equal(r2.ok, true);

    await assert.rejects(() => client.requestJson({ url: `${baseUrl}/sso-html` }), ConfluenceAuthError);
    await assert.rejects(() => client.requestJson({ url: `${baseUrl}/sso-redirect` }), ConfluenceAuthError);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("ConfluenceHttpClient enforces maxDownloadBytes and cleans up partial files", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conf-dl-"));
  const server = http.createServer((req, res) => {
    if (req.url === "/big") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.alloc(2048, 65));
      return;
    }
    if (req.url === "/small") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("hello confluence");
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as net.AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const cfg = { ...loadConfig("/tmp/none", {}, "/tmp/none"), url: baseUrl, pat: "tok", maxDownloadBytes: 512 };
    const client = new ConfluenceHttpClient(cfg, {});

    const okPath = path.join(tmpDir, "ok.txt");
    const okRes = await client.downloadToFile(`${baseUrl}/small`, okPath, tmpDir);
    assert.equal(okRes.bytesWritten, 16);
    assert.equal(fs.readFileSync(okPath, "utf8"), "hello confluence");

    const bigPath = path.join(tmpDir, "big.bin");
    await assert.rejects(() => client.downloadToFile(`${baseUrl}/big`, bigPath, tmpDir), ConfluenceError);
    assert.equal(fs.existsSync(bigPath), false);
    const leftover = fs.readdirSync(tmpDir).filter((f) => f.includes(".part-"));
    assert.equal(leftover.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test(
  "ConfluenceHttpClient supports custom CA, insecureSkipVerify, and HTTP CONNECT proxy for HTTPS",
  { skip: !hasOpenSsl() },
  async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-conf-tls-"));
  const keyPath = path.join(certDir, "server.key");
  const certPath = path.join(certDir, "server.crt");

  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "ignore" },
  );

  const httpsServer = https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ url: req.url, auth: req.headers.authorization }));
    },
  );

  let connectSawAuth = false;
  let connectCount = 0;
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on("connect", (req, clientSocket, head) => {
    connectCount++;
    if (req.headers["proxy-authorization"] === `Basic ${Buffer.from("alice:secret").toString("base64")}`) {
      connectSawAuth = true;
    }
    const [host, portStr] = (req.url ?? "").split(":");
    const targetPort = Number.parseInt(portStr ?? "443", 10);
    const serverSocket = net.connect(targetPort, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) serverSocket.write(head);
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
    });
    serverSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => serverSocket.destroy());
  });

  await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", () => resolve()));
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));

  const httpsAddr = httpsServer.address() as net.AddressInfo;
  const proxyAddr = proxyServer.address() as net.AddressInfo;
  const httpsUrl = `https://127.0.0.1:${httpsAddr.port}/rest/api/user/current`;
  const proxyUrl = `http://alice:secret@127.0.0.1:${proxyAddr.port}`;

  try {
    const baseCfg = {
      ...loadConfig("/tmp/none", {}, "/tmp/none"),
      url: `https://127.0.0.1:${httpsAddr.port}`,
      pat: "pat-tls",
      maxRetries: 0,
    };

    // 1. Default strict TLS rejects self-signed cert
    const strictClient = new ConfluenceHttpClient(baseCfg, {});
    await assert.rejects(() => strictClient.requestJson({ url: httpsUrl }), ConfluenceError);

    // 2. caCertPath trusts the cert
    const caClient = new ConfluenceHttpClient({ ...baseCfg, caCertPath: certPath }, {});
    const caRes = await caClient.requestJson<{ url: string; auth: string }>({ url: httpsUrl });
    assert.equal(caRes.auth, "Bearer pat-tls");

    // 3. insecureSkipVerify trusts without CA
    const insecureClient = new ConfluenceHttpClient({ ...baseCfg, insecureSkipVerify: true }, {});
    const insecureRes = await insecureClient.requestJson<{ url: string }>({ url: httpsUrl });
    assert.equal(insecureRes.url, "/rest/api/user/current");

    // 4. HTTPS via CONNECT proxy with Proxy-Authorization + custom CA
    const proxiedClient = new ConfluenceHttpClient(
      { ...baseCfg, caCertPath: certPath },
      { HTTPS_PROXY: proxyUrl },
    );
    const proxiedRes = await proxiedClient.requestJson<{ auth: string }>({ url: httpsUrl });
    assert.equal(proxiedRes.auth, "Bearer pat-tls");
    assert.equal(connectCount, 1);
    assert.equal(connectSawAuth, true);
  } finally {
    proxyServer.closeAllConnections?.();
    httpsServer.closeAllConnections?.();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    fs.rmSync(certDir, { recursive: true, force: true });
  }
});
