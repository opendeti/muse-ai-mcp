import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { BrowserPoolController } from "../../src/infra/browser-pool.js";
import {
  resolveConcurrencyLimits,
  resolveMediaPrefsPath,
  RollingJobQueue,
} from "../../src/infra/concurrency-queue.js";
import type { BrowserManager } from "../../src/infra/browser-manager.js";
import { MuseStore } from "../../src/infra/store.js";
import { toJobStructuredOutput } from "../../src/mcp/schemas.js";
import { MuseService } from "../../src/muse/muse-service.js";

async function makeTempDir(prefix: string): Promise<string> {
  const base = path.resolve(process.cwd(), ".tmp", "run-tmp");
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, prefix));
}

test("resolveConcurrencyLimits reads live Deti media/prefs.json and hot-reloads changes", async () => {
  const root = await makeTempDir("muse-prefs-");
  try {
    const providerDataDir = path.join(root, "providers", "muse-ai", "data");
    const mediaDir = path.join(root, "media");
    await mkdir(providerDataDir, { recursive: true });
    await mkdir(mediaDir, { recursive: true });

    const prefsPath = resolveMediaPrefsPath(providerDataDir, {});
    assert.equal(prefsPath, path.join(mediaDir, "prefs.json"));

    // Backwards-compatible Deti 2.0.62 prefs.json shape (only image/video set)
    await writeFile(
      prefsPath!,
      JSON.stringify({ parallel: { "muse-ai": { image: 3, video: 1 } } }),
      "utf8",
    );
    const legacy = resolveConcurrencyLimits({
      providerId: "muse-ai",
      dataDir: providerDataDir,
      env: {},
    });
    assert.equal(legacy.maxConcurrentImages, 3);
    assert.equal(legacy.maxConcurrentVideos, 1);

    // Updated Plugin Settings with explicit rolling caps (maxTotalImage, maxTotalVideo, maxBrowsers)
    await new Promise((r) => setTimeout(r, 25));
    await writeFile(
      prefsPath!,
      JSON.stringify({
        parallel: {
          "muse-ai": { image: 8, video: 4, maxTotalImage: 5, maxTotalVideo: 2, maxBrowsers: 2 },
        },
      }),
      "utf8",
    );
    const updated = resolveConcurrencyLimits({
      providerId: "muse-ai",
      dataDir: providerDataDir,
      env: {},
    });
    assert.equal(updated.maxConcurrentImages, 5);
    assert.equal(updated.maxConcurrentVideos, 2);
    assert.equal(updated.maxBrowsers, 2);

    // Env vars override prefs.json
    const envOverridden = resolveConcurrencyLimits({
      providerId: "muse-ai",
      dataDir: providerDataDir,
      env: {
        MUSE_MCP_MAX_CONCURRENT_IMAGES: "2",
        MUSE_MCP_MAX_BROWSERS: "1",
      },
    });
    assert.equal(envOverridden.maxConcurrentImages, 2);
    assert.equal(envOverridden.maxBrowsers, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("RollingJobQueue runs jobs continuously slot-by-slot within image and browser caps", async () => {
  const queue = new RollingJobQueue(() => ({
    maxConcurrentImages: 3,
    maxConcurrentVideos: 1,
    maxBrowsers: 2,
    browserIdleMs: 45_000,
  }));

  let inFlight = 0;
  let peakInFlight = 0;
  const activeAccounts = new Map<string, number>();
  let peakAccounts = 0;
  const completed: string[] = [];

  const tickets = Array.from({ length: 12 }, (_, idx) => {
    const accountId = `acc-${(idx % 6) + 1}`;
    return queue.acquire(`job-${idx}`, "image", accountId);
  });

  // Jobs beyond caps are queued immediately instead of starting all 12 at once
  assert.ok(tickets.filter((t) => !t.startedImmediately).length >= 9);

  await Promise.all(
    tickets.map(async (ticket) => {
      const ok = await ticket.ready;
      assert.equal(ok, true);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      activeAccounts.set(ticket.accountId, (activeAccounts.get(ticket.accountId) ?? 0) + 1);
      peakAccounts = Math.max(peakAccounts, activeAccounts.size);
      try {
        await new Promise((r) => setTimeout(r, 15));
        completed.push(ticket.id);
      } finally {
        inFlight -= 1;
        const left = (activeAccounts.get(ticket.accountId) ?? 1) - 1;
        if (left <= 0) activeAccounts.delete(ticket.accountId);
        else activeAccounts.set(ticket.accountId, left);
        ticket.release();
      }
    }),
  );

  assert.equal(completed.length, 12);
  assert.ok(peakInFlight <= 3, `expected peakInFlight <= 3, got ${peakInFlight}`);
  assert.ok(peakAccounts <= 2, `expected peakAccounts <= 2, got ${peakAccounts}`);
  assert.equal(queue.snapshot().queued, 0);
  assert.equal(queue.snapshot().runningImages, 0);
});

test("BrowserPoolController enforces maxBrowsers via LRU eviction, idle auto-close, and preserves non-evictable windows", async () => {
  const openHandles = new Map<string, { evictable: boolean }>();
  const closed: string[] = [];

  const pool = new BrowserPoolController({
    getLimits: () => ({
      maxConcurrentImages: 4,
      maxConcurrentVideos: 2,
      maxBrowsers: 2,
      browserIdleMs: 60,
    }),
    listManagedAccountIds: () => [...openHandles.keys()],
    isManagedEvictable: (id) => Boolean(openHandles.get(id)?.evictable),
    closeManagedAccount: async (id) => {
      openHandles.delete(id);
      closed.push(id);
      pool.onClosed(id);
    },
  });

  // Open acc-1 (managed headless) and acc-2 (managed headless)
  const rel1 = await pool.acquireLaunchSlot("acc-1");
  openHandles.set("acc-1", { evictable: true });
  pool.touch("acc-1");
  rel1();

  await new Promise((r) => setTimeout(r, 10));
  const rel2 = await pool.acquireLaunchSlot("acc-2");
  openHandles.set("acc-2", { evictable: true });
  pool.touch("acc-2");
  rel2();

  // Hold acc-2 busy; launching acc-3 must evict idle LRU acc-1 (not busy acc-2)
  const endUse2 = pool.beginUse("acc-2");
  const rel3 = await pool.acquireLaunchSlot("acc-3");
  openHandles.set("acc-3", { evictable: true });
  pool.touch("acc-3");
  rel3();

  assert.equal(openHandles.has("acc-1"), false, "LRU idle acc-1 should be evicted");
  assert.equal(openHandles.has("acc-2"), true, "busy acc-2 must stay open");
  assert.equal(openHandles.has("acc-3"), true);
  endUse2();

  // Add a non-evictable window (visible login window) and wait for idle timer
  openHandles.set("visible-login", { evictable: false });
  pool.touch("visible-login");
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(openHandles.has("acc-2"), false, "idle headless acc-2 should auto-close");
  assert.equal(openHandles.has("acc-3"), false, "idle headless acc-3 should auto-close");
  assert.equal(openHandles.has("visible-login"), true, "visible window must never auto-close");
  assert.ok(closed.includes("acc-1"));
  assert.ok(closed.includes("acc-2"));
  assert.ok(closed.includes("acc-3"));
  pool.dispose();
});

test("MuseService.submitJob queues excess jobs immediately and refreshJob does not open browsers for queued jobs", async () => {
  const root = await makeTempDir("muse-svc-queue-");
  try {
    const store = new MuseStore(root);
    await store.initialize();
    for (const id of ["acc1", "acc2", "acc3", "acc4"]) {
      await store.ensureAccount(id, id);
      await store.markAccountStatus(id, "connected");
    }

    let inFlight = 0;
    let peakInFlight = 0;
    const activeAccounts = new Set<string>();
    let peakAccounts = 0;
    let pageForCalls = 0;

    const fakePage = { url: () => "https://muse.ai/thread/11111111-1111-1111-1111-111111111111" } as never;
    const fakeBrowsers = {
      resolveProxyForAccount: () => undefined,
      resolveVideoProxyForAccount: () => undefined,
      heldProxyOf: () => undefined,
      beginAccountUse: () => () => undefined,
      runExclusive: async <T>(_id: string, fn: () => Promise<T>) => fn(),
      pageFor: async () => {
        pageForCalls += 1;
        return fakePage;
      },
      closeProfileSessions: async () => undefined,
    } as unknown as BrowserManager;

    const service = new MuseService({
      store,
      browsers: fakeBrowsers,
      museUrl: "https://muse.ai",
      dataDirSource: "MUSE_MCP_DATA_DIR",
      initialWaitSeconds: 1,
      concurrencyOverrides: {
        maxConcurrentImages: 2,
        maxConcurrentVideos: 1,
        maxBrowsers: 2,
        browserIdleMs: 45_000,
      },
      driver: {
        requireMuseSession: async () => ({
          ok: true,
          status: 200,
          composerReady: true,
          url: "https://muse.ai",
        }),
        submitPrompt: async () => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          return {
            threadUrl: `https://muse.ai/thread/${Math.random().toString(16).slice(2, 10)}-1111-1111-1111-111111111111`,
            beforeAssistantCount: 0,
          };
        },
        pollAssistantReply: async () => {
          await new Promise((r) => setTimeout(r, 30));
          inFlight -= 1;
          return {
            finished: true,
            reply: "done",
            mediaUrls: ["https://cdn.example/img.png"],
            needsApproval: false,
            threadUrl: "https://muse.ai/thread/11111111-1111-1111-1111-111111111111",
          };
        },
        downloadOriginals: async (page, job, dir, download) => download(page, [], dir, { jobId: job.id }),
        downloadMediaUrls: async (_page, _urls, outDir, opts) => {
          const outFile = path.join(outDir, `${opts.jobId}.png`);
          await writeFile(outFile, Buffer.from("png"));
          return { savedPaths: [outFile], probes: [], failures: [] };
        },
        readMessages: async () => ({ messages: [], count: 0, threadUrl: "https://muse.ai" }),
        openChat: async () => "https://muse.ai",
        listChats: async () => ({ chats: [], threadUrl: "https://muse.ai" }),
      },
    });

    // Patch runExclusive to track simultaneous active accounts
    const origRun = fakeBrowsers.runExclusive;
    fakeBrowsers.runExclusive = async <T>(id: string, fn: () => Promise<T>) => {
      activeAccounts.add(id);
      peakAccounts = Math.max(peakAccounts, activeAccounts.size);
      try {
        return await origRun(id, fn);
      } finally {
        activeAccounts.delete(id);
      }
    };

    const submitted = await Promise.all(
      ["acc1", "acc2", "acc3", "acc4", "acc1", "acc2"].map((accountId, i) =>
        service.submitJob(
          {
            accountId,
            kind: "image",
            prompt: `prompt-${i}`,
            referenceFiles: [],
            outputDirectory: store.outputsDir,
            download: true,
          },
          { maxCallMs: 5 },
        ),
      ),
    );

    // At least the excess jobs returned immediately with queued public status
    const queuedImmediate = submitted.filter((j) => toJobStructuredOutput(j).status === "queued");
    assert.ok(queuedImmediate.length >= 4, `expected >= 4 queued immediately, got ${queuedImmediate.length}`);

    // Polling a queued job via refreshJob must not fail or resend
    const queuedJob = submitted[3]!;
    const beforeCalls = pageForCalls;
    const polled = await service.refreshJob(queuedJob.id, 0);
    assert.equal(pageForCalls, beforeCalls);
    assert.notEqual(polled.status, "failed");

    // Wait for all 6 jobs to roll through and finish
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const states = await Promise.all(submitted.map((j) => service.refreshJob(j.id, 0)));
      if (states.every((j) => j.status === "completed")) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    const finalJobs = await Promise.all(submitted.map((j) => store.getJob(j.id)));
    assert.equal(
      finalJobs.filter((j) => j.status === "completed").length,
      6,
      `all 6 jobs must complete continuously: ${JSON.stringify(finalJobs.map((j) => ({ id: j.id, status: j.status, error: j.error })))}`,
    );
    assert.ok(peakInFlight <= 2, `expected peakInFlight <= 2, got ${peakInFlight}`);
    assert.ok(peakAccounts <= 2, `expected peakAccounts <= 2, got ${peakAccounts}`);
    service.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("BrowserPoolController staggers simultaneous cold browser launches via maxConcurrentLaunches", async () => {
  const openHandles = new Set<string>();
  let launchingNow = 0;
  let peakLaunching = 0;

  const pool = new BrowserPoolController({
    getLimits: () => ({
      maxConcurrentImages: 10,
      maxConcurrentVideos: 10,
      maxBrowsers: 10,
      maxConcurrentLaunches: 2,
      browserIdleMs: 20_000,
    }),
    listManagedAccountIds: () => [...openHandles],
    isManagedEvictable: () => true,
    closeManagedAccount: async (id) => {
      openHandles.delete(id);
      pool.onClosed(id);
    },
  });

  await Promise.all(
    Array.from({ length: 6 }, async (_, idx) => {
      const id = `cold-${idx + 1}`;
      const release = await pool.acquireLaunchSlot(id);
      launchingNow += 1;
      peakLaunching = Math.max(peakLaunching, launchingNow);
      try {
        await new Promise((r) => setTimeout(r, 25));
        openHandles.add(id);
        pool.touch(id);
      } finally {
        launchingNow -= 1;
        release();
      }
    }),
  );

  assert.equal(openHandles.size, 6);
  assert.ok(peakLaunching <= 2, `expected peakLaunching <= 2, got ${peakLaunching}`);
  pool.dispose();
});
