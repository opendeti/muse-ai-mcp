import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type JobConcurrencyKind = "image" | "video" | "chat";

export interface ConcurrencyLimits {
  readonly maxConcurrentImages: number;
  readonly maxConcurrentVideos: number;
  readonly maxBrowsers: number;
  readonly maxConcurrentLaunches?: number;
  readonly browserIdleMs: number;
}

export interface ConcurrencyConfigOptions {
  readonly providerId: "muse-ai" | "google-flow";
  readonly dataDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly overrides?: Partial<ConcurrencyLimits>;
}

const GIB = 1024 * 1024 * 1024;
const DEFAULT_MAX_IMAGES = 4;
const DEFAULT_MAX_VIDEOS = 2;
const DEFAULT_MAX_CONCURRENT_LAUNCHES = 2;
const DEFAULT_BROWSER_IDLE_MS = 20_000;
const MIN_BROWSER_IDLE_MS = 5_000;

interface CachedPrefsEntry {
  mtimeMs: number;
  size: number;
  parallel: Record<string, Record<string, unknown>> | null;
}

const prefsCache = new Map<string, CachedPrefsEntry>();

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.max(1, Math.round(raw));
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return undefined;
}

function parseIdleMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw <= 0) return 0;
    return Math.max(MIN_BROWSER_IDLE_MS, Math.round(raw));
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed)) {
      if (parsed <= 0) return 0;
      return Math.max(MIN_BROWSER_IDLE_MS, parsed);
    }
  }
  return undefined;
}

/** Resolve the host RAM-safe cap for concurrently open managed Chromium browsers. */
export function resolveRamSafeBrowserCap(totalMemBytes: number = os.totalmem()): number {
  const totalGiB = totalMemBytes / GIB;
  if (totalGiB >= 48) return 4;
  if (totalGiB >= 24) return 3;
  return 2;
}

/** Locate Deti's live `media/prefs.json` from env override or canonical `<dataDir>/providers/<id>/data` layout. */
export function resolveMediaPrefsPath(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicit = env.DETI_MEDIA_PREFS_PATH?.trim();
  if (explicit) return path.resolve(explicit);
  const resolved = path.resolve(dataDir);
  if (/[\\/]providers[\\/][^\\/]+[\\/]data$/i.test(resolved)) {
    return path.resolve(resolved, "..", "..", "..", "media", "prefs.json");
  }
  return null;
}

function readProviderParallelFromPrefs(
  providerId: string,
  dataDir: string,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> | null {
  const prefsPath = resolveMediaPrefsPath(dataDir, env);
  if (!prefsPath) return null;
  try {
    const st = statSync(prefsPath);
    if (!st.isFile()) return null;
    const cached = prefsCache.get(prefsPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.parallel?.[providerId] ?? null;
    }
    const parsed = JSON.parse(readFileSync(prefsPath, "utf8")) as {
      parallel?: Record<string, Record<string, unknown>>;
    };
    const parallel =
      parsed?.parallel && typeof parsed.parallel === "object" && !Array.isArray(parsed.parallel)
        ? parsed.parallel
        : null;
    prefsCache.set(prefsPath, { mtimeMs: st.mtimeMs, size: st.size, parallel });
    return parallel?.[providerId] ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolve effective rolling concurrency and browser limits live from:
 * explicit overrides -> plugin/Deti env vars -> Deti `media/prefs.json` (Plugin Settings) -> safe defaults.
 */
export function resolveConcurrencyLimits(opts: ConcurrencyConfigOptions): ConcurrencyLimits {
  const env = opts.env ?? process.env;
  const prefix = opts.providerId === "muse-ai" ? "MUSE_MCP" : "FLOW_MCP";
  const prefs = readProviderParallelFromPrefs(opts.providerId, opts.dataDir, env);

  const maxConcurrentImages =
    parsePositiveInt(opts.overrides?.maxConcurrentImages) ??
    parsePositiveInt(env[`${prefix}_MAX_CONCURRENT_IMAGES`]) ??
    parsePositiveInt(env.DETI_MEDIA_MAX_CONCURRENT_IMAGES) ??
    parsePositiveInt(prefs?.maxTotalImage) ??
    parsePositiveInt(prefs?.image) ??
    DEFAULT_MAX_IMAGES;

  const maxConcurrentVideos =
    parsePositiveInt(opts.overrides?.maxConcurrentVideos) ??
    parsePositiveInt(env[`${prefix}_MAX_CONCURRENT_VIDEOS`]) ??
    parsePositiveInt(env.DETI_MEDIA_MAX_CONCURRENT_VIDEOS) ??
    parsePositiveInt(prefs?.maxTotalVideo) ??
    parsePositiveInt(prefs?.video) ??
    DEFAULT_MAX_VIDEOS;

  const configuredBrowsers =
    parsePositiveInt(opts.overrides?.maxBrowsers) ??
    parsePositiveInt(env[`${prefix}_MAX_BROWSERS`]) ??
    parsePositiveInt(env.DETI_MEDIA_MAX_ACTIVE_BROWSERS) ??
    parsePositiveInt(prefs?.maxBrowsers);

  const autoBrowserCap = Math.min(
    resolveRamSafeBrowserCap(),
    Math.max(maxConcurrentImages, maxConcurrentVideos),
  );
  const maxBrowsers = Math.max(1, configuredBrowsers ?? autoBrowserCap);

  const configuredLaunches =
    parsePositiveInt(opts.overrides?.maxConcurrentLaunches) ??
    parsePositiveInt(env[`${prefix}_MAX_CONCURRENT_LAUNCHES`]) ??
    parsePositiveInt(env.DETI_MEDIA_MAX_CONCURRENT_LAUNCHES);
  const maxConcurrentLaunches = Math.max(
    1,
    Math.min(maxBrowsers, configuredLaunches ?? DEFAULT_MAX_CONCURRENT_LAUNCHES),
  );

  const browserIdleMs =
    parseIdleMs(opts.overrides?.browserIdleMs) ??
    parseIdleMs(env[`${prefix}_BROWSER_IDLE_MS`]) ??
    DEFAULT_BROWSER_IDLE_MS;

  return {
    maxConcurrentImages,
    maxConcurrentVideos,
    maxBrowsers,
    maxConcurrentLaunches,
    browserIdleMs,
  };
}

export interface QueuedSlotTicket {
  readonly id: string;
  readonly kind: JobConcurrencyKind;
  readonly accountId: string;
  readonly startedImmediately: boolean;
  readonly ready: Promise<boolean>;
  readonly release: () => void;
}

interface PendingEntry {
  readonly id: string;
  readonly kind: JobConcurrencyKind;
  readonly accountId: string;
  readonly resolve: (granted: boolean) => void;
}

/**
 * Bounded rolling worker queue for generation jobs:
 * limits concurrent images/videos and distinct active browser accounts, starting the next
 * queued item immediately as each running slot finishes.
 */
export class RollingJobQueue {
  private readonly runningByKind = new Map<JobConcurrencyKind, number>();
  private readonly runningByAccount = new Map<string, number>();
  private readonly pending: PendingEntry[] = [];
  private readonly pendingIds = new Set<string>();
  private disposed = false;

  constructor(private readonly getLimits: () => ConcurrencyLimits) {}

  private canStart(kind: JobConcurrencyKind, accountId: string, limits: ConcurrencyLimits): boolean {
    if (kind === "chat") return true;
    const kindLimit = kind === "video" ? limits.maxConcurrentVideos : limits.maxConcurrentImages;
    if ((this.runningByKind.get(kind) ?? 0) >= kindLimit) {
      return false;
    }
    const accountActive = (this.runningByAccount.get(accountId) ?? 0) > 0;
    if (!accountActive && this.runningByAccount.size >= limits.maxBrowsers) {
      return false;
    }
    return true;
  }

  private markRunning(kind: JobConcurrencyKind, accountId: string): void {
    this.runningByKind.set(kind, (this.runningByKind.get(kind) ?? 0) + 1);
    if (kind !== "chat") {
      this.runningByAccount.set(accountId, (this.runningByAccount.get(accountId) ?? 0) + 1);
    }
  }

  private unmarkRunning(kind: JobConcurrencyKind, accountId: string): void {
    const nextKind = (this.runningByKind.get(kind) ?? 1) - 1;
    if (nextKind <= 0) this.runningByKind.delete(kind);
    else this.runningByKind.set(kind, nextKind);

    if (kind !== "chat") {
      const nextAcc = (this.runningByAccount.get(accountId) ?? 1) - 1;
      if (nextAcc <= 0) this.runningByAccount.delete(accountId);
      else this.runningByAccount.set(accountId, nextAcc);
    }
  }

  private makeRelease(kind: JobConcurrencyKind, accountId: string, state: { granted: boolean; released: boolean }): () => void {
    return () => {
      if (state.released) return;
      state.released = true;
      if (!state.granted) return;
      this.unmarkRunning(kind, accountId);
      this.pump();
    };
  }

  acquire(id: string, kind: JobConcurrencyKind, accountId: string): QueuedSlotTicket {
    const limits = this.getLimits();
    const state = { granted: false, released: false };
    const release = this.makeRelease(kind, accountId, state);

    if (this.disposed) {
      return { id, kind, accountId, startedImmediately: false, ready: Promise.resolve(false), release };
    }

    const hasQueuedSameAccount = this.pending.some(
      (item) => item.kind === kind && item.accountId === accountId,
    );
    if (!hasQueuedSameAccount && this.canStart(kind, accountId, limits)) {
      state.granted = true;
      this.markRunning(kind, accountId);
      return { id, kind, accountId, startedImmediately: true, ready: Promise.resolve(true), release };
    }

    let resolveFn!: (granted: boolean) => void;
    const ready = new Promise<boolean>((resolve) => {
      resolveFn = resolve;
    });
    this.pendingIds.add(id);
    this.pending.push({
      id,
      kind,
      accountId,
      resolve: (granted) => {
        this.pendingIds.delete(id);
        if (granted) state.granted = true;
        resolveFn(granted);
      },
    });
    return { id, kind, accountId, startedImmediately: false, ready, release };
  }

  pump(): void {
    if (this.disposed || this.pending.length === 0) return;
    const limits = this.getLimits();
    let progressed = true;
    while (progressed && this.pending.length > 0) {
      progressed = false;
      for (let i = 0; i < this.pending.length; i += 1) {
        const entry = this.pending[i]!;
        if (!this.canStart(entry.kind, entry.accountId, limits)) continue;
        this.pending.splice(i, 1);
        this.markRunning(entry.kind, entry.accountId);
        entry.resolve(true);
        progressed = true;
        break;
      }
    }
  }

  isQueued(id: string): boolean {
    return this.pendingIds.has(id);
  }

  queuedCountForAccount(accountId: string): number {
    let count = 0;
    for (const entry of this.pending) {
      if (entry.accountId === accountId) count += 1;
    }
    return count;
  }

  accountLoadMap(): Map<string, number> {
    const loads = new Map<string, number>(this.runningByAccount);
    for (const entry of this.pending) {
      if (entry.kind === "chat") continue;
      loads.set(entry.accountId, (loads.get(entry.accountId) ?? 0) + 1);
    }
    return loads;
  }

  snapshot(): {
    runningImages: number;
    runningVideos: number;
    activeAccounts: number;
    queued: number;
    limits: ConcurrencyLimits;
  } {
    return {
      runningImages: this.runningByKind.get("image") ?? 0,
      runningVideos: this.runningByKind.get("video") ?? 0,
      activeAccounts: this.runningByAccount.size,
      queued: this.pending.length,
      limits: this.getLimits(),
    };
  }

  dispose(): void {
    this.disposed = true;
    const entries = this.pending.splice(0, this.pending.length);
    this.pendingIds.clear();
    for (const entry of entries) {
      entry.resolve(false);
    }
  }
}
