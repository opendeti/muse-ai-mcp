import type { Page } from "playwright-core";
import { isMuseOriginUrl, PAGE_NAVIGATION_TIMEOUT_MS } from "../config/constants.js";
import { MuseError, redactSensitiveText } from "../domain/errors.js";
import { MUSE_SELECTORS } from "./selectors.js";

const TRANSIENT_PAGE_ERROR_RE =
  /AsyncSocketException|Connection reset by peer|ERR_CONNECTION_RESET|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|\b502\b(?:\s+Bad\s+Gateway)?|\b503\b(?:\s+Service\s+Unavailable)?|\b504\b(?:\s+Gateway\s+Time-?out)?/i;
const LOGIN_URL_RE = /(?:^|\/)(?:login|signin|sign-in|auth\/login)(?:[/?#]|$)/i;
const PRE_SUBMIT_NON_RETRYABLE_CODES = new Set([
  "needs_login", "blocked_prompt", "quota_exceeded", "needs_approval", "validation_error", "account_not_found", "chat_not_found",
]);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface WaitForComposerOptions { timeoutMs?: number; museUrl?: string; recoveryUrl?: string; }
export interface TransientPageFailureResult { failed: boolean; reason?: string; blank?: boolean; }

/** Dismiss announcement modals and blocking dialogs that obscure or trap focus away from the composer. */
export async function dismissBlockingOverlays(page: Page): Promise<void> {
  const announcementSelector =
    '[data-testid="connector-announcement"], [data-connector-announcement="true"][data-state="open"], [role="dialog"][data-state="open"]';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const dialog = page.locator(announcementSelector).first();
    if ((await dialog.count().catch(() => 0)) === 0 || !(await dialog.isVisible().catch(() => false))) return;
    const closeBtn = dialog
      .locator('button[aria-label*="Đóng" i], button[aria-label*="Close" i], button[aria-label*="Dismiss" i], button:has-text("Close"), button:has-text("Dismiss"), button:has-text("Đóng")')
      .first();
    if ((await closeBtn.count().catch(() => 0)) > 0 && (await closeBtn.isVisible().catch(() => false))) {
      await closeBtn.click({ timeout: 2_000 }).catch(() => undefined);
    } else {
      await page.keyboard?.press?.("Escape").catch(() => undefined);
    }
    await sleep(250);
  }
}

/** Inspect DOM body state for empty hydration shells, gateway errors, or proxy socket resets. */
export async function hasTransientPageFailure(page: Page): Promise<TransientPageFailureResult> {
  if (page.isClosed?.()) return { failed: true, reason: "page is closed" };
  let snapshot: { text: string; length: number; readyState: string } | null = null;
  try {
    const raw = await page.evaluate(() => {
      if (typeof document === "undefined") return null;
      const text = (document.body?.innerText || "").trim();
      return { text: text.slice(0, 600), length: text.length, readyState: document.readyState || "" };
    });
    if (raw && typeof raw === "object" && typeof (raw as { length?: unknown }).length === "number") {
      snapshot = raw as { text: string; length: number; readyState: string };
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { failed: true, reason: redactSensitiveText(msg.slice(0, 160)) };
  }
  if (!snapshot) return { failed: false };
  if (snapshot.length === 0) return { failed: true, reason: "empty body", blank: true };
  const match = snapshot.text.match(TRANSIENT_PAGE_ERROR_RE);
  return match ? { failed: true, reason: match[0] } : { failed: false };
}

async function waitForComposerSettled(page: Page): Promise<void> {
  const root = page.locator(MUSE_SELECTORS.composerRoot).first();
  if (!(await root.isVisible().catch(() => false))) return;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if ((await root.getAttribute("aria-busy").catch(() => null)) !== "true") break;
    await sleep(200);
  }
}

async function checkLoggedOutAfterRecovery(page: Page): Promise<boolean> {
  const url = page.url?.() || "";
  if (LOGIN_URL_RE.test(url)) return true;
  if (!/^https?:/i.test(url)) return false;
  const probe = await page
    .evaluate(async () => {
      if (typeof fetch !== "function") return null;
      try {
        const res = await fetch("/api/auth/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
          credentials: "same-origin",
          signal: AbortSignal.timeout(10_000),
        });
        const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        return { status: res.status, ok: Boolean(body?.ok) };
      } catch {
        return null;
      }
    })
    .catch(() => null);
  return Boolean(probe && probe.status > 0 && probe.status < 500 && !probe.ok);
}

async function describePageSignal(page: Page): Promise<string> {
  const safeUrl = redactSensitiveText(page.url?.() || "unknown");
  const info = await page
    .evaluate(() => {
      if (typeof document === "undefined") return "";
      const title = (document.title || "").trim().slice(0, 80);
      const snippet = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 140);
      return `ready=${document.readyState}; title=${title}; snippet=${snippet}`;
    })
    .catch(() => "evaluate_failed");
  const infoText = typeof info === "string" ? info : "";
  return redactSensitiveText(`url=${safeUrl}${infoText ? `; ${infoText}` : ""}`);
}

async function recoverNavigation(page: Page, recoveryUrl?: string): Promise<void> {
  const currentUrl = page.url?.() || "";
  const target = recoveryUrl?.trim() || (isMuseOriginUrl(currentUrl) ? currentUrl : undefined);
  if (target) {
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: PAGE_NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
  } else if (typeof page.reload === "function") {
    await page.reload({ waitUntil: "domcontentloaded", timeout: PAGE_NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
  }
}

/** Wait for the Muse AI composer editor while clearing overlays, recovering transient failures, and detecting signed-out sessions. */
export async function waitForComposerWithRecovery(page: Page, options: WaitForComposerOptions = {}): Promise<void> {
  const totalMs = Math.max(200, options.timeoutMs ?? 45_000);
  const firstWaitMs = Math.max(100, Math.min(totalMs, Math.floor(totalMs * 0.45)));
  const secondWaitMs = Math.max(100, totalMs - firstWaitMs);
  const editor = page.locator(MUSE_SELECTORS.editor).first();

  await dismissBlockingOverlays(page);
  let lastError: unknown;
  let initialFailure = await hasTransientPageFailure(page);
  if (initialFailure.blank) {
    await sleep(300);
    initialFailure = await hasTransientPageFailure(page);
  }
  if (!initialFailure.failed) {
    try {
      await editor.waitFor({ state: "visible", timeout: firstWaitMs });
      await waitForComposerSettled(page);
      return;
    } catch (error) {
      lastError = error;
    }
    await dismissBlockingOverlays(page);
    if (await editor.isVisible().catch(() => false)) {
      await waitForComposerSettled(page);
      return;
    }
  }

  if (LOGIN_URL_RE.test(page.url?.() || "")) {
    throw new MuseError("needs_login", "Muse AI session is not signed in or has expired.", [
      "Run muse_account_login, then click Connect Muse AI in the Deti Bridge browser extension from your signed-in Chrome/Edge browser.",
    ]);
  }

  await recoverNavigation(page, options.recoveryUrl ?? options.museUrl);
  await dismissBlockingOverlays(page);
  try {
    await editor.waitFor({ state: "visible", timeout: secondWaitMs });
    await waitForComposerSettled(page);
    return;
  } catch (error) {
    lastError = error;
  }

  await dismissBlockingOverlays(page);
  if (await editor.isVisible().catch(() => false)) {
    await waitForComposerSettled(page);
    return;
  }
  if (await checkLoggedOutAfterRecovery(page)) {
    throw new MuseError("needs_login", "Muse AI session is not signed in or has expired.", [
      "Run muse_account_login, then click Connect Muse AI in the Deti Bridge browser extension from your signed-in Chrome/Edge browser.",
    ]);
  }
  const finalFailure = await hasTransientPageFailure(page);
  const signal = await describePageSignal(page);
  if (finalFailure.failed) {
    throw new MuseError(
      "browser_error",
      redactSensitiveText(`Muse AI page failed to load before the composer appeared (${finalFailure.reason ?? "transient failure"}; ${signal}).`),
      { retryable: true, suggestions: ["Retry the request or verify the proxy / network connection for this Muse account."], cause: lastError },
    );
  }
  throw new MuseError("ui_changed", redactSensitiveText(`Muse AI composer input did not become visible on the page (${signal}).`), {
    retryable: true,
    suggestions: ["Run muse_account_status or muse_dump_dom to inspect the page state."],
    cause: lastError,
  });
}

/** Identify pre-submit composer/hydration errors where refreshing the hung page session is safe once. */
export function isRecoverablePreSubmitComposerError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof MuseError) {
    if (PRE_SUBMIT_NON_RETRYABLE_CODES.has(error.code)) return false;
    if (/already holds messages|never reached Muse/i.test(error.message)) return false;
    if (error.code === "ui_changed") return true;
    if (error.code === "browser_error") {
      return (
        error.retryable ||
        /composer input did not become visible|did not open a new, empty chat|setInputFiles|input\[type="file"\]|page\.goto.*Timeout|locator\.(?:click|fill|focus).*Timeout|data-lexical-editor|data-hatch-composer|did not reach Muse AI|never reached Muse|AsyncSocketException|ERR_CONNECTION_RESET|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|\b50[234]\b|empty body|hydration|timeout|page is closed|Execution context was destroyed/i.test(
          error.message,
        )
      );
    }
    return false;
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (/needs_login|blocked_prompt|quota_exceeded|already holds messages/i.test(msg) || /never reached Muse(?! AI)/i.test(msg)) return false;
  return /composer input did not become visible|did not open a new, empty chat|setInputFiles|input\[type="file"\]|page\.goto.*Timeout|locator\.(?:click|fill|focus).*Timeout|data-lexical-editor|data-hatch-composer|did not reach Muse AI/i.test(
    msg,
  );
}

/** Execute a submit attempt and retry once on a refreshed page when composer hydration failed pre-submit. */
export async function runSubmitWithComposerRecovery<T>(options: {
  canCloseSession: boolean;
  freshUrl: string;
  openPage: () => Promise<Page>;
  closeSession: () => Promise<void>;
  submit: (page: Page) => Promise<T>;
  onRetry?: (error: unknown) => void;
}): Promise<T> {
  const page = await options.openPage();
  try {
    return await options.submit(page);
  } catch (error) {
    if (!isRecoverablePreSubmitComposerError(error)) throw error;
    options.onRetry?.(error);
    let freshPage = page;
    if (options.canCloseSession) {
      await options.closeSession().catch(() => undefined);
      freshPage = await options.openPage();
    } else {
      await page.goto(options.freshUrl, { waitUntil: "domcontentloaded", timeout: PAGE_NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
    }
    return await options.submit(freshPage);
  }
}
