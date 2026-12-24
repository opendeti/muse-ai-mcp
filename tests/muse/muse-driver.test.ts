import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { MuseError } from "../../src/domain/errors.js";
import { isVideoRegionRefusal } from "../../src/domain/video-access.js";
import type { BrowserManager } from "../../src/infra/browser-manager.js";
import { MuseStore } from "../../src/infra/store.js";
import {
  isRecoverablePreSubmitComposerError,
  runSubmitWithComposerRecovery,
} from "../../src/muse/composer-wait.js";
import { formatMusePrompt, MuseService } from "../../src/muse/muse-service.js";
import { MUSE_SELECTORS } from "../../src/muse/selectors.js";
import { classifyPendingClipReply, findVisiblePageAlertError, isBenignPageAlert } from "../../src/muse/video-card.js";

test("MUSE_SELECTORS includes required Hatch/Muse web selectors", () => {
  assert.equal(MUSE_SELECTORS.composerRoot, "[data-hatch-composer-root]");
  assert.equal(MUSE_SELECTORS.stopButton, '[data-testid="hatch-composer-stop-button"]');
  assert.equal(MUSE_SELECTORS.threadRow, '[data-testid="hatch-thread-row"]');
  assert.equal(MUSE_SELECTORS.assistantMessage, '[data-message-item][data-message-role="assistant"]');
  assert.ok(MUSE_SELECTORS.menuSurface.includes('[role="menu"]'));
});

test("formatMusePrompt keeps chat prompts verbatim and formats image/video hints cleanly", () => {
  assert.equal(
    formatMusePrompt({
      accountId: "default",
      kind: "chat",
      prompt: "Summarize this repo",
      referenceFiles: [],
      outputDirectory: "C:\\tmp",
      download: true,
    }),
    "Summarize this repo",
  );

  assert.equal(
    formatMusePrompt({
      accountId: "default",
      kind: "image",
      prompt: "A golden lotus pond at dawn",
      aspectRatio: "16:9",
      count: 2,
      referenceFiles: [],
      outputDirectory: "C:\\tmp",
      download: true,
    }),
    "Generate 2 images using Muse Image 2 (16:9 aspect ratio): A golden lotus pond at dawn",
  );

  assert.equal(
    formatMusePrompt({
      accountId: "default",
      kind: "video",
      prompt: "Drone flying over Ha Long Bay",
      aspectRatio: "9:16",
      referenceFiles: [],
      outputDirectory: "C:\\tmp",
      download: true,
    }),
    "Generate a video using Muse Video 2 (9:16 aspect ratio): Drone flying over Ha Long Bay",
  );

  assert.equal(
    formatMusePrompt({
      accountId: "default",
      kind: "video",
      prompt: "Drone flying over Ha Long Bay",
      aspectRatio: "21:9",
      durationSeconds: 18,
      referenceFiles: [],
      outputDirectory: "C:\\tmp",
      download: true,
    }),
    "Generate a 18-second video using Muse Video 2 (21:9 aspect ratio): Drone flying over Ha Long Bay",
  );

  assert.equal(
    formatMusePrompt({
      accountId: "default",
      kind: "video",
      prompt: "Use Muse Video 2 to animate the lotus",
      aspectRatio: "auto",
      durationSeconds: 12,
      referenceFiles: [],
      outputDirectory: "C:\\tmp",
      download: true,
    }),
    "Generate a 12-second video: Use Muse Video 2 to animate the lotus",
  );
});

test("findVisiblePageAlertError ignores benign scheduled-tasks toasts while catching real errors", async () => {
  assert.equal(isBenignPageAlert("Couldn't refresh scheduled tasks.\nTry again"), true);
  assert.equal(isBenignPageAlert("Failed to load scheduled tasks"), true);
  assert.equal(isBenignPageAlert("Daily video limit reached. Try again later."), false);

  const makeFakePage = (alerts: string[]) =>
    ({
      locator: () => ({
        evaluateAll: async () => alerts,
      }),
    }) as unknown as Page;

  assert.equal(
    await findVisiblePageAlertError(makeFakePage(["Couldn't refresh scheduled tasks.\nTry again"])),
    null,
  );
  assert.equal(
    await findVisiblePageAlertError(
      makeFakePage(["Couldn't refresh scheduled tasks.\nTry again", "Rate limit exceeded. Try again in 2 hours."]),
    ),
    "Rate limit exceeded. Try again in 2 hours.",
  );
});

test("isRecoverablePreSubmitComposerError recovers from locator.click warmup timeout while guarding non-retryable errors", () => {
  const clickTimeout = new Error(
    'locator.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator(\'[data-lexical-editor="true"], [data-hatch-composer-root] [contenteditable="true"]\').first()',
  );
  assert.equal(isRecoverablePreSubmitComposerError(clickTimeout), true);
  assert.equal(
    isRecoverablePreSubmitComposerError(
      new MuseError("browser_error", "Muse AI composer click failed while page was hydrating or warming up", {
        retryable: true,
      }),
    ),
    true,
  );
  assert.equal(
    isRecoverablePreSubmitComposerError(new MuseError("needs_login", "Muse AI session is not signed in")),
    false,
  );
  assert.equal(
    isRecoverablePreSubmitComposerError(new MuseError("quota_exceeded", "Quota reached")),
    false,
  );
  assert.equal(
    isRecoverablePreSubmitComposerError(
      new MuseError("browser_error", "The chat opened for a new job already holds messages; the prompt was not sent."),
    ),
    false,
  );
});

test("runSubmitWithComposerRecovery refreshes session and retries once after a composer click timeout", async () => {
  let opens = 0;
  let closes = 0;
  let submits = 0;
  const fakePage = {} as Page;

  const result = await runSubmitWithComposerRecovery({
    canCloseSession: true,
    freshUrl: "https://muse.ai/thread/new",
    openPage: async () => {
      opens += 1;
      return fakePage;
    },
    closeSession: async () => {
      closes += 1;
    },
    submit: async () => {
      submits += 1;
      if (submits === 1) {
        throw new Error('locator.click: Timeout 10000ms exceeded waiting for [data-lexical-editor="true"]');
      }
      return "submitted-ok";
    },
  });

  assert.equal(result, "submitted-ok");
  assert.equal(opens, 2);
  assert.equal(closes, 1);
  assert.equal(submits, 2);
});

test("isVideoRegionRefusal and classifyPendingClipReply fail fast on new Muse region & no-output replies", () => {
  const realUnavailable =
    'Generating your 10-second hands-only review video from the exact reference frame.\n\nThat one didn\'t generate — video generation returned unavailable for this account\'s country/region on this attempt, so no MP4 was produced.';
  const realCode403 =
    "Generating your 10-second pearlescent kiss-lock bag video now.\n\nThis clip didn't generate, so no video exists yet.\nStatus: tool returned video_not_available (403) for account country/region. No MP4 produced.";
  const realRegionBlock =
    "Generating your 10-second vertical handbag video.\n\nThe first attempt hit a region-availability block, so no video came through yet.\nThe retry was blocked by the same region-availability restriction, so I still don't have a playable video for you.";
  const realVietnameseRegion =
    "Đang tạo video 9:16.\n\nLần tạo này chưa ra được video — hệ thống trả lỗi tính năng tạo video chưa khả dụng theo quốc gia/khu vực cho lần thử này, nên chưa có file MP4 để gửi.";
  const nonRegionNoOutput =
    "Generating your 10-second video now.\n\nThat one didn't generate and no MP4 was produced on this attempt.";
  const stillGenerating =
    "Đang tạo video 9:16 cho túi ngọc trai và hộp quà đỏ đây — giữ nguyên khung hình mở đầu.\n\nXong mình gửi video cho bạn ngay.";

  assert.equal(isVideoRegionRefusal(realUnavailable), true);
  assert.equal(isVideoRegionRefusal(realCode403), true);
  assert.equal(isVideoRegionRefusal(realRegionBlock), true);
  assert.equal(isVideoRegionRefusal(realVietnameseRegion), true);
  assert.equal(isVideoRegionRefusal("Video generation is available in your region."), false);
  assert.equal(isVideoRegionRefusal(stillGenerating), false);

  assert.equal(
    classifyPendingClipReply(realUnavailable, { hasVideoCard: false, elapsedMs: 1_000 }).terminalError?.code,
    "access_unavailable",
  );
  assert.equal(
    classifyPendingClipReply(realCode403, { hasVideoCard: false, elapsedMs: 1_000 }).terminalError?.code,
    "access_unavailable",
  );
  assert.equal(
    classifyPendingClipReply(realRegionBlock, { hasVideoCard: false, elapsedMs: 1_000 }).terminalError?.code,
    "access_unavailable",
  );
  assert.equal(
    classifyPendingClipReply(nonRegionNoOutput, { hasVideoCard: false, elapsedMs: 1_000 }).terminalError?.code,
    "generation_failed",
  );
  const active = classifyPendingClipReply(stillGenerating, { hasVideoCard: false, elapsedMs: 1_000 });
  assert.equal(active.terminalError, undefined);
  assert.equal(active.isActivelyGenerating, true);

  // A delivered video reply with a polite audio disclaimer ("I can't listen to the audio") MUST NOT be rejected as a refusal
  const deliveredWithAudioNote =
    "Got it — Auntie Sau, Teo, and the fish-seller neighbor.\n\nHere's your 10-second vertical clip.\n\nVideo duration: 0:10\n0:10\n\nI can't listen to the audio, so please check her two Vietnamese lines, lip-sync, and that there's no music.";
  const deliveredCheckNoCard = classifyPendingClipReply(deliveredWithAudioNote, { hasVideoCard: false, elapsedMs: 1_000 });
  assert.equal(deliveredCheckNoCard.terminalError, undefined);
  const deliveredCheckWithCard = classifyPendingClipReply("I can't listen to the audio on this clip.", {
    hasVideoCard: true,
    elapsedMs: 1_000,
  });
  assert.equal(deliveredCheckWithCard.terminalError, undefined);
  // Real refusal without a video card still fails fast
  const realRefusal = classifyPendingClipReply("Sorry, I can't generate this video due to safety rules.", {
    hasVideoCard: false,
    elapsedMs: 1_000,
  });
  assert.equal(realRefusal.terminalError?.code, "generation_failed");
});

test("MuseService fails fast when a video job stays stuck on /thread/new with empty reply", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "muse-empty-new-thread-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const store = new MuseStore(dataDir);
  await store.initialize();
  await store.ensureAccount("stuckacc", "stuckacc@example.com");
  await store.markAccountStatus("stuckacc", "connected");

  const fakePage = { url: () => "https://muse.ai/thread/new" } as unknown as Page;
  const fakeBrowsers = {
    resolveProxyForAccount: () => undefined,
    resolveVideoProxyForAccount: () => undefined,
    proxyKeyOf: () => undefined,
    heldProxyOf: () => undefined,
    holdProxy: () => () => undefined,
    pageFor: async () => fakePage,
    closeProfileSessions: async () => undefined,
    runExclusive: async (_id: string, fn: () => Promise<unknown>) => fn(),
  } as unknown as BrowserManager;

  let listChatsCalls = 0;
  const service = new MuseService({
    store,
    browsers: fakeBrowsers,
    museUrl: "https://muse.ai",
    dataDirSource: "MUSE_MCP_DATA_DIR",
    initialWaitSeconds: 3,
    clipWait: { recheckMs: 50, notFoundMs: 500, staticNoCardMs: 500, pollTimeoutMs: 10_000, emptyNewThreadMs: 80 },
    driver: {
      requireMuseSession: async () => ({ ok: true, status: 200, composerReady: true, url: "https://muse.ai/thread/new" }),
      submitPrompt: async () => ({ beforeAssistantCount: 0, threadUrl: "https://muse.ai/thread/new" }),
      pollAssistantReply: async () => ({
        finished: false,
        reply: "",
        mediaUrls: [],
        needsApproval: false,
        threadUrl: "https://muse.ai/thread/new",
      }),
      listChats: async () => {
        listChatsCalls += 1;
        return { chats: [], threadUrl: "https://muse.ai/thread/new" };
      },
    },
  });
  t.after(() => service.dispose());

  const startedAt = Date.now();
  const job = await service.submitJob({
    accountId: "stuckacc",
    kind: "video",
    prompt: "A golden lotus pond at dawn with ripples on water",
    referenceFiles: [],
    outputDirectory: dataDir,
    download: false,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(job.status, "failed");
  assert.equal(job.errorCode, "timeout");
  assert.match(job.error ?? "", /\/thread\/new/i);
  assert.equal(listChatsCalls, 1);
  assert.ok(elapsedMs < 4_000, `expected fast failure under 4s, took ${elapsedMs}ms`);
});

test("MuseService recovers a late thread UUID via listChats instead of failing prematurely on /thread/new", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "muse-recover-new-thread-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const store = new MuseStore(dataDir);
  await store.initialize();
  await store.ensureAccount("recacc", "recacc@example.com");
  await store.markAccountStatus("recacc", "connected");

  const recoveredUrl = "https://muse.ai/thread/11111111-2222-3333-4444-555555555555";
  let currentUrl = "https://muse.ai/thread/new";
  const fakePage = { url: () => currentUrl } as unknown as Page;
  const fakeBrowsers = {
    resolveProxyForAccount: () => undefined,
    resolveVideoProxyForAccount: () => undefined,
    proxyKeyOf: () => undefined,
    heldProxyOf: () => undefined,
    holdProxy: () => () => undefined,
    pageFor: async () => fakePage,
    closeProfileSessions: async () => undefined,
    runExclusive: async (_id: string, fn: () => Promise<unknown>) => fn(),
  } as unknown as BrowserManager;

  const promptText =
    "Vertical 9:16 photorealistic handbag showcase with subtle studio shimmer and locked framing throughout";
  const service = new MuseService({
    store,
    browsers: fakeBrowsers,
    museUrl: "https://muse.ai",
    dataDirSource: "MUSE_MCP_DATA_DIR",
    initialWaitSeconds: 3,
    clipWait: { recheckMs: 50, notFoundMs: 500, staticNoCardMs: 500, pollTimeoutMs: 10_000, emptyNewThreadMs: 80 },
    driver: {
      requireMuseSession: async () => ({ ok: true, status: 200, composerReady: true, url: currentUrl }),
      submitPrompt: async () => ({ beforeAssistantCount: 0, threadUrl: "https://muse.ai/thread/new" }),
      listChats: async () => ({
        chats: [{ index: 0, title: "Handbag showcase", active: false, threadId: "11111111-2222-3333-4444-555555555555", threadUrl: recoveredUrl }],
        threadUrl: currentUrl,
      }),
      openChat: async (_page, _museUrl, target) => {
        if (typeof target === "string") currentUrl = target;
        return currentUrl;
      },
      readMessages: async () => ({
        messages: [{ role: "user", text: `Generate a video using Muse Video 2: ${promptText}`, mediaUrls: [] }],
        count: 1,
        threadUrl: currentUrl,
      }),
      pollAssistantReply: async () => {
        if (currentUrl === recoveredUrl) {
          return {
            finished: true,
            reply: "Video ready",
            mediaUrls: ["https://muse.ai/files/clip.mp4"],
            needsApproval: false,
            threadUrl: recoveredUrl,
          };
        }
        return {
          finished: false,
          reply: "",
          mediaUrls: [],
          needsApproval: false,
          threadUrl: "https://muse.ai/thread/new",
        };
      },
    },
  });
  t.after(() => service.dispose());

  const job = await service.submitJob({
    accountId: "recacc",
    kind: "video",
    prompt: promptText,
    referenceFiles: [],
    outputDirectory: dataDir,
    download: false,
  });

  assert.equal(job.status, "completed");
  assert.equal(job.threadUrl, recoveredUrl);
  assert.deepEqual(job.mediaUrls, ["https://muse.ai/files/clip.mp4"]);
});
