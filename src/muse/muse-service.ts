import { existsSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_ACCOUNT_ID,
  MAX_MCP_TOOL_CALL_SECONDS,
  MUSE_VIDEO_MAX_SECONDS,
  MUSE_VIDEO_MIN_SECONDS,
  normalizeAspectRatio,
} from "../config/constants.js";
import { resolveExtensionDirectory, type DataDirSource } from "../config/env.js";
import { MuseError } from "../domain/errors.js";
import { validateAccountId } from "../domain/paths.js";
import { isExplicitNoProxy, maskProxyForDisplay, parseProxyConfig, type ParsedProxyConfig } from "../domain/proxy.js";
import { isVideoRegionRefusal, isVideoUnavailable } from "../domain/video-access.js";
import type {
  AccountConnectionStatus,
  AccountExportEntry,
  AccountExportFormat,
  AccountImportInputItem,
  AccountListResult, AccountLoginResult, AccountProxyResult, AccountQuotaBulkItem,
  AccountQuotaBulkResult, AccountRecord, AccountsExportBundle, AccountsExportResult,
  AccountsFile, AccountsImportItemResult, AccountsImportResult,
  AccountStatusReport, AccountSummaryItem, DoctorReport, MediaProbe, MuseChatSummary,
  MuseJob, MuseJobRequest, MuseMessageItem, ResetMuseBulkItem, ResetMuseBulkResult,
  ResetMuseResult, SetDefaultAccountResult, TransferredBrowserSession, TransferredCookie,
} from "../domain/types.js";
import { findBrowserExecutable } from "../infra/browser-detector.js";
import type { BrowserManager } from "../infra/browser-manager.js";
import {
  resolveConcurrencyLimits,
  RollingJobQueue,
  type ConcurrencyLimits,
  type QueuedSlotTicket,
} from "../infra/concurrency-queue.js";
import type { CookieBridge } from "../infra/cookie-bridge.js";
import { KeyedMutex } from "../infra/file-lock.js";
import { noopLogger, type Logger } from "../infra/logger.js";
import { detectFfprobeAvailable } from "../infra/media-probe.js";
import type { MuseStore } from "../infra/store.js";
import { PACKAGE_VERSION, SERVER_NAME } from "../version.js";
import { probeMuseAuth, requireMuseSession } from "./access-detector.js";
import {
  fetchMuseInviteOnPage,
  runMuseAccountQuotaCheck,
  runMuseAttachBrowser,
  verifyAndSyncMuseSession,
} from "./quota-checker.js";
import { isMuseAccountLimitedForKind } from "./quota-parser.js";
import { runSubmitWithComposerRecovery } from "./composer-wait.js";
import {
  buildExportEntry,
  deriveAccountIdFromHint,
  hashCredentialFingerprint,
  MUSE_ACCOUNTS_EXPORT_FORMAT,
  normalizeExportCookies,
  normalizeOptionalProxyValue,
  parseBulkAccountsContent,
  parseCookieHeaderString,
  serializeExportBundle,
} from "./account-transfer.js";
import { closeMediaLightboxIfOpen, evaluatePendingClipFailure, revealLazyVideoUrlsInChat } from "./video-card.js";
import { downloadOriginals, verifiedCache } from "./image-original.js";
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

/** The page steps the service drives Muse with (./chat-driver.ts); tests hand in fakes. */
export interface MuseDriver {
  requireMuseSession: typeof requireMuseSession;
  submitPrompt: typeof submitPrompt;
  pollAssistantReply: typeof pollAssistantReply;
  openChat: typeof openChat;
  readMessages: typeof readMessages;
  listChats: typeof listChats;
  downloadMediaUrls: typeof downloadMediaUrls;
  downloadOriginals: typeof downloadOriginals;
  resetMuseOnPage: typeof resetMuseOnPage;
}
const LIVE_DRIVER: MuseDriver = { requireMuseSession, submitPrompt, pollAssistantReply, openChat, readMessages, listChats, downloadMediaUrls, downloadOriginals, resetMuseOnPage };
type MusePage = Parameters<typeof openChat>[0];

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
  /** tests: fake page steps (the live chat driver otherwise) */
  driver?: Partial<MuseDriver>;
  /** tests: how a clip Muse answered in words is waited for (CLIP_WAIT otherwise) */
  clipWait?: { recheckMs: number; notFoundMs: number; staticNoCardMs?: number; pollTimeoutMs?: number; emptyNewThreadMs?: number };
  /** tests: override rolling concurrency limits instead of reading live media/prefs.json */
  concurrencyOverrides?: Partial<ConcurrencyLimits>;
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
  private readonly trackedJobs = new Map<string, Promise<void>>();
  private readonly pendingLogins = new Map<string, Promise<void>>();
  private readonly activeOperations = new Map<string, number>();
  private readonly dispatchMutex = new KeyedMutex();
  private readonly driver: MuseDriver;
  private readonly clipWait: { recheckMs: number; notFoundMs: number; staticNoCardMs?: number; pollTimeoutMs?: number; emptyNewThreadMs?: number };
  private readonly concurrencyOverrides: Partial<ConcurrencyLimits> | undefined;
  private readonly jobQueue: RollingJobQueue;
  /** clips in progress, by job id: the release of the proxy each holds its account's browser on */
  private readonly clipHolds = new Map<string, () => void>();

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
    this.driver = { ...LIVE_DRIVER, ...options.driver };
    this.clipWait = options.clipWait ?? CLIP_WAIT;
    this.concurrencyOverrides = options.concurrencyOverrides;
    this.jobQueue = new RollingJobQueue(() => this.getConcurrencyLimits());
  }

  getConcurrencyLimits(): ConcurrencyLimits {
    return resolveConcurrencyLimits({
      providerId: "muse-ai",
      dataDir: this.store.dataDir,
      ...(this.concurrencyOverrides ? { overrides: this.concurrencyOverrides } : {}),
    });
  }

  dispose(): void {
    this.jobQueue.dispose();
    this.trackedJobs.clear();
    for (const release of this.clipHolds.values()) release();
    this.clipHolds.clear();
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
    options: { accountId?: string; preferLeastLoaded?: boolean; forVideo?: boolean } = {},
  ): Promise<AccountRecord> {
    return this.dispatchMutex.run("reserve", async () => {
      const account = await this.store.selectConnectedAccount({
        ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
        busyCounts: this.activeOperations,
        preferLeastLoaded: Boolean(options.preferLeastLoaded),
        ...(options.forVideo ? { forVideo: true } : {}),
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
        ...(item.inviteCode ? { inviteCode: item.inviteCode } : item.invite?.code ? { inviteCode: item.invite.code } : {}),
        ...(item.invite ? { invite: item.invite } : {}),
        ...(item.lastVerifiedAt ? { lastVerifiedAt: item.lastVerifiedAt } : {}),
        browserMode: item.browserMode,
        ...(maskedProxy ? { proxy: maskedProxy } : {}),
        ...(maskedVideoProxy ? { videoProxy: maskedVideoProxy } : {}),
        // only a refusal is said: Deti reads videoAvailable true as "clips work even without a proxy"
        ...(isVideoUnavailable(item) ? { videoAvailable: false, videoUnavailableAt: item.videoUnavailableAt! } : {}),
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

  async exportAccountsBulk(options: {
    accountIds?: string[];
    format?: AccountExportFormat;
    includeCookies?: boolean;
    includeSecrets?: boolean;
    extractFromBrowser?: boolean;
    outputPath?: string;
    returnInline?: boolean;
    concurrency?: number;
  } = {}): Promise<AccountsExportResult> {
    const file = await this.store.listAccounts();
    const format: AccountExportFormat = options.format ?? "json";
    const includeCookies = options.includeCookies !== false;
    const includeSecrets = options.includeSecrets !== false;
    const extractFromBrowser = options.extractFromBrowser !== false;
    const requested = (options.accountIds ?? []).map((id) => id.trim()).filter(Boolean);
    const targetAccounts =
      requested.length > 0
        ? Array.from(new Set(requested.map((id) => validateAccountId(id))))
            .map((id) => file.accounts.find((acc) => acc.id === id))
            .filter((acc): acc is AccountRecord => Boolean(acc))
        : file.accounts;

    const entries: AccountExportEntry[] = new Array(targetAccounts.length);
    let cookiesExported = 0;
    let cookiesMissing = 0;

    if (targetAccounts.length > 0) {
      const workerCount = Math.min(
        Math.max(1, Math.floor(options.concurrency ?? this.getConcurrencyLimits().maxBrowsers)),
        10,
        targetAccounts.length,
      );
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (true) {
          const idx = cursor++;
          if (idx >= targetAccounts.length) return;
          const acc = targetAccounts[idx]!;
          let cookies: TransferredCookie[] = [];
          if (includeCookies) {
            const extracted = await this.browsers.exportAccountCookies(acc.id, { extractFromBrowser });
            cookies = normalizeExportCookies(extracted.cookies, { filterMuseDomains: true });
            if (cookies.length > 0) cookiesExported += 1;
            else cookiesMissing += 1;
          }
          entries[idx] = buildExportEntry(acc, cookies, { includeCookies, includeSecrets });
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    const bundle: AccountsExportBundle = {
      format: MUSE_ACCOUNTS_EXPORT_FORMAT,
      version: 1,
      provider: "muse-ai",
      exportedAt: new Date().toISOString(),
      ...(file.defaultAccountId ? { defaultAccountId: file.defaultAccountId } : {}),
      count: entries.length,
      accounts: entries,
    };

    const outputPath = options.outputPath?.trim() ? path.resolve(options.outputPath.trim()) : undefined;
    if (outputPath) {
      await mkdir(path.dirname(outputPath), { recursive: true });
      const serialized = serializeExportBundle(bundle, format);
      await writeFile(outputPath, serialized, { encoding: "utf8", mode: 0o600 });
    }

    const shouldReturnInline = options.returnInline ?? !outputPath;
    const safeInlineAccounts: AccountExportEntry[] | undefined = shouldReturnInline
      ? entries.map((item) => {
          if (includeCookies && outputPath) {
            const copy: AccountExportEntry = { ...item };
            delete copy.cookies;
            return copy;
          }
          return item;
        })
      : undefined;

    return {
      format,
      ...(outputPath ? { outputPath } : {}),
      total: entries.length,
      cookiesExported,
      cookiesMissing,
      accountIds: entries.map((e) => e.accountId),
      ...(safeInlineAccounts ? { accounts: safeInlineAccounts } : {}),
      message: outputPath
        ? `Exported ${entries.length} Muse AI account(s) (${cookiesExported} with cookies) to ${outputPath}.`
        : `Exported ${entries.length} Muse AI account(s) (${cookiesExported} with cookies).`,
    };
  }

  async importAccountsBulk(options: {
    filePath?: string;
    rawText?: string;
    accounts?: AccountImportInputItem[];
    defaultProxy?: string;
    defaultVideoProxy?: string;
    skipExisting?: boolean;
    overwrite?: boolean;
    dryRun?: boolean;
  } = {}): Promise<AccountsImportResult> {
    const overwrite = Boolean(options.overwrite);
    const skipExisting = options.skipExisting !== false && !overwrite;
    const dryRun = Boolean(options.dryRun);
    const defaultProxy = normalizeOptionalProxyValue(options.defaultProxy);
    const defaultVideoProxy = normalizeOptionalProxyValue(options.defaultVideoProxy) ?? defaultProxy;

    let parsedRows: Array<{ index: number; item?: AccountImportInputItem; error?: string }> = [];
    if (Array.isArray(options.accounts) && options.accounts.length > 0) {
      parsedRows = options.accounts.map((item, index) => ({ index, item }));
    } else if (options.filePath?.trim()) {
      const absPath = path.resolve(options.filePath.trim());
      const content = await readFile(absPath, "utf8");
      parsedRows = parseBulkAccountsContent(content);
    } else if (options.rawText?.trim()) {
      parsedRows = parseBulkAccountsContent(options.rawText);
    } else {
      throw new MuseError("validation_error", "Provide filePath, rawText, or accounts to bulk import Muse AI accounts.");
    }

    const existingFile = await this.store.listAccounts();
    const existingIds = new Set(existingFile.accounts.map((a) => a.id));
    const seenBatchIds = new Set<string>();
    const results: AccountsImportItemResult[] = [];
    const stagedWrites: Array<{ id: string; cookies: TransferredCookie[]; importedAt: number }> = [];
    const upsertEntries: Array<{
      id: string;
      label?: string;
      browserMode?: AccountRecord["browserMode"];
      connectionStatus?: AccountConnectionStatus;
      proxy?: string;
      videoProxy?: string;
      gpmProfile?: string;
      cdpUrl?: string;
      viewerId?: string;
      inviteCode?: string;
      sessionData?: Record<string, unknown>;
    }> = [];
    const upsertResultIndex: number[] = [];

    for (let i = 0; i < parsedRows.length; i += 1) {
      const row = parsedRows[i]!;
      if (row.error || !row.item) {
        results.push({ index: row.index, action: "failed", error: row.error ?? "Invalid account entry." });
        continue;
      }

      const item = row.item;
      let accountId: string;
      try {
        accountId = item.accountId?.trim()
          ? validateAccountId(item.accountId)
          : deriveAccountIdFromHint(item.label || item.gpmProfile || "", i);
      } catch (err) {
        results.push({
          index: row.index,
          ...(item.label ? { label: item.label } : {}),
          action: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (seenBatchIds.has(accountId)) {
        results.push({
          index: row.index,
          accountId,
          ...(item.label ? { label: item.label } : {}),
          action: "skipped",
          error: "Duplicate accountId in import payload.",
        });
        continue;
      }
      seenBatchIds.add(accountId);

      if (existingIds.has(accountId) && skipExisting && !overwrite) {
        results.push({
          index: row.index,
          accountId,
          ...(item.label ? { label: item.label } : {}),
          action: "skipped",
        });
        continue;
      }

      let cookies: TransferredCookie[] = [];
      if (typeof item.cookies === "string") {
        const s = item.cookies.trim();
        if (s.startsWith("[") || s.startsWith("{")) {
          try {
            cookies = normalizeExportCookies(JSON.parse(s));
          } catch {
            results.push({ index: row.index, accountId, action: "failed", error: "Invalid JSON in cookies." });
            continue;
          }
        } else if (s) {
          cookies = parseCookieHeaderString(s);
        }
      } else if (Array.isArray(item.cookies)) {
        cookies = normalizeExportCookies(item.cookies);
      }

      if (cookies.length === 0 && !item.gpmProfile && !item.cdpUrl) {
        results.push({
          index: row.index,
          accountId,
          ...(item.label ? { label: item.label } : {}),
          action: "failed",
          error: "Account entry has no valid cookies, gpmProfile, or cdpUrl.",
        });
        continue;
      }

      let resolvedProxy: string | undefined;
      let resolvedVideoProxy: string | undefined;
      try {
        resolvedProxy = item.proxy !== undefined ? normalizeOptionalProxyValue(item.proxy) : defaultProxy;
        resolvedVideoProxy =
          item.videoProxy !== undefined
            ? normalizeOptionalProxyValue(item.videoProxy)
            : (resolvedProxy ?? defaultVideoProxy);
      } catch (err) {
        results.push({
          index: row.index,
          accountId,
          ...(item.label ? { label: item.label } : {}),
          action: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const now = Date.now();
      const willUpdate = existingIds.has(accountId);
      const connectionStatus: AccountConnectionStatus =
        cookies.length > 0 ? "connected" : (item.status ?? (item.gpmProfile || item.cdpUrl ? "unverified" : "needs_login"));

      if (cookies.length > 0) {
        stagedWrites.push({ id: accountId, cookies, importedAt: now });
      }
      upsertEntries.push({
        id: accountId,
        label: item.label?.trim() || accountId,
        ...(item.browserMode ? { browserMode: item.browserMode } : {}),
        connectionStatus,
        ...(resolvedProxy !== undefined ? { proxy: resolvedProxy } : {}),
        ...(resolvedVideoProxy !== undefined ? { videoProxy: resolvedVideoProxy } : {}),
        ...(item.gpmProfile ? { gpmProfile: item.gpmProfile } : {}),
        ...(item.cdpUrl ? { cdpUrl: item.cdpUrl } : {}),
        ...(item.viewerId ? { viewerId: item.viewerId } : {}),
        ...(item.inviteCode ? { inviteCode: item.inviteCode } : {}),
        ...(cookies.length > 0
          ? {
              sessionData: {
                importedAt: now,
                cookieCount: cookies.length,
                source: "bulk-import",
                credentialHash: hashCredentialFingerprint(cookies),
              },
            }
          : {}),
      });
      upsertResultIndex.push(results.length);
      results.push({
        index: row.index,
        accountId,
        label: item.label?.trim() || accountId,
        action: willUpdate ? "updated" : "added",
        ...(cookies.length > 0 ? { cookieCount: cookies.length } : {}),
      });
    }

    if (!dryRun && upsertEntries.length > 0) {
      await Promise.all(
        stagedWrites.map((entry) => this.browsers.stagePendingCookies(entry.id, entry.cookies, entry.importedAt)),
      );
      const outcomes = await this.store.bulkUpsertAccounts(upsertEntries, { overwrite, skipExisting });
      for (let i = 0; i < outcomes.length; i += 1) {
        const resIdx = upsertResultIndex[i]!;
        results[resIdx]!.action = outcomes[i]!.action;
      }
      if (overwrite) {
        await Promise.all(
          upsertEntries
            .filter((_, idx) => outcomes[idx]?.action === "updated")
            .map((entry) => this.browsers.closeProfileSessions(entry.id).catch(() => undefined)),
        );
      }
    }

    const added = results.filter((r) => r.action === "added").length;
    const updated = results.filter((r) => r.action === "updated").length;
    const skipped = results.filter((r) => r.action === "skipped").length;
    const failed = results.filter((r) => r.action === "failed").length;
    return {
      total: results.length,
      added,
      updated,
      skipped,
      failed,
      dryRun,
      results,
      message: dryRun
        ? `Dry-run validated ${results.length} Muse AI account(s): ${added} to add, ${updated} to update, ${skipped} skipped, ${failed} failed.`
        : `Imported Muse AI accounts: ${added} added, ${updated} updated, ${skipped} skipped, ${failed} failed.`,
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
      const invite = probe.ok ? await fetchMuseInviteOnPage(page).catch(() => null) : null;
      await this.store.markAccountStatus(account.id, probe.ok ? "connected" : "needs_login", {
        ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
        ...(invite ? { invite } : {}),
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
        const invite = probe.ok ? await fetchMuseInviteOnPage(page).catch(() => null) : null;
        await this.store.markAccountStatus(account.id, probe.ok ? "connected" : "needs_login", {
          ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
          ...(invite ? { invite } : {}),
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
        summaryParts.push(`video/reset proxy: ${effectiveVideo.maskedUrl}`);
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
          ? `saved video/reset proxy ${parsedVideoProxy.maskedUrl} (a clip's prompt is sent through it; its reply and file come on the own route)`
          : `cleared video/reset proxy${envVideoProxyConfig ? ` (falls back to MUSE_MCP_VIDEO_PROXY: ${envVideoProxyConfig.maskedUrl})` : ""}`,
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
            await verifyAndSyncMuseSession(this.store, account, page, this.museUrl, this.driver.requireMuseSession);
            const outcome = await this.driver.resetMuseOnPage(page, this.museUrl, {
              ...(options.agentName !== undefined ? { agentName: options.agentName } : {}),
              dryRun,
            });
            const proxyLabel = effectiveProxy ? ` via proxy ${effectiveProxy.maskedUrl}` : "";
            // the agent started again in the proxy's region: Muse's last refusal of clips is stale
            if (outcome.reset && !outcome.dryRun && effectiveProxy) {
              await this.store.setVideoUnavailable(account.id, null).catch(() => undefined);
            }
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
            // a clip in progress on the account keeps its proxied browser (BrowserManager.holdProxy)
            if ((!dryRun || effectiveProxy !== undefined || options.proxy !== undefined) && !this.browsers.heldProxyOf(account.id)) {
              await this.browsers.closeProfileSessions(account.id);
            }
          }
        });
      },
    );
  }

  checkAccountQuota(accountId?: string) {
    return runMuseAccountQuotaCheck(this.store, this.browsers, this.museUrl, accountId);
  }

  async resetMuseBulk(options: {
    accountIds?: string[];
    proxy?: string;
    agentName?: string;
    dryRun?: boolean;
    concurrency?: number;
  } = {}): Promise<ResetMuseBulkResult> {
    const file = await this.store.listAccounts();
    const requested = (options.accountIds ?? []).map((id) => id.trim()).filter(Boolean);
    const targetIds =
      requested.length > 0
        ? Array.from(new Set(requested.map((id) => validateAccountId(id))))
        : file.accounts
            .filter((item) => item.connectionStatus === "connected")
            .map((item) => item.id);
    if (targetIds.length === 0) {
      return {
        total: 0,
        reset: 0,
        failed: 0,
        results: [],
        message: "No connected Muse AI accounts to reset.",
      };
    }
    const dryRun = Boolean(options.dryRun);
    const defaultBulkConcurrency = this.getConcurrencyLimits().maxBrowsers;
    const workerCount = Math.min(Math.max(1, Math.floor(options.concurrency ?? defaultBulkConcurrency)), 10, targetIds.length);
    const results: ResetMuseBulkItem[] = new Array(targetIds.length);
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = cursor++;
        if (idx >= targetIds.length) return;
        const accountId = targetIds[idx]!;
        try {
          const outcome = await this.resetMuse({
            accountId,
            ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
            ...(options.agentName !== undefined ? { agentName: options.agentName } : {}),
            dryRun,
          });
          results[idx] = {
            accountId,
            ok: true,
            reset: outcome.reset,
            dryRun: outcome.dryRun,
            agentName: outcome.agentName,
            ...(outcome.proxyUsed ? { proxyUsed: outcome.proxyUsed } : {}),
            message: outcome.message,
          };
        } catch (error) {
          results[idx] = {
            accountId,
            ok: false,
            reset: false,
            dryRun,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    const resetCount = results.filter((item) => item.ok && (dryRun || item.reset)).length;
    const failedCount = results.filter((item) => !item.ok).length;
    return {
      total: targetIds.length,
      reset: resetCount,
      failed: failedCount,
      results,
      message: dryRun
        ? `Dry-run checked ${resetCount}/${targetIds.length} Muse AI account(s) (${failedCount} failed).`
        : `Reset ${resetCount}/${targetIds.length} Muse AI account(s) (${failedCount} failed).`,
    };
  }

  async checkAccountsQuotaBulk(options: {
    accountIds?: string[];
    concurrency?: number;
  } = {}): Promise<AccountQuotaBulkResult> {
    const file = await this.store.listAccounts();
    const requested = (options.accountIds ?? []).map((id) => id.trim()).filter(Boolean);
    const targetIds =
      requested.length > 0
        ? Array.from(new Set(requested.map((id) => validateAccountId(id))))
        : file.accounts
            .filter(
              (item) =>
                item.connectionStatus === "connected" ||
                (item.browserMode === "attach_cdp" && Boolean(item.cdpUrl?.trim())),
            )
            .map((item) => item.id);
    if (targetIds.length === 0) {
      return {
        checked: 0,
        available: 0,
        low: 0,
        exhausted: 0,
        authError: 0,
        failed: 0,
        results: [],
        message: "No connected Muse AI accounts to check quota.",
      };
    }
    const defaultBulkConcurrency = this.getConcurrencyLimits().maxBrowsers;
    const workerCount = Math.min(Math.max(1, Math.floor(options.concurrency ?? defaultBulkConcurrency)), 10, targetIds.length);
    const results: AccountQuotaBulkItem[] = new Array(targetIds.length);
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = cursor++;
        if (idx >= targetIds.length) return;
        const accountId = targetIds[idx]!;
        try {
          const outcome = await this.checkAccountQuota(accountId);
          const q = outcome.quota;
          results[idx] = {
            accountId,
            ok: q.status !== "check_failed",
            status: q.status,
            remaining: q.remaining,
            total: q.total,
            used: q.used,
            ...(q.unit !== undefined ? { unit: q.unit } : {}),
            ...(q.plan !== undefined ? { plan: q.plan } : {}),
            ...(q.resetAt !== undefined ? { resetAt: q.resetAt } : {}),
            checkedAt: q.checkedAt,
            source: q.source,
            ...(q.rawSummary !== undefined ? { rawSummary: q.rawSummary } : {}),
            ...(q.error !== undefined ? { error: q.error } : {}),
            ...(q.weeklyLimit !== undefined ? { weeklyLimit: q.weeklyLimit } : {}),
            ...(q.temporaryLimit !== undefined ? { temporaryLimit: q.temporaryLimit } : {}),
            ...(q.weeklyVideoLimit !== undefined ? { weeklyVideoLimit: q.weeklyVideoLimit } : {}),
            ...(q.totalTokens !== undefined ? { totalTokens: q.totalTokens } : {}),
            ...(outcome.inviteCode ? { inviteCode: outcome.inviteCode } : {}),
            ...(outcome.invite ? { invite: outcome.invite } : {}),
          };
        } catch (error) {
          results[idx] = {
            accountId,
            ok: false,
            status: "check_failed",
            remaining: null,
            total: null,
            used: null,
            checkedAt: Date.now(),
            source: "auth_check",
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    const available = results.filter((r) => r.status === "available" || r.status === "unlimited").length;
    const low = results.filter((r) => r.status === "low").length;
    const exhausted = results.filter((r) => r.status === "exhausted").length;
    const authError = results.filter((r) => r.status === "auth_error").length;
    const failed = results.filter((r) => !r.ok || r.status === "check_failed").length;
    return {
      checked: results.length,
      available,
      low,
      exhausted,
      authError,
      failed,
      results,
      message: `Checked quota for ${results.length} Muse AI account(s): ${available} available, ${low} low, ${exhausted} exhausted, ${authError} auth_error, ${failed} failed.`,
    };
  }

  attachBrowser(o: { accountId?: string; label?: string; cdpUrl: string; gpmProfile?: string; syncOnly?: boolean }) {
    return runMuseAttachBrowser(this.store, this.browsers, this.museUrl, o);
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
          await this.driver.requireMuseSession(page, this.museUrl);
          return this.driver.listChats(page, this.museUrl, options.query);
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
          await this.driver.requireMuseSession(page, this.museUrl);
          if (options.chatTarget) {
            await this.driver.openChat(page, this.museUrl, options.chatTarget);
          }
          return this.driver.readMessages(page, options.max ?? 50);
        }),
    );
  }

  async newChat(options: { accountId?: string } = {}): Promise<{ threadUrl: string }> {
    return this.withReservedAccount(
      { ...(options.accountId ? { accountId: options.accountId } : {}), preferLeastLoaded: false },
      async (account) =>
        this.browsers.runExclusive(account.id, async () => {
          const page = await this.browsers.pageFor(account.id);
          await this.driver.requireMuseSession(page, this.museUrl);
          const threadUrl = await startNewChat(page, this.museUrl);
          return { threadUrl };
        }),
    );
  }

  private async selectAccountForQueuedJob(request: MuseJobRequest, preferLeastLoaded: boolean): Promise<AccountRecord> {
    const raw = request.accountId?.trim();
    const isExplicit = Boolean(raw && raw.toLowerCase() !== "auto");
    const forVideo = request.kind === "video";
    if (isExplicit) {
      return this.store.selectConnectedAccount({
        accountId: raw!,
        preferLeastLoaded: false,
        ...(forVideo ? { forVideo: true } : {}),
      });
    }

    const combinedLoads = new Map<string, number>(this.activeOperations);
    for (const [id, count] of this.jobQueue.accountLoadMap().entries()) {
      combinedLoads.set(id, Math.max(combinedLoads.get(id) ?? 0, count));
    }
    const limits = this.getConcurrencyLimits();
    const kind: "image" | "video" = forVideo ? "video" : "image";
    if (preferLeastLoaded && combinedLoads.size >= limits.maxBrowsers) {
      const now = Date.now();
      await this.store.reactivateExpiredLimits(now).catch(() => undefined);
      const file = await this.store.listAccounts();
      const warmCandidates = file.accounts.filter(
        (item) =>
          combinedLoads.has(item.id) &&
          item.connectionStatus === "connected" &&
          (!forVideo || !isVideoUnavailable(item)) &&
          !isMuseAccountLimitedForKind(item.quota, kind, now),
      );
      if (warmCandidates.length >= limits.maxBrowsers) {
        warmCandidates.sort((a, b) => {
          const diff = (combinedLoads.get(a.id) ?? 0) - (combinedLoads.get(b.id) ?? 0);
          return diff !== 0 ? diff : a.id.localeCompare(b.id);
        });
        const picked = warmCandidates[0]!;
        this.store.markAccountDispatched(picked.id, kind);
        return picked;
      }
    }

    return this.store.selectConnectedAccount({
      ...(request.accountId !== undefined ? { accountId: request.accountId } : {}),
      busyCounts: combinedLoads,
      preferLeastLoaded,
      ...(forVideo ? { forVideo: true } : {}),
    });
  }

  private async runQueuedJobLifecycle(
    job: MuseJob,
    request: MuseJobRequest,
    account: AccountRecord,
    slot: QueuedSlotTicket,
    onProgress: ProgressReporter | undefined,
    onSubmitError: (error: unknown) => void,
  ): Promise<void> {
    let reservedAccount = false;
    let endBrowserUse: (() => void) | undefined;
    try {
      const granted = await slot.ready;
      if (!granted) return;

      this.activeOperations.set(account.id, (this.activeOperations.get(account.id) ?? 0) + 1);
      reservedAccount = true;
      endBrowserUse = this.browsers.beginAccountUse?.(account.id);

      // a clip uses the account's video proxy when configured, or runs directly on the account's own route
      const clipProxy = request.kind === "video" ? this.clipProxyOf(account, request.proxy) : undefined;
      job.status = "submitting";
      job.progress = 15;
      await this.store.saveJob(job);

      const effectivePrompt = formatMusePrompt(request);
      // a picture: its own route (an explicit proxy only for the prompt, then the account's own route for the reply)
      const submitProxy = clipProxy ?? this.browsers.resolveProxyForAccount(account, request.proxy);
      const pollProxy = clipProxy ?? this.browsers.resolveProxyForAccount(account);
      const splitSubmitProxy = !clipProxy && Boolean(submitProxy && submitProxy.cacheKey !== pollProxy?.cacheKey);
      // the clip keeps the account's browser on its proxy until it ends: no other step of the account swaps it out meanwhile
      if (clipProxy) this.holdClip(job, clipProxy);

      let submitOutcome: Awaited<ReturnType<typeof submitPrompt>>;
      try {
        submitOutcome = await this.browsers.runExclusive(account.id, async () => {
          const generation = request.kind === "image" || request.kind === "video";
          const useNewThread = generation ? true : request.newThread;
          const canCloseSession = clipProxy ? ![...this.activeRuns.values()].some((r) => r.accountId === account.id) : !this.browsers.heldProxyOf?.(account.id);
          const freshUrl = useNewThread ? `${this.museUrl.replace(/\/+$/, "")}/thread/new` : this.museUrl;
          const proxyOpt = submitProxy ? { proxy: submitProxy.normalizedUrl } : request.proxy !== undefined ? { proxy: request.proxy } : {};
          const openPage = async () => {
            if (clipProxy) {
              const p = await this.clipSessionPage(account.id, clipProxy);
              job.sentViaProxy = clipProxy.cacheKey;
              return p;
            }
            const p = await this.browsers.pageFor(account.id, proxyOpt);
            await verifyAndSyncMuseSession(this.store, account, p, this.museUrl, this.driver.requireMuseSession);
            return p;
          };
          try {
            return await runSubmitWithComposerRecovery({
              canCloseSession,
              freshUrl,
              openPage,
              closeSession: () => this.browsers.closeProfileSessions(account.id),
              onRetry: (error) => this.logger.warn("Refreshing hung Muse session for single retry", { jobId: job.id, accountId: account.id, error: error instanceof Error ? error.message : String(error) }),
              submit: (page) => this.driver.submitPrompt(page, this.museUrl, effectivePrompt, { ...(useNewThread !== undefined ? { newThread: useNewThread } : {}), ...(!generation && request.chatTarget ? { chatTarget: request.chatTarget } : {}), ...(request.referenceFiles.length > 0 ? { attachmentPaths: request.referenceFiles } : {}), ...(generation ? { waitForThreadIdMs: 20_000 } : splitSubmitProxy ? { waitForThreadIdMs: 18_000 } : {}) }),
            });
          } finally {
            if (splitSubmitProxy) await this.browsers.closeProfileSessions(account.id);
          }
        });
      } catch (error) {
        // the prompt was not sent: the job ends here with why (the caller sends it again), never left "submitting" to be followed
        job.status = "failed";
        job.progress = 0;
        job.errorCode = error instanceof MuseError ? error.code : "browser_error";
        job.error = error instanceof Error ? error.message : String(error);
        await this.store.saveJob(job).catch(() => undefined);
        onSubmitError(error);
        return;
      }

      // the clip stays on its proxy until Muse has made it (Muse checks the region while it makes the clip, not when the prompt
      // arrives: 4 Dec, every clip read on the own route after a proxied send was refused); only its file comes on the own route
      job.status = "running";
      job.progress = 30;
      job.threadUrl = submitOutcome.threadUrl;
      await this.store.saveJob(job);

      const bgPromise = this.monitorJobInBackground(
        job.id,
        account.id,
        submitOutcome.beforeAssistantCount,
        onProgress,
        false,
        splitSubmitProxy,
        clipProxy,
      );
      this.activeRuns.set(job.id, {
        beforeAssistantCount: submitOutcome.beforeAssistantCount,
        accountId: account.id,
        promise: bgPromise,
      });
      await bgPromise;
    } finally {
      this.activeRuns.delete(job.id);
      this.trackedJobs.delete(job.id);
      if (reservedAccount) this.releaseAccount(account.id);
      this.settleClip(await this.store.getJob(job.id).catch(() => ({ id: job.id, status: "failed" }) as MuseJob));
      endBrowserUse?.();
      slot.release();
    }
  }

  async submitJob(
    request: MuseJobRequest,
    options: { maxCallMs?: number; onProgress?: ProgressReporter } = {},
  ): Promise<MuseJob> {
    // the same request asked again (its caller was cut off): the job it already started, found again in its chat if its worker is gone
    if (request.clientRequestId) {
      const known = await this.store.jobForRequest(request.clientRequestId).catch(() => null);
      if (known) return this.reopenIfNoClip(known);
    }
    const preferLeastLoaded =
      request.kind === "image" ||
      request.kind === "video" ||
      Boolean(request.newThread && !request.chatTarget);

    const { account, job, slot } = await this.dispatchMutex.run("reserve", async () => {
      const selected = await this.selectAccountForQueuedJob(request, preferLeastLoaded);
      const created = await this.store.createJob({ ...request, accountId: selected.id });
      const ticket = this.jobQueue.acquire(created.id, request.kind, selected.id);
      return { account: selected, job: created, slot: ticket };
    });

    const submitErrorState: { hasError: boolean; error: unknown } = { hasError: false, error: undefined };
    const lifecyclePromise = this.runQueuedJobLifecycle(
      job,
      request,
      account,
      slot,
      options.onProgress,
      (error) => {
        submitErrorState.hasError = true;
        submitErrorState.error = error;
      },
    );
    this.trackedJobs.set(job.id, lifecyclePromise);

    if (!slot.startedImmediately) {
      return job;
    }

    const waitMs = Math.min(options.maxCallMs ?? this.initialWaitSeconds * 1_000, MAX_MCP_TOOL_CALL_SECONDS * 1_000);
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      lifecyclePromise,
      new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, waitMs);
        waitTimer.unref?.();
      }),
    ]);
    if (waitTimer) clearTimeout(waitTimer);
    if (submitErrorState.hasError) throw submitErrorState.error;
    return this.store.getJob(job.id);
  }

  /** A clip job "completed" with a picture is running again: its own chat is read again until the clip is there. */
  private async reopenIfNoClip(job: MuseJob): Promise<MuseJob> {
    if (!completedWithoutClip(job)) return job;
    job.status = "running";
    job.progress = 60;
    job.mediaUrls = [];
    job.downloadedFiles = [];
    delete job.mediaProbe;
    await this.store.saveJob(job);
    this.logger.info("A clip job had a picture as its result: it is followed again in its own chat", { jobId: job.id, accountId: job.accountId });
    return job;
  }

  /** The proxy a clip of the account goes out through (its videoProxy, else its proxy, else the defaults); undefined = direct route. */
  private clipProxyOf(account: AccountRecord, override?: string): ParsedProxyConfig | undefined {
    return this.browsers.resolveVideoProxyForAccount(account, override);
  }

  /**
   * The account's page on the clip's proxy, checked right before a video step: a browser on any other route is closed and opened again
   * on the proxy first; a page that still is not on it is refused (a clip is never sent, followed or downloaded without the proxy).
   * `relaunched`: the browser was not on the proxy before (its open chat is gone).
   */
  private async clipPage(accountId: string, proxy: ParsedProxyConfig): Promise<{ page: MusePage; relaunched: boolean }> {
    const before = this.browsers.proxyKeyOf(accountId);
    let page = await this.browsers.pageFor(accountId, { proxy: proxy.normalizedUrl });
    if (this.browsers.proxyKeyOf(accountId) !== proxy.cacheKey) {
      await this.browsers.closeProfileSessions(accountId);
      page = await this.browsers.pageFor(accountId, { proxy: proxy.normalizedUrl });
    }
    if (this.browsers.proxyKeyOf(accountId) !== proxy.cacheKey) {
      throw new MuseError(
        "browser_error",
        `The browser of Muse AI account '${accountId}' is not on its video proxy (${proxy.maskedUrl}); the clip step was not sent.`,
      );
    }
    return { page, relaunched: before !== proxy.cacheKey };
  }

  /** The clip's page with the Muse session checked, and its proxy checked again right before the prompt goes out. */
  private async clipSessionPage(accountId: string, proxy: ParsedProxyConfig): Promise<MusePage> {
    let { page } = await this.clipPage(accountId, proxy);
    await this.driver.requireMuseSession(page, this.museUrl);
    if (this.browsers.proxyKeyOf(accountId) !== proxy.cacheKey) {
      ({ page } = await this.clipPage(accountId, proxy));
      await this.driver.requireMuseSession(page, this.museUrl);
    }
    if (this.browsers.proxyKeyOf(accountId) !== proxy.cacheKey) {
      throw new MuseError("browser_error", `The browser of Muse AI account '${accountId}' left its video proxy; the clip prompt was not sent.`);
    }
    return page;
  }

  /** Keeps the account's browser on the clip's proxy until the clip ends (BrowserManager.holdProxy), once per job. */
  private holdClip(job: Pick<MuseJob, "id" | "accountId">, proxy: ParsedProxyConfig): void {
    if (!this.clipHolds.has(job.id)) this.clipHolds.set(job.id, this.browsers.holdProxy(job.accountId, proxy));
  }

  private releaseClip(jobId: string): void {
    this.clipHolds.get(jobId)?.();
    this.clipHolds.delete(jobId);
  }

  /** A clip that has ended lets its account's browser go (holdClip). */
  private settleClip(job: MuseJob): void {
    if (ENDED.has(job.status)) this.releaseClip(job.id);
  }

  async refreshJob(
    jobId: string,
    waitSeconds: number,
    options: { onProgress?: ProgressReporter } = {},
  ): Promise<MuseJob> {
    const job = await this.reopenIfNoClip(await this.store.getJob(jobId));
    if (job.status === "completed" || job.status === "failed" || job.status === "needs_approval") {
      return job;
    }

    if (this.jobQueue.isQueued(job.id)) {
      const queuedPromise = this.trackedJobs.get(job.id);
      if (queuedPromise && waitSeconds > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          queuedPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.min(waitSeconds * 1_000, 1_500));
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      return this.store.getJob(job.id);
    }

    const tracked = this.trackedJobs.get(job.id) ?? this.activeRuns.get(job.id)?.promise;
    if (tracked) {
      if (waitSeconds > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          tracked,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.min(waitSeconds, MAX_MCP_TOOL_CALL_SECONDS) * 1_000);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      return this.store.getJob(job.id);
    }

    if (waitSeconds <= 0) {
      return job;
    }

    // a clip is followed through its account's video proxy until Muse has made it (held there); its file comes on the own route
    const clipProxy = job.kind === "video" ? this.clipProxyOf(await this.store.requireAccount(job.accountId)) : undefined;
    if (clipProxy) this.holdClip(job, clipProxy);

    // no worker follows this job here (this process started after it was submitted): its chat is found again — by its thread,
    // else by the chat whose message is this job's prompt — and the reply to that message is read and downloaded
    try {
      await this.browsers.runExclusive(job.accountId, async () => {
        // polls of one job queue up here: each reads the job as the poll before it left it, so a send is never repeated
        Object.assign(job, await this.store.getJob(job.id));
        if (ENDED.has(job.status)) return;
        const page = clipProxy ? (await this.clipPage(job.accountId, clipProxy)).page : await this.browsers.pageFor(job.accountId);
        await this.driver.requireMuseSession(page, this.museUrl);
        const known = job.threadUrl && /\/thread\/[0-9a-f-]{8,}/i.test(job.threadUrl) ? job.threadUrl : null;
        // the job's own chat: its thread when that chat holds its prompt, else the chat that does (its prompt, start and end)
        let mine: ReturnType<typeof replyForPrompt> | null = null;
        if (known) {
          await this.driver.openChat(page, this.museUrl, known);
          mine = replyForPrompt((await this.driver.readMessages(page, 60)).messages, job.prompt);
        }
        const thread = mine?.found ? known : await this.findThreadOf(page, job.prompt);
        const waitMs = Math.min(waitSeconds, MAX_MCP_TOOL_CALL_SECONDS) * 1_000;
        if (!thread) {
          // a prompt sent again a moment ago may not show in Muse's chat list yet: its chat is read again on the next poll
          if (job.resentAt && Date.now() - Date.parse(job.resentAt) < RESEND_SETTLE_MS) return;
          // Muse holds no chat with this prompt: it never reached Muse — sent now on a new chat of its own, never waited for
          await this.resendOnNewChat(job, page, waitMs, options.onProgress, clipProxy);
          return;
        }
        if (thread !== known) {
          job.threadUrl = thread;
          await this.store.saveJob(job);
          await this.driver.openChat(page, this.museUrl, thread);
          mine = replyForPrompt((await this.driver.readMessages(page, 60)).messages, job.prompt);
        }
        await this.followReply(job, page, mine?.assistantsBefore ?? 0, waitMs, options.onProgress, clipProxy);
      });
    } finally {
      this.settleClip(await this.store.getJob(job.id).catch(() => job));
    }

    return this.store.getJob(job.id);
  }

  /** A job whose prompt no chat of Muse holds: sent again on a new chat of its own (MAX_RESENDS times), then followed; else it fails. */
  private async resendOnNewChat(job: MuseJob, page: MusePage, waitMs: number, onProgress?: ProgressReporter, clipProxy?: ParsedProxyConfig): Promise<void> {
    const sends = (job.resends ?? 0) + 1;
    if (sends > MAX_RESENDS) {
      return void (await this.failJob(job, { code: "generation_failed", message: `Muse AI holds no chat with this prompt: it never reached Muse (sent ${sends} times).` }));
    }
    job.resends = sends;
    job.resentAt = new Date().toISOString();
    // counted before the send: a send that throws or a poll queued behind this one never sends it once more
    await this.store.saveJob(job);
    const sendPage = clipProxy ? await this.clipSessionPage(job.accountId, clipProxy) : page;
    if (clipProxy) job.sentViaProxy = clipProxy.cacheKey;
    this.logger.info("A Muse job's prompt never reached Muse: sent again on a new chat", { jobId: job.id, accountId: job.accountId, send: sends });
    const sent = await this.driver.submitPrompt(sendPage, this.museUrl, formatMusePrompt({ kind: job.kind, prompt: job.prompt, ...(job.aspectRatio ? { aspectRatio: job.aspectRatio } : {}), referenceFiles: job.referenceFiles, outputDirectory: job.outputDirectory, download: job.download }), {
      newThread: true,
      ...(job.referenceFiles.length > 0 ? { attachmentPaths: job.referenceFiles } : {}),
      waitForThreadIdMs: 20_000,
    });
    job.status = "running";
    job.progress = 30;
    job.threadUrl = sent.threadUrl;
    await this.store.saveJob(job);
    const read = await this.ownChat(job, sendPage, sent.beforeAssistantCount);
    await this.followReply(job, read.page, read.before, waitMs, onProgress, clipProxy);
  }

  /** The job's own chat on `page` right after its send: the page and the replies before its prompt (`sentBefore` when not found). */
  private async ownChat(job: MuseJob, page: MusePage, sentBefore = 0): Promise<{ page: MusePage; before: number }> {
    if (!threadIdOf(job.threadUrl)) {
      // the send gave no thread id (Muse named it late): its chat is found by its prompt and kept on the job
      const found = await this.findThreadOf(page, job.prompt);
      if (found) {
        job.threadUrl = found;
        await this.store.saveJob(job);
      }
    }
    if (threadIdOf(job.threadUrl)) await this.driver.openChat(page, this.museUrl, job.threadUrl!);
    const read = await this.driver.readMessages(page, 60).catch(() => null);
    const mine = read ? replyForPrompt(read.messages, job.prompt) : null;
    return { page, before: mine?.found ? mine.assistantsBefore : sentBefore };
  }

  /**
   * Opens the account's page on the direct route (`proxy: "none"`) to download an already-generated clip fast
   * without saturating the video proxy; falls back to the account's configured proxy if direct access fails.
   */
  private async directDownloadPage(accountId: string): Promise<MusePage> {
    try {
      const direct = await this.browsers.pageFor(accountId, { proxy: "none" });
      await this.driver.requireMuseSession(direct, this.museUrl);
      return direct;
    } catch {
      const fallback = await this.browsers.pageFor(accountId);
      await this.driver.requireMuseSession(fallback, this.museUrl);
      return fallback;
    }
  }

  /** A clip Muse has made, read again on the account's own route (its proxy hold let go): that page and the clip's URLs there. */
  private async ownRouteReply(job: MuseJob): Promise<{ page: MusePage; urls: string[]; error?: string }> {
    this.releaseClip(job.id);
    const page = job.kind === "video" ? await this.directDownloadPage(job.accountId) : await this.browsers.pageFor(job.accountId);
    if (job.kind !== "video") await this.driver.requireMuseSession(page, this.museUrl);
    if (!threadIdOf(job.threadUrl)) return { page, urls: [] };
    await this.driver.openChat(page, this.museUrl, job.threadUrl!);
    const read = await this.driver.readMessages(page, 60).catch(() => null);
    const mine = read ? replyForPrompt(read.messages, job.prompt) : null;
    if (!mine?.found) return { page, urls: [] };
    const lazyUrls = typeof (page as { locator?: unknown }).locator === "function"
      ? await revealLazyVideoUrlsInChat(page, mine.assistantsBefore, {
          hoverTimeoutMs: 12_000,
          lightboxTimeoutMs: 35_000,
          maxLoadingTimeoutMs: 50_000,
          keepLightboxOpen: true,
        }).catch(() => [] as string[])
      : [];
    if (lazyUrls.length > 0) return { page, urls: lazyUrls };
    const again = await this.driver.pollAssistantReply(page, mine.assistantsBefore, OWN_ROUTE_READ_MS, undefined, { expectMedia: "video", museUrl: this.museUrl });
    return { page, urls: again.finished && !again.error ? again.mediaUrls : [], ...(again.error ? { error: again.error } : {}) };
  }

  /** The chat (thread URL) whose user message is this prompt, among the latest chats; null when none holds it. */
  private async findThreadOf(page: MusePage, prompt: string): Promise<string | null> {
    const { chats } = await this.driver.listChats(page, this.museUrl).catch(() => ({ chats: [] as MuseChatSummary[] }));
    for (const chat of chats.slice(0, 12)) {
      if (!chat.threadUrl) continue;
      await this.driver.openChat(page, this.museUrl, chat.threadUrl).catch(() => undefined);
      const read = await this.driver.readMessages(page, 20).catch(() => null);
      if (read && replyForPrompt(read.messages, prompt).found) return chat.threadUrl;
    }
    return null;
  }

  async downloadJobMedia(jobId: string, outputDir?: string): Promise<MuseJob> {
    const job = await this.store.getJob(jobId);
    const targetDir = outputDir?.trim() ? path.resolve(outputDir.trim()) : job.outputDirectory;

    const existing = job.downloadedFiles.filter((file) => existsSync(file));
    if (existing.length > 0 && targetDir === job.outputDirectory && (job.kind !== "image" || (await verifiedCache(job)))) {
      return job;
    }

    // a file is downloaded on the account's own route, never through the proxy (it carries the prompt's send only)
    await this.browsers.runExclusive(job.accountId, async () => {
      const page = job.kind === "video" ? await this.directDownloadPage(job.accountId) : await this.browsers.pageFor(job.accountId);
      if (job.kind !== "video") await this.driver.requireMuseSession(page, this.museUrl);
      if (job.threadUrl) {
        await this.driver.openChat(page, this.museUrl, job.threadUrl);
      }
      if (job.kind === "image") {
        const dl = await this.driver.downloadOriginals(page, job, targetDir, this.driver.downloadMediaUrls);
        job.downloadedFiles = dl.savedPaths;
        job.mediaProbe = dl.probes;
        job.outputDirectory = targetDir;
        job.status = "completed";
        job.progress = 100;
        delete job.error;
        delete job.errorCode;
        await this.store.saveJob(job);
        return;
      }
      const hasOnlyBlobUrls =
        job.mediaUrls.length === 0 || job.mediaUrls.every((url) => url.startsWith("blob:"));
      let urls = hasOnlyBlobUrls ? [] : job.mediaUrls;
      if (urls.length === 0 && job.kind === "video" && typeof (page as { locator?: unknown }).locator === "function") {
        const read = await this.driver.readMessages(page, 60).catch(() => null);
        const mine = read ? replyForPrompt(read.messages, job.prompt) : null;
        urls = await revealLazyVideoUrlsInChat(page, mine?.found ? mine.assistantsBefore : 0, {
          hoverTimeoutMs: 12_000,
          lightboxTimeoutMs: 35_000,
          maxLoadingTimeoutMs: 50_000,
          keepLightboxOpen: true,
        }).catch(() => []);
      }
      if (urls.length === 0) {
        const read = await this.driver.readMessages(page, 20);
        const latestMediaMsg = [...read.messages]
          .reverse()
          .find((item) => item.role === "assistant" && item.mediaUrls.length > 0);
        urls = latestMediaMsg?.mediaUrls ?? [];
      }
      if (urls.length === 0) {
        throw new MuseError("download_failed", `No downloadable media links found for job '${job.id}'.`);
      }
      let dl: Awaited<ReturnType<MuseDriver["downloadMediaUrls"]>>;
      try {
        dl = await this.driver.downloadMediaUrls(page, urls, targetDir, {
          jobId: job.id,
          ...(job.fileName ? { stem: job.fileName } : {}),
          fallbackMediaType: job.kind === "video" ? "video" : "image",
        });
      } finally {
        if (job.kind === "video") await closeMediaLightboxIfOpen(page).catch(() => undefined);
      }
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
      if (dl.savedPaths.length > 0 && (job.status === "failed" || job.status === "running")) {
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
      await this.driver.requireMuseSession(page, this.museUrl);
      if (chatTarget) {
        await this.driver.openChat(page, this.museUrl, chatTarget);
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
    clipProxy?: ParsedProxyConfig,
  ): Promise<void> {
    try {
      const initialJob = await this.store.getJob(jobId);
      const pollTimeoutMs = this.clipWait.pollTimeoutMs ?? (initialJob.kind === "video" ? 360_000 : 240_000);
      const emptyNewThreadMs = this.clipWait.emptyNewThreadMs ?? CLIP_WAIT.emptyNewThreadMs;
      const monitorStartedAt = Date.now();
      const deadline = monitorStartedAt + pollTimeoutMs;
      let before = beforeAssistantCount;
      let reopen = reopenThreadOnPollBrowser;
      let forceReopenNext = false;
      let checkedThreadRecovery = false;

      while (Date.now() < deadline) {
        const tickResult = await this.browsers.runExclusive(accountId, async () => {
          const job = await this.store.getJob(jobId);
          if (ENDED.has(job.status)) return "done" as const;

          // a clip is followed on its proxied browser (checked again; reopened on the proxy if it was not) until Muse has made it
          let page: MusePage;
          if (clipProxy) {
            const r = await this.clipPage(accountId, clipProxy);
            page = r.page;
            reopen = reopen || r.relaunched;
          } else {
            page = await this.browsers.pageFor(accountId);
          }

          if (reopen || forceReopenNext) {
            await verifyAndSyncMuseSession(this.store, { id: accountId, connectionStatus: "connected" }, page, this.museUrl, this.driver.requireMuseSession);
            if (job.threadUrl && /\/thread\/[0-9a-f-]{8,}/i.test(job.threadUrl)) {
              await this.driver.openChat(page, this.museUrl, job.threadUrl);
            } else {
              await this.driver.openChat(page, this.museUrl, 0);
            }
            reopen = false;
            forceReopenNext = false;
          }

          // a picture / clip is read in its own chat only, from its own prompt on (another job of the account may have moved the page)
          if ((job.kind === "image" || job.kind === "video") && job.threadUrl && /\/thread\/[0-9a-f-]{8,}/i.test(job.threadUrl)) {
            if (threadIdOf(pageUrlOf(page)) !== threadIdOf(job.threadUrl)) {
              await verifyAndSyncMuseSession(this.store, { id: accountId, connectionStatus: "connected" }, page, this.museUrl, this.driver.requireMuseSession);
              await this.driver.openChat(page, this.museUrl, job.threadUrl);
            }
            const read = await this.driver.readMessages(page, 60).catch(() => null);
            const mine = read ? replyForPrompt(read.messages, job.prompt) : null;
            if (mine?.found) before = mine.assistantsBefore;
          }

          const remainingMs = Math.max(1_000, deadline - Date.now());
          const tickBudgetMs = Math.min(2_500, remainingMs);
          const outcome = await this.driver.pollAssistantReply(page, before, tickBudgetMs, onProgress, {
            ...(job.kind === "image" || job.kind === "video" ? { expectMedia: job.kind } : {}),
            ...(job.kind === "video" && clipProxy ? { fastLazyVideoCheck: true } : {}),
            museUrl: this.museUrl,
            onDebug: (info) => this.logger.debug("Poll tick", { jobId: job.id, ...info }),
          });
          const next = await this.finalizeJobFromOutcome(job, page, outcome, clipProxy);
          if (next === "refused" && clipProxy) {
            const again = await this.autoResetAfterRefusal(job, clipProxy);
            if (!again) return "done" as const;
            before = again.before;
            return "continue_now" as const;
          }
          if (next !== "waiting") return "done" as const;
          const stuckOnEmptyNewThread =
            !threadIdOf(job.threadUrl) &&
            !(job.reply && job.reply.trim().length > 0) &&
            job.mediaUrls.length === 0 &&
            !outcome.pendingVideoCard &&
            Date.now() - monitorStartedAt >= emptyNewThreadMs;
          if (stuckOnEmptyNewThread) {
            if (!checkedThreadRecovery) {
              checkedThreadRecovery = true;
              const recoveredThread = await this.findThreadOf(page, job.prompt).catch(() => null);
              if (recoveredThread) {
                job.threadUrl = recoveredThread;
                await this.store.saveJob(job);
                await this.driver.openChat(page, this.museUrl, recoveredThread).catch(() => undefined);
                return "continue_now" as const;
              }
            }
            await this.failJob(job, {
              code: "timeout",
              message: "Muse AI stayed on /thread/new with no reply or thread ID; failing fast so another account can retry.",
            });
            return "done" as const;
          }
          if (outcome.pendingVideoCard) return "sleep_video_card" as const;
          return outcome.finished ? ("sleep_clip" as const) : ("sleep_tick" as const);
        });

        if (tickResult === "done" || Date.now() >= deadline) break;
        if (tickResult === "continue_now") continue;
        const sleepMs =
          tickResult === "sleep_clip"
            ? Math.min(this.clipWait.recheckMs, Math.max(0, deadline - Date.now()))
            : tickResult === "sleep_video_card"
              ? Math.min(5_000, Math.max(0, deadline - Date.now()))
              : Math.min(2_500, Math.max(25, emptyNewThreadMs), Math.max(0, deadline - Date.now()));
        if (sleepMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, sleepMs));
        }
        if (clipProxy) {
          const job = await this.store.getJob(jobId);
          if (!ENDED.has(job.status)) this.holdClip(job, clipProxy);
        }
        // Never force-reload the thread while a video card is actively loading its blob: MP4.
        forceReopenNext = tickResult === "sleep_clip";
      }
      await this.settleUnfinishedJobAtDeadline(jobId);
    } catch (error) {
      this.logger.warn("Background job monitor failed", {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        // a Muse-reported failure ends the job; anything else (a page closed, a browser restart) leaves it for the next status call
        const job = await this.store.getJob(jobId);
        if (error instanceof MuseError && MUSE_FAILURES.has(error.code)) {
          job.status = "failed";
          job.progress = 0;
          job.errorCode = error.code;
          job.error = error.message;
          await this.store.saveJob(job);
        }
      } catch {
        // Ignore secondary persistence failure.
      }
    } finally {
      this.activeRuns.delete(jobId);
      if (releaseReservation) {
        this.releaseAccount(accountId);
      }
      this.settleClip(await this.store.getJob(jobId).catch(() => ({ id: jobId, status: "failed" }) as MuseJob));
    }
  }

  /**
   * Reads the reply to a job's prompt for up to `waitMs` and settles the job from it. A clip Muse answers in words while the clip is
   * not in the chat yet («done, here is your video») is waited for: the chat is read again (on the same proxied page) until the clip is there.
   * A refusal of clips for the account's region that came through the proxy resets the account's Muse agent once and sends the clip
   * again on the same account (autoResetAfterRefusal).
   */
  private async followReply(
    job: MuseJob,
    page: MusePage,
    beforeAssistantCount: number,
    waitMs: number,
    onProgress?: ProgressReporter,
    clipProxy?: ParsedProxyConfig,
  ): Promise<void> {
    const deadline = Date.now() + waitMs;
    let before = beforeAssistantCount;
    for (;;) {
      const outcome = await this.driver.pollAssistantReply(page, before, Math.max(1_000, deadline - Date.now()), onProgress, {
        ...(job.kind === "image" || job.kind === "video" ? { expectMedia: job.kind } : {}),
        ...(job.kind === "video" && clipProxy ? { fastLazyVideoCheck: true } : {}),
        museUrl: this.museUrl,
        onDebug: (info) => this.logger.debug("Poll tick", { jobId: job.id, ...info }),
      });
      const next = await this.finalizeJobFromOutcome(job, page, outcome, clipProxy);
      if (next === "refused" && clipProxy) {
        const again = await this.autoResetAfterRefusal(job, clipProxy);
        if (!again) return;
        page = again.page;
        before = again.before;
        continue;
      }
      if (next !== "waiting" || Date.now() >= deadline) return;
      // the clip is coming: the chat is read again shortly, through the clip's proxy
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.clipWait.recheckMs, Math.max(0, deadline - Date.now()))));
      if (Date.now() >= deadline) return;
      if (clipProxy) this.holdClip(job, clipProxy);
      page = clipProxy ? (await this.clipPage(job.accountId, clipProxy)).page : await this.browsers.pageFor(job.accountId);
      if (job.threadUrl && /\/thread\/[0-9a-f-]{8,}/i.test(job.threadUrl)) {
        await this.driver.openChat(page, this.museUrl, job.threadUrl).catch(() => undefined);
      }
    }
  }

  /**
   * Muse refused a clip for the account's region. Sent through the account's video proxy (proven: the page that sent it was on the
   * proxy, and still is) and not reset yet in this refusal episode → "refused": the caller resets the account's Muse agent through the
   * proxy and sends the clip again. Otherwise the job fails with that reason (the account is then marked: its clips go elsewhere).
   */
  private async clipRefused(job: MuseJob, text: string, clipProxy?: ParsedProxyConfig): Promise<"refused" | "done"> {
    // proven: the prompt went out on the proxied page (its proxy checked right before the send); the reply is read on the own route
    const proven = !!clipProxy && job.sentViaProxy === clipProxy.cacheKey;
    const account = (await this.store.listAccounts()).accounts.find((item) => item.id === job.accountId);
    if (proven && !job.autoReset && !account?.videoAutoResetAt) return "refused";
    job.status = "failed";
    job.progress = 0;
    job.reply = text;
    job.errorCode = "access_unavailable";
    job.error = !proven
      ? `Muse AI answered that video generation isn't available in this account's region (${job.accountId}).`
      : job.autoReset
        ? `Muse AI answered that video generation isn't available in this account's region (${job.accountId}) again after Deti reset its Muse agent through the video proxy ${clipProxy!.maskedUrl}: Muse keeps the region on the account, so its clips go to another account.`
        : `Muse AI answered that video generation isn't available in this account's region (${job.accountId}) through the video proxy ${clipProxy!.maskedUrl}; it was already reset once since its last clip, so its clips go to another account.`;
    await this.store.saveJob(job);
    return "done";
  }

  /**
   * The owner's rule (2026-12-04): a refusal through the proxy resets that account's Muse agent through the same proxy (once per
   * refusal episode, logged), then the same clip is sent again on that account. Null = the job failed (saved); else the page and the
   * reply count the new prompt is followed from.
   */
  private async autoResetAfterRefusal(job: MuseJob, clipProxy: ParsedProxyConfig): Promise<{ page: MusePage; before: number } | null> {
    job.autoReset = true;
    await this.store.setVideoAutoReset(job.accountId, new Date().toISOString());
    this.logger.info("Muse refused a clip sent through the video proxy: resetting the account's Muse agent through it", {
      accountId: job.accountId,
      jobId: job.id,
      proxy: clipProxy.maskedUrl,
    });
    const fail = async (why: string) => {
      job.status = "failed";
      job.progress = 0;
      job.errorCode = "access_unavailable";
      job.error = `Muse AI answered that video generation isn't available in this account's region (${job.accountId}); the automatic reset of its Muse agent through the video proxy did not finish: ${why.slice(0, 200)}`;
      await this.store.saveJob(job);
      return null;
    };
    try {
      const page = await this.clipSessionPage(job.accountId, clipProxy);
      const outcome = await this.driver.resetMuseOnPage(page, this.museUrl, { dryRun: false });
      if (!outcome.reset) return await fail("Muse's reset control was not found");
      await this.store.setVideoUnavailable(job.accountId, null).catch(() => undefined);
      // the same clip again on the same account, sent from the proxied page (checked right before the send)
      const sendPage = await this.clipSessionPage(job.accountId, clipProxy);
      job.sentViaProxy = clipProxy.cacheKey;
      const sent = await this.driver.submitPrompt(
        sendPage,
        this.museUrl,
        formatMusePrompt({
          kind: job.kind,
          prompt: job.prompt,
          ...(job.aspectRatio ? { aspectRatio: job.aspectRatio } : {}),
          ...(job.durationSeconds !== undefined ? { durationSeconds: job.durationSeconds } : {}),
          referenceFiles: job.referenceFiles,
          outputDirectory: job.outputDirectory,
          download: job.download,
        }),
        {
        newThread: true,
        ...(job.referenceFiles.length > 0 ? { attachmentPaths: job.referenceFiles } : {}),
        // its own chat is followed by its thread id: without it the job would read Muse's home page forever
        waitForThreadIdMs: 20_000,
      });
      job.status = "running";
      job.progress = 30;
      job.threadUrl = sent.threadUrl;
      delete job.reply;
      delete job.error;
      delete job.errorCode;
      delete job.clipPendingSince;
      await this.store.saveJob(job);
      return await this.ownChat(job, sendPage, sent.beforeAssistantCount);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Settles a job from what Muse answered. "waiting": still running (the next read follows it — a clip Muse answered in words before
   * it is in the chat is waited for, never failed); "refused": a clip refused for the account's region through its proxy, not reset
   * yet (the caller resets); "done": settled (completed, failed with Muse's own words, or waiting on an in-app approval).
   */
  private async finalizeJobFromOutcome(
    job: MuseJob,
    page: MusePage,
    outcome: Awaited<ReturnType<typeof pollAssistantReply>>,
    clipProxy?: ParsedProxyConfig,
  ): Promise<"waiting" | "refused" | "done"> {
    if (outcome.threadUrl && !/\/thread\/new(?:[/?#]|$)/i.test(outcome.threadUrl)) {
      job.threadUrl = outcome.threadUrl;
    }
    const clip = job.kind === "video";

    if (outcome.needsApproval) {
      job.status = "needs_approval";
      job.progress = 80;
      job.needsApproval = true;
      job.reply = outcome.reply;
      job.errorCode = "needs_approval";
      job.error = "Muse AI is waiting on an in-app approval prompt in the browser window.";
      await this.store.saveJob(job);
      return "done";
    }

    if (outcome.error) {
      if (clip && isVideoRegionRefusal(outcome.error)) return this.clipRefused(job, outcome.error, clipProxy);
      job.reply = outcome.reply;
      return this.failJob(job, buildFailureFromErrorText(outcome.error));
    }

    if (!outcome.finished) {
      job.status = "running";
      job.reply = outcome.reply;
      await this.store.saveJob(job);
      return "waiting";
    }

    job.reply = outcome.reply;
    job.mediaUrls = outcome.mediaUrls;

    if ((job.kind === "image" || job.kind === "video") && outcome.mediaUrls.length === 0) {
      const replySummary = outcome.reply.trim();
      if (clip && isVideoRegionRefusal(replySummary)) return this.clipRefused(job, replySummary, clipProxy);
      if (clip && (outcome.pendingVideoCard || /video\s+duration\s*:/i.test(replySummary)) && threadIdOf(job.threadUrl)) {
        const own = await this.ownRouteReply(job);
        if (own.error) {
          return isVideoRegionRefusal(own.error) ? this.clipRefused(job, own.error, clipProxy) : this.failJob(job, buildFailureFromErrorText(own.error));
        }
        if (own.urls.length > 0) return this.completeWithUrls(job, own.page, own.urls);
      }
      if (clip && (replySummary || outcome.pendingVideoCard)) {
        const pending = evaluatePendingClipFailure(replySummary, Boolean(outcome.pendingVideoCard), job.clipPendingSince, Date.now(), this.clipWait);
        job.clipPendingSince = pending.clipPendingSince;
        return pending.failure ? this.failJob(job, pending.failure) : this.keepClipWaiting(job);
      }
      const classified = replySummary ? buildFailureFromErrorText(replySummary) : undefined;
      return this.failJob(job, {
        code: classified?.code ?? "generation_failed",
        message: replySummary.slice(0, 400) || `Muse AI finished replying without producing any ${job.kind} output.`,
      });
    }

    if (outcome.mediaUrls.length > 0) {
      // A blob: URL is already loaded in Chromium's local RAM (zero proxy bandwidth): download it right here
      // before closing any lightbox or switching browser routes so React cannot revokeObjectURL prematurely.
      const hasInMemoryBlob = outcome.mediaUrls.some((u) => /^blob:/i.test(u));
      if (hasInMemoryBlob || !job.download || !clip || !clipProxy) {
        const directResult = await this.completeWithUrls(job, page, outcome.mediaUrls);
        if (directResult === "done") return "done";
      }
      if (job.download && clip && clipProxy) {
        const own = await this.ownRouteReply(job);
        if (own.error) return this.failJob(job, buildFailureFromErrorText(own.error));
        if (own.urls.length === 0) return this.keepClipWaiting(job);
        return this.completeWithUrls(job, own.page, own.urls);
      }
      return this.keepClipWaiting(job);
    }

    return this.completeWithUrls(job, page, []);
  }

  private async failJob(job: MuseJob, err: { code: MuseJob["errorCode"]; message: string }): Promise<"done"> {
    job.status = "failed";
    job.progress = 0;
    if (err.code !== undefined) job.errorCode = err.code;
    else delete job.errorCode;
    job.error = err.message;
    await this.store.saveJob(job);
    return "done";
  }

  private async keepClipWaiting(job: MuseJob): Promise<"waiting"> {
    job.status = "running"; job.progress = Math.max(job.progress, 60);
    await this.store.saveJob(job);
    return "waiting";
  }

  private async completeWithUrls(job: MuseJob, page: MusePage, urls: string[]): Promise<"done" | "waiting"> {
    const clip = job.kind === "video";
    job.mediaUrls = urls;
    if (job.download && urls.length > 0) {
      job.status = "downloading"; job.progress = 90;
      await this.store.saveJob(job);
      let dl: Awaited<ReturnType<MuseDriver["downloadMediaUrls"]>>;
      try {
        dl =
          job.kind === "image"
            ? await this.driver.downloadOriginals(page, job, job.outputDirectory, this.driver.downloadMediaUrls)
            : await this.driver.downloadMediaUrls(page, urls, job.outputDirectory, {
                jobId: job.id,
                ...(job.fileName ? { stem: job.fileName } : {}),
                fallbackMediaType: clip ? "video" : "image",
              });
      } catch (error) {
        if (job.kind === "image") {
          return this.failJob(job, {
            code: "download_failed",
            message:
              error instanceof MuseError
                ? error.message
                : "Could not verify Muse original. Retry muse_download_job.",
          });
        }
        throw error;
      } finally {
        if (clip) await closeMediaLightboxIfOpen(page).catch(() => undefined);
      }
      job.downloadedFiles = dl.savedPaths;
      job.mediaProbe = dl.probes;
      if (clip) {
        const keep = dl.probes.map(isVideoProbe);
        for (const [i, file] of dl.savedPaths.entries()) if (!keep[i]) rmSync(file, { force: true });
        job.downloadedFiles = dl.savedPaths.filter((_, i) => keep[i]);
        job.mediaProbe = dl.probes.filter((_, i) => keep[i]);
        if (job.downloadedFiles.length === 0) { job.mediaUrls = []; return this.keepClipWaiting(job); }
      }
    }
    job.status = "completed"; job.progress = 100; delete job.clipPendingSince;
    await this.store.saveJob(job);
    return "done";
  }

  private async settleUnfinishedJobAtDeadline(jobId: string): Promise<void> {
    const latest = await this.store.getJob(jobId);
    if (ENDED.has(latest.status)) return;
    if (latest.kind === "video" && threadIdOf(latest.threadUrl)) {
      const own = await this.ownRouteReply(latest).catch(() => null);
      if (own && own.urls.length > 0) await this.completeWithUrls(latest, own.page, own.urls);
    }
    const afterOwn = await this.store.getJob(jobId);
    if (!ENDED.has(afterOwn.status)) {
      await this.failJob(afterOwn, { code: "timeout", message: "Muse AI did not produce a finished video within the polling window." });
    }
  }
}

/** A job that will not change any more. */
const ENDED = new Set<string>(["completed", "failed", "needs_approval"]);
/** Wait cadences and failure thresholds for pending Muse video jobs. */
export const CLIP_WAIT = { recheckMs: 20_000, notFoundMs: 120_000, staticNoCardMs: 45_000, emptyNewThreadMs: 45_000 } as const;
/** The thread id of a Muse URL (null for the home or a new chat). */
function pageUrlOf(page: MusePage): string {
  try {
    return page.url();
  } catch {
    return "";
  }
}

function threadIdOf(url: string | undefined): string | null {
  return /\/thread\/([0-9a-f-]{8,})/i.exec(url ?? "")?.[1]?.toLowerCase() ?? null;
}
/** How long a made clip's chat is read on the account's own route for its file before the next status call tries again. */
const OWN_ROUTE_READ_MS = 90_000;
/** How many times a job whose prompt never reached Muse is sent again on a new chat before it fails. */
const MAX_RESENDS = 2;
/** How long after a resend its chat is only waited for, never sent again (Muse may list a new chat late). */
export const RESEND_SETTLE_MS = 5 * 60_000;

/** A downloaded file that is a video (by its content type or its probe); a picture never is. */
export function isVideoProbe(p: MediaProbe | undefined): boolean {
  if (!p) return false;
  return /^video\//i.test(p.mime) || /\b(?:mov|mp4|m4a|3gp|matroska|webm)\b/i.test(p.format ?? "");
}

/** A clip job marked completed without a video file (a picture taken as its result, 4 Dec 2026): it is not done. */
export function completedWithoutClip(job: MuseJob): boolean {
  return job.kind === "video" && job.status === "completed" && !(job.mediaProbe ?? []).some(isVideoProbe);
}

export function formatMusePrompt(request: MuseJobRequest): string {
  if (request.kind === "chat") {
    return request.prompt;
  }

  const parts: string[] = [];
  const normalizedRatio = normalizeAspectRatio(request.aspectRatio);
  const ratioPart = normalizedRatio !== "auto" ? ` (${normalizedRatio} aspect ratio)` : "";
  if (request.kind === "image") {
    const countPart = request.count && request.count > 1 ? `Generate ${request.count} images` : "Generate an image";
    const modelPart = /\bmuse\s+image\s*2\b/i.test(request.prompt) ? "" : " using Muse Image 2";
    parts.push(`${countPart}${modelPart}${ratioPart}: ${request.prompt}`);
  } else {
    const clampedDuration =
      typeof request.durationSeconds === "number" && Number.isFinite(request.durationSeconds)
        ? Math.max(MUSE_VIDEO_MIN_SECONDS, Math.min(MUSE_VIDEO_MAX_SECONDS, Math.round(request.durationSeconds)))
        : undefined;
    const durationPart = clampedDuration !== undefined ? `${clampedDuration}-second ` : "";
    const modelPart = /\bmuse\s+video\s*2\b/i.test(request.prompt) ? "" : " using Muse Video 2";
    parts.push(`Generate a ${durationPart}video${modelPart}${ratioPart}: ${request.prompt}`);
  }
  return parts.join(" ");
}

/** Errors Muse itself reports for a job (the others are this process's own troubles: the job is followed again). */
const MUSE_FAILURES = new Set<string>(["generation_failed", "blocked_prompt", "quota_exceeded", "needs_login", "needs_approval", "access_unavailable"]);

/**
 * In a chat's messages: the user message that is this prompt (its first 80 characters, spacing ignored) and how many assistant
 * messages came before it — the reply after it is the job's. `found` false when no user message is this prompt.
 */
export function replyForPrompt(messages: MuseMessageItem[], prompt: string): { found: boolean; assistantsBefore: number; reply: MuseMessageItem | null } {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const whole = norm(prompt);
  // its start AND its end: prompts of one batch share a long common start (the style), so the start alone matches another job's
  const head = whole.slice(0, 80);
  const tail = whole.slice(-80);
  let userAt = -1;
  messages.forEach((m, i) => { if (m.role === "user" && head && norm(m.text).includes(head) && norm(m.text).includes(tail)) userAt = i; });
  if (userAt < 0) return { found: false, assistantsBefore: 0, reply: null };
  const assistantsBefore = messages.slice(0, userAt).filter((m) => m.role === "assistant").length;
  const reply = messages.slice(userAt + 1).find((m) => m.role === "assistant") ?? null;
  return { found: true, assistantsBefore, reply };
}
