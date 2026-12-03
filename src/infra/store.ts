import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { ACCOUNTS_LOCK_TIMEOUT_MS, DEFAULT_ACCOUNT_ID } from "../config/constants.js";
import { resolveDefaultDataDir } from "../config/env.js";
import { MuseError } from "../domain/errors.js";
import { validateAccountId, validateJobId, validateLocalCdpUrl } from "../domain/paths.js";
import { isExplicitNoProxy, parseProxyConfig } from "../domain/proxy.js";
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

      if (existing) {
        let changed = false;
        if (label?.trim() && existing.label !== label.trim()) {
          existing.label = label.trim();
          changed = true;
        }
        if (options.browserMode && existing.browserMode !== options.browserMode) {
          existing.browserMode = options.browserMode;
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
        browserMode: options.browserMode ?? "managed",
        connectionStatus: "unverified",
        ...(cdpUrl ? { cdpUrl } : {}),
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

  async markAccountStatus(
    accountId: string,
    connectionStatus: AccountConnectionStatus,
    details: { viewerId?: string; lastLoginUrl?: string; makeDefault?: boolean } = {},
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
      if (connectionStatus === "connected") {
        account.headlessAfterLogin = true;
        if (details.makeDefault || !file.defaultAccountId) {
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
    if (account.connectionStatus !== "connected") {
      throw new MuseError(
        "needs_login",
        `Muse AI account '${account.id}' is not signed in (status: ${account.connectionStatus ?? "unverified"}).`,
        ["Call muse_account_login and complete Meta sign-in in the browser window."],
      );
    }
    return account;
  }

  async selectConnectedAccount(
    options: {
      accountId?: string;
      busyCounts?: ReadonlyMap<string, number>;
      preferLeastLoaded?: boolean;
    } = {},
  ): Promise<AccountRecord> {
    const raw = options.accountId?.trim();
    const isAuto = raw?.toLowerCase() === "auto";
    if (raw && !isAuto) {
      return this.requireConnectedAccount(raw);
    }

    const file = await this.listAccounts();
    const connected = file.accounts.filter((item) => item.connectionStatus === "connected");
    if (connected.length === 0) {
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

    if (!isAuto && !options.preferLeastLoaded) {
      return connected.find((item) => item.id === file.defaultAccountId) ?? connected[0]!;
    }

    const defaultId = file.defaultAccountId;
    const sorted = [...connected].sort((left, right) => {
      const leftLoad = options.busyCounts?.get(left.id) ?? 0;
      const rightLoad = options.busyCounts?.get(right.id) ?? 0;
      if (leftLoad !== rightLoad) return leftLoad - rightLoad;
      if (left.id === defaultId && right.id !== defaultId) return -1;
      if (right.id === defaultId && left.id !== defaultId) return 1;
      return left.id.localeCompare(right.id);
    });
    return sorted[0]!;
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
      ...(request.count !== undefined ? { count: request.count } : {}),
      referenceFiles: [...request.referenceFiles],
      outputDirectory: request.outputDirectory,
      download: request.download,
      ...(request.fileName ? { fileName: request.fileName } : {}),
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
    return job;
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
