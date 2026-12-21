import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright-core";
import { MuseError } from "../../src/domain/errors.js";
import {
  isRecoverablePreSubmitComposerError,
  runSubmitWithComposerRecovery,
} from "../../src/muse/composer-wait.js";
import { formatMusePrompt } from "../../src/muse/muse-service.js";
import { MUSE_SELECTORS } from "../../src/muse/selectors.js";
import { findVisiblePageAlertError, isBenignPageAlert } from "../../src/muse/video-card.js";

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
