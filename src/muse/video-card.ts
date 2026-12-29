import type { Locator, Page } from "playwright-core";
import { extractFailureExcerpt, MuseError, type MuseErrorCode } from "../domain/errors.js";
import { isVideoRegionRefusal } from "../domain/video-access.js";
import { MUSE_SELECTORS } from "./selectors.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function foldMuseText(text: string): string {
  return text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[\u0111\u0110]/g, "d");
}

const VALID_MEDIA_URL_RE = /^(?:https?:|blob:)/i;
const LIMIT_OR_QUOTA_RE =
  /rate.?limit|too many requests|quota(?: exceeded| reached)?|usage.?limit|token.?limit|context.?limit|context.?length|max tokens|message.?limit|24[\s-]*hour.?limit|daily (?:video )?limit|hourly limit|weekly\s+video(?:\s+generation)?\s+limit|video(?:\s+generation)?\s+limit|video.?limit|limit\s+(?:has\s+been\s+)?(?:reached|exceeded)|(?:reached|hit)\s+(?:your|the)\s+(?:(?:weekly|daily|monthly|temporary)\s+)?(?:video\s+)?(?:generation\s+)?limit|out of credits|no credits|credit limit|try again in|come back in|no take exists|\b(?:gioi han|het luot|het token|het credit|qua tai)\b/i;
const BLOCKED_POLICY_RE =
  /violates?\s+(?:our\s+)?(?:content\s+|safety\s+)?polic|content\s+policy|safety\s+(?:filter|policy|guidelines)|moderation|inappropriate|not\s+allowed|can(?:not|['’]?t)\s+fulfill|cannot\s+assist|prohibited\s+content|\b(?:vi\s+pham\s+chinh\s+sach|noi\s+dung\s+khong\s+phu\s+hop)\b/i;
const CLIP_REFUSAL_RE =
  /\bdon['’]?t\s+have\s+a\s+scene(?:\s+to\s+generate\s+from\s+that)?|\b(?:can(?:not|['’]?t|\s+not)|unable\s+to|not\s+able\s+to|won['’]?t\s+be\s+able\s+to)\s+(?:generate|create|make|produce|render|deliver|complete|fulfill|process|provide)\s+(?:a\s+|this\s+|that\s+|the\s+|your\s+)?(?:video|clip|mp4|scene|request|footage)\b|\b(?:khong\s+(?:the|lam\s+duoc|tao\s+duoc)|chua\s+(?:lam|tao)\s+duoc|tu\s+choi)\s+(?:tao\s+|lam\s+|xuat\s+)?(?:video|clip|canh|yeu\s+cau)\b/i;
const DELIVERED_VIDEO_DURATION_RE = /\bvideo\s+duration\s*:\s*\d+:\d+/i;
const CLIP_NO_OUTPUT_RE =
  /\b(?:didn['’]?t|did\s+not|failed\s+to)\s+(?:generate|produce|create|render)(?:\s+(?:a|any|the|this))?(?:\s+(?:video|clip|mp4))?\b|\bno\s+(?:playable\s+)?(?:video|clip|mp4)\s+(?:was\s+|were\s+)?(?:produced|generated|created|exists?|yet|available)\b|\bdo\s+not\s+claim\s+(?:clip|video)\s+exists?\b|\b(?:chua\s+(?:ra\s+duoc|co\s+file|tao\s+ra\s+duoc)|khong\s+tao\s+ra\s+duoc)\s+(?:video|clip|mp4)\b/i;
const VIDEO_NOT_FOUND_RE = /video not found|\bkhong tim thay video\b/i;
const ACTIVE_PROGRESS_RE = /\b(?:generating|rendering|creating|working on|processing|in progress|queued|please wait|dang tao)\b/i;
const PAGE_ALERT_MATCH_RE =
  /rate.?limit|quota|limit|token|credit|too many requests|try again|come back|unavailable|error|failed|blocked|policy|exceeded|reached|\b(?:gioi han|het luot|het token|het credit|qua tai)\b/i;
const BENIGN_PAGE_ALERT_RE =
  /scheduled\s+tasks?|couldn['’]?t\s+refresh\s+scheduled\s+tasks?|failed\s+to\s+(?:load|refresh|fetch)\s+scheduled\s+tasks?|khong\s+the\s+lam\s+moi\s+tac\s+vu\s+da\s+len\s+lich/i;

/** Returns true for background UI notices (e.g. sidebar scheduled-tasks refresh failures) that must not abort media jobs. */
export function isBenignPageAlert(rawText: string): boolean {
  const folded = foldMuseText(rawText.trim());
  return Boolean(folded) && BENIGN_PAGE_ALERT_RE.test(folded);
}

export interface PendingClipClassification {
  terminalError?: MuseError;
  isNotFound?: boolean;
  isActivelyGenerating?: boolean;
}

/** Classifies a pending Muse video reply text for fail-fast limit/policy/refusal/not-found errors. */
export function classifyPendingClipReply(
  replyText: string,
  options: { hasVideoCard: boolean; elapsedMs: number; notFoundLimitMs?: number },
): PendingClipClassification {
  const trimmed = replyText.trim();
  const folded = foldMuseText(trimmed);
  const hasDeliveredVideo = options.hasVideoCard || DELIVERED_VIDEO_DURATION_RE.test(trimmed);

  if (hasDeliveredVideo) {
    if (VIDEO_NOT_FOUND_RE.test(folded)) {
      const limitMs = options.notFoundLimitMs ?? 120_000;
      if (options.elapsedMs >= limitMs) {
        return {
          isNotFound: true,
          terminalError: new MuseError(
            "generation_failed",
            `Muse AI reported 'Video not found' for the generated video: ${trimmed.slice(0, 240)}`,
            { retryable: true },
          ),
        };
      }
      return { isNotFound: true };
    }
    return { isActivelyGenerating: false };
  }

  if (isVideoRegionRefusal(trimmed)) {
    return {
      terminalError: new MuseError("access_unavailable", `Muse AI region restriction: ${trimmed.slice(0, 240)}`, {
        retryable: true,
      }),
    };
  }
  if (LIMIT_OR_QUOTA_RE.test(folded)) {
    return {
      terminalError: new MuseError(
        "quota_exceeded",
        `Muse AI reported a usage/token limit: ${extractFailureExcerpt(trimmed, LIMIT_OR_QUOTA_RE, 300)}`,
        {
          retryable: false,
        },
      ),
    };
  }
  if (BLOCKED_POLICY_RE.test(folded)) {
    return {
      terminalError: new MuseError("blocked_prompt", `Muse AI blocked the prompt: ${trimmed.slice(0, 300)}`, {
        retryable: false,
      }),
    };
  }
  if (CLIP_REFUSAL_RE.test(folded)) {
    return {
      terminalError: new MuseError("generation_failed", `Muse AI refused video generation: ${trimmed.slice(0, 300)}`, {
        retryable: false,
      }),
    };
  }
  if (CLIP_NO_OUTPUT_RE.test(folded)) {
    return {
      terminalError: new MuseError("generation_failed", `Muse AI failed to produce a video: ${trimmed.slice(0, 300)}`, {
        retryable: true,
      }),
    };
  }
  if (VIDEO_NOT_FOUND_RE.test(folded)) {
    const limitMs = options.notFoundLimitMs ?? 120_000;
    if (options.elapsedMs >= limitMs) {
      return {
        isNotFound: true,
        terminalError: new MuseError(
          "generation_failed",
          `Muse AI reported 'Video not found' for the generated video: ${trimmed.slice(0, 240)}`,
          { retryable: true },
        ),
      };
    }
    return { isNotFound: true };
  }
  return { isActivelyGenerating: ACTIVE_PROGRESS_RE.test(folded) };
}

/** Extracts visible video URLs within a Locator scope while strictly excluding avatar-layer & aria-hidden elements. */
async function extractNonAvatarVideosFromScope(scope: Locator): Promise<string[]> {
  const videos = scope.locator("video[src], video source[src]");
  const evaluated = await videos
    .evaluateAll((nodes) => {
      const out = new Set<string>();
      for (const node of nodes) {
        const videoEl = node.tagName === "VIDEO" ? node : node.closest("video");
        if (node.getAttribute("data-hatch-media-owner") === "avatar-layer" || videoEl?.getAttribute("data-hatch-media-owner") === "avatar-layer") {
          continue;
        }
        if (node.getAttribute("aria-hidden") === "true" || videoEl?.getAttribute("aria-hidden") === "true") {
          continue;
        }
        const src = (node as HTMLVideoElement).currentSrc || (node as HTMLVideoElement | HTMLSourceElement).src || node.getAttribute("src") || "";
        if (/^(?:https?:|blob:)/i.test(src)) out.add(src);
      }
      return [...out];
    })
    .catch(() => null);
  if (Array.isArray(evaluated)) return evaluated;

  const count = await videos.count().catch(() => 0);
  const out = new Set<string>();
  for (let i = 0; i < count; i += 1) {
    const item = videos.nth(i);
    const owner = await item.getAttribute("data-hatch-media-owner").catch(() => null);
    const hidden = await item.getAttribute("aria-hidden").catch(() => null);
    if (owner === "avatar-layer" || hidden === "true") continue;
    const src = (await item.getAttribute("src").catch(() => null)) || "";
    if (VALID_MEDIA_URL_RE.test(src)) out.add(src);
  }
  return [...out];
}

async function isVideoLoadingInScope(scope: Locator): Promise<boolean> {
  const loadingCount = await scope
    .locator('[data-testid="chat-video-loading"], [data-hatch-video-ready="false"]')
    .count()
    .catch(() => 0);
  return loadingCount > 0;
}

async function pollVideos(scope: Locator, timeoutMs: number, maxLoadingTimeoutMs = timeoutMs): Promise<string[]> {
  const startedAt = Date.now();
  const baseDeadline = startedAt + Math.max(0, timeoutMs);
  const hardDeadline = startedAt + Math.max(timeoutMs, maxLoadingTimeoutMs);
  while (true) {
    const urls = await extractNonAvatarVideosFromScope(scope);
    if (urls.length > 0) return urls;
    const now = Date.now();
    if (now >= hardDeadline) return [];
    if (now >= baseDeadline) {
      const stillLoading = await isVideoLoadingInScope(scope);
      if (!stillLoading) return [];
    }
    await sleep(200);
  }
}

/** Closes any open Muse AI media lightbox modal after video download completes. */
export async function closeMediaLightboxIfOpen(page: Page): Promise<void> {
  if (typeof (page as { locator?: unknown }).locator !== "function") return;
  const lightbox = page.locator(MUSE_SELECTORS.mediaLightbox).first();
  const visible = (await lightbox.count().catch(() => 0)) > 0 && (await lightbox.isVisible().catch(() => false));
  if (!visible) return;
  const closeBtn = lightbox.locator('button[aria-label*="Close" i], button:has-text("Close")').first();
  if ((await closeBtn.count().catch(() => 0)) > 0 && (await closeBtn.isVisible().catch(() => false))) {
    await closeBtn.click({ timeout: 2_000 }).catch(() => undefined);
  } else {
    await page.keyboard?.press?.("Escape").catch(() => undefined);
  }
  await lightbox.waitFor({ state: "hidden", timeout: 1_500 }).catch(() => undefined);
}

/**
 * Triggers Muse AI lazy-mounted video cards via hover first and lightbox fallback second,
 * strictly excluding avatar-layer background videos.
 */
export async function revealLazyVideoUrlsInChat(
  page: Page,
  beforeAssistantCount = 0,
  options: { hoverTimeoutMs?: number; lightboxTimeoutMs?: number; maxLoadingTimeoutMs?: number; keepLightboxOpen?: boolean } = {},
): Promise<string[]> {
  const hoverMs = options.hoverTimeoutMs ?? 12_000;
  const lightboxMs = options.lightboxTimeoutMs ?? 30_000;
  const maxLoadingMs = options.maxLoadingTimeoutMs ?? Math.max(lightboxMs, 45_000);
  const assistants = page.locator(MUSE_SELECTORS.assistantMessage);
  const total = await assistants.count().catch(() => 0);
  const revealed = new Set<string>();

  for (let idx = Math.max(0, beforeAssistantCount); idx < total; idx += 1) {
    const msg = assistants.nth(idx);
    const immediate = await extractNonAvatarVideosFromScope(msg);
    for (const url of immediate) revealed.add(url);
    if (immediate.length > 0) continue;

    const wrapper = msg.locator(`${MUSE_SELECTORS.videoWrapper}, ${MUSE_SELECTORS.videoCard}`).first();
    if ((await wrapper.count().catch(() => 0)) === 0) continue;

    await wrapper.scrollIntoViewIfNeeded().catch(() => undefined);
    await wrapper.hover({ timeout: Math.min(hoverMs, 5_000) }).catch(() => undefined);
    const fromHover = await pollVideos(msg, hoverMs, hoverMs);
    if (fromHover.length > 0) {
      for (const url of fromHover) revealed.add(url);
      continue;
    }

    await wrapper.click({ timeout: 3_000 }).catch(() => undefined);
    const lightbox = page.locator(MUSE_SELECTORS.mediaLightbox).first();
    const lightboxVisible = (await lightbox.count().catch(() => 0)) > 0 || (await lightbox.isVisible().catch(() => false));
    if (lightboxVisible) {
      const fromLightbox = await pollVideos(lightbox, lightboxMs, maxLoadingMs);
      for (const url of fromLightbox) revealed.add(url);

      // Keep the lightbox mounted while the caller downloads blob: URLs so React does not revokeObjectURL prematurely.
      if (!options.keepLightboxOpen || fromLightbox.length === 0) {
        await closeMediaLightboxIfOpen(page);
      } else {
        break;
      }
    }
  }
  return [...revealed];
}

/** Scans visible page alerts, toasts, and limit banners for Muse AI failure messages. */
export async function findVisiblePageAlertError(page: Page): Promise<string | null> {
  const alerts = page.locator(MUSE_SELECTORS.pageErrorAlerts);
  const texts = await alerts
    .evaluateAll((nodes) =>
      nodes
        .filter((node) => {
          const el = node as HTMLElement;
          const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
          return !style || (style.display !== "none" && style.visibility !== "hidden");
        })
        .map((node) => ((node as HTMLElement).innerText || node.textContent || "").trim())
        .filter(Boolean),
    )
    .catch(() => null);

  if (Array.isArray(texts)) {
    for (const raw of texts) {
      if (isBenignPageAlert(raw)) continue;
      if (PAGE_ALERT_MATCH_RE.test(foldMuseText(raw))) return raw.slice(0, 400);
    }
    return null;
  }

  const count = await alerts.count().catch(() => 0);
  for (let i = 0; i < count; i += 1) {
    const item = alerts.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const raw = (await item.innerText().catch(() => "")).trim();
    if (raw && !isBenignPageAlert(raw) && PAGE_ALERT_MATCH_RE.test(foldMuseText(raw))) return raw.slice(0, 400);
  }
  return null;
}

/** Evaluates pending clip reply text against fail-fast errors and static no-card stall limits. */
export function evaluatePendingClipFailure(
  replySummary: string,
  hasVideoCard: boolean,
  clipPendingSince: string | undefined,
  nowMs: number,
  clipWait: { notFoundMs: number; staticNoCardMs?: number },
): { clipPendingSince: string; failure?: { code: MuseErrorCode; message: string } } {
  const since = clipPendingSince ?? new Date(nowMs).toISOString();
  const elapsedMs = Math.max(0, nowMs - Date.parse(since));
  const classified = classifyPendingClipReply(replySummary, {
    hasVideoCard,
    elapsedMs,
    notFoundLimitMs: clipWait.notFoundMs,
  });
  if (classified.terminalError) {
    return { clipPendingSince: since, failure: { code: classified.terminalError.code, message: classified.terminalError.message } };
  }
  const staticNoCardMs = clipWait.staticNoCardMs ?? 45_000;
  if (!hasVideoCard && replySummary && !classified.isActivelyGenerating && !classified.isNotFound && elapsedMs >= staticNoCardMs) {
    return {
      clipPendingSince: since,
      failure: { code: "generation_failed", message: `Muse AI finished without generating a video: "${replySummary.slice(0, 220)}"` },
    };
  }
  return { clipPendingSince: since };
}
