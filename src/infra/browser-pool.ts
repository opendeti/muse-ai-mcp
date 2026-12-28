import type { ConcurrencyLimits } from "./concurrency-queue.js";

export interface BrowserPoolHooks {
  readonly getLimits: () => ConcurrencyLimits;
  readonly listManagedAccountIds: () => string[];
  readonly isManagedEvictable: (accountId: string) => boolean;
  readonly closeManagedAccount: (accountId: string) => Promise<void>;
}

/**
 * Enforces a cap on simultaneously open managed headless Chromium browsers with LRU idle
 * eviction and automatic idle-close timers so memory is reclaimed cleanly after jobs finish.
 * External CDP/GPMLogin browsers and visible interactive login windows are never evicted or killed.
 */
export class BrowserPoolController {
  private readonly inUse = new Map<string, number>();
  private readonly lastUsedAt = new Map<string, number>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly launching = new Set<string>();
  private readonly evicting = new Set<string>();
  private readonly slotWaiters: Array<() => void> = [];
  private disposed = false;

  constructor(private readonly hooks: BrowserPoolHooks) {}

  beginUse(accountId: string): () => void {
    this.clearIdleTimer(accountId);
    this.inUse.set(accountId, (this.inUse.get(accountId) ?? 0) + 1);
    this.lastUsedAt.set(accountId, Date.now());
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = (this.inUse.get(accountId) ?? 1) - 1;
      if (next <= 0) this.inUse.delete(accountId);
      else this.inUse.set(accountId, next);
      this.lastUsedAt.set(accountId, Date.now());
      if (next <= 0) {
        this.scheduleIdleClose(accountId);
        this.notifyWaiters();
      }
    };
  }

  touch(accountId: string): void {
    this.lastUsedAt.set(accountId, Date.now());
    if ((this.inUse.get(accountId) ?? 0) === 0) {
      this.scheduleIdleClose(accountId);
    }
  }

  onClosed(accountId: string): void {
    this.clearIdleTimer(accountId);
    this.lastUsedAt.delete(accountId);
    this.notifyWaiters();
  }

  private isBusy(accountId: string): boolean {
    return (this.inUse.get(accountId) ?? 0) > 0 || !this.hooks.isManagedEvictable(accountId);
  }

  private clearIdleTimer(accountId: string): void {
    const existing = this.idleTimers.get(accountId);
    if (existing) {
      clearTimeout(existing);
      this.idleTimers.delete(accountId);
    }
  }

  private scheduleIdleClose(accountId: string): void {
    this.clearIdleTimer(accountId);
    if (this.disposed) return;
    if ((this.inUse.get(accountId) ?? 0) > 0) return;
    if (!this.hooks.isManagedEvictable(accountId)) return;
    const idleMs = this.hooks.getLimits().browserIdleMs;
    if (idleMs <= 0) return;

    const timer = setTimeout(() => {
      this.idleTimers.delete(accountId);
      if (this.disposed) return;
      if ((this.inUse.get(accountId) ?? 0) > 0) return;
      if (!this.hooks.isManagedEvictable(accountId)) return;
      void this.hooks.closeManagedAccount(accountId).catch(() => undefined);
    }, idleMs);
    timer.unref?.();
    this.idleTimers.set(accountId, timer);
  }

  private notifyWaiters(): void {
    if (this.slotWaiters.length === 0) return;
    const list = this.slotWaiters.splice(0, this.slotWaiters.length);
    for (const wake of list) wake();
  }

  private waitForSlotChange(timeoutMs = 1_500): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.slotWaiters.push(done);
    });
  }

  /**
   * Reserve a launch slot for a managed headless browser on `accountId` so at most `maxBrowsers`
   * managed browsers are open or launching concurrently. Evicts the least-recently-used idle
   * managed browser first, or waits until a busy slot frees up.
   */
  async acquireLaunchSlot(accountId: string): Promise<() => void> {
    while (!this.disposed) {
      const limits = this.hooks.getLimits();
      const cap = Math.max(1, limits.maxBrowsers);
      const launchCap = Math.max(1, Math.min(cap, limits.maxConcurrentLaunches ?? 2));
      const activeOthers = new Set<string>(this.hooks.listManagedAccountIds());
      for (const id of this.launching) activeOthers.add(id);
      activeOthers.delete(accountId);

      // Stagger cold browser launches so a large batch never spawns 8-10 Chromium trees in the same tick.
      const otherLaunching = this.launching.size - (this.launching.has(accountId) ? 1 : 0);
      if (otherLaunching >= launchCap) {
        await this.waitForSlotChange();
        continue;
      }

      if (activeOthers.size < cap) {
        this.launching.add(accountId);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          this.launching.delete(accountId);
          this.notifyWaiters();
        };
      }

      const managedOthers = this.hooks
        .listManagedAccountIds()
        .filter((id) => id !== accountId && !this.launching.has(id) && !this.evicting.has(id));
      const idleCandidates = managedOthers
        .filter((id) => !this.isBusy(id))
        .sort((a, b) => (this.lastUsedAt.get(a) ?? 0) - (this.lastUsedAt.get(b) ?? 0));

      if (idleCandidates.length > 0) {
        const victim = idleCandidates[0]!;
        this.evicting.add(victim);
        this.clearIdleTimer(victim);
        try {
          await this.hooks.closeManagedAccount(victim).catch(() => undefined);
        } finally {
          this.evicting.delete(victim);
          this.notifyWaiters();
        }
        continue;
      }

      // If every open browser is non-evictable (e.g. visible login windows), avoid spinning forever.
      const anyActiveBusy =
        this.launching.size > 0 ||
        this.evicting.size > 0 ||
        managedOthers.some((id) => (this.inUse.get(id) ?? 0) > 0);
      if (!anyActiveBusy) return () => undefined;

      await this.waitForSlotChange();
    }
    return () => undefined;
  }

  /** Backward-compatible helper that ensures a launch slot is available before launching. */
  async ensureSlotForLaunch(accountId: string): Promise<void> {
    const release = await this.acquireLaunchSlot(accountId);
    release();
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    this.launching.clear();
    this.evicting.clear();
    this.notifyWaiters();
  }
}
