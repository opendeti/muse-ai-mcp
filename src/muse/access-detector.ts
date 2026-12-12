import type { Page } from "playwright-core";
import { isMuseOriginUrl, PAGE_NAVIGATION_TIMEOUT_MS } from "../config/constants.js";
import { MuseError } from "../domain/errors.js";
import { MUSE_SELECTORS } from "./selectors.js";

export interface MuseAuthProbe {
  ok: boolean;
  status: number;
  viewerId?: string;
  composerReady: boolean;
  url: string;
  error?: string;
}

export async function navigateToMuse(page: Page, museUrl: string): Promise<void> {
  if (!isMuseOriginUrl(page.url())) {
    await page.goto(museUrl, {
      waitUntil: "domcontentloaded",
      timeout: PAGE_NAVIGATION_TIMEOUT_MS,
    });
    return;
  }

  const needsReload = await page
    .evaluate(() => {
      const text = (document.body?.innerText || "").trim();
      if (!text) return true;
      return /AsyncSocketException|Connection reset by peer|ERR_CONNECTION_RESET|502 Bad Gateway|503 Service Unavailable/i.test(
        text.slice(0, 300),
      );
    })
    .catch(() => true);

  if (needsReload) {
    await page.goto(museUrl, {
      waitUntil: "domcontentloaded",
      timeout: PAGE_NAVIGATION_TIMEOUT_MS,
    });
  }
}

export async function probeMuseAuth(page: Page, museUrl: string): Promise<MuseAuthProbe> {
  await navigateToMuse(page, museUrl);

  const auth: { status: number; ok: boolean; viewerId?: string; error?: string } = await page
    .evaluate(async (): Promise<{ status: number; ok: boolean; viewerId?: string; error?: string }> => {
      try {
        const res = await fetch("/api/auth/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
          credentials: "same-origin",
          // a check that gets no answer (a proxy that hangs) ends: it never holds the account's browser for good
          signal: AbortSignal.timeout(20_000),
        });
        const body = (await res.json().catch(() => null)) as { ok?: boolean; viewer_id?: string } | null;
        return {
          status: res.status,
          ok: Boolean(body?.ok),
          ...(body?.viewer_id ? { viewerId: String(body.viewer_id) } : {}),
        };
      } catch (error) {
        return {
          status: 0,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })
    .catch((error: unknown) => ({
      status: 0,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }));

  const composerReady = await page
    .locator(MUSE_SELECTORS.editor)
    .first()
    .isVisible()
    .catch(() => false);

  return {
    ok: auth.ok,
    status: auth.status,
    ...(auth.viewerId ? { viewerId: auth.viewerId } : {}),
    composerReady,
    url: page.url(),
    ...(auth.error ? { error: auth.error } : {}),
  };
}

/** Muse answered the check (it is reachable): only then does `ok: false` mean signed out. */
function answered(probe: MuseAuthProbe): boolean {
  return probe.status > 0 && probe.status < 500;
}

export async function requireMuseSession(page: Page, museUrl: string): Promise<MuseAuthProbe> {
  let probe = await probeMuseAuth(page, museUrl);
  if (!probe.ok && !answered(probe)) {
    // no answer (a timeout, a network or proxy failure, Muse's own 5xx): the page is loaded again and asked once more
    await page.goto(museUrl, { waitUntil: "domcontentloaded", timeout: PAGE_NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
    probe = await probeMuseAuth(page, museUrl);
  }
  if (!probe.ok && !answered(probe)) {
    // not a sign-out: Muse could not be reached — the step is tried again later, the account stays signed in
    throw new MuseError(
      "browser_error",
      `Muse AI did not answer the session check in time (${probe.error ?? `HTTP ${probe.status}`}): a network timeout, not a sign-out — try again.`,
    );
  }
  if (!probe.ok) {
    throw new MuseError(
      "needs_login",
      "Muse AI session is not signed in or has expired.",
      [
        "Run muse_account_login, then click Connect Muse AI in the Deti Bridge browser extension from your signed-in Chrome/Edge browser.",
      ],
    );
  }
  return probe;
}
