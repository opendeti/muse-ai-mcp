import type { Page } from "playwright";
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

export async function requireMuseSession(page: Page, museUrl: string): Promise<MuseAuthProbe> {
  const probe = await probeMuseAuth(page, museUrl);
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
