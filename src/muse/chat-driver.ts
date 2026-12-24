import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright-core";
import { PAGE_NAVIGATION_TIMEOUT_MS, STREAM_QUIET_MS } from "../config/constants.js";
import { classifyMuseFailure, MuseError } from "../domain/errors.js";
import { safeFileStem, UUID_PATTERN } from "../domain/paths.js";
import type { MediaProbe, MediaType, MuseChatSummary, MuseMessageItem } from "../domain/types.js";
import { mediaExtension, probeMedia } from "../infra/media-probe.js";
import type { MuseStore } from "../infra/store.js";
import { navigateToMuse } from "./access-detector.js";
import {
  dismissBlockingOverlays,
  hasTransientPageFailure,
  waitForComposerWithRecovery,
} from "./composer-wait.js";
import { MUSE_SELECTORS } from "./selectors.js";
import { classifyPendingClipReply, findVisiblePageAlertError, revealLazyVideoUrlsInChat } from "./video-card.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SubmitOutcome {
  beforeAssistantCount: number;
  threadUrl: string;
}

export interface PollOutcome {
  finished: boolean;
  reply: string;
  mediaUrls: string[];
  needsApproval: boolean;
  pendingVideoCard?: boolean;
  threadUrl?: string;
  error?: string;
}

export interface PollAssistantOptions {
  expectMedia?: "image" | "video";
  museUrl?: string;
  /** When polling through a slow video proxy, avoid blocking 30-45s on lazy video card download so caller can switch to direct download immediately. */
  fastLazyVideoCheck?: boolean;
  onDebug?: (info: Record<string, unknown>) => void;
}

export interface DownloadResult {
  savedPaths: string[];
  probes: MediaProbe[];
  failures: Array<{ url: string; error: string }>;
}

export interface ResetMusePageOutcome {
  reset: boolean;
  dryRun: boolean;
  agentName: string;
  url: string;
  controlsFound: string[];
}

export async function waitForComposer(
  page: Page,
  timeoutMs = 45_000,
  options: { museUrl?: string; recoveryUrl?: string } = {},
): Promise<void> {
  await waitForComposerWithRecovery(page, {
    timeoutMs,
    ...(options.museUrl ? { museUrl: options.museUrl } : {}),
    ...(options.recoveryUrl ? { recoveryUrl: options.recoveryUrl } : {}),
  });
}

export async function waitForHydratedChat(
  page: Page,
  timeoutMs = 20_000,
  museUrl?: string,
  recoveryUrl?: string,
): Promise<void> {
  await dismissBlockingOverlays(page);
  await waitForComposer(page, timeoutMs, {
    ...(museUrl ? { museUrl } : {}),
    ...(recoveryUrl ? { recoveryUrl } : {}),
  });
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);

  const deadline = Date.now() + Math.min(timeoutMs, 12_000);
  let lastCount = -1;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    const motion = await page
      .locator(MUSE_SELECTORS.chatColumn)
      .first()
      .getAttribute("data-initial-history-motion")
      .catch(() => null);
    const count = await page.locator(MUSE_SELECTORS.message).count().catch(() => 0);
    if (count !== lastCount) {
      lastCount = count;
      stableSince = Date.now();
    }
    const hydratedEditorVisible = await page
      .locator(MUSE_SELECTORS.hydratedEditor)
      .first()
      .isVisible()
      .catch(() => false);
    const anyEditorVisible =
      hydratedEditorVisible ||
      (await page.locator(MUSE_SELECTORS.editor).first().isVisible().catch(() => false));

    if (motion === "complete" && anyEditorVisible && Date.now() - stableSince >= 400) {
      break;
    }
    if ((hydratedEditorVisible || (count > 0 && anyEditorVisible)) && Date.now() - stableSince >= 800) {
      break;
    }
    if (/\/thread\/new(?:[/?#]|$)/i.test(page.url()) && count === 0 && anyEditorVisible) {
      const waitFloor = hydratedEditorVisible ? 1_500 : 4_000;
      if (Date.now() - stableSince >= waitFloor) {
        break;
      }
    }
    await sleep(200);
  }
  await dismissBlockingOverlays(page);
  const editorReadyAfterHydration = await page
    .locator(MUSE_SELECTORS.editor)
    .first()
    .isVisible()
    .catch(() => false);
  if (!editorReadyAfterHydration) {
    await waitForComposer(page, Math.min(timeoutMs, 15_000), {
      ...(museUrl ? { museUrl } : {}),
      ...(recoveryUrl ? { recoveryUrl } : {}),
    });
  }
}

async function ensureChatSwitcherOpen(page: Page): Promise<void> {
  if ((await page.locator(MUSE_SELECTORS.threadRow).count().catch(() => 0)) > 0) {
    return;
  }
  const trigger = page.locator(MUSE_SELECTORS.chatSwitcherTrigger).first();
  if ((await trigger.count().catch(() => 0)) > 0) {
    await trigger.click({ timeout: 5_000 }).catch(() => undefined);
    await sleep(700);
  }
}

async function readComposerText(page: Page): Promise<string> {
  try {
    const editor = page.locator(MUSE_SELECTORS.editor).first();
    const tag = await editor.evaluate((el) => el.tagName);
    if (tag === "TEXTAREA" || tag === "INPUT") {
      return await editor.inputValue();
    }
    return await editor.innerText();
  } catch {
    return "";
  }
}

export async function listChats(page: Page, museUrl: string, query?: string): Promise<{ chats: MuseChatSummary[]; threadUrl: string }> {
  await navigateToMuse(page, museUrl);
  await waitForHydratedChat(page, 20_000, museUrl);
  await ensureChatSwitcherOpen(page);

  const rawChats = await page.locator(MUSE_SELECTORS.threadRow).evaluateAll((els) =>
    els.map((el, index) => {
      const anchor = el.closest("a[href]") ?? el.querySelector("a[href]");
      const href = anchor?.getAttribute("href") ?? undefined;
      const title = (el.textContent || "")
        .replace(/\s+/g, " ")
        .replace(/\s*More thread actions\s*$/i, "")
        .trim();
      const active =
        el.getAttribute("aria-current") === "page" || el.getAttribute("aria-selected") === "true";
      return { index, title, active, href };
    }),
  );

  let chats: MuseChatSummary[] = rawChats
    .filter((item) => Boolean(item.title))
    .map((item) => {
      const threadUrl = item.href ? new URL(item.href, museUrl).toString() : undefined;
      const match = threadUrl?.match(/\/thread\/([0-9a-f-]+)/i);
      return {
        index: item.index,
        title: item.title,
        active: item.active,
        ...(match?.[1] ? { threadId: match[1] } : {}),
        ...(threadUrl ? { threadUrl } : {}),
      };
    });

  if (query?.trim()) {
    const q = query.trim().toLowerCase();
    chats = chats.filter((chat) => chat.title.toLowerCase().includes(q));
  }

  return { chats, threadUrl: page.url() };
}

/** True when the open chat holds no message of the person yet (a new chat: a prompt sent here starts its own thread). */
async function isFreshChat(page: Page): Promise<boolean> {
  return (await page.locator(MUSE_SELECTORS.userMessage).count().catch(() => 0)) === 0;
}

/**
 * Opens a new, empty chat. Muse's home may show the latest chat instead: the new-chat route is tried next, and a page that still
 * holds someone's messages is refused (a job's prompt never goes into another job's chat).
 */
export async function startNewChat(page: Page, museUrl: string): Promise<string> {
  const newThreadUrl = `${museUrl.replace(/\/+$/, "")}/thread/new`;
  try {
    const url = await openNewChat(page, museUrl);
    if (await isFreshChat(page)) return url;
  } catch (error) {
    if (error instanceof MuseError && error.code === "needs_login") throw error;
  }
  try {
    await page.goto(newThreadUrl, { waitUntil: "domcontentloaded", timeout: PAGE_NAVIGATION_TIMEOUT_MS });
    await waitForHydratedChat(page, 30_000, museUrl, newThreadUrl);
  } catch (error) {
    if (error instanceof MuseError) throw error;
    throw new MuseError("browser_error", `Muse AI navigation failed: ${error instanceof Error ? error.message : String(error)}`, { retryable: true, cause: error });
  }
  if (await isFreshChat(page)) return page.url();
  throw new MuseError("browser_error", "Muse AI did not open a new, empty chat; the prompt was not sent into an existing chat.");
}

async function openNewChat(page: Page, museUrl: string): Promise<string> {
  await navigateToMuse(page, museUrl);
  await waitForHydratedChat(page, 20_000, museUrl);
  await ensureChatSwitcherOpen(page);
  try {
    const btn = page.getByRole("button", {
      name: /new\s*(?:side\s*)?chat|đoạn chat(?:\s*phụ)?\s*mới|cuộc trò chuyện mới/i,
    });
    if ((await btn.count()) > 0) {
      await btn.first().click({ timeout: 5_000 });
      await sleep(1_000);
      await waitForHydratedChat(page, 20_000, museUrl);
      return page.url();
    }
  } catch {
    // Fall back to navigating to the home composer.
  }

  await page.goto(museUrl, { waitUntil: "domcontentloaded", timeout: PAGE_NAVIGATION_TIMEOUT_MS });
  await waitForHydratedChat(page, 20_000, museUrl);
  return page.url();
}

export async function openChat(page: Page, museUrl: string, target?: string | number): Promise<string> {
  if (target === undefined || target === null || target === "") {
    await navigateToMuse(page, museUrl);
    await waitForComposer(page, 45_000, { museUrl });
    return page.url();
  }

  if (typeof target === "number" || /^\d+$/.test(String(target).trim())) {
    const idx = typeof target === "number" ? target : Number.parseInt(String(target).trim(), 10);
    await navigateToMuse(page, museUrl);
    await waitForHydratedChat(page, 20_000, museUrl);
    await ensureChatSwitcherOpen(page);
    const row = page.locator(MUSE_SELECTORS.threadRow).nth(idx);
    if ((await row.count()) === 0) {
      throw new MuseError("chat_not_found", `Chat index ${idx} is out of range.`);
    }
    await row.click();
  } else {
    const trimmed = String(target).trim();
    if (/^https?:\/\//i.test(trimmed)) {
      await page.goto(trimmed, { waitUntil: "domcontentloaded", timeout: PAGE_NAVIGATION_TIMEOUT_MS });
    } else if (UUID_PATTERN.test(trimmed)) {
      await page.goto(`${museUrl}/thread/${trimmed}`, {
        waitUntil: "domcontentloaded",
        timeout: PAGE_NAVIGATION_TIMEOUT_MS,
      });
    } else {
      await navigateToMuse(page, museUrl);
      await waitForHydratedChat(page, 20_000, museUrl);
      await ensureChatSwitcherOpen(page);
      const row = page.locator(MUSE_SELECTORS.threadRow, { hasText: trimmed }).first();
      if ((await row.count()) === 0) {
        throw new MuseError("chat_not_found", `No Muse chat matched "${trimmed}".`);
      }
      await row.click();
    }
  }

  await sleep(1_000);
  await waitForHydratedChat(page, 20_000, museUrl);
  return await resolveCurrentThreadUrl(page, museUrl);
}

async function resolveCurrentThreadUrl(page: Page, museUrl: string): Promise<string> {
  const currentUrl = page.url();
  if (/\/thread\/[0-9a-f-]{8,}/i.test(currentUrl)) {
    return currentUrl;
  }
  const threadId = await page
    .evaluate(() => {
      const nodes = [...document.querySelectorAll("[data-hatch-link-entry-point]")];
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const raw = nodes[i]?.getAttribute("data-hatch-link-entry-point");
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as { thread_id?: unknown };
          if (typeof parsed.thread_id === "string" && parsed.thread_id.length >= 8) {
            return parsed.thread_id;
          }
        } catch {
          // Ignore malformed JSON attribute.
        }
      }
      return undefined;
    })
    .catch(() => undefined);
  if (threadId && UUID_PATTERN.test(threadId)) {
    return `${museUrl.replace(/\/+$/, "")}/thread/${threadId}`;
  }
  return currentUrl;
}

export async function readMessages(
  page: Page,
  max = 50,
  options: { revealLazyVideo?: boolean } = {},
): Promise<{ messages: MuseMessageItem[]; count: number; threadUrl: string }> {
  const revealedUrls = options.revealLazyVideo ? await revealLazyVideoUrlsInChat(page, 0).catch(() => []) : [];
  const raw = await page.locator(MUSE_SELECTORS.message).evaluateAll((els) =>
    els.map((el) => {
      const roleAttr = el.getAttribute("data-message-role");
      const role: "user" | "assistant" | "unknown" = roleAttr === "user" || roleAttr === "assistant" ? roleAttr : "unknown";
      const text = (el.textContent || "").replace(/^(?:You:|User message:|Assistant message:)\s*/i, "").trim();
      const urls = new Set<string>();
      const pushUrl = (u: string) => {
        if (!u || !/^(?:https?:|blob:)/i.test(u)) return;
        if (/^blob:/i.test(u) || /muse\.ai\/files\//i.test(u) || /\.(?:png|jpe?g|webp|gif|mp4|webm|mov)(?:\?|$)/i.test(u)) urls.add(u);
      };
      for (const node of el.querySelectorAll("video[src], video source[src]")) {
        const videoEl = node.tagName === "VIDEO" ? node : node.closest("video");
        if (node.getAttribute("data-hatch-media-owner") === "avatar-layer" || videoEl?.getAttribute("data-hatch-media-owner") === "avatar-layer") continue;
        if (node.getAttribute("aria-hidden") === "true" || videoEl?.getAttribute("aria-hidden") === "true") continue;
        const media = node as HTMLVideoElement | HTMLSourceElement;
        pushUrl(media.src || node.getAttribute("src") || "");
      }
      for (const node of el.querySelectorAll("a[href], img[src]")) {
        if (node.tagName === "IMG") {
          const img = node as HTMLImageElement;
          const videoCard = img.closest('[data-testid="hatch-chat-attachment-presentation-video"]');
          if (videoCard && (img.getAttribute("aria-hidden") === "true" || videoCard.querySelector("video[src], video source[src]"))) continue;
          pushUrl(img.currentSrc || img.src || img.getAttribute("src") || "");
        } else {
          pushUrl((node as HTMLAnchorElement).href || "");
        }
      }
      return { role, text, mediaUrls: [...urls] };
    }),
  );

  if (revealedUrls.length > 0) {
    const lastAssistant = [...raw].reverse().find((m) => m.role === "assistant");
    if (lastAssistant) lastAssistant.mediaUrls = [...new Set([...lastAssistant.mediaUrls, ...revealedUrls])];
  }
  const filtered = raw.filter((item) => item.text.length > 0 || item.mediaUrls.length > 0);
  return { messages: filtered.slice(-Math.max(1, max)), count: filtered.length, threadUrl: page.url() };
}

export async function submitPrompt(
  page: Page,
  museUrl: string,
  prompt: string,
  options: {
    newThread?: boolean;
    chatTarget?: string;
    attachmentPaths?: string[];
    waitForThreadIdMs?: number;
  } = {},
): Promise<SubmitOutcome> {
  if (options.newThread) {
    await startNewChat(page, museUrl);
  } else if (options.chatTarget) {
    await openChat(page, museUrl, options.chatTarget);
  } else {
    await navigateToMuse(page, museUrl);
    await waitForHydratedChat(page, 20_000, museUrl);
  }

  if (options.attachmentPaths && options.attachmentPaths.length > 0) {
    const fileInput = page.locator(MUSE_SELECTORS.fileInput).first();
    try {
      await fileInput.waitFor({ state: "attached", timeout: 20_000 });
      await fileInput.setInputFiles(options.attachmentPaths, { timeout: 25_000 });
    } catch (error) {
      throw new MuseError("browser_error", `Attaching files timed out on Muse AI: ${error instanceof Error ? error.message : String(error)}`, { retryable: true, cause: error });
    }
    await sleep(800);
    const uploadDeadline = Date.now() + 10_000;
    while (Date.now() < uploadDeadline) {
      const uploading = await page
        .locator(`${MUSE_SELECTORS.composerRoot} [aria-busy="true"], ${MUSE_SELECTORS.composerRoot} [role="progressbar"]`)
        .count()
        .catch(() => 0);
      if (uploading === 0) break;
      await sleep(300);
    }
  }

  const beforeAssistantCount = await page.locator(MUSE_SELECTORS.assistantMessage).count();
  const beforeUserCount = await page.locator(MUSE_SELECTORS.userMessage).count();
  if (options.newThread && beforeUserCount > 0) {
    throw new MuseError("browser_error", "The chat opened for a new job already holds messages; the prompt was not sent into it.");
  }
  await dismissBlockingOverlays(page);
  let editor = page.locator(MUSE_SELECTORS.editor).first();
  if (!(await editor.isVisible().catch(() => false))) {
    await waitForComposer(page, 20_000, { museUrl });
    editor = page.locator(MUSE_SELECTORS.editor).first();
  }
  try {
    await editor.click({ timeout: 15_000 });
  } catch (firstClickError) {
    await dismissBlockingOverlays(page);
    await waitForComposer(page, 15_000, { museUrl });
    editor = page.locator(MUSE_SELECTORS.editor).first();
    try {
      await editor.click({ timeout: 15_000 });
    } catch (retryClickError) {
      const detail = retryClickError instanceof Error ? retryClickError.message : String(retryClickError);
      throw new MuseError(
        "browser_error",
        `Muse AI composer click failed while page was hydrating or warming up: ${detail}`,
        { retryable: true, cause: firstClickError },
      );
    }
  }
  await sleep(200);
  await page.keyboard.press("Control+A").catch(() => undefined);
  await page.keyboard.press("Delete").catch(() => undefined);

  await page.keyboard.insertText(prompt).catch(() => undefined);
  await sleep(150);
  if (!(await readComposerText(page)).trim()) {
    await page.keyboard.type(prompt, { delay: 1 });
  }
  await sleep(200);

  await page.keyboard.press("Enter");

  let sent = false;
  for (let i = 0; i < 12; i += 1) {
    await sleep(300);
    const currentText = (await readComposerText(page)).trim();
    const stopCount = await page.locator(MUSE_SELECTORS.stopButton).count();
    const userCount = await page.locator(MUSE_SELECTORS.userMessage).count();
    if (currentText.length === 0 || stopCount > 0 || userCount > beforeUserCount) {
      sent = true;
      break;
    }
  }

  if (!sent) {
    const sendBtn = page.locator(`${MUSE_SELECTORS.actionSlot} button`).last();
    if ((await sendBtn.count()) > 0) {
      await sendBtn.click({ timeout: 5_000 }).catch(() => undefined);
    }
    await page.keyboard.press("Control+Enter").catch(() => undefined);
    await sleep(400);
  }

  // a new job's prompt that never showed up in the chat did not reach Muse: said at once (sent again), never followed
  if (options.newThread) {
    const reachDeadline = Date.now() + 8_000;
    let reached = false;
    while (!reached && Date.now() < reachDeadline) {
      reached =
        (await page.locator(MUSE_SELECTORS.userMessage).count().catch(() => 0)) > beforeUserCount ||
        (await page.locator(MUSE_SELECTORS.stopButton).count().catch(() => 0)) > 0;
      if (!reached) await sleep(400);
    }
    if (!reached) throw new MuseError("browser_error", "The prompt never reached Muse AI (it did not appear in the new chat).");
  }

  let threadUrl = await resolveCurrentThreadUrl(page, museUrl);
  if (options.waitForThreadIdMs && options.waitForThreadIdMs > 0) {
    const threadDeadline = Date.now() + options.waitForThreadIdMs;
    while (Date.now() < threadDeadline) {
      threadUrl = await resolveCurrentThreadUrl(page, museUrl);
      const hasConcreteThread = /\/thread\/[0-9a-f-]{8,}/i.test(threadUrl);
      const assistantCount = await page.locator(MUSE_SELECTORS.assistantMessage).count().catch(() => 0);
      const stopCount = await page.locator(MUSE_SELECTORS.stopButton).count().catch(() => 0);
      if (hasConcreteThread && (assistantCount > beforeAssistantCount || stopCount > 0)) {
        await sleep(1_500);
        break;
      }
      if (hasConcreteThread && Date.now() + 2_500 >= threadDeadline) {
        break;
      }
      await sleep(350);
    }
  }

  const postSendAlert = await findVisiblePageAlertError(page);
  if (postSendAlert) throw classifyMuseFailure(postSendAlert);

  return { beforeAssistantCount, threadUrl };
}

async function tryAcceptInAppApprovalPrompt(page: Page): Promise<boolean> {
  const stack = page.locator(MUSE_SELECTORS.approvalStack).first();
  const count = await stack.locator("button").count().catch(() => 0);
  if (count === 0) return false;
  const clicked = await stack
    .evaluate((root) => {
      const rejectRe = /^(?:cancel|deny|reject|decline|dismiss|no|h\u1EE7y|hu\u1EF7|t\u1EEB\s*ch\u1ED1i|kh\u00F4ng)/i;
      const approveRe =
        /^(?:allow|approve|confirm|continue|accept|yes|ok|run|ti\u1EBFp\s*t\u1EE5c|ch\u1EA5p\s*nh\u1EADn|cho\s*ph\u00E9p|\u0111\u1ED3ng\s*\u00FD|x\u00E1c\s*nh\u1EADn)/i;
      const buttons = [...root.querySelectorAll("button")].filter((btn) => {
        if ((btn as HTMLButtonElement).disabled) return false;
        const style = window.getComputedStyle(btn);
        return style.display !== "none" && style.visibility !== "hidden";
      });
      if (buttons.length === 0) return false;
      const preferred =
        buttons.find((btn) => approveRe.test((btn.textContent || "").trim())) ??
        buttons.find((btn) => !rejectRe.test((btn.textContent || "").trim()));
      if (!preferred) return false;
      (preferred as HTMLElement).click();
      return true;
    })
    .catch(() => false);
  if (!clicked) return false;
  await page.waitForTimeout(450);
  return (await page.locator(MUSE_SELECTORS.approvalStack).count().catch(() => 0)) === 0;
}

export async function pollAssistantReply(
  page: Page,
  beforeAssistantCount: number,
  maxWaitMs: number,
  onProgress?: (progress: number, message: string) => Promise<void>,
  options: PollAssistantOptions = {},
): Promise<PollOutcome> {
  const deadline = Date.now() + maxWaitMs;
  const museOrigin = options.museUrl ?? new URL(page.url()).origin;
  let started = false;
  let lastSignature = "";
  let lastReply = "";
  let lastMediaUrls: string[] = [];
  let stableSince = Date.now();
  let lastNotified = 0;
  let lastDebug = 0;
  let approvalClicks = 0;

  while (Date.now() < deadline) {
    if (page.isClosed()) {
      throw new MuseError("browser_error", "Browser page was closed while waiting for Muse AI reply.");
    }
    const stopCount = await page.locator(MUSE_SELECTORS.stopButton).count().catch(() => 0);
    if (stopCount > 0) started = true;

    const approvalVisible = (await page.locator(MUSE_SELECTORS.approvalStack).count().catch(() => 0)) > 0;
    if (approvalVisible) {
      if (approvalClicks < 3) {
        approvalClicks += 1;
        const cleared = await tryAcceptInAppApprovalPrompt(page);
        if (cleared) {
          started = true;
          stableSince = Date.now();
          continue;
        }
      }
      return {
        finished: true,
        reply: lastReply,
        mediaUrls: await extractNewAssistantMedia(page, beforeAssistantCount),
        needsApproval: true,
        threadUrl: await resolveCurrentThreadUrl(page, museOrigin),
      };
    }

    const errorCount = await page.locator(MUSE_SELECTORS.errorNotice).count().catch(() => 0);
    if (errorCount > 0) {
      const errorText = await page.locator(MUSE_SELECTORS.errorNotice).first().innerText().catch(() => "Muse assistant reported an error.");
      return { finished: true, reply: lastReply, mediaUrls: [], needsApproval: false, threadUrl: await resolveCurrentThreadUrl(page, museOrigin), error: errorText.trim() };
    }
    const alertErr = await findVisiblePageAlertError(page);
    if (alertErr) {
      return { finished: true, reply: lastReply, mediaUrls: [], needsApproval: false, threadUrl: await resolveCurrentThreadUrl(page, museOrigin), error: alertErr };
    }

    const snapshot = await page
      .locator(MUSE_SELECTORS.assistantMessage)
      .evaluateAll((els, start) => {
        const slice = els.slice(typeof start === "number" ? start : 0);
        const texts: string[] = [];
        const urls = new Set<string>();
        const videoUrls = new Set<string>();
        let anyBusy = false;
        let hasAttachmentCard = false;
        let hasVideoCard = false;

        const pushUrl = (u: string) => {
          if (!u || !/^(?:https?:|blob:)/i.test(u)) return;
          if (/^blob:/i.test(u) || /muse\.ai\/files\//i.test(u) || /\.(?:png|jpe?g|webp|gif|mp4|webm|mov)(?:\?|$)/i.test(u)) urls.add(u);
        };

        for (const el of slice) {
          const text = ((el as HTMLElement).innerText || "").trim();
          if (text) texts.push(text);
          if (el.querySelector('[aria-busy="true"], [role="progressbar"]') !== null || el.getAttribute("aria-busy") === "true") anyBusy = true;
          if (el.querySelector('[data-testid^="hatch-chat-attachment-presentation-"]') !== null) hasAttachmentCard = true;
          if (el.querySelector('[data-testid="hatch-chat-attachment-presentation-video"], [data-hatch-video-wrapper="true"]') !== null) hasVideoCard = true;
          for (const node of el.querySelectorAll("video[src], video source[src]")) {
            const videoEl = node.tagName === "VIDEO" ? node : node.closest("video");
            if (node.getAttribute("data-hatch-media-owner") === "avatar-layer" || videoEl?.getAttribute("data-hatch-media-owner") === "avatar-layer") continue;
            if (node.getAttribute("aria-hidden") === "true" || videoEl?.getAttribute("aria-hidden") === "true") continue;
            const media = node as HTMLVideoElement | HTMLSourceElement;
            const src = media.src || node.getAttribute("src") || "";
            pushUrl(src);
            if (/^(?:https?:|blob:)/i.test(src)) videoUrls.add(src);
          }
          for (const node of el.querySelectorAll("a[href], img[src]")) {
            if (node.tagName === "IMG") {
              const img = node as HTMLImageElement;
              const videoCard = img.closest('[data-testid="hatch-chat-attachment-presentation-video"]');
              if (videoCard && (img.getAttribute("aria-hidden") === "true" || videoCard.querySelector("video[src], video source[src]"))) continue;
              pushUrl(img.currentSrc || img.src || img.getAttribute("src") || "");
            } else {
              const anchor = node as HTMLAnchorElement;
              pushUrl(anchor.href || "");
              if (/^https?:/i.test(anchor.href || "") && /\.(?:mp4|webm|mov)(?:\?|$)/i.test(anchor.href)) videoUrls.add(anchor.href);
            }
          }
        }

        return {
          videoUrls: [...videoUrls],
          totalAssistantCount: els.length,
          count: slice.length,
          combinedText: texts.join("\n\n").trim(),
          mediaUrls: [...urls],
          anyBusy,
          hasAttachmentCard,
          hasVideoCard,
          evalError: undefined as string | undefined,
        };
      }, beforeAssistantCount)
      .catch((error: unknown) => {
        if (page.isClosed() || (error instanceof Error && /closed|target page/i.test(error.message))) throw error;
        return {
          videoUrls: [] as string[], totalAssistantCount: -1, count: 0, combinedText: "", mediaUrls: [] as string[],
          anyBusy: false, hasAttachmentCard: false, hasVideoCard: false,
          evalError: error instanceof Error ? error.message : String(error),
        };
      });

    if (options.onDebug && Date.now() - lastDebug >= 2_000) {
      lastDebug = Date.now();
      options.onDebug({
        beforeAssistantCount, stopCount, totalAssistantCount: snapshot.totalAssistantCount, sliceCount: snapshot.count,
        textLen: snapshot.combinedText.length, mediaCount: snapshot.mediaUrls.length, anyBusy: snapshot.anyBusy,
        hasAttachmentCard: snapshot.hasAttachmentCard, hasVideoCard: snapshot.hasVideoCard,
        ...(snapshot.evalError ? { evalError: snapshot.evalError } : {}), idleMs: Date.now() - stableSince,
      });
    }

    // a clip is done only with a video in the reply: pictures (a keyframe, a preview still) never count as its result
    const media = options.expectMedia === "video" ? snapshot.videoUrls : snapshot.mediaUrls;
    if (snapshot.count > 0) {
      if (snapshot.anyBusy) started = true;
      lastReply = snapshot.combinedText;
      lastMediaUrls = media;
      const signature = JSON.stringify({ t: snapshot.combinedText, m: snapshot.mediaUrls, b: snapshot.anyBusy, c: snapshot.hasAttachmentCard, vc: snapshot.hasVideoCard });
      if (signature !== lastSignature) {
        lastSignature = signature;
        stableSince = Date.now();
      }
      const idle = Date.now() - stableSince;
      if (stopCount === 0 && !snapshot.anyBusy) {
        if (options.expectMedia === "video" && snapshot.hasVideoCard && media.length === 0 && idle >= 1_000) {
          const revealOpts = options.fastLazyVideoCheck
            ? { hoverTimeoutMs: 1_500, lightboxTimeoutMs: 1_500, maxLoadingTimeoutMs: 1_500, keepLightboxOpen: true }
            : { keepLightboxOpen: true };
          const revealed = await revealLazyVideoUrlsInChat(page, beforeAssistantCount, revealOpts);
          const threadUrl = await resolveCurrentThreadUrl(page, museOrigin);
          if (revealed.length > 0) return { finished: true, reply: snapshot.combinedText, mediaUrls: revealed, needsApproval: false, threadUrl };
          return { finished: true, reply: snapshot.combinedText, mediaUrls: [], pendingVideoCard: true, needsApproval: false, threadUrl };
        }
        const pendingCheck =
          options.expectMedia === "video" && media.length === 0
            ? classifyPendingClipReply(snapshot.combinedText, { hasVideoCard: snapshot.hasVideoCard, elapsedMs: idle })
            : undefined;
        if (pendingCheck?.terminalError) {
          return { finished: true, reply: snapshot.combinedText, mediaUrls: [], needsApproval: false, threadUrl: await resolveCurrentThreadUrl(page, museOrigin), error: snapshot.combinedText };
        }
        const ready = options.expectMedia
          ? (media.length > 0 && idle >= 1_000) ||
            (!snapshot.hasAttachmentCard && !snapshot.hasVideoCard && snapshot.combinedText.length > 0 && idle >= 6_000 && !pendingCheck?.isActivelyGenerating)
          : (snapshot.combinedText.length > 0 || snapshot.mediaUrls.length > 0)
            ? (started && idle >= Math.max(STREAM_QUIET_MS, 1_200)) || (!started && idle >= 2_500)
            : idle >= 6_000;
        if (ready) {
          return { finished: true, reply: snapshot.combinedText, mediaUrls: media, needsApproval: false, threadUrl: await resolveCurrentThreadUrl(page, museOrigin) };
        }
      }
    }

    if (onProgress && Date.now() - lastNotified >= 3_000) {
      lastNotified = Date.now();
      const pct = started ? 55 : 25;
      await onProgress(pct, started ? "Muse AI is generating response..." : "Waiting for Muse AI...");
    }

    await sleep(300);
  }

  return {
    finished: false,
    reply: lastReply,
    mediaUrls: lastMediaUrls.length > 0 || options.expectMedia === "video" ? lastMediaUrls : await extractNewAssistantMedia(page, beforeAssistantCount),
    needsApproval: false,
    threadUrl: await resolveCurrentThreadUrl(page, museOrigin),
  };
}

async function extractNewAssistantMedia(page: Page, beforeAssistantCount: number): Promise<string[]> {
  return page.locator(MUSE_SELECTORS.assistantMessage).evaluateAll((els, start) => {
    const slice = els.slice(typeof start === "number" ? start : 0);
    const urls = new Set<string>();
    const pushUrl = (u: string) => {
      if (!u || !/^(?:https?:|blob:)/i.test(u)) return;
      if (/^blob:/i.test(u) || /muse\.ai\/files\//i.test(u) || /\.(?:png|jpe?g|webp|gif|mp4|webm|mov)(?:\?|$)/i.test(u)) {
        urls.add(u);
      }
    };
    for (const el of slice) {
      for (const node of el.querySelectorAll("video[src], video source[src]")) {
        const videoEl = node.tagName === "VIDEO" ? node : node.closest("video");
        if (node.getAttribute("data-hatch-media-owner") === "avatar-layer" || videoEl?.getAttribute("data-hatch-media-owner") === "avatar-layer") continue;
        if (node.getAttribute("aria-hidden") === "true" || videoEl?.getAttribute("aria-hidden") === "true") continue;
        const media = node as HTMLVideoElement | HTMLSourceElement;
        pushUrl(media.src || node.getAttribute("src") || "");
      }
      for (const node of el.querySelectorAll("a[href], img[src]")) {
        if (node.tagName === "IMG") {
          const img = node as HTMLImageElement;
          const videoCard = img.closest('[data-testid="hatch-chat-attachment-presentation-video"]');
          if (videoCard && (img.getAttribute("aria-hidden") === "true" || videoCard.querySelector("video[src], video source[src]"))) {
            continue;
          }
          pushUrl(img.currentSrc || img.src || img.getAttribute("src") || "");
        } else {
          const anchor = node as HTMLAnchorElement;
          pushUrl(anchor.href || "");
        }
      }
    }
    return [...urls];
  }, beforeAssistantCount);
}

export async function downloadMediaUrls(
  page: Page,
  urls: string[],
  outputDir: string,
  /** `direct` false: only the page fetches (it is on the clip's proxy); this process never fetches the file itself, which goes direct */
  options: { jobId: string; stem?: string; fallbackMediaType?: MediaType; direct?: boolean },
): Promise<DownloadResult> {
  await mkdir(outputDir, { recursive: true });
  const savedPaths: string[] = [];
  const probes: MediaProbe[] = [];
  const failures: Array<{ url: string; error: string }> = [];
  const stem = safeFileStem(options.stem ?? "muse");
  const prefix = options.jobId.slice(0, 8);

  for (let i = 0; i < urls.length; i += 1) {
    const url = urls[i]!;
    try {
      let buf: Buffer | null = null;
      let mime = "";

      if (!page.isClosed()) {
        const fetched = await page.evaluate(async (targetUrl) => {
          try {
            const res = await fetch(targetUrl);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = "";
            const chunkSize = 0x8000;
            for (let offset = 0; offset < bytes.length; offset += chunkSize) {
              binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
            }
            return {
              ok: res.ok,
              status: res.status,
              mime: res.headers.get("content-type") || "",
              b64: btoa(binary),
            };
          } catch (error) {
            return {
              ok: false,
              status: 0,
              mime: "",
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }, url);

        if (fetched.ok && fetched.b64) {
          buf = Buffer.from(fetched.b64, "base64");
          mime = fetched.mime;
        }
      }

      if (!buf && options.direct !== false && /^https?:/i.test(url)) {
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        buf = Buffer.from(await res.arrayBuffer());
        mime = res.headers.get("content-type") ?? "";
      }

      if (!buf || buf.length === 0) {
        throw new Error("Downloaded media payload was empty.");
      }

      const ext = mediaExtension(mime, options.fallbackMediaType ?? (mime.includes("video") ? "video" : "image"));
      const dest = path.join(outputDir, `${prefix}-${stem}-${i + 1}${ext}`);
      await writeFile(dest, buf);
      savedPaths.push(dest);
      probes.push(await probeMedia(dest));
    } catch (error) {
      failures.push({
        url: url.startsWith("blob:") ? "blob:" : url,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { savedPaths, probes, failures };
}

export async function dumpDomDiagnostics(
  page: Page,
  store: MuseStore,
  tag = "dom",
): Promise<{ url: string; title: string; htmlPath: string; screenshotPath?: string; counts: Record<string, number> }> {
  await mkdir(store.diagnosticsDir, { recursive: true });
  const stamp = Date.now();

  const snapshot = await page.evaluate((sels) => {
    const log = document.querySelector('[role="log"]');
    const firstMsg = document.querySelector(sels.message);
    const container = log || firstMsg?.parentElement || document.body;
    const composer = document.querySelector(sels.composerRoot);
    const controls = [...document.querySelectorAll("button, a[href], input, textarea, [contenteditable], [role='button'], [role='textbox']")]
      .slice(0, 80)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role"),
        type: el.getAttribute("type"),
        ariaLabel: el.getAttribute("aria-label"),
        placeholder: el.getAttribute("placeholder"),
        testId: el.getAttribute("data-testid"),
        href: el.getAttribute("href"),
        contentEditable: el.getAttribute("contenteditable"),
        attrs: [...el.attributes]
          .map((a) => a.name)
          .filter((name) => name.startsWith("data-")),
        text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80),
      }));
    return {
      url: location.href,
      title: document.title,
      counts: {
        messages: document.querySelectorAll(sels.message).length,
        assistant: document.querySelectorAll(sels.assistantMessage).length,
        user: document.querySelectorAll(sels.userMessage).length,
        editor: document.querySelectorAll(sels.editor).length,
        threadRows: document.querySelectorAll(sels.threadRow).length,
      },
      html: container?.outerHTML ?? "",
      composerHtml: composer?.outerHTML ?? "",
      controls,
    };
  }, MUSE_SELECTORS);

  const htmlPath = path.join(store.diagnosticsDir, `${stamp}-${tag}.html`);
  await writeFile(htmlPath, snapshot.html.slice(0, 120_000), "utf8");
  const controlsPath = path.join(store.diagnosticsDir, `${stamp}-${tag}-controls.json`);
  await writeFile(
    controlsPath,
    JSON.stringify({ composerHtml: snapshot.composerHtml, controls: snapshot.controls }, null, 2),
    "utf8",
  );

  let screenshotPath: string | undefined;
  try {
    screenshotPath = path.join(store.diagnosticsDir, `${stamp}-${tag}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: false });
  } catch {
    screenshotPath = undefined;
  }

  return {
    url: snapshot.url,
    title: snapshot.title,
    htmlPath,
    ...(screenshotPath ? { screenshotPath } : {}),
    counts: snapshot.counts,
  };
}

export function buildFailureFromErrorText(errorText: string): MuseError {
  return classifyMuseFailure(errorText);
}

async function clickFirstMatchingControl(
  page: Page,
  pattern: RegExp,
  timeoutMs = 4_000,
  waitMs = 0,
  options: { scopeSelector?: string; excludeTestIds?: string[] } = {},
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, waitMs);
  const exclude = new Set(options.excludeTestIds ?? []);
  while (true) {
    const base = options.scopeSelector ? page.locator(options.scopeSelector) : page;
    const candidates = base.locator(
      'button, [role="menuitem"], [role="tab"], [role="button"], [role="option"], [role="listitem"], a',
    );
    const count = await candidates.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const item = candidates.nth(i);
      const visible = await item.isVisible().catch(() => false);
      if (!visible) continue;
      const ariaHidden = await item.getAttribute("aria-hidden").catch(() => null);
      const dataAriaHidden = await item.getAttribute("data-aria-hidden").catch(() => null);
      if (ariaHidden === "true" || dataAriaHidden === "true") continue;
      if (exclude.size > 0) {
        const testId = await item.getAttribute("data-testid").catch(() => null);
        if (testId && exclude.has(testId)) continue;
      }
      const text =
        (await item.innerText().catch(() => "")) ||
        (await item.getAttribute("aria-label").catch(() => "")) ||
        "";
      if (pattern.test(text.replace(/\s+/g, " ").trim())) {
        await item.scrollIntoViewIfNeeded().catch(() => undefined);
        await item.click({ timeout: timeoutMs });
        return true;
      }
    }

    if (!options.scopeSelector) {
      const dialogTextMatch = page.locator(MUSE_SELECTORS.dialog).getByText(pattern);
      const textCount = await dialogTextMatch.count().catch(() => 0);
      for (let i = 0; i < textCount; i += 1) {
        const item = dialogTextMatch.nth(i);
        if (!(await item.isVisible().catch(() => false))) continue;
        await item.scrollIntoViewIfNeeded().catch(() => undefined);
        await item.click({ timeout: timeoutMs });
        return true;
      }
    }

    if (Date.now() >= deadline) return false;
    await sleep(250);
  }
}

async function collectVisibleDialogControls(page: Page): Promise<string[]> {
  return page.evaluate(
    ({ dialogSel, menuSel }) => {
      const isVisibleEl = (el: Element): boolean => {
        const htmlEl = el as HTMLElement;
        const rect = htmlEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = window.getComputedStyle(htmlEl);
        return style.display !== "none" && style.visibility !== "hidden";
      };
      const visibleDialog = [...document.querySelectorAll(dialogSel)].reverse().find(isVisibleEl);
      const visibleMenu = [...document.querySelectorAll(menuSel)].reverse().find(isVisibleEl);
      const root = visibleDialog || visibleMenu || document.body;
      const items = [
        ...root.querySelectorAll(
          'button, [role="menuitem"], [role="tab"], [role="button"], [role="checkbox"], [role="switch"], a, input, label, h1, h2, h3',
        ),
      ];
      const labels: string[] = [];
      for (const el of items) {
        if (!isVisibleEl(el)) continue;
        const htmlEl = el as HTMLElement;
        const text = (
          htmlEl.innerText ||
          el.getAttribute("aria-label") ||
          el.getAttribute("placeholder") ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim();
        if (text && !labels.includes(text)) {
          labels.push(text.slice(0, 120));
        }
      }
      return labels.slice(0, 40);
    },
    { dialogSel: MUSE_SELECTORS.dialog, menuSel: MUSE_SELECTORS.menuSurface },
  );
}

async function findFirstVisible(page: Page, selector: string) {
  const loc = page.locator(selector);
  const count = await loc.count().catch(() => 0);
  for (let i = 0; i < count; i += 1) {
    const item = loc.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const ariaHidden = await item.getAttribute("aria-hidden").catch(() => null);
    const dataAriaHidden = await item.getAttribute("data-aria-hidden").catch(() => null);
    if (ariaHidden === "true" || dataAriaHidden === "true") continue;
    return item;
  }
  return null;
}

export async function resetMuseOnPage(
  page: Page,
  museUrl: string,
  options: { agentName?: string; dryRun?: boolean } = {},
): Promise<ResetMusePageOutcome> {
  const targetAgentName = options.agentName?.trim() || "Muse";
  await navigateToMuse(page, museUrl);
  await waitForHydratedChat(page, 20_000, museUrl);
  await dismissBlockingOverlays(page);

  let settingsTrigger = await findFirstVisible(
    page,
    `${MUSE_SELECTORS.settingsButton}, [data-pel-click="settings_menu_open_click"]`,
  );
  if (!settingsTrigger) {
    const moreBtn = await findFirstVisible(
      page,
      'button[aria-label="Xem thêm"], button[aria-label="More"], [data-testid="hatch-nav-space-overflow"]',
    );
    if (moreBtn) {
      await moreBtn.click({ timeout: 5_000 });
      await sleep(250);
      settingsTrigger = await findFirstVisible(
        page,
        `${MUSE_SELECTORS.settingsButton}, [data-pel-click="settings_menu_open_click"]`,
      );
      if (!settingsTrigger) {
        await clickFirstMatchingControl(page, /^(?:cài đặt|settings)$/i);
        await sleep(250);
      }
    }
  }

  if (settingsTrigger) {
    await settingsTrigger.click({ timeout: 5_000 });
    await sleep(450);
  } else if (!(await findFirstVisible(page, MUSE_SELECTORS.dialog))) {
    const visibleControls = await collectVisibleDialogControls(page);
    throw new MuseError("ui_changed", "Could not find visible Muse AI Settings button on the page.", [
      `Visible controls detected: ${visibleControls.slice(0, 12).join(", ") || "none"}`,
      "Run muse_dump_dom to inspect updated UI selectors.",
    ]);
  }

  const dataControlsPattern = /quyền kiểm soát dữ liệu|kiểm soát dữ liệu|data\s*controls/i;
  const settingsItemPattern = /^(?:cài đặt|settings)(?:\s|$)/i;
  let openedDataControls = await clickFirstMatchingControl(page, dataControlsPattern, 4_000, 1_500);
  if (!openedDataControls) {
    // Clicking `hatch-dock-more` (aria-label="Settings") may open a popover/menu first.
    // Never re-click `hatch-dock-more` itself (which would close the menu).
    let openedSettingsItem = await clickFirstMatchingControl(page, settingsItemPattern, 4_000, 1_500, {
      scopeSelector: MUSE_SELECTORS.menuSurface,
      excludeTestIds: ["hatch-dock-more"],
    });
    if (!openedSettingsItem) {
      const settingsMenuItem = page.locator('[role="menuitem"]').filter({ hasText: settingsItemPattern });
      if ((await settingsMenuItem.count().catch(() => 0)) > 0 && (await settingsMenuItem.first().isVisible().catch(() => false))) {
        await settingsMenuItem.first().click({ timeout: 4_000 });
        openedSettingsItem = true;
      } else if (!(await findFirstVisible(page, MUSE_SELECTORS.dialog))) {
        openedSettingsItem = await clickFirstMatchingControl(page, settingsItemPattern, 4_000, 1_000, {
          excludeTestIds: ["hatch-dock-more"],
        });
      }
    }
    if (openedSettingsItem) {
      await sleep(350);
      openedDataControls = await clickFirstMatchingControl(page, dataControlsPattern, 4_000, 3_000);
    }
  }

  if (openedDataControls) {
    await sleep(300);
  }

  const controlsFound = await collectVisibleDialogControls(page);
  const resetPattern = /^(?:đặt lại muse|reset muse)$/i;
  const resetFallbackPattern = /đặt lại muse|reset muse/i;

  const findResetButton = async () => {
    const deadline = Date.now() + 4_000;
    while (true) {
      const exact = page.getByRole("button", { name: resetPattern });
      if ((await exact.count().catch(() => 0)) > 0 && (await exact.first().isVisible().catch(() => false))) {
        return exact.first();
      }
      const fuzzy = page.getByRole("button", { name: resetFallbackPattern });
      if ((await fuzzy.count().catch(() => 0)) > 0 && (await fuzzy.first().isVisible().catch(() => false))) {
        return fuzzy.first();
      }
      if (Date.now() >= deadline) return null;
      await sleep(250);
    }
  };

  const resetBtn = await findResetButton();
  if (!resetBtn) {
    throw new MuseError(
      "ui_changed",
      "Could not locate the 'Đặt lại Muse' / 'Reset Muse' button inside Muse AI Settings.",
      [
        `Visible controls detected: ${controlsFound.slice(0, 12).join(", ") || "none"}`,
        "Run muse_dump_dom or check whether your Muse account/IP has access to Data Controls -> Reset Muse.",
      ],
    );
  }

  if (options.dryRun) {
    return {
      reset: false,
      dryRun: true,
      agentName: targetAgentName,
      url: page.url(),
      controlsFound,
    };
  }

  const dialogsBefore = await page.locator(MUSE_SELECTORS.dialog).count().catch(() => 0);
  await resetBtn.click({ timeout: 5_000 });

  // Wait explicitly for a confirmation modal or confirmation text input to mount.
  const confirmInputSelector = 'input[type="text"], input:not([type]), textarea';
  const modalDeadline = Date.now() + 8_000;
  let confirmDialog = page.locator(MUSE_SELECTORS.dialog).last();
  let hasConfirmInput = false;
  let openedDistinctConfirmDialog = false;
  while (Date.now() < modalDeadline) {
    const dialogs = page.locator(MUSE_SELECTORS.dialog);
    const dialogCount = await dialogs.count().catch(() => 0);
    if (dialogCount > dialogsBefore) {
      openedDistinctConfirmDialog = true;
    }
    for (let i = dialogCount - 1; i >= 0; i -= 1) {
      const dlg = dialogs.nth(i);
      const inp = dlg.locator(confirmInputSelector).first();
      if ((await inp.count().catch(() => 0)) > 0 && (await inp.isVisible().catch(() => false))) {
        confirmDialog = dlg;
        hasConfirmInput = true;
        break;
      }
    }
    if (hasConfirmInput || openedDistinctConfirmDialog) {
      break;
    }
    await sleep(250);
  }

  if (!hasConfirmInput && !openedDistinctConfirmDialog) {
    throw new MuseError(
      "ui_changed",
      "Reset Muse confirmation dialog did not open after clicking 'Reset Muse' / 'Đặt lại Muse'.",
      [
        `Visible controls detected: ${controlsFound.slice(0, 12).join(", ") || "none"}`,
        "Run muse_dump_dom to inspect the current Settings -> Data Controls dialog.",
      ],
    );
  }

  if (hasConfirmInput) {
    const confirmInput = confirmDialog.locator(confirmInputSelector).first();
    await confirmInput.waitFor({ state: "visible", timeout: 5_000 });
    await confirmInput.click();
    await confirmInput.fill(targetAgentName);
    await sleep(200);
    const filledValue = await confirmInput.inputValue().catch(() => "");
    if (filledValue.trim() !== targetAgentName) {
      await confirmInput.click();
      await page.keyboard.press("Control+A").catch(() => undefined);
      await page.keyboard.press("Delete").catch(() => undefined);
      await page.keyboard.type(targetAgentName, { delay: 20 });
      await sleep(250);
    }
  }

  // Prefer the dedicated confirmation button label so we never re-click the trigger button.
  const exactConfirmButtons = confirmDialog.getByRole("button", {
    name: /^(?:đặt lại|reset|xác nhận|confirm)$/i,
  });
  const fallbackConfirmButtons = confirmDialog.getByRole("button", {
    name: /^(?:đặt lại(?:\s+muse)?|reset(?:\s+muse)?|xác nhận|confirm)$/i,
  });
  const confirmButtons =
    (await exactConfirmButtons.count().catch(() => 0)) > 0
      ? exactConfirmButtons
      : openedDistinctConfirmDialog || hasConfirmInput
        ? fallbackConfirmButtons
        : exactConfirmButtons;

  const failedResetResponses: Array<{ url: string; status: number }> = [];
  const onResponse = (response: import("playwright-core").Response) => {
    const req = response.request();
    const method = req.method().toUpperCase();
    const url = response.url();
    if (
      (method === "POST" || method === "DELETE" || method === "PUT") &&
      /muse\.ai|meta\.ai/i.test(url) &&
      response.status() >= 400
    ) {
      failedResetResponses.push({ url, status: response.status() });
    }
  };
  page.on("response", onResponse);

  let clickedConfirm = false;
  try {
    const confirmCount = await confirmButtons.count().catch(() => 0);
    for (let i = confirmCount - 1; i >= 0; i -= 1) {
      const candidate = confirmButtons.nth(i);
      if ((await candidate.isVisible().catch(() => false)) && (await candidate.isEnabled().catch(() => false))) {
        await candidate.click({ timeout: 5_000 });
        clickedConfirm = true;
        break;
      }
    }

    if (!clickedConfirm) {
      const dialogDump = await page
        .evaluate((dialogSel) => {
          const dialogs = [...document.querySelectorAll(dialogSel)].map((dlg, idx) => {
            const text = (dlg.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300);
            const inputs = [...dlg.querySelectorAll("input, textarea")].map((el) => ({
              type: el.getAttribute("type"),
              placeholder: el.getAttribute("placeholder"),
              ariaLabel: el.getAttribute("aria-label"),
              value: (el as HTMLInputElement).value,
            }));
            const buttons = [...dlg.querySelectorAll("button")].map((b) => ({
              text: (b.textContent || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim(),
              disabled: (b as HTMLButtonElement).disabled || b.getAttribute("aria-disabled") === "true",
            }));
            return { idx, text, inputs, buttons };
          });
          return JSON.stringify(dialogs);
        }, MUSE_SELECTORS.dialog)
        .catch(() => "[]");
      throw new MuseError(
        "ui_changed",
        "Reset Muse confirmation button did not become enabled after entering the agent name.",
        [
          `Confirm the agent name matches '${targetAgentName}' or pass agentName explicitly.`,
          `Dialogs snapshot: ${dialogDump}`,
        ],
      );
    }

    let dialogClosed = false;
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const dialogStillOpen = await confirmDialog.isVisible().catch(() => false);
      if (!dialogStillOpen) {
        dialogClosed = true;
        break;
      }
      await sleep(200);
    }

    if (!dialogClosed) {
      throw new MuseError(
        "ui_changed",
        "Reset Muse confirmation dialog stayed open after clicking confirm; reset did not complete.",
        [
          failedResetResponses.length > 0
            ? `HTTP error(s) observed during reset: ${failedResetResponses.map((r) => `${r.status} ${r.url}`).join(", ")}`
            : "Verify the agent name matches the active Muse agent name and retry.",
        ],
      );
    }

    if (failedResetResponses.length > 0) {
      throw new MuseError(
        "generation_failed",
        `Reset Muse API returned HTTP error (${failedResetResponses[0]!.status}).`,
        [`Failed endpoint(s): ${failedResetResponses.map((r) => `${r.status} ${r.url}`).join(", ")}`],
      );
    }
  } finally {
    page.off("response", onResponse);
  }

  // Wait for the freshly reset Muse container to finish rebooting (past transient
  // AsyncSocketException errors) WHILE STILL on the active proxy/locale session so
  // the new Muse agent initializes under the target region before the browser closes.
  // Avoid waiting on "networkidle" (the SPA keeps persistent background connections).
  await sleep(600);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page
      .goto(museUrl, { waitUntil: "domcontentloaded", timeout: PAGE_NAVIGATION_TIMEOUT_MS })
      .catch(() => undefined);
    const { failed: hasTransientError } = await hasTransientPageFailure(page);
    if (!hasTransientError) {
      const ready = await waitForHydratedChat(page, 12_000, museUrl)
        .then(() => true)
        .catch(() => false);
      if (ready) break;
    }
    await sleep(1_800);
  }

  return {
    reset: true,
    dryRun: false,
    agentName: targetAgentName,
    url: page.url(),
    controlsFound,
  };
}
