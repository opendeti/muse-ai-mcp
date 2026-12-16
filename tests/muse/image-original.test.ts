import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright-core";
import type { MuseJob } from "../../src/domain/types.js";
import { downloadMediaUrls } from "../../src/muse/chat-driver.js";
import {
  downloadOriginals,
  isAllowedMuseImageUrl,
  isOriginal,
  matchesExpectedOrientation,
  verifiedCache,
} from "../../src/muse/image-original.js";

const job = {
  id: "1",
  threadUrl: "https://muse.ai/thread/abdc1234",
  aspectRatio: "16:9",
  prompt: "native 2048×1152",
};

const fullRes16x9 = { mime: "image/webp", width: 2048, height: 1152 };

test("isOriginal accepts full-res landscape 16:9 sizes and rejects thumbnails, swapped orientation, bad MIME, and missing dims", () => {
  assert.equal(isOriginal(job, fullRes16x9), true);
  assert.equal(isOriginal(job, { mime: "image/webp", width: 1920, height: 1080 }), true);
  assert.equal(isOriginal(job, { mime: "image/png", width: 1408, height: 768 }), true);

  for (const bad of [
    { width: 498, height: 280 },
    { width: 800, height: 450 },
    { width: 1152, height: 2048 },
    { width: 0, height: 1152 },
    { width: 2048, height: 0 },
    { mime: "text/html" },
  ]) {
    assert.equal(isOriginal(job, { ...fullRes16x9, ...bad }), false);
  }
});

test("isOriginal handles 4:3, 9:16, 1:1, and auto aspect ratios cleanly", () => {
  assert.equal(
    isOriginal({ ...job, prompt: "new photo", aspectRatio: "4:3" }, { mime: "image/webp", width: 498, height: 374 }),
    false,
  );
  assert.equal(
    isOriginal({ ...job, prompt: "new photo", aspectRatio: "4:3" }, { mime: "image/webp", width: 1600, height: 1200 }),
    true,
  );
  assert.equal(
    isOriginal({ ...job, prompt: "vertical", aspectRatio: "9:16" }, { mime: "image/webp", width: 1152, height: 2048 }),
    true,
  );
  assert.equal(
    isOriginal({ ...job, prompt: "vertical", aspectRatio: "9:16" }, { mime: "image/webp", width: 2048, height: 1152 }),
    false,
  );
  assert.equal(
    isOriginal({ ...job, prompt: "square", aspectRatio: "1:1" }, { mime: "image/png", width: 1024, height: 1024 }),
    true,
  );
  assert.equal(
    isOriginal({ ...job, prompt: "square", aspectRatio: "1:1" }, { mime: "image/png", width: 1024, height: 1800 }),
    false,
  );
  assert.equal(matchesExpectedOrientation("auto", 1024, 1536), true);
  assert.equal(matchesExpectedOrientation(undefined, 1536, 1024), true);
});

test("isAllowedMuseImageUrl accepts only same-origin blob and /files/ URLs", () => {
  assert.equal(isAllowedMuseImageUrl("blob:https://muse.ai/abc-123", "https://muse.ai"), true);
  assert.equal(isAllowedMuseImageUrl("https://muse.ai/files/abc.webp", "https://muse.ai"), true);
  assert.equal(isAllowedMuseImageUrl("https://evil.example/files/abc.webp", "https://muse.ai"), false);
  assert.equal(isAllowedMuseImageUrl("blob:https://evil.example/abc", "https://muse.ai"), false);
});

test("verifiedCache never reuses a missing or failed cache", async () => {
  assert.equal(
    await verifiedCache({
      ...job,
      status: "completed",
      downloadedFiles: ["missing.webp"],
      mediaProbe: [fullRes16x9],
    } as MuseJob),
    false,
  );
});

test("downloadOriginals never takes images from another conversation", async () => {
  const page = { url: () => "https://muse.ai/thread/aaaa1234" } as Page;
  await assert.rejects(downloadOriginals(page, job, ".", downloadMediaUrls), /thread mismatch/);
});
