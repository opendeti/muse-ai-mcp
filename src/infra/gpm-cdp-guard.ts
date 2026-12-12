// Strict external CDP / GPMLogin guard helpers and cookie normalization for Muse AI BrowserManager.
// Ensures GPM-bound accounts never reuse stale CDP handles and never fall back to direct managed Chromium.
import type { BrowserContext } from "playwright-core";
import { MuseError } from "../domain/errors.js";
import { validateLocalCdpUrl } from "../domain/paths.js";
import type { AccountRecord, TransferredCookie } from "../domain/types.js";

export interface ExternalCdpHandleLike {
  browser: { isConnected(): boolean };
  page: { isClosed(): boolean };
  cdpUrl?: string;
  external?: boolean;
}

/** Returns true when this Muse AI account must connect exclusively through an external CDP / GPMLogin browser. */
export function isExternalCdpAccount(
  account: Pick<AccountRecord, "browserMode" | "gpmProfile">,
): boolean {
  return account.browserMode === "attach_cdp" || Boolean(account.gpmProfile?.trim());
}

/**
 * Validates and returns the loopback CDP endpoint required by an external/GPMLogin Muse AI account.
 * Throws a `browser_error` (never falls back to launching local managed Chromium) when `cdpUrl` is missing.
 */
export function assertExternalCdpUrl(
  account: Pick<AccountRecord, "id" | "cdpUrl" | "gpmProfile" | "browserMode">,
): string {
  const rawCdp = account.cdpUrl?.trim();
  if (!rawCdp) {
    const gpm = account.gpmProfile?.trim();
    if (gpm) {
      throw new MuseError(
        "browser_error",
        `Muse AI account '${account.id}' is bound to GPMLogin profile '${gpm}' and has no live CDP endpoint; start GPMLogin and attach it instead of launching direct Chrome.`,
      );
    }
    throw new MuseError("browser_error", `Account '${account.id}' uses attach_cdp but has no cdpUrl.`);
  }
  return validateLocalCdpUrl(rawCdp);
}

/**
 * Checks whether an in-memory external CDP handle still belongs to the account's current `cdpUrl`
 * and remains connected with an open page.
 */
export function isExternalHandleReusable(
  handle: ExternalCdpHandleLike | undefined,
  account: Pick<AccountRecord, "cdpUrl">,
): boolean {
  if (!handle || !handle.external) return false;
  if (!handle.browser.isConnected() || handle.page.isClosed()) return false;
  const targetCdp = account.cdpUrl?.trim();
  if (!targetCdp || !handle.cdpUrl) return false;
  return handle.cdpUrl === targetCdp;
}

/** Normalize transferred or CDP-exported cookies for Playwright `context.addCookies()`. */
export function normalizeTransferredCookies(
  cookies: ReadonlyArray<TransferredCookie | Record<string, unknown>>,
): Array<Parameters<BrowserContext["addCookies"]>[0][number]> {
  const out: Array<Parameters<BrowserContext["addCookies"]>[0][number]> = [];
  for (const raw of cookies) {
    if (!raw || typeof raw !== "object") continue;
    const cookie = raw as Partial<TransferredCookie> & { expires?: number };
    const name = typeof cookie.name === "string" ? cookie.name.trim() : "";
    const value = typeof cookie.value === "string" ? cookie.value : "";
    const domain = typeof cookie.domain === "string" ? cookie.domain.trim() : "";
    if (!name || !domain) continue;

    const secure = typeof cookie.secure === "boolean" ? cookie.secure : true;
    const rawSameSite = typeof cookie.sameSite === "string" ? cookie.sameSite.toLowerCase() : "";
    const sameSite: "Strict" | "Lax" | "None" =
      rawSameSite === "strict"
        ? "Strict"
        : (rawSameSite === "no_restriction" || rawSameSite === "none") && secure
          ? "None"
          : "Lax";
    const expiry =
      typeof cookie.expirationDate === "number" && cookie.expirationDate > 0
        ? cookie.expirationDate
        : typeof cookie.expires === "number" && cookie.expires > 0
          ? cookie.expires
          : undefined;
    const common = {
      name,
      value,
      secure,
      httpOnly: typeof cookie.httpOnly === "boolean" ? cookie.httpOnly : false,
      sameSite,
      ...(expiry !== undefined ? { expires: expiry } : {}),
    };
    const cookiePath = typeof cookie.path === "string" && cookie.path ? cookie.path : "/";
    const isHostOnly =
      cookie.hostOnly === true ||
      name.startsWith("__Host-") ||
      (cookie.hostOnly !== false && !domain.startsWith("."));
    if (isHostOnly) {
      const host = domain.replace(/^\./, "");
      const scheme = secure ? "https" : "http";
      out.push({ ...common, url: `${scheme}://${host}${cookiePath}` });
    } else {
      out.push({ ...common, domain, path: cookiePath });
    }
  }
  return out;
}
