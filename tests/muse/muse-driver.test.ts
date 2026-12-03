import assert from "node:assert/strict";
import test from "node:test";
import { formatMusePrompt } from "../../src/muse/muse-service.js";
import { MUSE_SELECTORS } from "../../src/muse/selectors.js";

test("MUSE_SELECTORS includes required Hatch/Muse web selectors", () => {
  assert.equal(MUSE_SELECTORS.composerRoot, "[data-hatch-composer-root]");
  assert.equal(MUSE_SELECTORS.stopButton, '[data-testid="hatch-composer-stop-button"]');
  assert.equal(MUSE_SELECTORS.threadRow, '[data-testid="hatch-thread-row"]');
  assert.equal(MUSE_SELECTORS.assistantMessage, '[data-message-item][data-message-role="assistant"]');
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
    "Generate 2 images (16:9 aspect ratio): A golden lotus pond at dawn",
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
    "Generate a video (9:16 aspect ratio): Drone flying over Ha Long Bay",
  );
});
