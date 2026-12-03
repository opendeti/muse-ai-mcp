import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFile, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  CDP_READY_TIMEOUT_MS,
  DEFAULT_MUSE_URL,
  isMuseOriginUrl,
  LAUNCH_LOCK_TIMEOUT_MS,
  OPERATION_LOCK_TIMEOUT_MS,
  PAGE_DEFAULT_TIMEOUT_MS,
  PAGE_NAVIGATION_TIMEOUT_MS,
} from "../config/constants.js";
import type { HeadlessPolicy } from "../config/env.js";
import { MuseError } from "../domain/errors.js";
import { validateAccountId } from "../domain/paths.js";
import { isExplicitNoProxy, parseProxyConfig, type ParsedProxyConfig } from "../domain/proxy.js";
import type { AccountRecord, TransferredCookie } from "../domain/types.js";
import { atomicWriteJson } from "./atomic-fs.js";
import { findBrowserExecutable } from "./browser-detector.js";
import { KeyedMutex, withFileLock } from "./file-lock.js";
import { noopLogger, type Logger } from "./logger.js";
import type { MuseStore } from "./store.js";

export type BrowserLaunchVisibility = "headless" | "background" | "normal";

interface AccountBrowserHandle {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  headless: boolean;
  visibility: BrowserLaunchVisibility;
  proxyKey: string;
  close: () => Promise<void>;
}

interface SharedBrowserSession {
  endpoint: string;
  ownerPid: number;
  browserPid?: number;
  headless?: boolean;
  proxyKey?: string;
  createdAt: string;
}

export interface BrowserManagerOptions {
  museUrl?: string;
  headlessPolicy?: HeadlessPolicy;
  browserExecutable?: string;
  defaultProxy?: string;
  defaultVideoProxy?: string;
  defaultProxyBypass?: string;
  locale?: string;
  acceptLanguage?: string;
  timezone?: string;
  logger?: Logger;
}

export interface PageForOptions {
  forceVisible?: boolean;
  visibility?: Exclude<BrowserLaunchVisibility, "headless">;
  proxy?: string;
}

export function shouldLaunchHeadless(
  policy: HeadlessPolicy,
  _account?: Pick<AccountRecord, "headlessAfterLogin">,
  forceVisible = false,
): boolean {
  if (forceVisible) return false;
  if (policy === "never") return false;
  return true;
}

async function reserveLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not reserve a local CDP port.")));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

const execFileAsync = promisify(execFile);

interface LaunchedBrowserProcess {
  pid?: number;
  child?: ChildProcess;
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function quoteWinArg(arg: string): string {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

async function flashWindowsTaskbarByPid(pid: number): Promise<void> {
  if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0) return;
  const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DetiMuseWinFlash {
  [StructLayout(LayoutKind.Sequential)]
  public struct FLASHWINFO {
    public uint cbSize;
    public IntPtr hwnd;
    public uint dwFlags;
    public uint uCount;
    public uint dwTimeout;
  }
  [DllImport("user32.dll")]
  public static extern bool FlashWindowEx(ref FLASHWINFO pwfi);
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  public static void NotifyBackground(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return;
    ShowWindow(hwnd, 7);
    SetWindowPos(hwnd, (IntPtr)1, 0, 0, 0, 0, 0x0013);
    FLASHWINFO f = new FLASHWINFO();
    f.cbSize = (uint)Marshal.SizeOf(typeof(FLASHWINFO));
    f.hwnd = hwnd;
    f.dwFlags = 15;
    f.uCount = 5;
    f.dwTimeout = 0;
    FlashWindowEx(ref f);
  }
}
"@
for ($i = 0; $i -lt 20; $i++) {
  $p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
  if ($p -and $p.MainWindowHandle -ne 0) {
    [DetiMuseWinFlash]::NotifyBackground($p.MainWindowHandle)
    break
  }
  Start-Sleep -Milliseconds 150
}
`;
  await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    timeout: 8_000,
    windowsHide: true,
  }).catch(() => undefined);
}

async function launchBrowserProcess(
  executablePath: string,
  args: string[],
  visibility: BrowserLaunchVisibility,
  extraEnv: Record<string, string> = {},
): Promise<LaunchedBrowserProcess> {
  const headless = visibility === "headless";
  const mergedEnv = { ...process.env, ...extraEnv };
  if (process.platform === "win32" && !headless) {
    try {
      const argString = args.map(quoteWinArg).join(" ");
      const windowStyle = visibility === "background" ? "Minimized" : "Normal";
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Start-Process -FilePath $env:DETI_MUSE_CHROME_EXE -ArgumentList $env:DETI_MUSE_CHROME_ARGS -WindowStyle ${windowStyle} -PassThru; $p.Id`,
        ],
        {
          timeout: 15_000,
          windowsHide: true,
          env: {
            ...mergedEnv,
            DETI_MUSE_CHROME_EXE: executablePath,
            DETI_MUSE_CHROME_ARGS: argString,
          },
        },
      );
      const pid = Number.parseInt(stdout.trim().split(/\s+/).at(-1) ?? "", 10);
      if (Number.isInteger(pid) && pid > 0) {
        return { pid };
      }
    } catch {
      // Fall back to direct spawn below.
    }
  }

  const child = spawn(executablePath, args, {
    stdio: "ignore",
    windowsHide: headless,
    env: mergedEnv,
  });
  return {
    child,
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
  };
}

async function waitForCdp(
  endpoint: string,
  proc: LaunchedBrowserProcess,
  timeoutMs = CDP_READY_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.child && proc.child.exitCode !== null) {
      throw new Error(`Browser exited before CDP became ready (exit code ${proc.child.exitCode}).`);
    }
    try {
      const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {
      // Browser is still starting up.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Browser did not expose CDP at ${endpoint} within ${Math.round(timeoutMs / 1_000)}s.`);
}

async function waitForProcessExit(proc: LaunchedBrowserProcess, timeoutMs: number): Promise<boolean> {
  if (proc.child) {
    if (proc.child.exitCode !== null) return true;
    return new Promise((resolve) => {
      const child = proc.child!;
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        resolve(child.exitCode !== null);
      }, timeoutMs);
      child.once("exit", onExit);
    });
  }
  if (!proc.pid) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(proc.pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return !isPidAlive(proc.pid);
}

async function killBrowserProcess(proc: LaunchedBrowserProcess): Promise<void> {
  const pid = proc.pid ?? proc.child?.pid;
  if (process.platform === "win32" && pid) {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 5_000 }, () => resolve());
    });
    return;
  }
  if (proc.child && proc.child.exitCode === null && !proc.child.killed) {
    proc.child.kill("SIGTERM");
  } else if (pid && isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already exited.
    }
  }
}

async function terminateManagedBrowser(browser: Browser, proc: LaunchedBrowserProcess): Promise<void> {
  try {
    if (browser.isConnected()) {
      const cdp = await Promise.race([
        browser.newBrowserCDPSession(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
      ]);
      if (cdp) {
        await Promise.race([
          cdp.send("Browser.close"),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]).catch(() => undefined);
      }
    }
  } catch {
    // Fall back to Playwright close and process termination.
  }

  await Promise.race([
    browser.close().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  ]);

  if (await waitForProcessExit(proc, 3_000)) return;
  await killBrowserProcess(proc);
  await waitForProcessExit(proc, 2_000);
}

async function revealVisibleWindow(browser: Browser, page: Page): Promise<void> {
  try {
    const cdp = await browser.newBrowserCDPSession();
    const result = (await cdp.send("Browser.getWindowForTarget")) as { windowId?: number };
    if (typeof result.windowId === "number") {
      await cdp.send("Browser.setWindowBounds", {
        windowId: result.windowId,
        bounds: { windowState: "normal", left: 100, top: 60, width: 1200, height: 860 },
      });
    }
  } catch {
    // Non-fatal.
  }
  await page.bringToFront().catch(() => undefined);
}

export class BrowserManager {
  private readonly handles = new Map<string, AccountBrowserHandle>();
  private readonly mutex = new KeyedMutex();
  private readonly museUrl: string;
  private readonly headlessPolicy: HeadlessPolicy;
  private readonly browserExecutable: string | undefined;
  private readonly defaultProxy: string | undefined;
  private readonly defaultVideoProxy: string | undefined;
  private readonly defaultProxyBypass: string | undefined;
  private readonly locale: string;
  private readonly acceptLanguage: string;
  private readonly timezone: string;
  private readonly logger: Logger;

  constructor(
    private readonly store: MuseStore,
    options: BrowserManagerOptions = {},
  ) {
    this.museUrl = options.museUrl ?? DEFAULT_MUSE_URL;
    this.headlessPolicy = options.headlessPolicy ?? "auto";
    this.browserExecutable = options.browserExecutable;
    this.defaultProxy = options.defaultProxy?.trim() || undefined;
    this.defaultVideoProxy = options.defaultVideoProxy?.trim() || undefined;
    this.defaultProxyBypass = options.defaultProxyBypass?.trim() || undefined;
    this.locale = options.locale?.trim() || "en-US";
    this.acceptLanguage = options.acceptLanguage?.trim() || `${this.locale},en;q=0.9`;
    this.timezone = options.timezone?.trim() || "America/New_York";
    this.logger = (options.logger ?? noopLogger).child("browser");
  }

  resolveProxyForAccount(
    account?: Pick<AccountRecord, "proxy">,
    overrideProxy?: string,
  ): ParsedProxyConfig | undefined {
    if (overrideProxy !== undefined) {
      return isExplicitNoProxy(overrideProxy)
        ? undefined
        : parseProxyConfig(overrideProxy, this.defaultProxyBypass);
    }
    if (account?.proxy !== undefined) {
      return isExplicitNoProxy(account.proxy)
        ? undefined
        : parseProxyConfig(account.proxy, this.defaultProxyBypass);
    }
    if (this.defaultProxy !== undefined) {
      return isExplicitNoProxy(this.defaultProxy)
        ? undefined
        : parseProxyConfig(this.defaultProxy, this.defaultProxyBypass);
    }
    return undefined;
  }

  getDefaultProxyConfig(): ParsedProxyConfig | undefined {
    return this.resolveProxyForAccount(undefined, undefined);
  }

  getDefaultVideoProxyConfig(): ParsedProxyConfig | undefined {
    if (this.defaultVideoProxy !== undefined) {
      return isExplicitNoProxy(this.defaultVideoProxy)
        ? undefined
        : parseProxyConfig(this.defaultVideoProxy, this.defaultProxyBypass);
    }
    return undefined;
  }

  resolveVideoProxyForAccount(
    account?: Pick<AccountRecord, "proxy" | "videoProxy">,
    overrideProxy?: string,
  ): ParsedProxyConfig | undefined {
    if (overrideProxy !== undefined) {
      return isExplicitNoProxy(overrideProxy)
        ? undefined
        : parseProxyConfig(overrideProxy, this.defaultProxyBypass);
    }
    if (account?.videoProxy !== undefined) {
      return isExplicitNoProxy(account.videoProxy)
        ? undefined
        : parseProxyConfig(account.videoProxy, this.defaultProxyBypass);
    }
    if (account?.proxy !== undefined) {
      return isExplicitNoProxy(account.proxy)
        ? undefined
        : parseProxyConfig(account.proxy, this.defaultProxyBypass);
    }
    if (this.defaultVideoProxy !== undefined) {
      return isExplicitNoProxy(this.defaultVideoProxy)
        ? undefined
        : parseProxyConfig(this.defaultVideoProxy, this.defaultProxyBypass);
    }
    if (this.defaultProxy !== undefined) {
      return isExplicitNoProxy(this.defaultProxy)
        ? undefined
        : parseProxyConfig(this.defaultProxy, this.defaultProxyBypass);
    }
    return undefined;
  }

  private sessionFile(accountId: string): string {
    return path.join(this.store.sessionsDir, `${validateAccountId(accountId)}.json`);
  }

  private launchLockFile(accountId: string): string {
    return path.join(this.store.sessionsDir, `${validateAccountId(accountId)}.launch.lock`);
  }

  private operationLockFile(accountId: string): string {
    return path.join(this.store.sessionsDir, `${validateAccountId(accountId)}.operation.lock`);
  }

  getActivePage(accountId: string): Page | undefined {
    const existing = this.handles.get(accountId);
    if (existing && existing.browser.isConnected() && !existing.page.isClosed()) {
      return existing.page;
    }
    return undefined;
  }

  async pageFor(accountId: string, options: PageForOptions = {}): Promise<Page> {
    const account = await this.store.requireAccount(accountId);
    const effectiveProxy = this.resolveProxyForAccount(account, options.proxy);
    const desiredProxyKey = effectiveProxy?.cacheKey ?? "direct";
    const existing = this.handles.get(accountId);
    const wantsVisible = Boolean(options.forceVisible);
    if (existing && existing.browser.isConnected() && !existing.page.isClosed()) {
      if ((!wantsVisible || !existing.headless) && existing.proxyKey === desiredProxyKey) {
        return existing.page;
      }
      await this.closeProfileSessions(accountId);
    } else if (existing) {
      this.handles.delete(accountId);
    }

    if (!wantsVisible) {
      const shared = await this.tryAttachSharedSession(accountId, desiredProxyKey, effectiveProxy);
      if (shared) return shared;
    } else {
      await this.closeProfileSessions(accountId);
    }

    try {
      if (account.browserMode === "attach_cdp") {
        return await this.connectExternalCdp(account, desiredProxyKey);
      }

      const executablePath = account.browserExecutablePath ?? findBrowserExecutable(this.browserExecutable);
      if (!executablePath) {
        throw new MuseError(
          "browser_error",
          "No Chromium, Chrome, Brave, or Edge executable was detected on this machine.",
          ["Install Google Chrome/Chromium, or set MUSE_MCP_BROWSER_EXECUTABLE to its absolute path."],
        );
      }

      return await withFileLock(
        this.launchLockFile(accountId),
        LAUNCH_LOCK_TIMEOUT_MS,
        async () => {
          if (!wantsVisible) {
            const sharedAfterLock = await this.tryAttachSharedSession(accountId, desiredProxyKey, effectiveProxy);
            if (sharedAfterLock) return sharedAfterLock;
          }

          const port = await reserveLocalPort();
          const endpoint = `http://127.0.0.1:${port}`;
          const headless = shouldLaunchHeadless(this.headlessPolicy, account, options.forceVisible);
          const visibility: BrowserLaunchVisibility = headless ? "headless" : options.visibility ?? "background";
          const acceptLanguageList = this.cdpAcceptLanguageList();
          const args = [
            `--remote-debugging-port=${port}`,
            `--user-data-dir=${this.store.profileDir(accountId)}`,
            "--profile-directory=Default",
            "--no-first-run",
            "--no-default-browser-check",
            `--lang=${this.locale}`,
            `--accept-lang=${acceptLanguageList}`,
            "--disable-blink-features=AutomationControlled",
            "--disable-features=Translate,OptimizationGuideModelDownloading",
            ...(effectiveProxy
              ? [
                  `--proxy-server=${effectiveProxy.server}`,
                  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                ]
              : []),
            ...(effectiveProxy?.bypass ? [`--proxy-bypass-list=${effectiveProxy.bypass}`] : []),
            ...(headless
              ? ["--headless=new"]
              : visibility === "background"
                ? ["--new-window", "--start-minimized", "--window-position=100,60", "--window-size=1200,860"]
                : ["--new-window", "--window-position=100,60", "--window-size=1200,860"]),
            "about:blank",
          ];

          this.logger.info("Launching managed browser", {
            accountId,
            port,
            headless,
            visibility,
            locale: this.locale,
            timezone: this.timezone,
            ...(effectiveProxy ? { proxy: effectiveProxy.maskedUrl } : {}),
          });
          const launched = await launchBrowserProcess(executablePath, args, visibility, {
            TZ: this.timezone,
          });

          let browser: Browser | undefined;
          try {
            await waitForCdp(endpoint, launched);
            browser = await chromium.connectOverCDP(endpoint);
          } catch (error) {
            await killBrowserProcess(launched);
            throw error;
          }

          const context = browser.contexts()[0];
          if (!context) {
            await terminateManagedBrowser(browser, launched);
            throw new MuseError("browser_error", "Managed Chromium started without a usable browser context.");
          }

          if (effectiveProxy) {
            await this.attachProxyAuth(context, effectiveProxy);
          }
          await this.attachRequestHeadersAndLocale(browser, context);

          const page = await this.pickOrCreateMusePage(context);
          this.preparePage(page);
          if (visibility === "normal") {
            await revealVisibleWindow(browser, page);
          } else if (visibility === "background" && launched.pid) {
            void flashWindowsTaskbarByPid(launched.pid);
          }

          const session: SharedBrowserSession = {
            endpoint,
            ownerPid: process.pid,
            ...(launched.pid !== undefined ? { browserPid: launched.pid } : {}),
            headless,
            proxyKey: desiredProxyKey,
            createdAt: new Date().toISOString(),
          };
          await atomicWriteJson(this.sessionFile(accountId), session);

          this.handles.set(accountId, {
            browser,
            context,
            page,
            headless,
            visibility,
            proxyKey: desiredProxyKey,
            close: async () => {
              this.logger.info("Closing managed browser", { accountId, port });
              await terminateManagedBrowser(browser, launched);
              await unlink(this.sessionFile(accountId)).catch(() => undefined);
            },
          });

          return page;
        },
        `launch:${accountId}`,
      );
    } catch (error) {
      if (error instanceof MuseError) throw error;
      throw new MuseError(
        "browser_error",
        `Could not open Chromium for Muse account '${accountId}': ${error instanceof Error ? error.message : String(error)}`,
        {
          suggestions: [
            "Confirm Chrome/Chromium/Edge is installed or set MUSE_MCP_BROWSER_EXECUTABLE.",
            "For attach_cdp accounts, confirm the localhost /json/version endpoint is reachable.",
          ],
          cause: error,
        },
      );
    }
  }

  async importCookies(
    accountId: string,
    cookies: TransferredCookie[],
    options: PageForOptions = {},
  ): Promise<Page> {
    const page = await this.pageFor(accountId, options);
    const managed = this.handles.get(accountId);
    if (!managed) {
      throw new MuseError("browser_error", `Browser context for '${accountId}' is unavailable.`);
    }

    await managed.context.clearCookies();
    let importedCount = 0;
    const normalizedCookies = cookies.map((cookie) => {
      const secure = cookie.secure ?? true;
      const sameSite: "Strict" | "Lax" | "None" =
        cookie.sameSite === "strict"
          ? "Strict"
          : cookie.sameSite === "no_restriction" && secure
            ? "None"
            : "Lax";
      const common = {
        name: cookie.name,
        value: cookie.value,
        secure,
        httpOnly: cookie.httpOnly ?? false,
        sameSite,
        ...(cookie.expirationDate && cookie.expirationDate > 0 ? { expires: cookie.expirationDate } : {}),
      };
      if (cookie.hostOnly || cookie.name.startsWith("__Host-")) {
        const host = cookie.domain.replace(/^\./, "");
        return { ...common, url: `https://${host}${cookie.path || "/"}` };
      }
      return { ...common, domain: cookie.domain, path: cookie.path || "/" };
    });

    try {
      await managed.context.addCookies(normalizedCookies);
      importedCount = normalizedCookies.length;
    } catch {
      for (const entry of normalizedCookies) {
        try {
          await managed.context.addCookies([entry]);
          importedCount += 1;
        } catch {
          // Skip incompatible browser-specific cookie entry.
        }
      }
    }
    this.logger.info("Imported browser cookies", {
      accountId,
      received: cookies.length,
      imported: importedCount,
    });
    return page;
  }

  async runExclusive<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    return this.mutex.run(accountId, () =>
      withFileLock(
        this.operationLockFile(accountId),
        OPERATION_LOCK_TIMEOUT_MS,
        operation,
        `account:${accountId}`,
      ),
    );
  }

  async closeProfileSessions(accountId: string): Promise<void> {
    const existing = this.handles.get(accountId);
    if (existing) {
      this.handles.delete(accountId);
      await existing.close().catch(() => undefined);
    }

    let session: SharedBrowserSession | undefined;
    try {
      session = JSON.parse(await readFile(this.sessionFile(accountId), "utf8")) as SharedBrowserSession;
    } catch {
      session = undefined;
    }

    if (session && /^http:\/\/127\.0\.0\.1:\d+$/.test(session.endpoint)) {
      try {
        const probe = await fetch(`${session.endpoint}/json/version`, { signal: AbortSignal.timeout(1_000) });
        if (probe.ok) {
          const browser = await chromium.connectOverCDP(session.endpoint);
          await terminateManagedBrowser(
            browser,
            session.browserPid ? { pid: session.browserPid } : {},
          );
        } else if (session.browserPid && isPidAlive(session.browserPid)) {
          await killBrowserProcess({ pid: session.browserPid });
        }
      } catch {
        if (session.browserPid && isPidAlive(session.browserPid)) {
          await killBrowserProcess({ pid: session.browserPid });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }

    await unlink(this.sessionFile(accountId)).catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    const entries = [...this.handles.values()];
    this.handles.clear();
    await Promise.allSettled(entries.map((entry) => entry.close()));
  }

  private async connectExternalCdp(account: AccountRecord, proxyKey: string): Promise<Page> {
    if (!account.cdpUrl) {
      throw new MuseError("validation_error", `Account '${account.id}' uses attach_cdp but has no cdpUrl.`);
    }
    const browser = await chromium.connectOverCDP(account.cdpUrl);
    const context = browser.contexts()[0];
    if (!context) {
      throw new MuseError("browser_error", `No browser context was exposed at ${account.cdpUrl}.`);
    }
    const page = await this.pickOrCreateMusePage(context);
    this.preparePage(page);
    this.handles.set(account.id, {
      browser,
      context,
      page,
      headless: false,
      visibility: "normal",
      proxyKey,
      close: async () => undefined,
    });
    return page;
  }

  private async tryAttachSharedSession(
    accountId: string,
    desiredProxyKey: string,
    effectiveProxy?: ParsedProxyConfig,
  ): Promise<Page | null> {
    let session: SharedBrowserSession;
    try {
      session = JSON.parse(await readFile(this.sessionFile(accountId), "utf8")) as SharedBrowserSession;
    } catch {
      return null;
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(session.endpoint)) return null;
    const sessionProxyKey = session.proxyKey ?? "direct";
    if (sessionProxyKey !== desiredProxyKey) {
      await this.closeProfileSessions(accountId);
      return null;
    }

    try {
      const probe = await fetch(`${session.endpoint}/json/version`, { signal: AbortSignal.timeout(1_000) });
      if (!probe.ok) return null;
      const browser = await chromium.connectOverCDP(session.endpoint);
      const context = browser.contexts()[0];
      if (!context) return null;
      if (effectiveProxy) {
        await this.attachProxyAuth(context, effectiveProxy);
      }
      await this.attachRequestHeadersAndLocale(browser, context);
      const page = await this.pickOrCreateMusePage(context);
      this.preparePage(page);
      this.handles.set(accountId, {
        browser,
        context,
        page,
        headless: session.headless ?? true,
        visibility: session.headless === false ? "background" : "headless",
        proxyKey: desiredProxyKey,
        close: async () => undefined,
      });
      this.logger.debug("Attached to shared browser session", { accountId, endpoint: session.endpoint });
      return page;
    } catch {
      return null;
    }
  }

  private async attachProxyAuth(context: BrowserContext, proxy: ParsedProxyConfig): Promise<void> {
    if (proxy.username === undefined && proxy.password === undefined) return;
    const username = proxy.username ?? "";
    const password = proxy.password ?? "";
    const attached = new WeakSet<Page>();

    const attachPage = async (page: Page): Promise<void> => {
      if (attached.has(page) || page.isClosed()) return;
      attached.add(page);
      try {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Fetch.enable", { handleAuthRequests: true });
        cdp.on("Fetch.requestPaused", (event) => {
          void cdp.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => undefined);
        });
        cdp.on("Fetch.authRequired", (event) => {
          const isProxy = event.authChallenge?.source === "Proxy";
          void cdp
            .send("Fetch.continueWithAuth", {
              requestId: event.requestId,
              authChallengeResponse: isProxy
                ? { response: "ProvideCredentials", username, password }
                : { response: "Default" },
            })
            .catch(() => undefined);
        });
      } catch (error) {
        this.logger.warn("Could not attach CDP proxy auth handler", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    context.on("page", (page) => {
      void attachPage(page);
    });
    await Promise.all(context.pages().map((page) => attachPage(page)));
  }

  private async attachRequestHeadersAndLocale(browser: Browser, context: BrowserContext): Promise<void> {
    let cleanUserAgent: string | undefined;
    let userAgentMetadata:
      | {
          brands: Array<{ brand: string; version: string }>;
          fullVersionList: Array<{ brand: string; version: string }>;
          fullVersion: string;
          platform: string;
          platformVersion: string;
          architecture: string;
          model: string;
          mobile: boolean;
          bitness: string;
        }
      | undefined;

    try {
      const browserCdp = await browser.newBrowserCDPSession();
      const versionInfo = (await browserCdp.send("Browser.getVersion")) as {
        userAgent?: string;
        product?: string;
      };
      const rawUa = versionInfo.userAgent ?? "";
      if (rawUa) {
        cleanUserAgent = rawUa.replace(/\bHeadlessChrome\//g, "Chrome/");
        const versionMatch = cleanUserAgent.match(/\bChrome\/(\d+)\.(\d+\.\d+\.\d+)/);
        const major = versionMatch?.[1];
        const fullVersion = versionMatch ? `${versionMatch[1]}.${versionMatch[2]}` : undefined;
        if (major && fullVersion) {
          const platformName =
            process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";
          const platformVersion = process.platform === "win32" ? "15.0.0" : process.platform === "darwin" ? "14.0.0" : "6.0.0";
          userAgentMetadata = {
            brands: [
              { brand: "Chromium", version: major },
              { brand: "Google Chrome", version: major },
              { brand: "Not:A-Brand", version: "24" },
            ],
            fullVersionList: [
              { brand: "Chromium", version: fullVersion },
              { brand: "Google Chrome", version: fullVersion },
              { brand: "Not:A-Brand", version: "24.0.0.0" },
            ],
            fullVersion,
            platform: platformName,
            platformVersion,
            architecture: process.arch === "arm64" ? "arm" : "x86",
            model: "",
            mobile: false,
            bitness: "64",
          };
        }
      }
    } catch {
      // Non-fatal: still apply Accept-Language / locale / timezone overrides below.
    }

    const navigatorPlatform =
      process.platform === "win32" ? "Win32" : process.platform === "darwin" ? "MacIntel" : "Linux x86_64";
    const cdpAcceptLanguage = this.cdpAcceptLanguageList();
    const attached = new WeakSet<Page>();

    const applyToPage = async (page: Page): Promise<void> => {
      if (attached.has(page) || page.isClosed()) return;
      attached.add(page);
      try {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Network.enable").catch(() => undefined);
        await cdp
          .send("Network.setExtraHTTPHeaders", {
            headers: {
              "Accept-Language": this.acceptLanguage,
            },
          })
          .catch(() => undefined);
        if (cleanUserAgent) {
          await cdp
            .send("Emulation.setUserAgentOverride", {
              userAgent: cleanUserAgent,
              acceptLanguage: cdpAcceptLanguage,
              platform: navigatorPlatform,
              ...(userAgentMetadata ? { userAgentMetadata } : {}),
            })
            .catch(() => undefined);
        }
        await cdp.send("Emulation.setLocaleOverride", { locale: this.locale }).catch(() => undefined);
        await cdp.send("Emulation.setTimezoneOverride", { timezoneId: this.timezone }).catch(() => undefined);
      } catch (error) {
        this.logger.warn("Could not apply CDP locale/header overrides", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    context.on("page", (page) => {
      void applyToPage(page);
    });
    await Promise.all(context.pages().map((page) => applyToPage(page)));
    await this.normalizeMetaLocaleCookies(context);
  }

  private cdpAcceptLanguageList(): string {
    const cleaned = this.acceptLanguage
      .split(",")
      .map((part) => part.split(";")[0]?.trim())
      .filter(Boolean)
      .join(",");
    return cleaned || this.locale;
  }

  private async normalizeMetaLocaleCookies(context: BrowserContext): Promise<void> {
    const cookieLocale = this.locale.replace("-", "_");
    try {
      const existing = await context.cookies(["https://muse.ai", "https://meta.ai", "https://www.facebook.com"]);
      const toUpdate = existing.filter(
        (cookie) => cookie.name.toLowerCase() === "locale" && cookie.value !== cookieLocale,
      );
      if (toUpdate.length === 0) return;
      await context.addCookies(
        toUpdate.map((cookie) => ({
          name: cookie.name,
          value: cookieLocale,
          domain: cookie.domain,
          path: cookie.path || "/",
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          sameSite: cookie.sameSite,
          ...(cookie.expires && cookie.expires > 0 ? { expires: cookie.expires } : {}),
        })),
      );
      this.logger.info("Normalized Meta locale cookies", {
        count: toUpdate.length,
        locale: cookieLocale,
      });
    } catch {
      // Non-fatal.
    }
  }

  private async pickOrCreateMusePage(context: BrowserContext): Promise<Page> {
    const pages = context.pages().filter((candidate) => !candidate.isClosed());
    return (
      pages.find((candidate) => isMuseOriginUrl(candidate.url())) ??
      pages[0] ??
      (await context.newPage())
    );
  }

  private preparePage(page: Page): void {
    page.setDefaultTimeout(PAGE_DEFAULT_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(PAGE_NAVIGATION_TIMEOUT_MS);
  }
}
