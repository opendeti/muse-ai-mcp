import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { atomicWriteJson, readJsonFile } from "../../src/infra/atomic-fs.js";
import { findBrowserExecutable } from "../../src/infra/browser-detector.js";
import { BrowserManager } from "../../src/infra/browser-manager.js";
import { CookieBridge, RUNTIME_SECRET_HEADER, runtimeSecretMatches } from "../../src/infra/cookie-bridge.js";
import { takeRuntimeSecret } from "../../src/config/env.js";
import { KeyedMutex, withFileLock } from "../../src/infra/file-lock.js";
import { sanitizeLogContext, type Logger } from "../../src/infra/logger.js";
import { probeMedia } from "../../src/infra/media-probe.js";
import { MuseStore } from "../../src/infra/store.js";
import { MuseService } from "../../src/muse/muse-service.js";

const EXTENSION_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
// A fake runtime secret (what Deti would pass as DETI_RUNTIME_SECRET); never a real one.
const RUNTIME_SECRET = "test-runtime-secret-0123456789abcdef";
const DETI_HEADERS = { "Content-Type": "application/json", [RUNTIME_SECRET_HEADER]: RUNTIME_SECRET };

/** A logger that keeps every line it is given (to prove nothing secret is logged). */
function capturingLogger(lines: string[]): Logger {
  const logger: Logger = {
    debug: (message, context) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`),
    info: (message, context) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`),
    warn: (message, context) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`),
    error: (message, context) => void lines.push(`${message} ${JSON.stringify(context ?? {})}`),
    child: () => logger,
  };
  return logger;
}

test("atomicWriteJson and readJsonFile round-trip safely", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "muse-infra-fs-"));
  try {
    const file = path.join(dir, "state.json");
    assert.deepEqual(await readJsonFile(file, { ok: false }), { ok: false });
    await atomicWriteJson(file, { ok: true, count: 3 });
    assert.deepEqual(await readJsonFile(file, { ok: false }), { ok: true, count: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KeyedMutex and withFileLock serialize concurrent work", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "muse-infra-lock-"));
  try {
    const mutex = new KeyedMutex();
    const order: number[] = [];
    await Promise.all([
      mutex.run("k", async () => {
        await new Promise((r) => setTimeout(r, 30));
        order.push(1);
      }),
      mutex.run("k", async () => {
        order.push(2);
      }),
    ]);
    assert.deepEqual(order, [1, 2]);

    const lockFile = path.join(dir, "test.lock");
    const result = await withFileLock(lockFile, 5_000, async () => "locked-ok");
    assert.equal(result, "locked-ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MuseStore manages accounts and jobs cleanly", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "muse-store-"));
  try {
    const store = new MuseStore(dir);
    await store.initialize();
    const acc = await store.ensureAccount("personal", "My Meta");
    assert.equal(acc.id, "personal");
    await store.markAccountStatus("personal", "connected", { viewerId: "v_123", makeDefault: true });

    const connected = await store.requireConnectedAccount();
    assert.equal(connected.id, "personal");
    assert.equal(connected.viewerId, "v_123");

    const job = await store.createJob({
      accountId: "personal",
      kind: "image",
      prompt: "A futuristic Vietnamese lantern festival",
      referenceFiles: [],
      outputDirectory: store.outputsDir,
      download: true,
    });
    assert.equal(job.status, "created");

    job.status = "completed";
    job.progress = 100;
    await store.saveJob(job);

    const listed = await store.listJobs({ accountId: "personal" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.status, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("probeMedia extracts dimensions from PNG buffer and redacts log context", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "muse-probe-"));
  try {
    // Valid 1x1 PNG
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const pngPath = path.join(dir, "sample.png");
    writeFileSync(pngPath, png);

    const probe = await probeMedia(pngPath);
    assert.equal(probe.mime, "image/png");
    assert.equal(probe.width, 1);
    assert.equal(probe.height, 1);
    assert.equal(probe.sha256.length, 64);

    const sanitized = sanitizeLogContext({ cookie: "secret", message: "hi user@test.com" });
    assert.equal(sanitized?.cookie, "[REDACTED]");
    assert.equal(String(sanitized?.message).includes("user@test.com"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CookieBridge enforces extension origins, advertises Muse metadata, and filters domains", async (context) => {
  const bridge = new CookieBridge([0], undefined, { runtimeSecret: RUNTIME_SECRET });
  context.after(async () => bridge.close());
  const port = await bridge.start();

  const rejected = await fetch(`http://127.0.0.1:${port}/status`, {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(rejected.status, 403);

  const statusRes = await fetch(`http://127.0.0.1:${port}/status`);
  assert.equal(statusRes.status, 200);
  const statusJson = (await statusRes.json()) as {
    running: boolean;
    pluginId: string;
    pluginTitle: string;
    domains: string[];
  };
  assert.equal(statusJson.running, true);
  assert.equal(statusJson.pluginId, "muse-ai");
  assert.equal(statusJson.pluginTitle, "Muse AI");
  assert.ok(statusJson.domains.includes("muse.ai"));

  const armed = bridge.armForSession(30);
  assert.equal(armed.waitingForBrowser, true);

  const sendResponse = await fetch(`http://127.0.0.1:${port}/session`, {
    method: "POST",
    headers: DETI_HEADERS,
    body: JSON.stringify({
      profile: "Meta Work",
      cookies: [
        { name: "muse_sess", value: "abc123", domain: ".muse.ai", path: "/", secure: true },
        { name: "c_user", value: "999", domain: ".facebook.com", path: "/", secure: true },
        { name: "SKIP", value: "nope", domain: ".example.org", path: "/" },
      ],
    }),
  });
  assert.equal(sendResponse.status, 200);
  const body = (await sendResponse.json()) as { ok: boolean; cookieCount: number };
  assert.equal(body.ok, true);
  assert.equal(body.cookieCount, 2);

  const claimed = bridge.consumeQueuedSession();
  assert.ok(claimed);
  assert.equal(claimed.cookies.length, 2);
  assert.equal(claimed.profile, "Meta Work");
});

test("CookieBridge: POST /session admits only Deti's runtime secret", async (context) => {
  const lines: string[] = [];
  const bridge = new CookieBridge([0], capturingLogger(lines), { runtimeSecret: RUNTIME_SECRET });
  context.after(async () => bridge.close());
  const port = await bridge.start();
  const url = `http://127.0.0.1:${port}/session`;
  const fakeCookies = [{ name: "muse_sess", value: "fake-cookie-value-42", domain: ".muse.ai", path: "/", secure: true }];
  const post = (headers: Record<string, string>, accountId?: string) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ ...(accountId ? { accountId } : {}), cookies: fakeCookies }),
    });
  const refusal = async (response: Response) => {
    assert.equal(response.status, 403);
    return ((await response.json()) as { error: string }).error;
  };

  // No Origin and no secret: a local process cannot push a session.
  assert.equal(await refusal(await post({})), "runtime_secret_required");
  // An extension Origin with nothing armed, and with an account armed and waiting: still refused without the secret.
  assert.equal(await refusal(await post({ Origin: EXTENSION_ORIGIN })), "runtime_secret_required");
  const waiting = bridge.waitForSession(30, "work");
  assert.equal(await refusal(await post({ Origin: EXTENSION_ORIGIN }, "work")), "runtime_secret_required");
  assert.equal(await refusal(await post({ Origin: EXTENSION_ORIGIN })), "runtime_secret_required");
  // A wrong secret (same length and a different length) is refused.
  assert.equal(await refusal(await post({ [RUNTIME_SECRET_HEADER]: RUNTIME_SECRET.replace(/.$/, "x") }, "work")), "runtime_secret_mismatch");
  assert.equal(await refusal(await post({ [RUNTIME_SECRET_HEADER]: "short" }, "work")), "runtime_secret_mismatch");
  // A web page is turned away before anything else.
  const web = await post({ Origin: "https://evil.example", [RUNTIME_SECRET_HEADER]: RUNTIME_SECRET }, "work");
  assert.equal(web.status, 403);
  assert.equal(((await web.json()) as { error: string }).error, "extension_origin_required");

  // The discovery endpoint names no account while one is waiting.
  const status = (await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as Record<string, unknown>;
  assert.equal(status.waitingForBrowser, true);
  assert.equal(status.pendingAccountIds, undefined);
  assert.equal(status.pendingAccounts, undefined);
  assert.doesNotMatch(JSON.stringify(status), /"work"/);

  // The right secret is accepted and goes to the waiting account.
  const accepted = await post({ [RUNTIME_SECRET_HEADER]: RUNTIME_SECRET }, "work");
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { ok: true, accountId: "work", cookieCount: 1, waitingRequestClaimed: true });
  const session = await waiting;
  assert.equal(session.accountId, "work");
  assert.equal(session.cookies[0]?.value, "fake-cookie-value-42");

  // Refusals were logged with their reason only; no cookie and no secret reached the log.
  assert.ok(lines.some((line) => line.includes("runtime_secret_required")));
  assert.ok(lines.every((line) => !line.includes("fake-cookie-value-42") && !line.includes(RUNTIME_SECRET)));
});

test("CookieBridge: without DETI_RUNTIME_SECRET every session is refused", async (context) => {
  const bridge = new CookieBridge([0]);
  context.after(async () => bridge.close());
  const port = await bridge.start();
  bridge.armForSession(30, { accountId: "work" });
  const response = await fetch(`http://127.0.0.1:${port}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: EXTENSION_ORIGIN, [RUNTIME_SECRET_HEADER]: "anything" },
    body: JSON.stringify({ cookies: [{ name: "muse_sess", value: "fake", domain: ".muse.ai" }] }),
  });
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { error: string }).error, "runtime_secret_unset");

  assert.equal(runtimeSecretMatches(undefined, "anything"), false);
  assert.equal(runtimeSecretMatches("abc", undefined), false);
  assert.equal(runtimeSecretMatches("abc", ["abc"]), false);
  assert.equal(runtimeSecretMatches("abc", "abc"), true);

  const env: NodeJS.ProcessEnv = { DETI_RUNTIME_SECRET: "  fake-secret  " };
  assert.equal(takeRuntimeSecret(env), "fake-secret");
  assert.equal(env.DETI_RUNTIME_SECRET, undefined, "the secret leaves the environment the browsers inherit");
  assert.equal(takeRuntimeSecret({}), undefined);
});


test("MuseStore and BrowserManager resolve proxy precedence cleanly", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "muse-proxy-prec-"));
  try {
    const store = new MuseStore(dir);
    await store.initialize();
    const managers = new BrowserManager(store, {
      defaultProxy: "http://envuser:envpass@127.0.0.1:8888",
      logger: noopLoggerFromInfra(),
    });

    const acc = await store.setAccountProxy("default", "http://accuser:accpass@127.0.0.1:9999");
    assert.equal(acc.proxy, "http://accuser:accpass@127.0.0.1:9999");
    assert.equal(managers.resolveProxyForAccount(acc)?.maskedUrl, "http://***@127.0.0.1:9999");
    assert.equal(
      managers.resolveProxyForAccount(acc, "socks5://127.0.0.1:1080")?.server,
      "socks5://127.0.0.1:1080",
    );
    assert.equal(managers.resolveProxyForAccount(acc, "direct"), undefined);

    const cleared = await store.setAccountProxy("default", "none");
    assert.equal(cleared.proxy, undefined);
    assert.equal(managers.resolveProxyForAccount(cleared)?.maskedUrl, "http://***@127.0.0.1:8888");

    const withVideoProxy = await store.setAccountProxy("default", undefined, {
      videoProxy: "127.0.0.1:10000:viduser:vidpass",
    });
    assert.equal(withVideoProxy.proxy, undefined);
    assert.equal(withVideoProxy.videoProxy, "http://viduser:vidpass@127.0.0.1:10000");
    assert.equal(managers.resolveVideoProxyForAccount(withVideoProxy)?.maskedUrl, "http://***@127.0.0.1:10000");
    assert.equal(managers.resolveVideoProxyForAccount(withVideoProxy, "direct"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function noopLoggerFromInfra() {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: function () {
      return this;
    },
  };
}

test("BrowserManager routes Chromium through authenticated HTTP proxy via CDP", async (context) => {
  if (!findBrowserExecutable()) {
    return;
  }

  let seenAcceptLanguage = "";
  let seenUserAgent = "";
  const targetServer = createServer((req, res) => {
    seenAcceptLanguage = String(req.headers["accept-language"] ?? "");
    seenUserAgent = String(req.headers["user-agent"] ?? "");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<html><title>PROXY_OK_${req.url}</title><body>ok</body></html>`);
  });
  await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", () => resolve()));
  context.after(
    () =>
      new Promise<void>((resolve) => {
        targetServer.closeAllConnections?.();
        targetServer.close(() => resolve());
      }),
  );
  const targetPort = (targetServer.address() as net.AddressInfo).port;

  let proxyAuthSeen = false;
  let proxiedHostSeen = "";
  const proxyServer = createServer((req, res) => {
    const auth = req.headers["proxy-authorization"];
    if (auth !== `Basic ${Buffer.from("deti:secret123").toString("base64")}`) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="DetiProxy"' });
      res.end("Proxy Authentication Required");
      return;
    }
    proxyAuthSeen = true;
    const targetUrl = new URL(req.url!);
    proxiedHostSeen = targetUrl.host;

    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      const forwardedHeaders = [
        `Host: ${targetUrl.host}`,
        ...(req.headers["accept-language"] ? [`Accept-Language: ${req.headers["accept-language"]}`] : []),
        ...(req.headers["user-agent"] ? [`User-Agent: ${req.headers["user-agent"]}`] : []),
        "Connection: close",
      ].join("\r\n");
      upstream.write(
        `${req.method} ${targetUrl.pathname}${targetUrl.search} HTTP/1.1\r\n${forwardedHeaders}\r\n\r\n`,
      );
      upstream.pipe(res.socket!);
    });
    upstream.on("error", () => {
      res.writeHead(502).end("Bad Gateway");
    });
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
  context.after(
    () =>
      new Promise<void>((resolve) => {
        proxyServer.closeAllConnections?.();
        proxyServer.close(() => resolve());
      }),
  );
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  const dir = mkdtempSync(path.join(os.tmpdir(), "muse-proxy-e2e-"));
  const store = new MuseStore(dir);
  await store.initialize();
  await store.ensureAccount("default");
  const browsers = new BrowserManager(store, {
    museUrl: "about:blank",
    headlessPolicy: "always",
    logger: noopLoggerFromInfra(),
  });
  context.after(async () => {
    await browsers.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  const page = await browsers.pageFor("default", {
    proxy: `http://deti:secret123@127.0.0.1:${proxyPort}`,
  });
  await page.goto(`http://muse-proxy-test.invalid:${targetPort}/hello`, {
    waitUntil: "domcontentloaded",
    timeout: 15_000,
  });
  const title = await page.title();
  const runtimeLocale = await page.evaluate(() => ({
    language: navigator.language,
    languages: [...navigator.languages],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    userAgent: navigator.userAgent,
  }));
  assert.equal(proxyAuthSeen, true);
  assert.equal(proxiedHostSeen, `muse-proxy-test.invalid:${targetPort}`);
  assert.equal(title, "PROXY_OK_/hello");
  assert.equal(seenAcceptLanguage, "en-US,en;q=0.9");
  assert.equal(/HeadlessChrome/i.test(seenUserAgent), false);
  assert.equal(runtimeLocale.language, "en-US");
  assert.equal(runtimeLocale.timezone, "America/New_York");
  assert.equal(/HeadlessChrome/i.test(runtimeLocale.userAgent), false);
});

test("Muse multi-account: store selection, CookieBridge multi-session waiters, and parallel dispatch across accounts", async (context) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "muse-multi-acc-"));
  const bridge = new CookieBridge([0], undefined, { runtimeSecret: RUNTIME_SECRET });
  context.after(async () => {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const store = new MuseStore(dir);
  await store.initialize();
  await store.ensureAccount("alpha", "Alpha");
  await store.ensureAccount("beta", "Beta");
  await store.markAccountStatus("alpha", "connected", { makeDefault: true });
  await store.markAccountStatus("beta", "connected");

  const busy = new Map<string, number>([["alpha", 1]]);
  const selectedIdle = await store.selectConnectedAccount({
    accountId: "auto",
    busyCounts: busy,
    preferLeastLoaded: true,
  });
  assert.equal(selectedIdle.id, "beta");

  // Concurrent bridge login sessions for 2 distinct accounts do not cancel each other
  const port = await bridge.start();
  const waitAlpha = bridge.waitForSession(30, "alpha");
  const waitBeta = bridge.waitForSession(30, "beta");
  // the discovery endpoint never names them; the bridge itself still knows both
  const statusRes = await fetch(`http://127.0.0.1:${port}/status`);
  const statusJson = (await statusRes.json()) as { pendingAccountIds?: string[]; waitingForBrowser: boolean };
  assert.equal(statusJson.waitingForBrowser, true);
  assert.equal(statusJson.pendingAccountIds, undefined);
  assert.deepEqual(bridge.status().pendingAccountIds?.sort(), ["alpha", "beta"]);

  await fetch(`http://127.0.0.1:${port}/session`, {
    method: "POST",
    headers: DETI_HEADERS,
    body: JSON.stringify({
      accountId: "beta",
      profile: "Beta Chrome",
      cookies: [{ name: "muse_sess", value: "beta_tok", domain: ".muse.ai", path: "/", secure: true }],
    }),
  });
  await fetch(`http://127.0.0.1:${port}/session`, {
    method: "POST",
    headers: DETI_HEADERS,
    body: JSON.stringify({
      accountId: "alpha",
      profile: "Alpha Chrome",
      cookies: [{ name: "muse_sess", value: "alpha_tok", domain: ".muse.ai", path: "/", secure: true }],
    }),
  });

  const [sessionAlpha, sessionBeta] = await Promise.all([waitAlpha, waitBeta]);
  assert.equal(sessionAlpha.cookies[0]?.value, "alpha_tok");
  assert.equal(sessionBeta.cookies[0]?.value, "beta_tok");

  // Parallel dispatch across accounts with MuseService: verify 2 concurrent submitJob calls select distinct idle accounts
  const startedOrder: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let releaseBoth!: () => void;
  const bothEntered = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });
  let enteredCount = 0;

  const fakePage = {
    url: () => "https://muse.ai/",
    goto: async () => undefined,
    waitForTimeout: async () => undefined,
    locator: () => ({ count: async () => 0 }),
  };
  const fakeBrowsers = {
    resolveProxyForAccount: () => undefined,
    resolveVideoProxyForAccount: () => undefined,
    getDefaultProxyConfig: () => undefined,
    getDefaultVideoProxyConfig: () => undefined,
    pageFor: async () => fakePage,
    closeProfileSessions: async () => undefined,
    runExclusive: async (accId: string, fn: () => Promise<unknown>) => {
      startedOrder.push(accId);
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      enteredCount += 1;
      if (enteredCount === 2) releaseBoth();
      await bothEntered;
      try {
        return await fn();
      } finally {
        inFlight -= 1;
      }
    },
  } as unknown as BrowserManager;

  const service = new MuseService({
    store,
    browsers: fakeBrowsers,
    cookieBridge: bridge,
    museUrl: "https://muse.ai",
    dataDirSource: "MUSE_MCP_DATA_DIR",
    initialWaitSeconds: 1,
  });
  context.after(() => service.dispose());

  // Override requireMuseSession/submitPrompt indirectly by asserting both concurrent listChats calls with accountId='auto' overlap
  const [resA, resB] = await Promise.all([
    service
      .resetMuse({ accountId: "auto", dryRun: true })
      .catch(() => startedOrder.length),
    service
      .resetMuse({ accountId: "auto", dryRun: true })
      .catch(() => startedOrder.length),
  ]);
  assert.ok(resA !== undefined && resB !== undefined);
  assert.equal(maxConcurrent, 2);
  assert.deepEqual([...startedOrder].sort(), ["alpha", "beta"]);
});
