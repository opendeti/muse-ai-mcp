import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright-core";
import { MuseError } from "../domain/errors.js";
import { safeFileStem } from "../domain/paths.js";
import type { MediaProbe, MuseJob } from "../domain/types.js";
import { probeMedia } from "../infra/media-probe.js";
import type { DownloadResult, downloadMediaUrls } from "./chat-driver.js";
import { MUSE_SELECTORS } from "./selectors.js";

const IMAGE_CARD_SELECTOR = '[data-testid="hatch-chat-attachment-presentation-image"]';
const MESSAGE_SELECTOR = "[data-message-item][data-message-role]";
const MIN_ORIGINAL_LONG_EDGE = 1024;
const CARD_DISCOVERY_TIMEOUT_MS = 15_000;
const DEFAULT_PER_CARD_TIMEOUT_MS = 20_000;

export type ImageOriginalRequest = Pick<
  MuseJob,
  "id" | "threadUrl" | "prompt" | "fileName" | "count" | "aspectRatio"
>;

export interface DownloadOriginalsOptions {
  perCardTimeoutMs?: number;
  cardDiscoveryTimeoutMs?: number;
}

export function matchesExpectedOrientation(
  aspectRatio: string | undefined,
  width: number,
  height: number,
): boolean {
  if (!aspectRatio || aspectRatio === "auto") return true;
  const match = aspectRatio.trim().match(/^(\d+)\s*:\s*(\d+)$/);
  if (!match) return true;
  const rw = Number(match[1]);
  const rh = Number(match[2]);
  if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return true;
  if (rw > rh) return width > height;
  if (rh > rw) return height > width;
  return Math.abs(width - height) / Math.max(width, height) <= 0.15;
}

export function isOriginal(
  job: ImageOriginalRequest,
  probe: Pick<MediaProbe, "width" | "height" | "mime">,
): boolean {
  if (!probe.mime.startsWith("image/")) return false;
  const { width, height } = probe;
  if (!width || !height || width <= 0 || height <= 0) return false;
  if (Math.max(width, height) < MIN_ORIGINAL_LONG_EDGE) return false;
  return matchesExpectedOrientation(job.aspectRatio, width, height);
}

export function isAllowedMuseImageUrl(url: string, pageOrigin: string): boolean {
  const normalizedOrigin = pageOrigin.replace(/\/+$/, "");
  return (
    url.startsWith(`blob:${normalizedOrigin}/`) ||
    url.startsWith(`${normalizedOrigin}/files/`)
  );
}

export async function verifiedCache(job: MuseJob): Promise<boolean> {
  if (
    job.status !== "completed" ||
    job.downloadedFiles.length === 0 ||
    job.downloadedFiles.length !== (job.mediaProbe?.length ?? 0) ||
    job.downloadedFiles.length < (job.count ?? 1)
  ) {
    return false;
  }
  for (const [i, filePath] of job.downloadedFiles.entries()) {
    const probe = await probeMedia(filePath).catch(() => null);
    if (!probe || !isOriginal(job, probe) || probe.sha256 !== job.mediaProbe?.[i]?.sha256) {
      return false;
    }
  }
  return true;
}

function failure(reason: string): never {
  throw new MuseError(
    "download_failed",
    `Muse original unavailable: ${reason}. Retry muse_download_job on this job; no new prompt required.`,
  );
}

function canonicalUrlPath(rawUrl: string): string {
  return rawUrl.split(/[?#]/, 1)[0]!.replace(/\/+$/, "");
}

/** Bind only the assistant image cards between the job's own prompt and the next user turn. */
async function locateCards(page: Page, job: ImageOriginalRequest) {
  if (
    !job.threadUrl ||
    !/^\/thread\/[a-f0-9-]{8,}\/?$/i.test(new URL(job.threadUrl).pathname) ||
    canonicalUrlPath(page.url()) !== canonicalUrlPath(job.threadUrl)
  ) {
    failure("thread mismatch");
  }
  const messages = page.locator(MESSAGE_SELECTOR);
  const group = await messages.evaluateAll(
    (els, { prompt, selector }) => {
      const norm = (s: string) => s.normalize("NFC").replace(/\s+/g, "").toLowerCase();
      const q = norm(prompt);
      let turns = 0;
      let active = false;
      const indices: number[] = [];
      els.forEach((el, i) => {
        const role = el.getAttribute("data-message-role");
        if (role === "user") {
          active = Boolean(q) && norm(el.textContent || "").includes(q);
          if (active) turns += 1;
        }
        if (active && role === "assistant" && el.querySelector(selector)) {
          indices.push(i);
        }
      });
      return { turns, indices };
    },
    { prompt: job.prompt, selector: IMAGE_CARD_SELECTOR },
  );
  if (group.turns > 1) failure("ambiguous user turn");
  const cards = [];
  for (const idx of group.indices) {
    cards.push(...(await messages.nth(idx).locator(IMAGE_CARD_SELECTOR).all()));
  }
  return cards;
}

/**
 * Open each generated image card's lightbox, match the full-resolution image against the
 * thumbnail's 32x18 pixel fingerprint (never grabbing a preloaded neighbour), verify dimensions,
 * and save atomically into `dir`.
 */
export async function downloadOriginals(
  page: Page,
  job: ImageOriginalRequest,
  dir: string,
  download: typeof downloadMediaUrls,
  options: DownloadOriginalsOptions = {},
): Promise<DownloadResult> {
  const expectedCount = Math.max(1, job.count ?? 1);
  const discoveryTimeoutMs = options.cardDiscoveryTimeoutMs ?? CARD_DISCOVERY_TIMEOUT_MS;
  const perCardTimeoutMs = options.perCardTimeoutMs ?? DEFAULT_PER_CARD_TIMEOUT_MS;

  const discoveryDeadline = Date.now() + discoveryTimeoutMs;
  let cards = await locateCards(page, job);
  while (cards.length < expectedCount && Date.now() < discoveryDeadline - 500) {
    await page.waitForTimeout(350);
    cards = await locateCards(page, job);
  }
  if (cards.length < expectedCount) failure("no complete image turn");

  await mkdir(dir, { recursive: true });
  const stage = await mkdtemp(path.join(dir, ".muse-original-"));
  const result: DownloadResult = { savedPaths: [], probes: [], failures: [] };
  const pageOrigin = new URL(page.url()).origin;
  const aspectSpec = parseAspectRatio(job.aspectRatio);

  try {
    for (const [i, item] of cards.entries()) {
      const cardDeadline = Date.now() + perCardTimeoutMs;
      const budget = (maxMs: number) => Math.max(1, Math.min(maxMs, cardDeadline - Date.now()));
      if (Date.now() >= cardDeadline) failure("viewer timeout");

      await item.evaluate(
        (el) => el.scrollIntoView({ block: "center" }),
        undefined,
        { timeout: budget(3_000) },
      );
      const button = item.locator("button[data-hatch-thread-media]").first();
      const img = button.locator("img").first();
      await img.waitFor({ state: "attached", timeout: budget(7_000) });

      const thumb = await img.evaluate(async (e: HTMLImageElement) => {
        await e.decode();
        const c = document.createElement("canvas");
        c.width = 32;
        c.height = 18;
        const ctx = c.getContext("2d")!;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(e, 0, 0, 32, 18);
        return {
          pixels: Array.from(ctx.getImageData(0, 0, 32, 18).data),
          url: e.currentSrc,
          width: e.naturalWidth,
          height: e.naturalHeight,
        };
      });

      let opened = false;
      try {
        let url = thumb.url;
        if (!isOriginal(job, { width: thumb.width, height: thumb.height, mime: "image/webp" })) {
          await button.click({ timeout: budget(3_500) });
          opened = true;
          const handle = await page.waitForFunction(
            ({ pixels, thumbW, thumbH, minLongEdge, aspect }) => {
              let bestUrl = "";
              let bestArea = 0;
              const origin = location.origin.replace(/\/+$/, "");
              for (const el of document.images) {
                if (
                  el.closest("[data-message-role]") ||
                  !el.complete ||
                  el.getBoundingClientRect().width < 120
                ) {
                  continue;
                }
                const src = el.currentSrc || "";
                const allowed =
                  src.startsWith(`blob:${origin}/`) || src.startsWith(`${origin}/files/`);
                if (!allowed) continue;

                const w = el.naturalWidth;
                const h = el.naturalHeight;
                if (Math.max(w, h) < minLongEdge) continue;
                if (w <= thumbW && h <= thumbH) continue;
                if (aspect) {
                  if (aspect.rw > aspect.rh && !(w > h)) continue;
                  if (aspect.rh > aspect.rw && !(h > w)) continue;
                  if (aspect.rw === aspect.rh && Math.abs(w - h) / Math.max(w, h) > 0.15) continue;
                }

                const c = document.createElement("canvas");
                c.width = 32;
                c.height = 18;
                const ctx = c.getContext("2d");
                if (!ctx) continue;
                ctx.imageSmoothingQuality = "high";
                ctx.drawImage(el, 0, 0, 32, 18);
                const data = ctx.getImageData(0, 0, 32, 18).data;
                let delta = 0;
                for (let k = 0; k < data.length; k += 1) {
                  delta += Math.abs(data[k]! - pixels[k]!);
                }
                if (delta / data.length < 10) {
                  const area = w * h;
                  if (area > bestArea) {
                    bestArea = area;
                    bestUrl = src;
                  }
                }
              }
              return bestUrl;
            },
            {
              pixels: thumb.pixels,
              thumbW: thumb.width,
              thumbH: thumb.height,
              minLongEdge: MIN_ORIGINAL_LONG_EDGE,
              aspect: aspectSpec,
            },
            { timeout: budget(12_000), polling: 125 },
          );
          url = await handle.jsonValue();
          await handle.dispose();
        }

        if (!isAllowedMuseImageUrl(url, pageOrigin)) {
          failure("unexpected image origin");
        }

        const dl = await download(page, [url], stage, {
          jobId: job.id,
          stem: `original-${i + 1}`,
          direct: false,
          fallbackMediaType: "image",
        });
        const probe = dl.probes[0];
        const file = dl.savedPaths[0];
        if (
          !file ||
          !probe ||
          !isOriginal(job, probe) ||
          result.probes.some((existing) => existing.sha256 === probe.sha256)
        ) {
          failure("missing, duplicate or wrong size");
        }
        result.savedPaths.push(file);
        result.probes.push(probe);
      } finally {
        if (opened) {
          await page.keyboard.press("Escape").catch(() => undefined);
          await page
            .locator(MUSE_SELECTORS.mediaLightbox)
            .first()
            .waitFor({ state: "hidden", timeout: 1_500 })
            .catch(() => undefined);
          await page.waitForTimeout(200);
        }
      }
    }

    if ((await locateCards(page, job)).length !== cards.length) {
      failure("image list changed");
    }

    for (const [i, filePath] of result.savedPaths.entries()) {
      const dst = path.join(
        dir,
        `${job.id.slice(0, 8)}-${safeFileStem(job.fileName ?? "muse")}-original-${i + 1}-${result.probes[i]!.sha256.slice(0, 12)}${path.extname(filePath)}`,
      );
      await rename(filePath, dst);
      result.savedPaths[i] = dst;
    }

    return result;
  } catch (err) {
    if (err instanceof MuseError) throw err;
    return failure("viewer not ready or file unavailable");
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}

function parseAspectRatio(aspectRatio: string | undefined): { rw: number; rh: number } | null {
  if (!aspectRatio || aspectRatio === "auto") return null;
  const match = aspectRatio.trim().match(/^(\d+)\s*:\s*(\d+)$/);
  if (!match) return null;
  const rw = Number(match[1]);
  const rh = Number(match[2]);
  if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return null;
  return { rw, rh };
}
