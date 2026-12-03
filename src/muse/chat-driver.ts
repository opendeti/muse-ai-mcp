import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { PAGE_NAVIGATION_TIMEOUT_MS, STREAM_QUIET_MS } from "../config/constants.js";
import { classifyMuseFailure, MuseError } from "../domain/errors.js";
import { safeFileStem, UUID_PATTERN } from "../domain/paths.js";
import type { MediaProbe, MediaType, MuseChatSummary, MuseMessageItem } from "../domain/types.js";
import { mediaExtension, probeMedia } from "../infra/media-probe.js";
import type { MuseStore } from "../infra/store.js";
import { navigateToMuse } from "./access-detector.js";
import { MUSE_SELECTORS } from "./selectors.js";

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
  threadUrl?: string;
  error?: string;
}

export interface PollAssistantOptions {
  expectMedia?: "image" | "video";
  museUrl?: string;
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

export async function waitForComposer(page: Page, timeoutMs = 45_000): Promise<void> {
  const editor = page.locator(MUSE_SELECTORS.editor).first();
  try {
    await editor.waitFor({ state: "visible", timeout: timeoutMs });
  } catch (error) {
    throw new MuseError(
      "ui_changed",
      "Muse AI composer input did not become visible on the page.",
      {
        suggestions: ["Run muse_account_status or muse_dump_dom to inspect the page state."],
        cause: error,
      },
    );
  }

  const root = page.locator(MUSE_SELECTORS.composerRoot).first();
  const rootVisible = await root.isVisible().catch(() => false);
  if (!rootVisible) return;

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const busy = await root.getAttribute("aria-busy").catch(() => null);
    if (busy !== "true") break;
    await sleep(250);
  }
}

export async function waitForHydratedChat(page: Page, timeoutMs = 20_000): Promise<void> {
  await waitForComposer(page, timeoutMs);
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

    if (motion === "complete" && Date.now() - stableSince >= 400) {
      break;
    }
    if ((hydratedEditorVisible || count > 0) && Date.now() - stableSince >= 800) {
      break;
    }
    if (/\/thread\/new(?:[/?#]|$)/i.test(page.url()) && count === 0 && Date.now() - stableSince >= 1_500) {
      break;
    }
    await sleep(200);
  }
  await dismissBlockingOverlays(page);
}

async function dismissBlockingOverlays(page: Page): Promise<void> {
  const announcementSelector =
    '[data-testid="connector-announcement"][data-state="open"], [data-connector-announcement="true"][data-state="open"]';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const dialog = page.locator(announcementSelector).first();
    if ((await dialog.count().catch(() => 0)) === 0) return;
    if (!(await dialog.isVisible().catch(() => false))) return;

    const closeBtn = dialog
      .locator('button[aria-label*="Đóng" i], button[aria-label*="Close" i], button[aria-label*="Dismiss" i]')
      .first();
    if ((await closeBtn.count().catch(() => 0)) > 0 && (await closeBtn.isVisible().catch(() => false))) {
      await closeBtn.click({ timeout: 2_000 }).catch(() => undefined);
    } else {
      await page.keyboard.press("Escape").catch(() => undefined);
    }
    await sleep(300);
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
  await waitForHydratedChat(page);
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

export async function startNewChat(page: Page, museUrl: string): Promise<string> {
  await navigateToMuse(page, museUrl);
  await waitForHydratedChat(page);
  await ensureChatSwitcherOpen(page);
  try {
    const btn = page.getByRole("button", {
      name: /new\s*(?:side\s*)?chat|đoạn chat(?:\s*phụ)?\s*mới|cuộc trò chuyện mới/i,
    });
    if ((await btn.count()) > 0) {
      await btn.first().click({ timeout: 5_000 });
      await sleep(1_000);
      await waitForHydratedChat(page);
      return page.url();
    }
  } catch {
    // Fall back to navigating to the home composer.
  }

  await page.goto(museUrl, { waitUntil: "domcontentloaded", timeout: PAGE_NAVIGATION_TIMEOUT_MS });
  await waitForHydratedChat(page);
  return page.url();
}

export async function openChat(page: Page, museUrl: string, target?: string | number): Promise<string> {
  if (target === undefined || target === null || target === "") {
    await navigateToMuse(page, museUrl);
    await waitForComposer(page);
    return page.url();
  }

  if (typeof target === "number" || /^\d+$/.test(String(target).trim())) {
    const idx = typeof target === "number" ? target : Number.parseInt(String(target).trim(), 10);
    await navigateToMuse(page, museUrl);
    await waitForHydratedChat(page);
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
      await waitForHydratedChat(page);
      await ensureChatSwitcherOpen(page);
      const row = page.locator(MUSE_SELECTORS.threadRow, { hasText: trimmed }).first();
      if ((await row.count()) === 0) {
        throw new MuseError("chat_not_found", `No Muse chat matched "${trimmed}".`);
      }
      await row.click();
    }
  }

  await sleep(1_000);
  await waitForHydratedChat(page);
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

export async function readMessages(page: Page, max = 50): Promise<{ messages: MuseMessageItem[]; count: number; threadUrl: string }> {
  const raw = await page.locator(MUSE_SELECTORS.message).evaluateAll((els) =>
    els.map((el) => {
      const roleAttr = el.getAttribute("data-message-role");
      const role: "user" | "assistant" | "unknown" =
        roleAttr === "user" || roleAttr === "assistant" ? roleAttr : "unknown";
      const text = (el.textContent || "").replace(/^(?:You:|User message:|Assistant message:)\s*/i, "").trim();
      const urls = new Set<string>();
      const pushUrl = (u: string) => {
        if (!u || !/^(?:https?:|blob:)/i.test(u)) return;
        if (/^blob:/i.test(u) || /muse\.ai\/files\//i.test(u) || /\.(?:png|jpe?g|webp|gif|mp4|webm|mov)(?:\?|$)/i.test(u)) {
          urls.add(u);
        }
      };
      for (const node of el.querySelectorAll("video[src], video source[src]")) {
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
      return { role, text, mediaUrls: [...urls] };
    }),
  );

  const filtered = raw.filter((item) => item.text.length > 0 || item.mediaUrls.length > 0);
  return {
    messages: filtered.slice(-Math.max(1, max)),
    count: filtered.length,
    threadUrl: page.url(),
  };
}

export async function submitPrompt(
  page: Page,
  museUrl: string,
  prompt: string,
  options: {
    newThread?: boolean;
    chatTarget?: string;
    attachmentPaths?: string[];
  } = {},
): Promise<SubmitOutcome> {
  if (options.newThread) {
    await startNewChat(page, museUrl);
  } else if (options.chatTarget) {
    await openChat(page, museUrl, options.chatTarget);
  } else {
    await navigateToMuse(page, museUrl);
    await waitForHydratedChat(page);
  }

  if (options.attachmentPaths && options.attachmentPaths.length > 0) {
    const fileInput = page.locator(MUSE_SELECTORS.fileInput).first();
    await fileInput.setInputFiles(options.attachmentPaths);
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
  const editor = page.locator(MUSE_SELECTORS.editor).first();
  await editor.click();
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

  return {
    beforeAssistantCount,
    threadUrl: await resolveCurrentThreadUrl(page, museUrl),
  };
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

  while (Date.now() < deadline) {
    if (page.isClosed()) {
      throw new MuseError("browser_error", "Browser page was closed while waiting for Muse AI reply.");
    }
    const stopCount = await page.locator(MUSE_SELECTORS.stopButton).count().catch(() => 0);
    if (stopCount > 0) started = true;

    const approvalVisible = (await page.locator(MUSE_SELECTORS.approvalStack).count().catch(() => 0)) > 0;
    if (approvalVisible) {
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
      const errorText = await page
        .locator(MUSE_SELECTORS.errorNotice)
        .first()
        .innerText()
        .catch(() => "Muse assistant reported an error.");
      return {
        finished: true,
        reply: lastReply,
        mediaUrls: [],
        needsApproval: false,
        threadUrl: await resolveCurrentThreadUrl(page, museOrigin),
        error: errorText.trim(),
      };
    }

    const snapshot = await page
      .locator(MUSE_SELECTORS.assistantMessage)
      .evaluateAll((els, start) => {
        const slice = els.slice(typeof start === "number" ? start : 0);
        const texts: string[] = [];
        const urls = new Set<string>();
        let anyBusy = false;
        let hasAttachmentCard = false;

        const pushUrl = (u: string) => {
          if (!u || !/^(?:https?:|blob:)/i.test(u)) return;
          if (/^blob:/i.test(u) || /muse\.ai\/files\//i.test(u) || /\.(?:png|jpe?g|webp|gif|mp4|webm|mov)(?:\?|$)/i.test(u)) {
            urls.add(u);
          }
        };

        for (const el of slice) {
          const text = ((el as HTMLElement).innerText || "").trim();
          if (text) texts.push(text);
          if (
            el.querySelector('[aria-busy="true"], [role="progressbar"]') !== null ||
            el.getAttribute("aria-busy") === "true"
          ) {
            anyBusy = true;
          }
          if (el.querySelector('[data-testid^="hatch-chat-attachment-presentation-"]') !== null) {
            hasAttachmentCard = true;
          }
          for (const node of el.querySelectorAll("video[src], video source[src]")) {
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

        return {
          totalAssistantCount: els.length,
          count: slice.length,
          combinedText: texts.join("\n\n").trim(),
          mediaUrls: [...urls],
          anyBusy,
          hasAttachmentCard,
          evalError: undefined as string | undefined,
        };
      }, beforeAssistantCount)
      .catch((error: unknown) => {
        if (page.isClosed() || (error instanceof Error && /closed|target page/i.test(error.message))) {
          throw error;
        }
        return {
          totalAssistantCount: -1,
          count: 0,
          combinedText: "",
          mediaUrls: [] as string[],
          anyBusy: false,
          hasAttachmentCard: false,
          evalError: error instanceof Error ? error.message : String(error),
        };
      });

    if (options.onDebug && Date.now() - lastDebug >= 2_000) {
      lastDebug = Date.now();
      options.onDebug({
        beforeAssistantCount,
        stopCount,
        totalAssistantCount: snapshot.totalAssistantCount,
        sliceCount: snapshot.count,
        textLen: snapshot.combinedText.length,
        mediaCount: snapshot.mediaUrls.length,
        anyBusy: snapshot.anyBusy,
        hasAttachmentCard: snapshot.hasAttachmentCard,
        ...(snapshot.evalError ? { evalError: snapshot.evalError } : {}),
        idleMs: Date.now() - stableSince,
      });
    }

    if (snapshot.count > 0) {
      if (snapshot.anyBusy) started = true;
      lastReply = snapshot.combinedText;
      lastMediaUrls = snapshot.mediaUrls;
      const signature = JSON.stringify({
        t: snapshot.combinedText,
        m: snapshot.mediaUrls,
        b: snapshot.anyBusy,
        c: snapshot.hasAttachmentCard,
      });
      if (signature !== lastSignature) {
        lastSignature = signature;
        stableSince = Date.now();
      }
      const idle = Date.now() - stableSince;
      if (stopCount === 0 && !snapshot.anyBusy) {
        const ready = options.expectMedia
          ? (snapshot.mediaUrls.length > 0 && idle >= 1_000) ||
            (!snapshot.hasAttachmentCard && snapshot.combinedText.length > 0 && idle >= 6_000)
          : (snapshot.combinedText.length > 0 || snapshot.mediaUrls.length > 0)
            ? (started && idle >= Math.max(STREAM_QUIET_MS, 1_200)) || (!started && idle >= 2_500)
            : idle >= 6_000;
        if (ready) {
          return {
            finished: true,
            reply: snapshot.combinedText,
            mediaUrls: snapshot.mediaUrls,
            needsApproval: false,
            threadUrl: await resolveCurrentThreadUrl(page, museOrigin),
          };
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
    mediaUrls: lastMediaUrls.length > 0 ? lastMediaUrls : await extractNewAssistantMedia(page, beforeAssistantCount),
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
  options: { jobId: string; stem?: string; fallbackMediaType?: MediaType } ,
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

      if (!buf && /^https?:/i.test(url)) {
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

async function clickFirstMatchingControl(page: Page, pattern: RegExp, timeoutMs = 4_000): Promise<boolean> {
  const candidates = page.locator(
    'button, [role="menuitem"], [role="tab"], [role="button"], a',
  );
  const count = await candidates.count().catch(() => 0);
  for (let i = 0; i < count; i += 1) {
    const item = candidates.nth(i);
    const visible = await item.isVisible().catch(() => false);
    if (!visible) continue;
    const text = (await item.innerText().catch(() => "")) || (await item.getAttribute("aria-label").catch(() => "")) || "";
    if (pattern.test(text.replace(/\s+/g, " ").trim())) {
      await item.click({ timeout: timeoutMs });
      return true;
    }
  }
  return false;
}

async function collectVisibleDialogControls(page: Page): Promise<string[]> {
  return page.evaluate((dialogSel) => {
    const root = document.querySelector(dialogSel) || document.body;
    const items = [
      ...root.querySelectorAll('button, [role="menuitem"], [role="tab"], [role="button"], a, input, h1, h2, h3'),
    ];
    const labels: string[] = [];
    for (const el of items) {
      const htmlEl = el as HTMLElement;
      if (htmlEl.offsetParent === null) continue;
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
  }, MUSE_SELECTORS.dialog);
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
  await waitForHydratedChat(page);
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
      await sleep(600);
      settingsTrigger = await findFirstVisible(
        page,
        `${MUSE_SELECTORS.settingsButton}, [data-pel-click="settings_menu_open_click"]`,
      );
      if (!settingsTrigger) {
        await clickFirstMatchingControl(page, /^(?:cài đặt|settings)$/i);
        await sleep(600);
      }
    }
  }

  if (settingsTrigger) {
    await settingsTrigger.click({ timeout: 5_000 });
    await sleep(600);
  } else if (!(await findFirstVisible(page, MUSE_SELECTORS.dialog))) {
    const visibleControls = await collectVisibleDialogControls(page);
    throw new MuseError("ui_changed", "Could not find visible Muse AI Settings button on the page.", [
      `Visible controls detected: ${visibleControls.slice(0, 12).join(", ") || "none"}`,
      "Run muse_dump_dom to inspect updated UI selectors.",
    ]);
  }

  const dataControlsPattern = /quyền kiểm soát dữ liệu|kiểm soát dữ liệu|data\s*controls/i;
  let openedDataControls = await clickFirstMatchingControl(page, dataControlsPattern);
  if (!openedDataControls) {
    const openedSettingsItem = await clickFirstMatchingControl(page, /^(?:cài đặt|settings)$/i);
    if (openedSettingsItem) {
      await sleep(700);
      openedDataControls = await clickFirstMatchingControl(page, dataControlsPattern);
    }
  }

  if (openedDataControls) {
    await sleep(700);
  }

  const controlsFound = await collectVisibleDialogControls(page);
  const resetPattern = /^(?:đặt lại muse|reset muse)$/i;
  const resetFallbackPattern = /đặt lại muse|reset muse/i;

  const findResetButton = async () => {
    const exact = page.getByRole("button", { name: resetPattern });
    if ((await exact.count().catch(() => 0)) > 0 && (await exact.first().isVisible().catch(() => false))) {
      return exact.first();
    }
    const fuzzy = page.getByRole("button", { name: resetFallbackPattern });
    if ((await fuzzy.count().catch(() => 0)) > 0 && (await fuzzy.first().isVisible().catch(() => false))) {
      return fuzzy.first();
    }
    return null;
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

  await resetBtn.click({ timeout: 5_000 });
  await sleep(700);

  const confirmDialog = page.locator(MUSE_SELECTORS.dialog).last();
  const confirmInput = confirmDialog
    .locator('input[type="text"], input:not([type]), textarea')
    .first();
  if ((await confirmInput.count().catch(() => 0)) > 0) {
    await confirmInput.waitFor({ state: "visible", timeout: 5_000 });
    await confirmInput.click();
    await confirmInput.fill(targetAgentName);
    await sleep(300);
  }

  const confirmButtons = confirmDialog.getByRole("button", {
    name: /^(?:đặt lại(?:\s+muse)?|reset(?:\s+muse)?|xác nhận|confirm)$/i,
  });
  const confirmCount = await confirmButtons.count().catch(() => 0);
  let clickedConfirm = false;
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

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const dialogStillOpen = await confirmDialog.isVisible().catch(() => false);
    if (!dialogStillOpen) break;
    await sleep(400);
  }

  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
  await sleep(1_000);

  return {
    reset: true,
    dryRun: false,
    agentName: targetAgentName,
    url: page.url(),
    controlsFound,
  };
}
