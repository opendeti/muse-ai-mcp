import { existsSync } from "node:fs";
import path from "node:path";
import { DEFAULT_ACCOUNT_ID, MAX_MCP_TOOL_CALL_SECONDS } from "../config/constants.js";
import { resolveExtensionDirectory, type DataDirSource } from "../config/env.js";
import { MuseError } from "../domain/errors.js";
import { validateAccountId } from "../domain/paths.js";
import { isExplicitNoProxy, maskProxyForDisplay, parseProxyConfig } from "../domain/proxy.js";
import type {
  AccountListResult,
  AccountLoginResult,
  AccountProxyResult,
  AccountRecord,
  AccountsFile,
  AccountStatusReport,
  AccountSummaryItem,
  DoctorReport,
  MuseChatSummary,
  MuseJob,
  MuseJobRequest,
  MuseMessageItem,
  ResetMuseResult,
  SetDefaultAccountResult,
  TransferredBrowserSession,
} from "../domain/types.js";
import { findBrowserExecutable } from "../infra/browser-detector.js";
import type { BrowserManager } from "../infra/browser-manager.js";
import type { CookieBridge } from "../infra/cookie-bridge.js";
import { KeyedMutex } from "../infra/file-lock.js";
import { noopLogger, type Logger } from "../infra/logger.js";
import { detectFfprobeAvailable } from "../infra/media-probe.js";
import type { MuseStore } from "../infra/store.js";
import { PACKAGE_VERSION, SERVER_NAME } from "../version.js";
import { probeMuseAuth, requireMuseSession } from "./access-detector.js";
import {
  buildFailureFromErrorText,
  downloadMediaUrls,
  dumpDomDiagnostics,
  listChats,
  openChat,
  pollAssistantReply,
  readMessages,
  resetMuseOnPage,
  startNewChat,
  submitPrompt,
} from "./chat-driver.js";

export type ProgressReporter = (progress: number, message: string) => Promise<void>;

export interface MuseServiceOptions {
  store: MuseStore;
  browsers: BrowserManager;
  cookieBridge?: CookieBridge;
  extensionDirectory?: string;
  museUrl: string;
  dataDirSource: DataDirSource;
  initialWaitSeconds: number;
  browserExecutable?: string;
  logger?: Logger;
}

interface ActiveRunState {
  beforeAssistantCount: number;
  accountId: string;
  promise: Promise<void>;
}

export class MuseService {
  readonly store: MuseStore;
  readonly browsers: BrowserManager;
  readonly cookieBridge: CookieBridge | undefined;
  readonly extensionDirectory: string;
  readonly museUrl: string;
  private readonly dataDirSource: DataDirSource;
  private readonly initialWaitSeconds: number;
  private readonly browserExecutable: string | undefined;
  private readonly logger: Logger;
  private readonly activeRuns = new Map<string, ActiveRunState>();
  private readonly pendingLogins = new Map<string, Promise<void>>();
  private readonly activeOperations = new Map<string, number>();
  private readonly dispatchMutex = new KeyedMutex();

  constructor(options: MuseServiceOptions) {
    this.store = options.store;
    this.browsers = options.browsers;
    this.cookieBridge = options.cookieBridge;
    this.extensionDirectory = options.extensionDirectory ?? resolveExtensionDirectory();
    this.museUrl = options.museUrl;
    this.dataDirSource = options.dataDirSource;
    this.initialWaitSeconds = options.initialWaitSeconds;
    this.browserExecutable = options.browserExecutable;
    this.logger = (options.logger ?? noopLogger).child("service");
  }

  dispose(): void {
    this.activeRuns.clear();
    this.activeOperations.clear();
    this.cookieBridge?.cancelWaiters();
    this.pendingLogins.clear();
  }

  private getBusyAccountIds(): string[] {
    return [...this.activeOperations.entries()]
      .filter(([, count]) => count > 0)
      .map(([id]) => id);
  }

  private async reserveAccount(
    options: { accountId?: string; preferLeastLoaded?: boolean } = {},
  ): Promise<AccountRecord> {
    return this.dispatchMutex.run("reserve", async () => {
      const account = await this.store.selectConnectedAccount({
        ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
        busyCounts: this.activeOperations,
        preferLeastLoaded: Boolean(options.preferLeastLoaded),
      });
      this.activeOperations.set(account.id, (this.activeOperations.get(account.id) ?? 0) + 1);
      return account;
    });
  }

  private releaseAccount(accountId: string): void {
    const current = this.activeOperations.get(accountId) ?? 0;
    if (current <= 1) {
      this.activeOperations.delete(accountId);
    } else {
      this.activeOperations.set(accountId, current - 1);
    }
  }

  private async withReservedAccount<T>(
    options: { accountId?: string; preferLeastLoaded?: boolean },
    operation: (account: AccountRecord) => Promise<T>,
  ): Promise<T> {
    const account = await this.reserveAccount(options);
    try {
      return await operation(account);
    } finally {
      this.releaseAccount(account.id);
    }
  }

  private buildAccountSummaries(file: AccountsFile): AccountSummaryItem[] {
    return file.accounts.map((item) => {
      const maskedProxy = maskProxyForDisplay(item.proxy);
      const maskedVideoProxy = maskProxyForDisplay(item.videoProxy);
      return {
        id: item.id,
        label: item.label,
        connectionStatus: item.connectionStatus ?? "unverified",
        isDefault: item.id === file.defaultAccountId,
        busy: (this.activeOperations.get(item.id) ?? 0) > 0,
        pendingLogin: this.pendingLogins.has(item.id),
        ...(item.viewerId ? { viewerId: item.viewerId } : {}),
        ...(item.lastVerifiedAt ? { lastVerifiedAt: item.lastVerifiedAt } : {}),
        browserMode: item.browserMode,
        ...(maskedProxy ? { proxy: maskedProxy } : {}),
        ...(maskedVideoProxy ? { videoProxy: maskedVideoProxy } : {}),
      };
    });
  }

  async listAccounts(): Promise<AccountListResult> {
    const file = await this.store.listAccounts();
    const accounts = this.buildAccountSummaries(file);
    const connectedCount = accounts.filter((item) => item.connectionStatus === "connected").length;
    const busyAccountIds = this.getBusyAccountIds();
    return {
      ...(file.defaultAccountId ? { defaultAccountId: file.defaultAccountId } : {}),
      totalAccounts: accounts.length,
      connectedCount,
      busyAccountIds,
      accounts,
      message:
        accounts.length === 0
          ? "No Muse AI accounts configured yet."
          : `${connectedCount}/${accounts.length} Muse AI account(s) connected${file.defaultAccountId ? ` (default: '${file.defaultAccountId}')` : ""}.`,
    };
  }

  async setDefaultAccount(accountId: string): Promise<SetDefaultAccountResult> {
    const { account, previousDefaultAccountId } = await this.store.setDefaultAccount(accountId);
    return {
      accountId: account.id,
      label: account.label,
      connectionStatus: account.connectionStatus ?? "unverified",
      ...(previousDefaultAccountId ? { previousDefaultAccountId } : {}),
      message: `Set Muse AI default account to '${account.id}'.`,
    };
  }

  async doctor(): Promise<DoctorReport> {
    await this.store.initialize();
    const accountsFile = await this.store.listAccounts();
    const majorNode = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
    const nodeSupported = majorNode >= 20;
    let detectedBrowser: string | undefined;
    const issues: string[] = [];

    try {
      detectedBrowser = findBrowserExecutable(this.browserExecutable);
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
    }

    if (!nodeSupported) {
      issues.push(`Node.js >= 20 is required (found ${process.version}).`);
    }
    if (!detectedBrowser) {
      issues.push("No Chrome, Chromium, Brave, or Edge browser executable was detected.");
    }

    const ffprobeAvailable = await detectFfprobeAvailable();
    const extensionPresent = existsSync(this.extensionDirectory);
    if (!extensionPresent) {
      issues.push(`Deti Bridge extension directory was not found at ${this.extensionDirectory}.`);
    }

    const defaultAccount = accountsFile.accounts.find((a) => a.id === accountsFile.defaultAccountId) ?? accountsFile.accounts[0];
    const connectionStatus = defaultAccount?.connectionStatus ?? "needs_login";
    const sessionReady = Boolean(defaultAccount && connectionStatus === "connected");
    if (!sessionReady) {
      issues.push(
        "No connected Muse AI session yet. Call muse_account_login and connect via the Deti Bridge browser extension.",
      );
    }

    const effectiveProxy = this.browsers.resolveProxyForAccount(defaultAccount);
    const effectiveVideoProxy = this.browsers.resolveVideoProxyForAccount(defaultAccount);
    const bridge = this.cookieBridge?.status();

    return {
      ok: nodeSupported && Boolean(detectedBrowser),
      server: SERVER_NAME,
      version: PACKAGE_VERSION,
      museUrl: this.museUrl,
      nodeVersion: process.version,
      node: {
        version: process.version,
        supported: nodeSupported,
      },
      platform: process.platform,
      dataDir: this.store.dataDir,
      dataDirSource: this.dataDirSource,
      browserDetected: Boolean(detectedBrowser),
      ...(detectedBrowser ? { browserExecutable: detectedBrowser } : {}),
      browser: {
        detected: Boolean(detectedBrowser),
        ...(detectedBrowser ? { executablePath: detectedBrowser } : {}),
      },
      ffprobeAvailable,
      extensionDirectory: this.extensionDirectory,
      extensionPresent,
      proxyConfigured: Boolean(effectiveProxy || effectiveVideoProxy),
      ...(effectiveProxy ? { proxy: effectiveProxy.maskedUrl } : {}),
      ...(effectiveVideoProxy ? { videoProxy: effectiveVideoProxy.maskedUrl } : {}),
      ...(bridge ? { bridge } : {}),
      session: {
        hasAccount: accountsFile.accounts.length > 0,
        ...(defaultAccount ? { defaultAccountId: defaultAccount.id } : {}),
        connectionStatus,
        ready: sessionReady,
      },
      readyForUse: nodeSupported && Boolean(detectedBrowser) && sessionReady,
      issues,
    };
  }

  private async applyBridgeSession(
    accountId: string,
    session: TransferredBrowserSession,
    label?: string,
    proxy?: string,
  ): Promise<{ connected: boolean; accountId: string; cookieCount: number; viewerId?: string; proxy?: string }> {
    const account = await this.store.ensureAccount(accountId, label ?? session.profile, {
      browserMode: "extension",
      ...(proxy !== undefined ? { proxy } : {}),
    });
    const effectiveProxy = this.browsers.resolveProxyForAccount(account, proxy);

    return this.browsers.runExclusive(account.id, async () => {
      await this.browsers.closeProfileSessions(account.id);
      const page = await this.browsers.importCookies(
        account.id,
        session.cookies,
        proxy !== undefined ? { proxy } : {},
      );
      const probe = await probeMuseAuth(page, this.museUrl);
      await this.store.markAccountStatus(account.id, probe.ok ? "connected" : "needs_login", {
        ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
        lastLoginUrl: probe.url,
        ...(probe.ok ? { makeDefault: true } : {}),
      });
      await this.browsers.closeProfileSessions(account.id);
      return {
        connected: probe.ok,
        accountId: account.id,
        cookieCount: session.cookies.length,
        ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
        ...(effectiveProxy ? { proxy: effectiveProxy.maskedUrl } : {}),
      };
    });
  }

  async getAccountStatus(options: { accountId?: string; verifyLive?: boolean } = {}): Promise<AccountStatusReport> {
    const file = await this.store.listAccounts();
    const explicitId =
      options.accountId && options.accountId.trim().toLowerCase() !== "auto"
        ? validateAccountId(options.accountId)
        : undefined;
    const targetId = explicitId ?? file.defaultAccountId ?? DEFAULT_ACCOUNT_ID;

    const queuedSession = this.cookieBridge?.consumeQueuedSession(explicitId);
    if (queuedSession) {
      const queuedTargetId = explicitId ?? queuedSession.accountId ?? targetId;
      await this.applyBridgeSession(queuedTargetId, queuedSession);
    } else if (options.verifyLive) {
      const account = await this.store.ensureAccount(targetId);
      await this.browsers.runExclusive(account.id, async () => {
        const page = await this.browsers.pageFor(account.id);
        const probe = await probeMuseAuth(page, this.museUrl);
        await this.store.markAccountStatus(account.id, probe.ok ? "connected" : "needs_login", {
          ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
          lastLoginUrl: probe.url,
        });
      });
    }

    const refreshed = await this.store.listAccounts();
    const accounts = this.buildAccountSummaries(refreshed);
    const connectedCount = accounts.filter((item) => item.connectionStatus === "connected").length;
    const busyAccountIds = this.getBusyAccountIds();
    const active = refreshed.accounts.find((a) => a.id === (explicitId ?? refreshed.defaultAccountId ?? targetId)) ?? refreshed.accounts[0];
    const connected = Boolean(active && active.connectionStatus === "connected");
    const bridge = this.cookieBridge?.status();

    return {
      status: connected ? "connected" : "needs_login",
      authenticated: connected,
      ready: connected,
      ...(refreshed.defaultAccountId ? { defaultAccountId: refreshed.defaultAccountId } : {}),
      connectedCount,
      busyAccountIds,
      accounts,
      ...(bridge ? { bridge } : {}),
      message: connected
        ? `Muse AI account '${active!.id}' is connected and ready (${connectedCount} connected total).`
        : "Muse AI needs connection via Deti Bridge. Call muse_account_login, then click Connect Muse AI in the Deti Bridge browser extension.",
    };
  }

  async beginInteractiveLogin(options: {
    accountId?: string;
    label?: string;
    force?: boolean;
    proxy?: string;
  } = {}): Promise<AccountLoginResult> {
    const accountId = validateAccountId(options.accountId ?? DEFAULT_ACCOUNT_ID);
    const account = await this.store.ensureAccount(accountId, options.label, {
      browserMode: "extension",
      ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
    });
    const effectiveProxy = this.browsers.resolveProxyForAccount(account, options.proxy);

    if (!options.force && account.connectionStatus === "connected") {
      const stillValid = await this.browsers.runExclusive(account.id, async () => {
        const page = await this.browsers.pageFor(
          account.id,
          options.proxy !== undefined ? { proxy: options.proxy } : {},
        );
        const probe = await probeMuseAuth(page, this.museUrl);
        if (probe.ok) {
          await this.store.markAccountStatus(account.id, "connected", {
            ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
            lastLoginUrl: probe.url,
          });
          return true;
        }
        return false;
      });
      if (stillValid) {
        return {
          status: "connected",
          accountId: account.id,
          loginUrl: this.museUrl,
          extensionDirectory: this.extensionDirectory,
          ...(effectiveProxy ? { proxy: effectiveProxy.maskedUrl } : {}),
          message: `Muse AI account '${account.id}' is already signed in.`,
        };
      }
    }

    if (!this.cookieBridge) {
      throw new MuseError(
        "browser_error",
        "Deti Bridge is not initialized in this MuseService instance.",
        ["Start the MCP server or pass CookieBridge into MuseService."],
      );
    }

    const port = await this.cookieBridge.start();

    const queued = this.cookieBridge.consumeQueuedSession(account.id);
    if (queued) {
      const imported = await this.applyBridgeSession(account.id, queued, options.label, options.proxy);
      if (imported.connected) {
        return {
          status: "connected",
          accountId: account.id,
          loginUrl: this.museUrl,
          bridgePort: port,
          extensionDirectory: this.extensionDirectory,
          ...(imported.proxy ? { proxy: imported.proxy } : {}),
          message: `Connected Muse AI account '${account.id}' via Deti Bridge (${imported.cookieCount} cookies transferred).`,
        };
      }
    }

    this.cookieBridge.cancelWaiters(account.id);
    const armedStatus = this.cookieBridge.armForSession(600, {
      accountId: account.id,
      ...(options.label ? { label: options.label } : {}),
    });
    await this.store.markAccountStatus(account.id, "needs_login", { lastLoginUrl: this.museUrl });

    const waiterPromise = this.cookieBridge
      .waitForSession(600, account.id)
      .then(async (session) => {
        const result = await this.applyBridgeSession(account.id, session, options.label, options.proxy);
        this.logger.info("Background Deti Bridge connection processed", {
          accountId: account.id,
          connected: result.connected,
          cookieCount: result.cookieCount,
        });
      })
      .catch((error) => {
        this.logger.debug("Background Deti Bridge waiter ended", {
          accountId: account.id,
          detail: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (this.pendingLogins.get(account.id) === waiterPromise) {
          this.pendingLogins.delete(account.id);
        }
      });

    this.pendingLogins.set(account.id, waiterPromise);

    return {
      status: "waiting_for_login",
      accountId: account.id,
      loginUrl: this.museUrl,
      bridgePort: port,
      extensionDirectory: this.extensionDirectory,
      ...(effectiveProxy ? { proxy: effectiveProxy.maskedUrl } : {}),
      ...(armedStatus.pendingAccountIds ? { pendingAccountIds: armedStatus.pendingAccountIds } : {}),
      message: `Deti Bridge is waiting on 127.0.0.1:${port} for account '${account.id}'. In your signed-in Chrome/Edge browser (logged into https://muse.ai), open the Deti Bridge extension (${this.extensionDirectory}), select account '${account.id}' if multiple are pending, and click Connect Muse AI, then check muse_account_status.`,
    };
  }

  async connectViaBridge(options: {
    accountId?: string;
    label?: string;
    waitSeconds?: number;
    proxy?: string;
  } = {}): Promise<{ connected: boolean; accountId: string; cookieCount: number; bridgePort: number; viewerId?: string; proxy?: string }> {
    if (!this.cookieBridge) {
      throw new MuseError("browser_error", "Deti Bridge is not initialized.");
    }
    const accountId = validateAccountId(options.accountId ?? DEFAULT_ACCOUNT_ID);
    const waitSeconds = options.waitSeconds ?? 300;
    const bridgePort = await this.cookieBridge.start();
    this.cookieBridge.armForSession(waitSeconds, {
      accountId,
      ...(options.label ? { label: options.label } : {}),
    });
    const session = await this.cookieBridge.waitForSession(waitSeconds, accountId);
    const result = await this.applyBridgeSession(accountId, session, options.label, options.proxy);
    if (!result.connected) {
      throw new MuseError(
        "needs_login",
        "Transferred cookies from Deti Bridge did not contain an active signed-in Muse AI session.",
        [
          "Open https://muse.ai in your normal Chrome/Edge browser, confirm you are signed in to Meta Muse, then click Connect Muse AI in Deti Bridge again.",
        ],
      );
    }
    return { ...result, bridgePort };
  }

  async setAccountProxy(
    options: { accountId?: string; proxy?: string; videoProxy?: string } = {},
  ): Promise<AccountProxyResult> {
    const file = await this.store.listAccounts();
    const targetId = options.accountId
      ? validateAccountId(options.accountId)
      : file.defaultAccountId ?? DEFAULT_ACCOUNT_ID;

    const envProxyConfig = this.browsers.getDefaultProxyConfig();
    const envVideoProxyConfig = this.browsers.getDefaultVideoProxyConfig();
    if (options.proxy === undefined && options.videoProxy === undefined) {
      const existing = file.accounts.find((item) => item.id === targetId);
      const accountProxy = maskProxyForDisplay(existing?.proxy);
      const accountVideoProxy = maskProxyForDisplay(existing?.videoProxy);
      const effective = this.browsers.resolveProxyForAccount(existing);
      const effectiveVideo = this.browsers.resolveVideoProxyForAccount(existing);
      const summaryParts: string[] = [];
      summaryParts.push(
        effective
          ? `default proxy: ${effective.maskedUrl}`
          : "default connection: direct (no proxy)",
      );
      if (effectiveVideo && effectiveVideo.maskedUrl !== effective?.maskedUrl) {
        summaryParts.push(`video-submit/reset proxy: ${effectiveVideo.maskedUrl}`);
      }
      return {
        accountId: targetId,
        ...(accountProxy ? { proxy: accountProxy } : {}),
        ...(envProxyConfig ? { envProxy: envProxyConfig.maskedUrl } : {}),
        ...(effective ? { effectiveProxy: effective.maskedUrl } : {}),
        ...(accountVideoProxy ? { videoProxy: accountVideoProxy } : {}),
        ...(envVideoProxyConfig ? { envVideoProxy: envVideoProxyConfig.maskedUrl } : {}),
        ...(effectiveVideo ? { effectiveVideoProxy: effectiveVideo.maskedUrl } : {}),
        cleared: false,
        message: `Muse AI account '${targetId}' proxy config — ${summaryParts.join("; ")}.`,
      };
    }

    const clearedProxy = options.proxy !== undefined && isExplicitNoProxy(options.proxy);
    const clearedVideoProxy = options.videoProxy !== undefined && isExplicitNoProxy(options.videoProxy);
    const parsedProxy =
      options.proxy !== undefined && !clearedProxy ? parseProxyConfig(options.proxy) : undefined;
    const parsedVideoProxy =
      options.videoProxy !== undefined && !clearedVideoProxy ? parseProxyConfig(options.videoProxy) : undefined;
    const updated = await this.store.setAccountProxy(targetId, options.proxy, {
      ...(options.videoProxy !== undefined ? { videoProxy: options.videoProxy } : {}),
    });
    if (options.proxy !== undefined) {
      await this.browsers.closeProfileSessions(targetId);
    }

    const accountProxy = maskProxyForDisplay(updated.proxy);
    const accountVideoProxy = maskProxyForDisplay(updated.videoProxy);
    const effective = this.browsers.resolveProxyForAccount(updated);
    const effectiveVideo = this.browsers.resolveVideoProxyForAccount(updated);
    const details: string[] = [];
    if (options.proxy !== undefined) {
      details.push(
        parsedProxy
          ? `saved default proxy ${parsedProxy.maskedUrl} and reset active browser session`
          : `cleared default proxy${envProxyConfig ? ` (falls back to MUSE_MCP_PROXY: ${envProxyConfig.maskedUrl})` : ""}`,
      );
    }
    if (options.videoProxy !== undefined) {
      details.push(
        parsedVideoProxy
          ? `saved video-submit/reset proxy ${parsedVideoProxy.maskedUrl} (polling & downloads stay direct)`
          : `cleared video-submit/reset proxy${envVideoProxyConfig ? ` (falls back to MUSE_MCP_VIDEO_PROXY: ${envVideoProxyConfig.maskedUrl})` : ""}`,
      );
    }
    return {
      accountId: targetId,
      ...(accountProxy ? { proxy: accountProxy } : {}),
      ...(envProxyConfig ? { envProxy: envProxyConfig.maskedUrl } : {}),
      ...(effective ? { effectiveProxy: effective.maskedUrl } : {}),
      ...(accountVideoProxy ? { videoProxy: accountVideoProxy } : {}),
      ...(envVideoProxyConfig ? { envVideoProxy: envVideoProxyConfig.maskedUrl } : {}),
      ...(effectiveVideo ? { effectiveVideoProxy: effectiveVideo.maskedUrl } : {}),
      cleared: Boolean(
        (options.proxy !== undefined && clearedProxy) ||
          (options.videoProxy !== undefined && clearedVideoProxy),
      ),
      message: `Updated Muse AI account '${targetId}': ${details.join("; ")}.`,
    };
  }

  async resetMuse(options: {
    accountId?: string;
    proxy?: string;
    agentName?: string;
    dryRun?: boolean;
  } = {}): Promise<ResetMuseResult> {
    return this.withReservedAccount(
      { ...(options.accountId ? { accountId: options.accountId } : {}), preferLeastLoaded: false },
      async (account) => {
        const effectiveProxy = this.browsers.resolveVideoProxyForAccount(account, options.proxy);
        const dryRun = Boolean(options.dryRun);

        return this.browsers.runExclusive(account.id, async () => {
          try {
            const page = await this.browsers.pageFor(
              account.id,
              effectiveProxy
                ? { proxy: effectiveProxy.normalizedUrl }
                : options.proxy !== undefined
                  ? { proxy: options.proxy }
                  : {},
            );
            await requireMuseSession(page, this.museUrl);
            const outcome = await resetMuseOnPage(page, this.museUrl, {
              ...(options.agentName !== undefined ? { agentName: options.agentName } : {}),
              dryRun,
            });
            const proxyLabel = effectiveProxy ? ` via proxy ${effectiveProxy.maskedUrl}` : "";
            return {
              accountId: account.id,
              reset: outcome.reset,
              dryRun: outcome.dryRun,
              agentName: outcome.agentName,
              ...(effectiveProxy ? { proxyUsed: effectiveProxy.maskedUrl } : {}),
              url: outcome.url,
              controlsFound: outcome.controlsFound,
              message: outcome.dryRun
                ? `Dry run succeeded${proxyLabel}: located 'Đặt lại Muse' / 'Reset Muse' in Settings without resetting.`
                : `Muse AI agent '${outcome.agentName}' was reset${proxyLabel}.`,
            };
          } finally {
            if (!dryRun || effectiveProxy !== undefined || options.proxy !== undefined) {
              await this.browsers.closeProfileSessions(account.id);
            }
          }
        });
      },
    );
  }

  async logoutAccount(
    accountId = DEFAULT_ACCOUNT_ID,
    options: { removeRecord?: boolean } = {},
  ): Promise<{ accountId: string; cleared: boolean; clearedProfile: boolean; removedRecord: boolean }> {
    const id = validateAccountId(accountId);
    this.cookieBridge?.cancelWaiters(id);
    this.pendingLogins.delete(id);
    await this.browsers.closeProfileSessions(id);
    const cleared = await this.store.clearAccountProfile(id, options);
    return {
      accountId: id,
      cleared: cleared.clearedProfile,
      clearedProfile: cleared.clearedProfile,
      removedRecord: cleared.removedRecord,
    };
  }

  async listChats(options: { accountId?: string; query?: string } = {}): Promise<{
    chats: MuseChatSummary[];
    threadUrl: string;
  }> {
    return this.withReservedAccount(
      { ...(options.accountId ? { accountId: options.accountId } : {}), preferLeastLoaded: false },
      async (account) =>
        this.browsers.runExclusive(account.id, async () => {
          const page = await this.browsers.pageFor(account.id);
          await requireMuseSession(page, this.museUrl);
          return listChats(page, this.museUrl, options.query);
        }),
    );
  }

  async readChat(options: { accountId?: string; chatTarget?: string; max?: number } = {}): Promise<{
    messages: MuseMessageItem[];
    count: number;
    threadUrl: string;
  }> {
    return this.withReservedAccount(
      { ...(options.accountId ? { accountId: options.accountId } : {}), preferLeastLoaded: false },
      async (account) =>
        this.browsers.runExclusive(account.id, async () => {
          const page = await this.browsers.pageFor(account.id);
          await requireMuseSession(page, this.museUrl);
          if (options.chatTarget) {
            await openChat(page, this.museUrl, options.chatTarget);
          }
          return readMessages(page, options.max ?? 50);
        }),
    );
  }

  async newChat(options: { accountId?: string } = {}): Promise<{ threadUrl: string }> {
    return this.withReservedAccount(
      { ...(options.accountId ? { accountId: options.accountId } : {}), preferLeastLoaded: false },
      async (account) =>
        this.browsers.runExclusive(account.id, async () => {
          const page = await this.browsers.pageFor(account.id);
          await requireMuseSession(page, this.museUrl);
          const threadUrl = await startNewChat(page, this.museUrl);
          return { threadUrl };
        }),
    );
  }

  async submitJob(
    request: MuseJobRequest,
    options: { maxCallMs?: number; onProgress?: ProgressReporter } = {},
  ): Promise<MuseJob> {
    const preferLeastLoaded =
      request.kind === "image" ||
      request.kind === "video" ||
      Boolean(request.newThread && !request.chatTarget);
    const account = await this.reserveAccount({
      ...(request.accountId ? { accountId: request.accountId } : {}),
      preferLeastLoaded,
    });
    let handedOffToBackground = false;

    try {
      const job = await this.store.createJob({ ...request, accountId: account.id });
      const waitMs = Math.min(options.maxCallMs ?? this.initialWaitSeconds * 1_000, MAX_MCP_TOOL_CALL_SECONDS * 1_000);

      job.status = "submitting";
      job.progress = 15;
      await this.store.saveJob(job);

      const effectivePrompt = formatMusePrompt(request);
      const submitProxy =
        request.kind === "video"
          ? this.browsers.resolveVideoProxyForAccount(account, request.proxy)
          : this.browsers.resolveProxyForAccount(account, request.proxy);
      const pollProxy = this.browsers.resolveProxyForAccount(account);
      const splitSubmitProxy = Boolean(submitProxy && submitProxy.cacheKey !== pollProxy?.cacheKey);

      const submitOutcome = await this.browsers.runExclusive(account.id, async () => {
        try {
          const page = await this.browsers.pageFor(
            account.id,
            submitProxy
              ? { proxy: submitProxy.normalizedUrl }
              : request.proxy !== undefined
                ? { proxy: request.proxy }
                : {},
          );
          await requireMuseSession(page, this.museUrl);
          return await submitPrompt(page, this.museUrl, effectivePrompt, {
            ...(request.newThread !== undefined ? { newThread: request.newThread } : {}),
            ...(request.chatTarget ? { chatTarget: request.chatTarget } : {}),
            ...(request.referenceFiles.length > 0 ? { attachmentPaths: request.referenceFiles } : {}),
            ...(splitSubmitProxy ? { waitForThreadIdMs: 18_000 } : {}),
          });
        } finally {
          if (splitSubmitProxy) {
            // Immediately release the proxied browser once the video prompt is accepted
            // so polling and downloading the video happen directly without proxy bandwidth.
            await this.browsers.closeProfileSessions(account.id);
          }
        }
      });

      job.status = "running";
      job.progress = 30;
      job.threadUrl = submitOutcome.threadUrl;
      await this.store.saveJob(job);

      const bgPromise = this.monitorJobInBackground(
        job.id,
        account.id,
        submitOutcome.beforeAssistantCount,
        options.onProgress,
        true,
        splitSubmitProxy,
      );
      handedOffToBackground = true;
      this.activeRuns.set(job.id, {
        beforeAssistantCount: submitOutcome.beforeAssistantCount,
        accountId: account.id,
        promise: bgPromise,
      });

      await Promise.race([bgPromise, new Promise<void>((resolve) => setTimeout(resolve, waitMs))]);
      return this.store.getJob(job.id);
    } finally {
      if (!handedOffToBackground) {
        this.releaseAccount(account.id);
      }
    }
  }

  async refreshJob(
    jobId: string,
    waitSeconds: number,
    options: { onProgress?: ProgressReporter } = {},
  ): Promise<MuseJob> {
    const job = await this.store.getJob(jobId);
    if (job.status === "completed" || job.status === "failed" || job.status === "needs_approval") {
      return job;
    }

    const active = this.activeRuns.get(job.id);
    if (active && waitSeconds > 0) {
      await Promise.race([
        active.promise,
        new Promise<void>((resolve) => setTimeout(resolve, Math.min(waitSeconds, MAX_MCP_TOOL_CALL_SECONDS) * 1_000)),
      ]);
      return this.store.getJob(job.id);
    }

    if (waitSeconds <= 0) {
      return job;
    }

    await this.browsers.runExclusive(job.accountId, async () => {
      const page = await this.browsers.pageFor(job.accountId);
      await requireMuseSession(page, this.museUrl);
      if (job.threadUrl) {
        await openChat(page, this.museUrl, job.threadUrl);
      }
      const outcome = await pollAssistantReply(
        page,
        0,
        Math.min(waitSeconds, MAX_MCP_TOOL_CALL_SECONDS) * 1_000,
        options.onProgress,
        {
          ...(job.kind === "image" || job.kind === "video" ? { expectMedia: job.kind } : {}),
          museUrl: this.museUrl,
        },
      );
      if (outcome.finished) {
        await this.finalizeJobFromOutcome(job, page, outcome);
      }
    });

    return this.store.getJob(job.id);
  }

  async downloadJobMedia(jobId: string, outputDir?: string): Promise<MuseJob> {
    const job = await this.store.getJob(jobId);
    const targetDir = outputDir?.trim() ? path.resolve(outputDir.trim()) : job.outputDirectory;

    const existing = job.downloadedFiles.filter((file) => existsSync(file));
    if (existing.length > 0 && targetDir === job.outputDirectory) {
      return job;
    }

    await this.browsers.runExclusive(job.accountId, async () => {
      const page = await this.browsers.pageFor(job.accountId);
      await requireMuseSession(page, this.museUrl);
      if (job.threadUrl) {
        await openChat(page, this.museUrl, job.threadUrl);
      }
      const hasOnlyBlobUrls =
        job.mediaUrls.length === 0 || job.mediaUrls.every((url) => url.startsWith("blob:"));
      let urls = hasOnlyBlobUrls ? [] : job.mediaUrls;
      if (urls.length === 0) {
        const read = await readMessages(page, 20);
        const latestMediaMsg = [...read.messages]
          .reverse()
          .find((item) => item.role === "assistant" && item.mediaUrls.length > 0);
        urls = latestMediaMsg?.mediaUrls ?? [];
      }
      if (urls.length === 0) {
        throw new MuseError("download_failed", `No downloadable media links found for job '${job.id}'.`);
      }
      const dl = await downloadMediaUrls(page, urls, targetDir, {
        jobId: job.id,
        ...(job.fileName ? { stem: job.fileName } : {}),
        fallbackMediaType: job.kind === "video" ? "video" : "image",
      });
      if (dl.savedPaths.length === 0 && dl.failures.length > 0) {
        throw new MuseError(
          "download_failed",
          `Failed to download media for job '${job.id}': ${dl.failures[0]!.error}`,
        );
      }
      job.mediaUrls = urls;
      job.downloadedFiles = dl.savedPaths;
      job.mediaProbe = dl.probes;
      job.outputDirectory = targetDir;
      if (dl.savedPaths.length > 0 && job.status === "failed" && job.errorCode === "timeout") {
        job.status = "completed";
        job.progress = 100;
        delete job.error;
        delete job.errorCode;
      }
      await this.store.saveJob(job);
    });

    return this.store.getJob(job.id);
  }

  async dumpDom(accountId?: string, chatTarget?: string): Promise<{
    url: string;
    title: string;
    htmlPath: string;
    screenshotPath?: string;
    counts: Record<string, number>;
  }> {
    const account = await this.store.requireAccount(accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.browsers.pageFor(account.id);
      await requireMuseSession(page, this.museUrl);
      if (chatTarget) {
        await openChat(page, this.museUrl, chatTarget);
      }
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
      await page.waitForTimeout(1_500);
      return dumpDomDiagnostics(page, this.store, "inspect");
    });
  }

  private async monitorJobInBackground(
    jobId: string,
    accountId: string,
    beforeAssistantCount: number,
    onProgress?: ProgressReporter,
    releaseReservation = false,
    reopenThreadOnPollBrowser = false,
  ): Promise<void> {
    try {
      await this.browsers.runExclusive(accountId, async () => {
        const job = await this.store.getJob(jobId);
        const page = await this.browsers.pageFor(accountId);
        if (reopenThreadOnPollBrowser) {
          await requireMuseSession(page, this.museUrl);
          if (job.threadUrl && /\/thread\/[0-9a-f-]{8,}/i.test(job.threadUrl)) {
            await openChat(page, this.museUrl, job.threadUrl);
          } else {
            await openChat(page, this.museUrl, 0);
          }
        }
        const pollTimeoutMs = job.kind === "video" ? 360_000 : 240_000;
        const outcome = await pollAssistantReply(page, beforeAssistantCount, pollTimeoutMs, onProgress, {
          ...(job.kind === "image" || job.kind === "video" ? { expectMedia: job.kind } : {}),
          museUrl: this.museUrl,
          onDebug: (info) => this.logger.debug("Poll tick", { jobId, ...info }),
        });
        await this.finalizeJobFromOutcome(job, page, outcome);
      });
    } catch (error) {
      this.logger.warn("Background job monitor failed", {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        const job = await this.store.getJob(jobId);
        job.status = "failed";
        job.progress = 0;
        job.errorCode = error instanceof MuseError ? error.code : "internal_error";
        job.error = error instanceof Error ? error.message : String(error);
        await this.store.saveJob(job);
      } catch {
        // Ignore secondary persistence failure.
      }
    } finally {
      this.activeRuns.delete(jobId);
      if (releaseReservation) {
        this.releaseAccount(accountId);
      }
    }
  }

  private async finalizeJobFromOutcome(
    job: MuseJob,
    page: Parameters<typeof downloadMediaUrls>[0],
    outcome: Awaited<ReturnType<typeof pollAssistantReply>>,
  ): Promise<void> {
    if (outcome.threadUrl && !/\/thread\/new(?:[/?#]|$)/i.test(outcome.threadUrl)) {
      job.threadUrl = outcome.threadUrl;
    }

    if (outcome.needsApproval) {
      job.status = "needs_approval";
      job.progress = 80;
      job.needsApproval = true;
      job.reply = outcome.reply;
      job.errorCode = "needs_approval";
      job.error = "Muse AI is waiting on an in-app approval prompt in the browser window.";
      await this.store.saveJob(job);
      return;
    }

    if (outcome.error) {
      const classified = buildFailureFromErrorText(outcome.error);
      job.status = "failed";
      job.progress = 0;
      job.reply = outcome.reply;
      job.errorCode = classified.code;
      job.error = classified.message;
      await this.store.saveJob(job);
      return;
    }

    if (!outcome.finished) {
      job.status = "failed";
      job.progress = 0;
      job.reply = outcome.reply;
      job.errorCode = "timeout";
      job.error = "Muse AI did not finish generating a reply before the timeout expired.";
      await this.store.saveJob(job);
      return;
    }

    job.reply = outcome.reply;
    job.mediaUrls = outcome.mediaUrls;

    if ((job.kind === "image" || job.kind === "video") && outcome.mediaUrls.length === 0) {
      const replySummary = outcome.reply.trim();
      const classified = replySummary ? buildFailureFromErrorText(replySummary) : undefined;
      job.status = "failed";
      job.progress = 0;
      job.errorCode = classified?.code ?? "generation_failed";
      job.error =
        replySummary.slice(0, 400) ||
        `Muse AI finished replying without producing any ${job.kind} output.`;
      await this.store.saveJob(job);
      return;
    }

    if (job.download && outcome.mediaUrls.length > 0) {
      job.status = "downloading";
      job.progress = 90;
      await this.store.saveJob(job);

      const dl = await downloadMediaUrls(page, outcome.mediaUrls, job.outputDirectory, {
        jobId: job.id,
        ...(job.fileName ? { stem: job.fileName } : {}),
        fallbackMediaType: job.kind === "video" ? "video" : "image",
      });
      job.downloadedFiles = dl.savedPaths;
      job.mediaProbe = dl.probes;
    }

    job.status = "completed";
    job.progress = 100;
    await this.store.saveJob(job);
  }
}

export function formatMusePrompt(request: MuseJobRequest): string {
  if (request.kind === "chat") {
    return request.prompt;
  }

  const parts: string[] = [];
  if (request.kind === "image") {
    const countPart = request.count && request.count > 1 ? `Generate ${request.count} images` : "Generate an image";
    const ratioPart = request.aspectRatio && request.aspectRatio !== "auto" ? ` (${request.aspectRatio} aspect ratio)` : "";
    parts.push(`${countPart}${ratioPart}: ${request.prompt}`);
  } else {
    const ratioPart = request.aspectRatio && request.aspectRatio !== "auto" ? ` (${request.aspectRatio} aspect ratio)` : "";
    parts.push(`Generate a video${ratioPart}: ${request.prompt}`);
  }
  return parts.join(" ");
}
