import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { connectCdp } from "./cdp.js";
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
import { BrowserPoolController } from "./browser-pool.js";
import { resolveConcurrencyLimits, type ConcurrencyLimits } from "./concurrency-queue.js";
import { KeyedMutex, withFileLock } from "./file-lock.js";
import {
  assertExternalCdpUrl,
  isExternalCdpAccount,
  isExternalHandleReusable,
  normalizeTransferredCookies,
} from "./gpm-cdp-guard.js";
import { noopLogger, type Logger } from "./logger.js";
import type { MuseStore } from "./store.js";

/** Resource types a proxied page never loads (proxy bandwidth is paid; sending a prompt needs none of them). */
export const HEAVY_THROUGH_PROXY = new Set(["Image", "Media", "Font"]);
/** A file a page fetches by script (a clip turned into a blob:, a picture) — never through the proxy either, whatever its type. */
export const HEAVY_FILE_URL = /\.(?:mp4|m4v|mov|webm|m3u8|ts|jpe?g|png|webp|gif|avif|woff2?|ttf|otf)(?:[?#]|$)/i;

/** Whether a proxied page's request is heavy: never loaded through the paid proxy (its file comes on the account's own route). */
export function heavyThroughProxy(resourceType: string, method: string, url: string): boolean {
  if (HEAVY_THROUGH_PROXY.has(resourceType)) return true;
  if (method !== "GET") return false;
  try {
    return HEAVY_FILE_URL.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

export type BrowserLaunchVisibility = "headless" | "background" | "normal";

interface AccountBrowserHandle {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  headless: boolean;
  visibility: BrowserLaunchVisibility;
  proxyKey: string;
  cdpUrl?: string;
  external?: boolean;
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
  concurrencyOverrides?: Partial<ConcurrencyLimits>;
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
  await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], {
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
          "-WindowStyle",
          "Hidden",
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
    windowsHide: true,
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
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 5_000, windowsHide: true }, () => resolve());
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

export { normalizeTransferredCookies };

export class BrowserManager {
  private readonly handles = new Map<string, AccountBrowserHandle>();
  /** accounts with a clip in progress: the proxy their browser stays on until the clip ends (holdProxy) */
  private readonly holds = new Map<string, { count: number; proxy: ParsedProxyConfig }>();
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
  private readonly pool: BrowserPoolController;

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
    const concurrencyOverrides = options.concurrencyOverrides;
    this.pool = new BrowserPoolController({
      getLimits: () =>
        resolveConcurrencyLimits({
          providerId: "muse-ai",
          dataDir: this.store.dataDir,
          ...(concurrencyOverrides ? { overrides: concurrencyOverrides } : {}),
        }),
      listManagedAccountIds: () => {
        const ids: string[] = [];
        for (const [id, handle] of this.handles.entries()) {
          if (!handle.external && handle.browser.isConnected() && !handle.page.isClosed()) {
            ids.push(id);
          }
        }
        return ids;
      },
      isManagedEvictable: (id) => {
        const handle = this.handles.get(id);
        return Boolean(
          handle &&
            !handle.external &&
            handle.headless &&
            !this.holds.has(id) &&
            handle.browser.isConnected() &&
            !handle.page.isClosed(),
        );
      },
      closeManagedAccount: async (id) => {
        this.logger.info("Closing idle managed browser", { accountId: id });
        await this.closeProfileSessions(id);
      },
    });
  }

  /** Marks an account's browser as actively used by a job so idle eviction skips it until released. */
  beginAccountUse(accountId: string): () => void {
    return this.pool.beginUse(accountId);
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

  private pendingCookiesFile(accountId: string): string {
    return path.join(this.store.dataDir, "pending-cookies", `${validateAccountId(accountId)}.json`);
  }

  private hasPendingCookies(accountId: string): boolean {
    try {
      const st = statSync(this.pendingCookiesFile(accountId));
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  private launchLockFile(accountId: string): string {
    return path.join(this.store.sessionsDir, `${validateAccountId(accountId)}.launch.lock`);
  }

  private operationLockFile(accountId: string): string {
    return path.join(this.store.sessionsDir, `${validateAccountId(accountId)}.operation.lock`);
  }

  /** The proxy (its cache key; "direct" = none) the account's open browser goes out through; undefined = no browser is open. */
  proxyKeyOf(accountId: string): string | undefined {
    const existing = this.handles.get(accountId);
    return existing && existing.browser.isConnected() && !existing.page.isClosed() ? existing.proxyKey : undefined;
  }

  /**
   * Keeps the account's browser on `proxy` while a clip is in progress on it: any other step of the account that names no proxy of its
   * own (a chat, a session check, a picture) runs on that same proxied browser instead of relaunching it direct, so the clip's chat is
   * never swapped out from under it. Returns the release.
   */
  holdProxy(accountId: string, proxy: ParsedProxyConfig): () => void {
    const held = this.holds.get(accountId);
    if (held && held.proxy.cacheKey === proxy.cacheKey) held.count += 1;
    else this.holds.set(accountId, { count: (held?.count ?? 0) + 1, proxy });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const now = this.holds.get(accountId);
      if (!now) return;
      if (now.count <= 1) this.holds.delete(accountId);
      else now.count -= 1;
    };
  }

  /**
   * The proxy a browser of the account is opened on for a step: the one the step names; else, while a clip is in progress on the
   * account, the clip's (holdProxy: the step stays on the clip's proxied browser); else the account's own route.
   */
  effectiveProxyFor(account: AccountRecord, options: Pick<PageForOptions, "proxy"> = {}): ParsedProxyConfig | undefined {
    const held = options.proxy === undefined ? this.holds.get(account.id)?.proxy : undefined;
    return held ?? this.resolveProxyForAccount(account, options.proxy);
  }

  /** The proxy a clip in progress holds the account's browser on (holdProxy), if any. */
  heldProxyOf(accountId: string): ParsedProxyConfig | undefined {
    return this.holds.get(accountId)?.proxy;
  }

  getActivePage(accountId: string): Page | undefined {
    const existing = this.handles.get(accountId);
    if (existing && existing.browser.isConnected() && !existing.page.isClosed()) {
      return existing.page;
    }
    return undefined;
  }

  invalidateExternalHandle(accountId: string): void {
    const existing = this.handles.get(accountId);
    if (existing?.external) this.handles.delete(accountId);
  }

  async pageFor(accountId: string, options: PageForOptions = {}): Promise<Page> {
    const account = await this.store.requireAccount(accountId);
    const isExternal = isExternalCdpAccount(account);
    const effectiveProxy = this.effectiveProxyFor(account, options);
    const desiredProxyKey = effectiveProxy?.cacheKey ?? "direct";
    const existing = this.handles.get(accountId);
    const wantsVisible = Boolean(options.forceVisible);

    if (isExternal) {
      if (isExternalHandleReusable(existing, account)) {
        const imported = await this.applyPendingCookies(accountId, existing!.context);
        if (imported > 0) await existing!.page.goto(this.museUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => undefined);
        return existing!.page;
      }
      if (existing) this.handles.delete(accountId);
      return await this.connectExternalCdp(account, desiredProxyKey);
    }

    if (existing && existing.browser.isConnected() && !existing.page.isClosed()) {
      if ((!wantsVisible || !existing.headless) && existing.proxyKey === desiredProxyKey) {
        const imported = await this.applyPendingCookies(accountId, existing.context);
        if (imported > 0) await existing.page.goto(this.museUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => undefined);
        this.pool.touch(accountId);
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
          const releaseLaunchSlot = headless ? await this.pool.acquireLaunchSlot(accountId) : () => undefined;
          try {
            const hasPending = this.hasPendingCookies(accountId);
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
                ? ["--headless=new", "--window-size=1200,860"]
                : visibility === "background"
                  ? ["--new-window", "--start-minimized", "--window-position=100,60", "--window-size=1200,860"]
                  : ["--new-window", "--window-position=100,60", "--window-size=1200,860"]),
              hasPending ? "--app=about:blank" : "about:blank",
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
              browser = await connectCdp(endpoint);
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
            const imported = await this.applyPendingCookies(accountId, context);

            const page = await this.pickOrCreateMusePage(context);
            this.preparePage(page);
            if (hasPending || imported > 0) {
              await page.goto(this.museUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => undefined);
            }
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
            this.pool.touch(accountId);

            return page;
          } finally {
            releaseLaunchSlot();
          }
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

  private normalizeTransferredCookies(cookies: ReadonlyArray<TransferredCookie | Record<string, unknown>>) {
    return normalizeTransferredCookies(cookies);
  }

  private async addNormalizedCookiesToContext(
    context: BrowserContext,
    normalizedCookies: Array<Parameters<BrowserContext["addCookies"]>[0][number]>,
  ): Promise<number> {
    if (normalizedCookies.length === 0) return 0;
    try {
      await context.addCookies(normalizedCookies);
      return normalizedCookies.length;
    } catch {
      let importedCount = 0;
      for (const entry of normalizedCookies) {
        try {
          await context.addCookies([entry]);
          importedCount += 1;
        } catch {
          // Skip incompatible browser-specific cookie entry.
        }
      }
      return importedCount;
    }
  }

  /**
   * Consumes staged `<DETI_PLUGIN_DATA_DIR>/pending-cookies/<accountId>.json` written by
   * `V2MediaStudioService.importProviderSession()`, injects valid cookies into `context`,
   * and deletes the staging file safely. Never throws on missing or malformed staging files.
   */
  async applyPendingCookies(accountId: string, context: BrowserContext): Promise<number> {
    const filePath = this.pendingCookiesFile(accountId);
    let rawText: string;
    try {
      rawText = await readFile(filePath, "utf8");
    } catch {
      return 0;
    }

    let imported = 0;
    try {
      const parsed = JSON.parse(rawText) as unknown;
      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown }).cookies)
          ? (parsed as { cookies: unknown[] }).cookies
          : [];
      const normalized = this.normalizeTransferredCookies(
        rawList.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")),
      );
      if (normalized.length > 0) {
        imported = await this.addNormalizedCookiesToContext(context, normalized);
        this.logger.info("Applied staged pending cookies", {
          accountId,
          received: rawList.length,
          imported,
        });
      }
    } catch (error) {
      this.logger.warn("Ignored malformed pending-cookies staging file", {
        accountId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await unlink(filePath).catch(() => undefined);
    }
    return imported;
  }

  /** Reads staged pending-cookies without consuming them (used by bulk export). */
  async readPendingCookies(accountId: string): Promise<TransferredCookie[]> {
    const filePath = this.pendingCookiesFile(accountId);
    try {
      const rawText = await readFile(filePath, "utf8");
      const parsed = JSON.parse(rawText) as unknown;
      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown }).cookies)
          ? (parsed as { cookies: unknown[] }).cookies
          : [];
      return rawList
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((c): TransferredCookie | null => {
          const name = typeof c.name === "string" ? c.name.trim() : "";
          const value = typeof c.value === "string" ? c.value : "";
          const domain = typeof c.domain === "string" ? c.domain.trim() : "";
          if (!name || !domain) return null;
          const exp =
            typeof c.expirationDate === "number" && Number.isFinite(c.expirationDate) && c.expirationDate > 0
              ? c.expirationDate
              : typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0
                ? c.expires
                : undefined;
          const sameSite =
            c.sameSite === "no_restriction" ||
            c.sameSite === "lax" ||
            c.sameSite === "strict" ||
            c.sameSite === "unspecified"
              ? c.sameSite
              : undefined;
          return {
            name,
            value,
            domain,
            path: typeof c.path === "string" ? c.path : "/",
            hostOnly: typeof c.hostOnly === "boolean" ? c.hostOnly : !domain.startsWith("."),
            ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
            ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
            ...(sameSite ? { sameSite } : {}),
            ...(exp !== undefined ? { expirationDate: exp } : {}),
          };
        })
        .filter((item): item is TransferredCookie => item !== null);
    } catch {
      return [];
    }
  }

  /** Atomically stages pending cookies for an account so the next browser open injects them without launching Chrome now. */
  async stagePendingCookies(accountId: string, cookies: TransferredCookie[], importedAt = Date.now()): Promise<void> {
    const filePath = this.pendingCookiesFile(accountId);
    await mkdir(path.dirname(filePath), { recursive: true });
    await atomicWriteJson(filePath, {
      provider: "muse-ai",
      accountId: validateAccountId(accountId),
      importedAt,
      cookies,
    });
  }

  /** Extracts live Muse/Meta/Facebook cookies for an account from pending-cookies or its local Chromium profile. */
  async exportAccountCookies(
    accountId: string,
    options: { extractFromBrowser?: boolean } = {},
  ): Promise<{ cookies: TransferredCookie[]; source: "pending" | "browser" | "none" }> {
    const id = validateAccountId(accountId);
    const pending = await this.readPendingCookies(id);
    if (pending.length > 0) {
      return { cookies: pending, source: "pending" };
    }
    if (options.extractFromBrowser === false) {
      return { cookies: [], source: "none" };
    }

    const existing = this.handles.get(id);
    const toTransferred = (
      rawList: Awaited<ReturnType<BrowserContext["cookies"]>>,
    ): TransferredCookie[] =>
      rawList
        .filter((c) => c.name && c.domain)
        .map((c): TransferredCookie => {
          const sameSite =
            c.sameSite === "None"
              ? "no_restriction"
              : c.sameSite === "Lax"
                ? "lax"
                : c.sameSite === "Strict"
                  ? "strict"
                  : "unspecified";
          return {
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path || "/",
            hostOnly: !c.domain.startsWith("."),
            secure: c.secure,
            httpOnly: c.httpOnly,
            sameSite,
            ...(c.expires && c.expires > 0 ? { expirationDate: c.expires } : {}),
          };
        });

    const targetOrigins = ["https://muse.ai", "https://meta.ai", "https://www.facebook.com"];
    if (existing && existing.browser.isConnected() && !existing.page.isClosed()) {
      const live = await existing.context.cookies(targetOrigins).catch(() => []);
      const converted = toTransferred(live);
      return converted.length > 0 ? { cookies: converted, source: "browser" } : { cookies: [], source: "none" };
    }

    // Only launch headless Chromium if this account actually has a populated profile cookies DB on disk.
    const profileDir = this.store.profileDir(id);
    const hasProfileDb =
      existsSync(path.join(profileDir, "Default", "Network", "Cookies")) ||
      existsSync(path.join(profileDir, "Default", "Cookies"));
    if (!hasProfileDb) {
      return { cookies: [], source: "none" };
    }

    return this.runExclusive(id, async () => {
      const stillPending = await this.readPendingCookies(id);
      if (stillPending.length > 0) return { cookies: stillPending, source: "pending" };
      const hadHandle = this.handles.has(id);
      try {
        await this.pageFor(id);
        const handle = this.handles.get(id);
        if (!handle) return { cookies: [], source: "none" };
        const live = await handle.context.cookies(targetOrigins).catch(() => []);
        const converted = toTransferred(live);
        return converted.length > 0 ? { cookies: converted, source: "browser" } : { cookies: [], source: "none" };
      } catch {
        return { cookies: [], source: "none" };
      } finally {
        if (!hadHandle) {
          await this.closeProfileSessions(id).catch(() => undefined);
        }
      }
    });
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
    const normalizedCookies = this.normalizeTransferredCookies(cookies);
    const importedCount = await this.addNormalizedCookiesToContext(managed.context, normalizedCookies);
    this.logger.info("Imported browser cookies", {
      accountId,
      received: cookies.length,
      imported: importedCount,
    });
    return page;
  }

  async runExclusive<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    const endUse = this.pool.beginUse(accountId);
    try {
      return await this.mutex.run(accountId, () =>
        withFileLock(
          this.operationLockFile(accountId),
          OPERATION_LOCK_TIMEOUT_MS,
          operation,
          `account:${accountId}`,
        ),
      );
    } finally {
      endUse();
    }
  }

  async closeProfileSessions(accountId: string): Promise<void> {
    const existing = this.handles.get(accountId);
    if (existing) {
      this.handles.delete(accountId);
      if (existing.external) {
        this.pool.onClosed(accountId);
        return;
      }
      await existing.close().catch(() => undefined);
    }
    const account = await this.store.requireAccount(accountId).catch(() => null);
    if (account && isExternalCdpAccount(account)) {
      this.pool.onClosed(accountId);
      return;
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
          const browser = await connectCdp(session.endpoint);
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
    this.pool.onClosed(accountId);
  }

  async closeAll(): Promise<void> {
    this.pool.dispose();
    const entries = [...this.handles.values()];
    this.handles.clear();
    await Promise.allSettled(entries.map((entry) => entry.close()));
  }

  private async connectExternalCdp(account: AccountRecord, proxyKey: string): Promise<Page> {
    const cdpUrl = assertExternalCdpUrl(account);
    let browser: Browser;
    try {
      browser = await connectCdp(cdpUrl);
    } catch (error) {
      throw new MuseError(
        "browser_error",
        `The browser this account is attached to does not answer at ${cdpUrl}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const context = browser.contexts()[0];
    if (!context) throw new MuseError("browser_error", `No browser context was exposed at ${cdpUrl}.`);
    const imported = await this.applyPendingCookies(account.id, context);
    const page = await this.pickOrCreateMusePage(context);
    this.preparePage(page);
    if (imported > 0) await page.goto(this.museUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => undefined);
    this.handles.set(account.id, { browser, context, page, headless: false, visibility: "normal", proxyKey, cdpUrl, external: true, close: async () => undefined });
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
      const browser = await connectCdp(session.endpoint);
      const context = browser.contexts()[0];
      if (!context) return null;
      if (effectiveProxy) {
        await this.attachProxyAuth(context, effectiveProxy);
      }
      await this.attachRequestHeadersAndLocale(browser, context);
      const imported = await this.applyPendingCookies(accountId, context);
      const page = await this.pickOrCreateMusePage(context);
      this.preparePage(page);
      if (imported > 0) {
        await page.goto(this.museUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => undefined);
      }
      this.handles.set(accountId, {
        browser,
        context,
        page,
        headless: session.headless ?? true,
        visibility: session.headless === false ? "background" : "headless",
        proxyKey: desiredProxyKey,
        close: async () => undefined,
      });
      this.pool.touch(accountId);
      this.logger.debug("Attached to shared browser session", { accountId, endpoint: session.endpoint });
      return page;
    } catch {
      return null;
    }
  }

  /**
   * Every page of a proxied browser: the proxy's credentials answered (CDP), and heavy resources — pictures, media, fonts — never
   * loaded through it (proxy bandwidth is paid; the page only has to send a prompt). Files are downloaded on the account's own route.
   */
  private async attachProxyAuth(context: BrowserContext, proxy: ParsedProxyConfig): Promise<void> {
    const withAuth = proxy.username !== undefined || proxy.password !== undefined;
    const username = proxy.username ?? "";
    const password = proxy.password ?? "";
    const attached = new WeakSet<Page>();

    const attachPage = async (page: Page): Promise<void> => {
      if (attached.has(page) || page.isClosed()) return;
      attached.add(page);
      try {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Fetch.enable", { handleAuthRequests: withAuth });
        cdp.on("Fetch.requestPaused", (event) => {
          if (heavyThroughProxy(String(event.resourceType), String(event.request?.method ?? "GET"), String(event.request?.url ?? ""))) {
            void cdp.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
            return;
          }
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
