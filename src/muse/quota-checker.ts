// Live Muse AI quota probe on a Playwright page, plus service delegation for quota check and CDP attach.
import type { Page, Response as PlaywrightResponse } from "playwright-core";
import { MuseError } from "../domain/errors.js";
import { validateAccountId, validateLocalCdpUrl } from "../domain/paths.js";
import type { BrowserManager } from "../infra/browser-manager.js";
import type { MuseStore } from "../infra/store.js";
import { probeMuseAuth, requireMuseSession } from "./access-detector.js";
import {
  classifyQuotaStatus,
  extractQuotaFromPayload,
  parseQuotaFromText,
  type MuseQuotaInfo,
  type MuseQuotaStatus,
} from "./quota-parser.js";

export { classifyQuotaStatus, extractQuotaFromPayload, parseQuotaFromText, type MuseQuotaInfo, type MuseQuotaStatus };

const CANDIDATE_QUOTA_PATHS = [
  "/api/usage",
  "/api/quota",
  "/api/credits",
  "/api/limits",
  "/api/subscription",
  "/api/account",
  "/api/me",
  "/api/user",
] as const;

function isConcreteQuota(q: MuseQuotaInfo | null): q is MuseQuotaInfo {
  return Boolean(q && (q.remaining !== null || q.status === "exhausted" || q.status === "unlimited"));
}

/** Live page quota check for Muse AI: passive network listener -> auth probe -> same-origin API probes -> DOM/Settings scan. */
export async function checkMuseQuotaOnPage(
  page: Page,
  museUrl: string,
): Promise<{ quota: MuseQuotaInfo; viewerId?: string; url: string }> {
  let passiveQuota: MuseQuotaInfo | null = null;
  const onResponse = (res: PlaywrightResponse) => {
    const url = res.url();
    if (!/muse\.ai|meta\.ai/i.test(url)) return;
    if (!/quota|credit|balance|limit|usage|plan|subscription|account|\/me\b|\/user\b/i.test(url)) return;
    const ct = res.headers()["content-type"] ?? "";
    if (!ct.includes("json")) return;
    void res
      .json()
      .then((json: unknown) => {
        const parsed = extractQuotaFromPayload(json);
        if (parsed && (!isConcreteQuota(passiveQuota) || isConcreteQuota(parsed))) {
          passiveQuota = parsed;
        }
      })
      .catch(() => undefined);
  };

  page.on("response", onResponse);
  try {
    const probe = await probeMuseAuth(page, museUrl);
    const answered = probe.status > 0 && probe.status < 500;
    if (!probe.ok && !answered) {
      return {
        quota: {
          remaining: null, total: null, used: null, checkedAt: Date.now(),
          status: "check_failed", source: "auth_check", rawSummary: null, error: probe.error ?? `HTTP ${probe.status}`,
        },
        url: probe.url,
      };
    }
    if (!probe.ok && answered) {
      return {
        quota: {
          remaining: null, total: null, used: null, checkedAt: Date.now(),
          status: "auth_error", source: "auth_check", rawSummary: null, error: "Muse AI session is not signed in or has expired.",
        },
        url: probe.url,
      };
    }

    if (isConcreteQuota(passiveQuota)) {
      return { quota: passiveQuota, ...(probe.viewerId ? { viewerId: probe.viewerId } : {}), url: probe.url };
    }

    const apiPayloads = await page
      .evaluate(async (paths: readonly string[]) => {
        const out: unknown[] = [];
        for (const p of paths) {
          try {
            const r = await fetch(p, { credentials: "same-origin", signal: AbortSignal.timeout(4_000) });
            if (!r.ok) continue;
            const ct = r.headers.get("content-type") ?? "";
            if (!ct.includes("json")) continue;
            const json = await r.json().catch(() => null);
            if (json && typeof json === "object") out.push(json);
          } catch {
            // Ignore missing or timed-out candidate endpoint.
          }
        }
        return out;
      }, CANDIDATE_QUOTA_PATHS)
      .catch(() => [] as unknown[]);

    for (const payload of apiPayloads) {
      const parsed = extractQuotaFromPayload(payload);
      if (isConcreteQuota(parsed)) {
        return { quota: parsed, ...(probe.viewerId ? { viewerId: probe.viewerId } : {}), url: probe.url };
      }
    }

    const domText = await page
      .evaluate(() => {
        const alerts = [...document.querySelectorAll('[role="alert"], [class*="quota"], [class*="credit"], [class*="banner"]')]
          .map((el) => (el.textContent ?? "").trim())
          .filter(Boolean);
        return [...alerts, (document.body?.innerText ?? "").slice(0, 4000)].join("\n");
      })
      .catch(() => "");
    const fromDom = parseQuotaFromText(domText);
    if (isConcreteQuota(fromDom)) {
      return { quota: fromDom, ...(probe.viewerId ? { viewerId: probe.viewerId } : {}), url: probe.url };
    }

    // Best-effort Settings modal probe for Usage/Subscription/Credits tabs, always closed with Escape.
    const settingsBtn = page.locator('button[aria-label*="Settings" i], button:has-text("Settings")').first();
    if (await settingsBtn.isVisible().catch(() => false)) {
      try {
        await settingsBtn.click({ timeout: 2_000 }).catch(() => undefined);
        await page.waitForTimeout(500);
        const tab = page
          .locator('button, [role="tab"], a')
          .filter({ hasText: /usage|subscription|account|credits|billing/i })
          .first();
        if (await tab.isVisible().catch(() => false)) {
          await tab.click({ timeout: 2_000 }).catch(() => undefined);
          await page.waitForTimeout(500);
        }
        const modalText = await page
          .evaluate(() => (document.querySelector('[role="dialog"]')?.textContent ?? document.body?.innerText ?? "").slice(0, 4000))
          .catch(() => "");
        const fromSettings = parseQuotaFromText(modalText);
        if (isConcreteQuota(fromSettings)) {
          return { quota: fromSettings, ...(probe.viewerId ? { viewerId: probe.viewerId } : {}), url: probe.url };
        }
      } finally {
        await page.keyboard.press("Escape").catch(() => undefined);
      }
    }

    return {
      quota: passiveQuota ?? {
        remaining: null, total: null, used: null, checkedAt: Date.now(),
        status: "unknown", source: "auth_check", rawSummary: "Session active", error: null,
      },
      ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
      url: probe.url,
    };
  } finally {
    page.off("response", onResponse);
  }
}

/** Delegate helper for `MuseService.checkAccountQuota` (keeps `muse-service.ts` under ADR 0005 line cap). */
export async function runMuseAccountQuotaCheck(
  store: MuseStore,
  browsers: BrowserManager,
  museUrl: string,
  accountId?: string,
): Promise<{ accountId: string; quota: MuseQuotaInfo }> {
  const account = await store.requireAccount(accountId);
  return browsers.runExclusive(account.id, async () => {
    const page = await browsers.pageFor(account.id);
    const { quota, viewerId, url } = await checkMuseQuotaOnPage(page, museUrl);
    if (quota.status === "auth_error") {
      await store.markAccountStatus(account.id, "needs_login", { lastLoginUrl: url });
    } else if (quota.status !== "check_failed") {
      await store.markAccountStatus(account.id, "connected", {
        ...(viewerId ? { viewerId } : {}),
        lastLoginUrl: url,
      });
    }
    return { accountId: account.id, quota };
  });
}

/** Verify live Muse session on `page`, promoting unverified accounts to `connected` or demoting signed-out accounts to `needs_login`. */
export async function verifyAndSyncMuseSession(
  store: MuseStore,
  account: { id: string; connectionStatus?: string },
  page: Page,
  museUrl: string,
  checkFn: (p: Page, u: string) => Promise<{ ok: boolean; viewerId?: string; url: string }> = requireMuseSession,
): Promise<void> {
  try {
    const probe = await checkFn(page, museUrl);
    if (probe.ok && account.connectionStatus !== "connected") {
      await store.markAccountStatus(account.id, "connected", {
        ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
        lastLoginUrl: probe.url,
      });
    }
  } catch (err) {
    if (err instanceof MuseError && err.code === "needs_login") {
      await store.markAccountStatus(account.id, "needs_login").catch(() => undefined);
    }
    throw err;
  }
}

/** Delegate helper for `MuseService.attachBrowser` (local CDP/GPMLogin attach with optional live auth check). */
export async function runMuseAttachBrowser(
  store: MuseStore,
  browsers: BrowserManager,
  museUrl: string,
  o: { accountId?: string; label?: string; cdpUrl: string; gpmProfile?: string; syncOnly?: boolean },
): Promise<{ accountId: string; status: "connected" | "connecting" }> {
  const cdpUrl = validateLocalCdpUrl(o.cdpUrl);
  const probe = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(3_000) }).catch(() => null);
  if (!probe?.ok) {
    throw new MuseError("browser_error", `The browser this account is attached to does not answer at ${cdpUrl}.`);
  }
  const accountId = o.accountId ? validateAccountId(o.accountId) : "default";
  browsers.invalidateExternalHandle(accountId);
  const acc = await store.ensureAccount(accountId, o.label, {
    browserMode: "attach_cdp",
    cdpUrl,
    ...(o.gpmProfile?.trim() ? { gpmProfile: o.gpmProfile.trim() } : {}),
  });
  if (o.syncOnly) {
    return { accountId, status: acc.connectionStatus === "connected" ? "connected" : "connecting" };
  }
  return browsers.runExclusive(accountId, async () => {
    const page = await browsers.pageFor(accountId);
    const auth = await probeMuseAuth(page, museUrl);
    if (auth.ok) {
      await store.markAccountStatus(accountId, "connected", {
        ...(auth.viewerId ? { viewerId: auth.viewerId } : {}),
        lastLoginUrl: auth.url,
      });
      return { accountId, status: "connected" as const };
    }
    if (auth.status > 0 && auth.status < 500) {
      await store.markAccountStatus(accountId, "needs_login", { lastLoginUrl: auth.url });
      throw new MuseError(
        "needs_login",
        "The attached browser is not signed in to Muse AI. Sign in to https://muse.ai in that GPMLogin profile first.",
      );
    }
    return { accountId, status: "connecting" as const };
  });
}
