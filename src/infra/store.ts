import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { ACCOUNTS_LOCK_TIMEOUT_MS, DEFAULT_ACCOUNT_ID } from "../config/constants.js";
import { resolveDefaultDataDir } from "../config/env.js";
import { MuseError } from "../domain/errors.js";
import { validateAccountId, validateJobId, validateLocalCdpUrl } from "../domain/paths.js";
import { isExplicitNoProxy, parseProxyConfig } from "../domain/proxy.js";
import { isVideoRegionRefusal, isVideoUnavailable } from "../domain/video-access.js";
import {
  buildRuntimeMuseQuotaLimit,
  getMuseAccountUsageScore,
  getMuseNextAvailableAtMs,
  isMuseAccountLimitedForKind,
  isMuseBucketLimited,
  normalizeResetAtIso,
  reactivateExpiredMuseQuota,
  type MuseQuotaInfo,
} from "../muse/quota-parser.js";
import type {
  AccountConnectionStatus,
  AccountOptions,
  AccountRecord,
  AccountsFile,
  JobKind,
  JobStatus,
  JobSummary,
  MuseJob,
  MuseJobRequest,
} from "../domain/types.js";
import { atomicWriteJson, readJsonFile } from "./atomic-fs.js";
import { KeyedMutex, withFileLock } from "./file-lock.js";

export interface ListJobsFilter {
  accountId?: string;
  status?: JobStatus;
  kind?: JobKind;
  limit?: number;
}

export class MuseStore {
  readonly dataDir: string;
  readonly profilesDir: string;
  readonly jobsDir: string;
  readonly outputsDir: string;
  readonly diagnosticsDir: string;
  readonly sessionsDir: string;
  private readonly accountsFile: string;
  private readonly accountsLockFile: string;
  private readonly mutex = new KeyedMutex();
  private dispatchSeqCounter = 0;
  private readonly lastDispatchedSeq = new Map<string, number>();

  constructor(dataDir: string = resolveDefaultDataDir()) {
    this.dataDir = path.resolve(dataDir);
    this.profilesDir = path.join(this.dataDir, "profiles");
    this.jobsDir = path.join(this.dataDir, "jobs");
    this.outputsDir = path.join(this.dataDir, "outputs");
    this.diagnosticsDir = path.join(this.dataDir, "diagnostics");
    this.sessionsDir = path.join(this.dataDir, "browser-sessions");
    this.accountsFile = path.join(this.dataDir, "accounts.json");
    this.accountsLockFile = path.join(this.dataDir, "accounts.lock");
  }

  async initialize(): Promise<void> {
    await Promise.all([
      mkdir(this.profilesDir, { recursive: true }),
      mkdir(this.jobsDir, { recursive: true }),
      mkdir(this.outputsDir, { recursive: true }),
      mkdir(this.diagnosticsDir, { recursive: true }),
      mkdir(this.sessionsDir, { recursive: true }),
    ]);
  }

  profileDir(accountId: string): string {
    return path.join(this.profilesDir, validateAccountId(accountId));
  }

  jobFile(jobId: string): string {
    return path.join(this.jobsDir, `${validateJobId(jobId)}.json`);
  }

  async listAccounts(): Promise<AccountsFile> {
    return this.withAccountsLock(() => this.readNormalizedAccounts());
  }

  async ensureAccount(
    accountId: string = DEFAULT_ACCOUNT_ID,
    label?: string,
    options: AccountOptions = {},
  ): Promise<AccountRecord> {
    return this.withAccountsLock(async () => {
      const id = validateAccountId(accountId);
      const file = await this.readNormalizedAccounts();
      const existing = file.accounts.find((account) => account.id === id);
      const cdpUrl = options.cdpUrl ? validateLocalCdpUrl(options.cdpUrl) : undefined;
      const gpmProfile = options.gpmProfile?.trim() || undefined;

      if (existing) {
        let changed = false;
        if (label?.trim() && existing.label !== label.trim()) {
          existing.label = label.trim();
          changed = true;
        }
        if (gpmProfile && existing.gpmProfile !== gpmProfile) {
          existing.gpmProfile = gpmProfile;
          changed = true;
        }
        const effectiveMode =
          existing.gpmProfile || gpmProfile
            ? "attach_cdp"
            : options.browserMode;
        if (effectiveMode && existing.browserMode !== effectiveMode) {
          existing.browserMode = effectiveMode;
          changed = true;
        }
        if (cdpUrl && existing.cdpUrl !== cdpUrl) {
          existing.cdpUrl = cdpUrl;
          changed = true;
        }
        if (options.browserExecutablePath && existing.browserExecutablePath !== options.browserExecutablePath) {
          existing.browserExecutablePath = options.browserExecutablePath;
          changed = true;
        }
        if (options.proxy !== undefined) {
          const normalizedProxy = isExplicitNoProxy(options.proxy)
            ? undefined
            : parseProxyConfig(options.proxy)?.normalizedUrl;
          if (existing.proxy !== normalizedProxy) {
            if (normalizedProxy) {
              existing.proxy = normalizedProxy;
            } else {
              delete existing.proxy;
            }
            changed = true;
          }
        }
        if (options.videoProxy !== undefined) {
          const normalizedVideoProxy = isExplicitNoProxy(options.videoProxy)
            ? undefined
            : parseProxyConfig(options.videoProxy)?.normalizedUrl;
          if (existing.videoProxy !== normalizedVideoProxy) {
            if (normalizedVideoProxy) {
              existing.videoProxy = normalizedVideoProxy;
            } else {
              delete existing.videoProxy;
            }
            changed = true;
          }
        }
        if (changed) {
          await atomicWriteJson(this.accountsFile, file);
        }
        await mkdir(this.profileDir(id), { recursive: true });
        return existing;
      }

      const normalizedProxy =
        options.proxy !== undefined && !isExplicitNoProxy(options.proxy)
          ? parseProxyConfig(options.proxy)?.normalizedUrl
          : undefined;
      const normalizedVideoProxy =
        options.videoProxy !== undefined && !isExplicitNoProxy(options.videoProxy)
          ? parseProxyConfig(options.videoProxy)?.normalizedUrl
          : undefined;
      const created: AccountRecord = {
        id,
        label: label?.trim() || id,
        createdAt: new Date().toISOString(),
        browserMode: gpmProfile ? "attach_cdp" : (options.browserMode ?? "managed"),
        connectionStatus: "unverified",
        ...(cdpUrl ? { cdpUrl } : {}),
        ...(gpmProfile ? { gpmProfile } : {}),
        ...(options.browserExecutablePath ? { browserExecutablePath: options.browserExecutablePath } : {}),
        ...(normalizedProxy ? { proxy: normalizedProxy } : {}),
        ...(normalizedVideoProxy ? { videoProxy: normalizedVideoProxy } : {}),
      };
      file.accounts.push(created);
      if (!file.defaultAccountId) {
        file.defaultAccountId = created.id;
      }
      await atomicWriteJson(this.accountsFile, file);
      await mkdir(this.profileDir(id), { recursive: true });
      return created;
    });
  }

  /** Atomically adds or updates multiple accounts in a single accounts.json write (for bulk import). */
  async bulkUpsertAccounts(
    entries: Array<{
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
    }>,
    options: { overwrite?: boolean; skipExisting?: boolean } = {},
  ): Promise<Array<{ id: string; action: "added" | "updated" | "skipped" }>> {
    const overwrite = Boolean(options.overwrite);
    const skipExisting = options.skipExisting !== false && !overwrite;
    return this.withAccountsLock(async () => {
      const file = await this.readNormalizedAccounts();
      const byId = new Map<string, AccountRecord>(file.accounts.map((acc) => [acc.id, acc]));
      const outcomes: Array<{ id: string; action: "added" | "updated" | "skipped" }> = [];
      let changed = false;
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      const createdDirs: string[] = [];

      for (const entry of entries) {
        const id = validateAccountId(entry.id);
        const existing = byId.get(id);
        if (existing) {
          if (skipExisting && !overwrite) {
            outcomes.push({ id, action: "skipped" });
            continue;
          }
          if (entry.label?.trim()) existing.label = entry.label.trim();
          if (entry.browserMode) existing.browserMode = entry.browserMode;
          if (entry.connectionStatus) {
            existing.connectionStatus = entry.connectionStatus;
            if (entry.connectionStatus === "connected") {
              existing.headlessAfterLogin = true;
              existing.lastVerifiedAt = nowIso;
            }
          }
          if (entry.proxy !== undefined) {
            if (entry.proxy) existing.proxy = entry.proxy;
            else delete existing.proxy;
          }
          if (entry.videoProxy !== undefined) {
            if (entry.videoProxy) existing.videoProxy = entry.videoProxy;
            else delete existing.videoProxy;
          }
          if (entry.gpmProfile) {
            existing.gpmProfile = entry.gpmProfile;
            existing.browserMode = "attach_cdp";
          }
          if (entry.cdpUrl) existing.cdpUrl = entry.cdpUrl;
          if (entry.viewerId) existing.viewerId = entry.viewerId;
          if (entry.inviteCode) existing.inviteCode = entry.inviteCode;
          if (entry.sessionData) {
            (existing as AccountRecord & { sessionData?: Record<string, unknown>; updatedAt?: number }).sessionData =
              entry.sessionData;
            (existing as AccountRecord & { updatedAt?: number }).updatedAt = nowMs;
          }
          outcomes.push({ id, action: "updated" });
          changed = true;
          continue;
        }

        const record: AccountRecord & { sessionData?: Record<string, unknown>; updatedAt?: number } = {
          id,
          label: entry.label?.trim() || id,
          createdAt: nowIso,
          browserMode: entry.gpmProfile ? "attach_cdp" : (entry.browserMode ?? "managed"),
          connectionStatus: entry.connectionStatus ?? "unverified",
          ...(entry.connectionStatus === "connected" ? { headlessAfterLogin: true, lastVerifiedAt: nowIso } : {}),
          ...(entry.cdpUrl ? { cdpUrl: entry.cdpUrl } : {}),
          ...(entry.gpmProfile ? { gpmProfile: entry.gpmProfile } : {}),
          ...(entry.proxy ? { proxy: entry.proxy } : {}),
          ...(entry.videoProxy ? { videoProxy: entry.videoProxy } : {}),
          ...(entry.viewerId ? { viewerId: entry.viewerId } : {}),
          ...(entry.inviteCode ? { inviteCode: entry.inviteCode } : {}),
          ...(entry.sessionData ? { sessionData: entry.sessionData } : {}),
          updatedAt: nowMs,
        };
        file.accounts.push(record);
        byId.set(id, record);
        if (!file.defaultAccountId) {
          file.defaultAccountId = id;
        }
        createdDirs.push(this.profileDir(id));
        outcomes.push({ id, action: "added" });
        changed = true;
      }

      if (changed) {
        await atomicWriteJson(this.accountsFile, file);
      }
      await Promise.all(createdDirs.map((dir) => mkdir(dir, { recursive: true })));
      return outcomes;
    });
  }

  async markAccountStatus(
    accountId: string,
    connectionStatus: AccountConnectionStatus,
    details: {
      viewerId?: string;
      lastLoginUrl?: string;
      makeDefault?: boolean;
      inviteCode?: string;
      invite?: AccountRecord["invite"];
    } = {},
  ): Promise<AccountRecord> {
    return this.withAccountsLock(async () => {
      const id = validateAccountId(accountId);
      const file = await this.readNormalizedAccounts();
      const account = file.accounts.find((item) => item.id === id);
      if (!account) {
        throw new MuseError("account_not_found", `Muse AI account '${id}' is not configured.`);
      }
      account.connectionStatus = connectionStatus;
      account.lastVerifiedAt = new Date().toISOString();
      if (details.viewerId) account.viewerId = details.viewerId;
      if (details.lastLoginUrl) account.lastLoginUrl = details.lastLoginUrl;
      if (details.invite) {
        account.invite = details.invite;
        account.inviteCode = details.invite.code;
      } else if (details.inviteCode) {
        account.inviteCode = details.inviteCode;
      }
      if (connectionStatus === "connected") {
        account.headlessAfterLogin = true;
        // the default changes only when it is missing or not connected: the one the owner picks stays
        const current = file.accounts.find((item) => item.id === file.defaultAccountId);
        if (!current || (details.makeDefault && current.connectionStatus !== "connected")) {
          file.defaultAccountId = account.id;
        }
      }
      await atomicWriteJson(this.accountsFile, file);
      return account;
    });
  }

  async requireAccount(accountId?: string): Promise<AccountRecord> {
    const file = await this.listAccounts();
    const chosenId = accountId ? validateAccountId(accountId) : file.defaultAccountId ?? file.accounts[0]?.id;
    if (!chosenId) {
      throw new MuseError("needs_login", "No Muse AI account is connected yet.", [
        "Call muse_account_login to sign in to Meta Muse (https://muse.ai).",
      ]);
    }
    const account = file.accounts.find((item) => item.id === chosenId);
    if (!account) {
      throw new MuseError("account_not_found", `Muse AI account '${chosenId}' was not found.`, [
        "Call muse_account_status or muse_account_login to configure an account.",
      ]);
    }
    return account;
  }

  async requireConnectedAccount(accountId?: string): Promise<AccountRecord> {
    const account = await this.requireAccount(accountId);
    const hasAttachedCdpReadyForLiveCheck =
      account.connectionStatus === "unverified" &&
      account.browserMode === "attach_cdp" &&
      Boolean(account.cdpUrl?.trim());
    if (account.connectionStatus !== "connected" && !hasAttachedCdpReadyForLiveCheck) {
      throw new MuseError(
        "needs_login",
        `Muse AI account '${account.id}' is not signed in (status: ${account.connectionStatus ?? "unverified"}).`,
        ["Call muse_account_login and complete Meta sign-in in the browser window."],
      );
    }
    return account;
  }

  /** Record a monotonic dispatch sequence so auto-selection rotates smoothly across healthy accounts. */
  markAccountDispatched(accountId: string, kind: "image" | "video" = "image"): void {
    this.dispatchSeqCounter += 1;
    this.lastDispatchedSeq.set(`${kind}:${accountId}`, this.dispatchSeqCounter);
    this.lastDispatchedSeq.set(accountId, this.dispatchSeqCounter);
  }

  /** Reactivate any accounts whose temporary/weekly limit reset time has passed, persisting updates to accounts.json. */
  async reactivateExpiredLimits(now = Date.now()): Promise<string[]> {
    return this.withAccountsLock(async () => {
      const file = await this.readNormalizedAccounts();
      const reactivatedIds: string[] = [];
      let changed = false;
      for (const account of file.accounts) {
        if (!account.quota) continue;
        const res = reactivateExpiredMuseQuota(account.quota, now);
        if (res.changed) {
          account.quota = res.quota ?? null;
          changed = true;
        }
        if (res.reactivated) {
          reactivatedIds.push(account.id);
        }
      }
      if (changed) {
        await atomicWriteJson(this.accountsFile, file);
      }
      return reactivatedIds;
    });
  }

  /** Persist a freshly checked quota snapshot onto an account, preserving an unexpired runtime weeklyVideoLimit. */
  async setAccountQuota(accountId: string, quota: MuseQuotaInfo, now = Date.now()): Promise<void> {
    await this.withAccountsLock(async () => {
      const id = validateAccountId(accountId);
      const file = await this.readNormalizedAccounts();
      const account = file.accounts.find((item) => item.id === id);
      if (!account) return;

      let effectiveQuota = quota;
      const prevVideoLimit = account.quota?.weeklyVideoLimit;
      const prevRefMs =
        typeof account.quota?.checkedAt === "number" && Number.isFinite(account.quota.checkedAt)
          ? account.quota.checkedAt
          : now;
      if (!quota.weeklyVideoLimit && isMuseBucketLimited(prevVideoLimit, now, prevRefMs)) {
        const resetAt =
          normalizeResetAtIso(prevVideoLimit?.resetAt, prevRefMs) ??
          quota.weeklyLimit?.resetAt ??
          quota.resetAt ??
          null;
        const mergedSummary = quota.rawSummary
          ? `${quota.rawSummary} · Video weekly: limit reached (images OK)`
          : "Video weekly: limit reached (images OK)";
        effectiveQuota = {
          ...quota,
          weeklyVideoLimit: { ...prevVideoLimit!, resetAt },
          rawSummary: mergedSummary,
        };
      }
      account.quota = effectiveQuota;
      await atomicWriteJson(this.accountsFile, file);
    });
  }

  /** Persist a runtime quota/limit failure onto an account with a normalized ISO resetAt timestamp. */
  async recordRuntimeQuotaLimit(
    accountId: string,
    reasonMsg: string,
    kind: "image" | "video" = "image",
    now = Date.now(),
  ): Promise<void> {
    await this.withAccountsLock(async () => {
      const id = validateAccountId(accountId);
      const file = await this.readNormalizedAccounts();
      const account = file.accounts.find((item) => item.id === id);
      if (!account) return;
      account.quota = buildRuntimeMuseQuotaLimit(account.quota, reasonMsg, kind, now);
      await atomicWriteJson(this.accountsFile, file);
    });
  }

  async selectConnectedAccount(
    options: {
      accountId?: string;
      busyCounts?: ReadonlyMap<string, number>;
      preferLeastLoaded?: boolean;
      /** the account makes a clip: one Muse refused clips for lately is never picked (video-access.ts) */
      forVideo?: boolean;
      now?: number;
    } = {},
  ): Promise<AccountRecord> {
    const now = options.now ?? Date.now();
    const kind: "image" | "video" = options.forVideo ? "video" : "image";
    const raw = options.accountId?.trim();
    const isAuto = raw?.toLowerCase() === "auto";
    if (raw && !isAuto) {
      await this.reactivateExpiredLimits(now).catch(() => undefined);
      const named = await this.requireConnectedAccount(raw);
      if (options.forVideo && isVideoUnavailable(named)) throw videoRefusedError([named]);
      this.markAccountDispatched(named.id, kind);
      return named;
    }

    await this.reactivateExpiredLimits(now).catch(() => undefined);
    const file = await this.listAccounts();
    const signedIn = file.accounts.filter((item) => item.connectionStatus === "connected");
    const regionEligible = options.forVideo ? signedIn.filter((item) => !isVideoUnavailable(item)) : signedIn;
    if (options.forVideo && signedIn.length > 0 && regionEligible.length === 0) throw videoRefusedError(signedIn);
    if (regionEligible.length === 0) {
      if (file.accounts.length === 0) {
        throw new MuseError("needs_login", "No Muse AI account is connected yet.", [
          "Call muse_account_login to sign in to Meta Muse (https://muse.ai).",
        ]);
      }
      const fallback = file.accounts.find((item) => item.id === file.defaultAccountId) ?? file.accounts[0]!;
      throw new MuseError(
        "needs_login",
        `Muse AI account '${fallback.id}' is not signed in (status: ${fallback.connectionStatus ?? "unverified"}).`,
        ["Call muse_account_login and complete Meta sign-in in the browser window."],
      );
    }

    // Strictly exclude accounts whose limit is currently active for `kind`.
    const connected = regionEligible.filter((item) => !isMuseAccountLimitedForKind(item.quota, kind, now));
    if (connected.length === 0) {
      let earliestResetMs: number | null = null;
      for (const acc of regionEligible) {
        const nextAvail = getMuseNextAvailableAtMs(acc.quota, kind, now);
        if (nextAvail !== null && (earliestResetMs === null || nextAvail < earliestResetMs)) {
          earliestResetMs = nextAvail;
        }
      }
      const resetNote = earliestResetMs ? ` Earliest auto-reactivation at ${new Date(earliestResetMs).toISOString()}.` : "";
      throw new MuseError(
        "quota_exceeded",
        `All ${regionEligible.length} connected Muse AI account(s) have reached their ${kind} limit.${resetNote}`,
        [
          "Wait until the limit reset time elapses (accounts reactivate automatically) or add/enable another Muse AI account.",
        ],
      );
    }

    const defaultId = file.defaultAccountId;
    const seqOf = (id: string): number =>
      this.lastDispatchedSeq.get(`${kind}:${id}`) ?? this.lastDispatchedSeq.get(id) ?? 0;

    const sorted = [...connected].sort((left, right) => {
      if (isAuto || options.preferLeastLoaded) {
        const leftLoad = options.busyCounts?.get(left.id) ?? 0;
        const rightLoad = options.busyCounts?.get(right.id) ?? 0;
        if (leftLoad !== rightLoad) return leftLoad - rightLoad;
      }
      const leftScore = getMuseAccountUsageScore(left.quota);
      const rightScore = getMuseAccountUsageScore(right.quota);
      if (leftScore.healthTier !== rightScore.healthTier) return leftScore.healthTier - rightScore.healthTier;
      const seqDiff = seqOf(left.id) - seqOf(right.id);
      if (seqDiff !== 0) return seqDiff;
      if (leftScore.percentUsed !== null && rightScore.percentUsed !== null && leftScore.percentUsed !== rightScore.percentUsed) {
        return leftScore.percentUsed - rightScore.percentUsed;
      }
      if (left.id === defaultId && right.id !== defaultId) return -1;
      if (right.id === defaultId && left.id !== defaultId) return 1;
      return left.id.localeCompare(right.id);
    });
    const picked = sorted[0]!;
    this.markAccountDispatched(picked.id, kind);
    return picked;
  }

  async setDefaultAccount(accountId: string): Promise<{ account: AccountRecord; previousDefaultAccountId?: string }> {
    return this.withAccountsLock(async () => {
      const id = validateAccountId(accountId);
      const file = await this.readNormalizedAccounts();
      const account = file.accounts.find((item) => item.id === id);
      if (!account) {
        throw new MuseError("account_not_found", `Muse AI account '${id}' was not found.`);
      }
      const previousDefaultAccountId = file.defaultAccountId;
      file.defaultAccountId = account.id;
      await atomicWriteJson(this.accountsFile, file);
      return {
        account,
        ...(previousDefaultAccountId ? { previousDefaultAccountId } : {}),
      };
    });
  }

  async renameAccount(accountId: string, label: string): Promise<AccountRecord> {
    return this.withAccountsLock(async () => {
      const id = validateAccountId(accountId);
      const trimmed = label.trim();
      if (!trimmed) {
        throw new MuseError("validation_error", "Account label cannot be empty.");
      }
      const file = await this.readNormalizedAccounts();
      const account = file.accounts.find((item) => item.id === id);
      if (!account) {
        throw new MuseError("account_not_found", `Muse AI account '${id}' was not found.`);
      }
      account.label = trimmed;
      await atomicWriteJson(this.accountsFile, file);
      return account;
    });
  }

  async removeAccountRecord(accountId: string): Promise<boolean> {
    return this.withAccountsLock(async () => {
      const id = validateAccountId(accountId);
      const file = await this.readNormalizedAccounts();
      const next = file.accounts.filter((item) => item.id !== id);
      if (next.length === file.accounts.length) {
        return false;
      }
      file.accounts = next;
      if (file.defaultAccountId === id) {
        const nextConnected = next.find((item) => item.connectionStatus === "connected") ?? next[0];
        if (nextConnected) {
          file.defaultAccountId = nextConnected.id;
        } else {
          delete file.defaultAccountId;
        }
      }
      await atomicWriteJson(this.accountsFile, file);
      return true;
    });
  }

  async setAccountProxy(
    accountId: string,
    proxy?: string,
    options: { videoProxy?: string } = {},
  ): Promise<AccountRecord> {
    return this.withAccountsLock(async () => {
      const id = validateAccountId(accountId);
      const file = await this.readNormalizedAccounts();
      let account = file.accounts.find((item) => item.id === id);
      const hasProxyUpdate = proxy !== undefined;
      const hasVideoProxyUpdate = options.videoProxy !== undefined;
      const normalizedProxy =
        hasProxyUpdate && !isExplicitNoProxy(proxy) ? parseProxyConfig(proxy)?.normalizedUrl : undefined;
      const normalizedVideoProxy =
        hasVideoProxyUpdate && !isExplicitNoProxy(options.videoProxy)
          ? parseProxyConfig(options.videoProxy)?.normalizedUrl
          : undefined;

      if (!account) {
        account = {
          id,
          label: id,
          createdAt: new Date().toISOString(),
          browserMode: "extension",
          connectionStatus: "unverified",
          ...(normalizedProxy ? { proxy: normalizedProxy } : {}),
          ...(normalizedVideoProxy ? { videoProxy: normalizedVideoProxy } : {}),
        };
        file.accounts.push(account);
        if (!file.defaultAccountId) {
          file.defaultAccountId = account.id;
        }
      } else {
        if (hasProxyUpdate) {
          if (normalizedProxy) {
            account.proxy = normalizedProxy;
          } else {
            delete account.proxy;
          }
        }
        if (hasVideoProxyUpdate) {
          if (normalizedVideoProxy) {
            account.videoProxy = normalizedVideoProxy;
          } else {
            delete account.videoProxy;
          }
        }
        // another route for clips: Muse's last refusal no longer says anything about it
        if (hasProxyUpdate || hasVideoProxyUpdate) {
          delete account.videoUnavailableAt;
          delete account.videoAutoResetAt;
        }
      }

      await atomicWriteJson(this.accountsFile, file);
      await mkdir(this.profileDir(id), { recursive: true });
      return account;
    });
  }

  async clearAccountProfile(
    accountId: string,
    options: { removeRecord?: boolean } = {},
  ): Promise<{ clearedProfile: boolean; removedRecord: boolean }> {
    const id = validateAccountId(accountId);
    await rm(this.profileDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await rm(path.join(this.sessionsDir, `${id}.json`), { force: true }).catch(() => undefined);

    if (options.removeRecord) {
      const removedRecord = await this.removeAccountRecord(id);
      return { clearedProfile: true, removedRecord };
    }

    await this.withAccountsLock(async () => {
      const file = await this.readNormalizedAccounts();
      const account = file.accounts.find((item) => item.id === id);
      if (account) {
        account.connectionStatus = "needs_login";
        delete account.viewerId;
        delete account.lastVerifiedAt;
        await atomicWriteJson(this.accountsFile, file);
      }
      await mkdir(this.profileDir(id), { recursive: true });
    });
    return { clearedProfile: true, removedRecord: false };
  }

  async createJob(request: MuseJobRequest): Promise<MuseJob> {
    await this.initialize();
    const now = new Date().toISOString();
    const job: MuseJob = {
      id: randomUUID(),
      accountId: validateAccountId(request.accountId ?? DEFAULT_ACCOUNT_ID),
      kind: request.kind,
      status: "created",
      progress: 5,
      prompt: request.prompt,
      ...(request.chatTarget ? { chatTarget: request.chatTarget } : {}),
      ...(request.newThread !== undefined ? { newThread: request.newThread } : {}),
      ...(request.aspectRatio ? { aspectRatio: request.aspectRatio } : {}),
      ...(request.durationSeconds !== undefined ? { durationSeconds: request.durationSeconds } : {}),
      ...(request.count !== undefined ? { count: request.count } : {}),
      referenceFiles: [...request.referenceFiles],
      outputDirectory: request.outputDirectory,
      download: request.download,
      ...(request.fileName ? { fileName: request.fileName } : {}),
      ...(request.clientRequestId ? { clientRequestId: request.clientRequestId } : {}),
      mediaUrls: [],
      downloadedFiles: [],
      createdAt: now,
      updatedAt: now,
    };
    await atomicWriteJson(this.jobFile(job.id), job);
    return job;
  }

  async saveJob(job: MuseJob): Promise<MuseJob> {
    job.updatedAt = new Date().toISOString();
    await atomicWriteJson(this.jobFile(job.id), job);
    await this.noteVideoOutcome(job).catch(() => undefined);
    await this.noteQuotaOutcome(job).catch(() => undefined);
    return job;
  }

  /**
   * Marks or clears an account's refusal for clips (video-access.ts). `null` clears it. Answers whether the record changed.
   */
  async setVideoUnavailable(accountId: string, at: string | null): Promise<boolean> {
    return this.withAccountsLock(async () => {
      const file = await this.readNormalizedAccounts();
      const account = file.accounts.find((item) => item.id === accountId);
      if (!account) return false;
      if (at === null ? account.videoUnavailableAt === undefined : account.videoUnavailableAt === at) return false;
      if (at === null) delete account.videoUnavailableAt;
      else account.videoUnavailableAt = at;
      await atomicWriteJson(this.accountsFile, file);
      return true;
    });
  }

  /**
   * Notes (or clears, `null`) Deti's own reset of an account's Muse agent after a refusal through its video proxy: one per refusal
   * episode. Answers whether the record changed.
   */
  async setVideoAutoReset(accountId: string, at: string | null): Promise<boolean> {
    return this.withAccountsLock(async () => {
      const file = await this.readNormalizedAccounts();
      const account = file.accounts.find((item) => item.id === accountId);
      if (!account) return false;
      if (at === null ? account.videoAutoResetAt === undefined : account.videoAutoResetAt === at) return false;
      if (at === null) delete account.videoAutoResetAt;
      else account.videoAutoResetAt = at;
      await atomicWriteJson(this.accountsFile, file);
      return true;
    });
  }

  /** A clip that ended: Muse's region refusal marks its account, a clip made clears the mark (and ends its refusal episode). */
  private async noteVideoOutcome(job: MuseJob): Promise<void> {
    if (job.kind !== "video") return;
    if (job.status === "failed" && (isVideoRegionRefusal(job.reply) || isVideoRegionRefusal(job.error))) {
      const file = await this.listAccounts();
      const account = file.accounts.find((item) => item.id === job.accountId);
      if (account && !isVideoUnavailable(account)) await this.setVideoUnavailable(job.accountId, job.updatedAt);
    } else if (job.status === "completed" && (job.mediaUrls.length > 0 || job.downloadedFiles.length > 0)) {
      const file = await this.listAccounts();
      if (file.accounts.find((item) => item.id === job.accountId)?.videoUnavailableAt) await this.setVideoUnavailable(job.accountId, null);
      if (file.accounts.find((item) => item.id === job.accountId)?.videoAutoResetAt) await this.setVideoAutoReset(job.accountId, null);
    }
  }

  /** A failed job with a quota/rate-limit error records the appropriate limit bucket + ISO resetAt on its account. */
  private async noteQuotaOutcome(job: MuseJob): Promise<void> {
    if (job.status !== "failed") return;
    const text = `${job.error ?? ""}\n${job.reply ?? ""}`.trim();
    const isLimitError =
      job.errorCode === "quota_exceeded" ||
      /(?:temporary\s+limit|temporarily\s+limited|rate[\s_-]*limit|weekly\s+video(?:\s+generation)?\s+limit|video(?:\s+generation)?\s+limit|weekly\s+limit|reached\s+(?:your|the)\s+(?:(?:weekly|daily|monthly|temporary)\s+)?(?:video\s+)?(?:generation\s+)?limit|out\s+of\s+(?:credits|tokens)|quota\s+exceeded|gioi\s*han\s*(?:tam\s*thoi|hang\s*tuan|video))/i.test(
        text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\u0110\u0111]/g, "d"),
      );
    if (!isLimitError) return;
    const kind: "image" | "video" = job.kind === "video" ? "video" : "image";
    await this.recordRuntimeQuotaLimit(job.accountId, text || "Quota exhausted", kind);
  }

  /** The latest job made for a caller's request key that did not fail; null when none. */
  async jobForRequest(clientRequestId: string): Promise<MuseJob | null> {
    const names = await readdir(this.jobsDir).catch(() => [] as string[]);
    let found: MuseJob | null = null;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const job = await readJsonFile<MuseJob | null>(path.join(this.jobsDir, name), null).catch(() => null);
      if (!job || job.clientRequestId !== clientRequestId || job.status === "failed") continue;
      if (!found || job.createdAt > found.createdAt) found = job;
    }
    return found;
  }

  async getJob(jobId: string): Promise<MuseJob> {
    const id = validateJobId(jobId);
    const job = await readJsonFile<MuseJob | null>(this.jobFile(id), null);
    if (!job) {
      throw new MuseError("job_not_found", `Muse AI job '${id}' was not found.`);
    }
    return job;
  }

  async listJobs(filter: ListJobsFilter = {}): Promise<JobSummary[]> {
    await this.initialize();
    const entries = await readdir(this.jobsDir, { withFileTypes: true });
    const jobs: MuseJob[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const item = await readJsonFile<MuseJob | null>(path.join(this.jobsDir, entry.name), null);
      if (item) jobs.push(item);
    }

    jobs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const filtered = jobs.filter((job) => {
      if (filter.accountId && job.accountId !== filter.accountId) return false;
      if (filter.status && job.status !== filter.status) return false;
      if (filter.kind && job.kind !== filter.kind) return false;
      return true;
    });

    return filtered.slice(0, filter.limit ?? 20).map((job) => ({
      id: job.id,
      accountId: job.accountId,
      kind: job.kind,
      status: job.status,
      promptPreview: job.prompt.slice(0, 120),
      ...(job.threadUrl ? { threadUrl: job.threadUrl } : {}),
      downloadedFilesCount: job.downloadedFiles.length,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      ...(job.error ? { error: job.error } : {}),
    }));
  }

  private async withAccountsLock<T>(operation: () => Promise<T>): Promise<T> {
    await this.initialize();
    return this.mutex.run("accounts", () =>
      withFileLock(this.accountsLockFile, ACCOUNTS_LOCK_TIMEOUT_MS, operation, "accounts"),
    );
  }

  private async readNormalizedAccounts(): Promise<AccountsFile> {
    const file = await readJsonFile<AccountsFile>(this.accountsFile, { version: 1, accounts: [] });
    return this.normalizeAccountsFile(file);
  }

  private normalizeAccountsFile(file: AccountsFile): AccountsFile {
    const accounts = Array.isArray(file.accounts) ? file.accounts : [];
    const defaultAccountId =
      file.defaultAccountId && accounts.some((item) => item.id === file.defaultAccountId)
        ? file.defaultAccountId
        : accounts[0]?.id;
    return {
      version: 1,
      ...(defaultAccountId ? { defaultAccountId } : {}),
      accounts,
    };
  }
}

/**
 * Every account that could make the clip was refused by Muse for its region lately (each through its video proxy, after Deti's one
 * automatic reset of its Muse agent): one plain reason, and the clip goes to another source.
 */
function videoRefusedError(accounts: readonly AccountRecord[]): MuseError {
  const ids = accounts.map((item) => item.id).join(", ");
  return new MuseError(
    "access_unavailable",
    `Muse AI answered that video generation isn't available in this account's region (${ids}); no Muse account can make a clip now. Muse accounts are bound to a region: each needs «Đặt lại Muse» (Reset Muse) through its video proxy.`,
    [
      "Muse binds the region to the account's Muse agent, not to the IP of each prompt: run muse_reset_muse with the account's video proxy (it wipes that account's Muse chats and memory) or set a different videoProxy.",
      "Meanwhile make the clip with another video source (Google Flow).",
    ],
  );
}
