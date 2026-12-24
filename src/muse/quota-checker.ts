// Live Muse AI quota probe on a Playwright page (Settings subscription RSC + DOM + alerts), plus service delegation.
import type { Page, Response as PlaywrightResponse } from "playwright-core";
import { MuseError } from "../domain/errors.js";
import { validateAccountId, validateLocalCdpUrl } from "../domain/paths.js";
import type { BrowserManager } from "../infra/browser-manager.js";
import type { MuseStore } from "../infra/store.js";
import { probeMuseAuth, requireMuseSession } from "./access-detector.js";
import {
  classifyQuotaStatus,
  extractInviteFromPayload,
  extractQuotaFromMuseRsc,
  extractQuotaFromPayload,
  mergeMuseQuota,
  parseQuotaFromText,
  type MuseInviteInfo,
  type MuseLimitBucket,
  type MuseQuotaInfo,
  type MuseQuotaStatus,
} from "./quota-parser.js";
import { MUSE_SELECTORS } from "./selectors.js";

export {
  classifyQuotaStatus,
  extractInviteFromPayload,
  extractQuotaFromMuseRsc,
  extractQuotaFromPayload,
  mergeMuseQuota,
  parseQuotaFromText,
  type MuseInviteInfo,
  type MuseLimitBucket,
  type MuseQuotaInfo,
  type MuseQuotaStatus,
};

const CANDIDATE_QUOTA_PATHS = [
  "/api/usage",
  "/api/quota",
  "/api/credits",
  "/api/limits",
  "/api/subscription",
] as const;

function isConcreteQuota(q: MuseQuotaInfo | null): q is MuseQuotaInfo {
  return Boolean(
    q &&
      (q.remaining !== null ||
        q.status === "exhausted" ||
        q.status === "unlimited" ||
        q.weeklyLimit ||
        q.temporaryLimit ||
        q.weeklyVideoLimit ||
        q.totalTokens),
  );
}

function hasDetailedLimits(q: MuseQuotaInfo | null): boolean {
  return Boolean(q && (q.weeklyLimit || q.temporaryLimit || q.weeklyVideoLimit || q.totalTokens));
}

async function openMuseSettingsDialog(page: Page): Promise<boolean> {
  const dialog = page.locator(MUSE_SELECTORS.dialog).first();
  if (await dialog.isVisible().catch(() => false)) return true;

  // Wait for hydrated editor or dock-more so click / Ctrl+, listeners are mounted.
  await page
    .locator(`${MUSE_SELECTORS.hydratedEditor}, [data-testid="hatch-dock-more"]`)
    .first()
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => undefined);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Fast path: Muse's native Settings keyboard shortcut (Ctrl+,).
    await page.keyboard.press("Control+,").catch(() => undefined);
    const openedByShortcut = await dialog
      .waitFor({ state: "visible", timeout: 1_500 })
      .then(() => true)
      .catch(() => false);
    if (openedByShortcut) return true;

    // Fallback: open dock-more popover -> click Settings menuitem (never re-clicking hatch-dock-more).
    const dockMore = page.locator('[data-testid="hatch-dock-more"]').first();
    if (await dockMore.isVisible().catch(() => false)) {
      await dockMore.click({ timeout: 3_000 }).catch(() => undefined);
      await page.waitForTimeout(350);
      const settingsItem = page
        .locator('[role="menuitem"], [data-radix-popper-content-wrapper] button, [data-radix-popper-content-wrapper] a')
        .filter({ hasText: /^(?:cài đặt|settings)(?:\s|$)/i })
        .first();
      if (await settingsItem.isVisible().catch(() => false)) {
        await settingsItem.click({ timeout: 3_000 }).catch(() => undefined);
        const openedByMenu = await dialog
          .waitFor({ state: "visible", timeout: 3_000 })
          .then(() => true)
          .catch(() => false);
        if (openedByMenu) return true;
      }
    }

    if (attempt === 0) await page.waitForTimeout(800);
  }

  return await dialog.isVisible().catch(() => false);
}

/** Fetch the signed-in account's Muse invite code from `/api/hatch/invite` on the current authenticated page. */
export async function fetchMuseInviteOnPage(page: Page): Promise<MuseInviteInfo | null> {
  const payload = await page
    .evaluate(async () => {
      try {
        const res = await fetch("/api/hatch/invite", {
          credentials: "same-origin",
          signal: AbortSignal.timeout(3_500),
        });
        if (!res.ok) return null;
        const ct = res.headers.get("content-type") ?? "";
        if (!ct.includes("json")) return null;
        return await res.json().catch(() => null);
      } catch {
        return null;
      }
    })
    .catch(() => null);
  return extractInviteFromPayload(payload);
}

/** Live page quota check for Muse AI: Settings subscription RSC -> DOM Usage block -> alert banners -> fallback endpoints + invite code. */
export async function checkMuseQuotaOnPage(
  page: Page,
  museUrl: string,
): Promise<{ quota: MuseQuotaInfo; invite?: MuseInviteInfo; viewerId?: string; url: string }> {
  let rscQuota: MuseQuotaInfo | null = null;
  let passiveQuota: MuseQuotaInfo | null = null;
  let passiveInvite: MuseInviteInfo | null = null;

  const onResponse = (res: PlaywrightResponse) => {
    const url = res.url();
    if (!/muse\.ai|meta\.ai/i.test(url)) return;
    const ct = (res.headers()["content-type"] ?? "").toLowerCase();

    // Capture Next.js RSC Server Action subscription payload (`POST https://muse.ai/`, text/x-component).
    if (ct.includes("text/x-component")) {
      void res
        .text()
        .then((body) => {
          const parsed = extractQuotaFromMuseRsc(body);
          if (parsed && (!hasDetailedLimits(rscQuota) || hasDetailedLimits(parsed))) {
            rscQuota = parsed;
          }
        })
        .catch(() => undefined);
      return;
    }

    if (!ct.includes("json")) return;
    if (/\/api\/hatch\/invite(?:[?#]|$)/i.test(url)) {
      void res
        .json()
        .then((json: unknown) => {
          const parsed = extractInviteFromPayload(json);
          if (parsed) passiveInvite = parsed;
        })
        .catch(() => undefined);
      return;
    }
    if (!/quota|credit|balance|limit|usage|plan|subscription|account|\/me\b|\/user\b/i.test(url)) return;
    void res
      .json()
      .then((json: unknown) => {
        const parsed = extractQuotaFromPayload(json);
        if (parsed && (!isConcreteQuota(passiveQuota) || hasDetailedLimits(parsed))) {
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

    // Scan any active alert/limit banner already visible on the main page (e.g. temporary limit notice).
    const pageAlertText = await page
      .evaluate((alertSel) => {
        return [...document.querySelectorAll(alertSel)]
          .map((el) => (el.textContent ?? "").trim())
          .filter(Boolean)
          .join("\n");
      }, MUSE_SELECTORS.pageErrorAlerts)
      .catch(() => "");
    const fromAlert = pageAlertText ? parseQuotaFromText(pageAlertText) : null;

    // Open Settings -> General to trigger Muse's live subscription usage RSC payload & render Usage block.
    let fromSettingsDom: MuseQuotaInfo | null = null;
    try {
      const opened = await openMuseSettingsDialog(page);
      if (opened) {
        const deadline = Date.now() + 8_000;
        let lastModalText = "";
        while (Date.now() < deadline) {
          if (hasDetailedLimits(rscQuota)) break;
          lastModalText = await page
            .evaluate((dialogSel) => {
              const dlg = document.querySelector(dialogSel) as HTMLElement | null;
              return (dlg?.innerText ?? dlg?.textContent ?? "").slice(0, 4000);
            }, MUSE_SELECTORS.dialog)
            .catch(() => "");
          const candidateDom = lastModalText ? parseQuotaFromText(lastModalText) : null;
          if (hasDetailedLimits(candidateDom)) {
            fromSettingsDom = candidateDom;
            // Wait a brief beat for the RSC payload if it is in flight, then exit.
            await page.waitForTimeout(350);
            break;
          }
          await page.waitForTimeout(250);
        }
        if (!fromSettingsDom && lastModalText) {
          fromSettingsDom = parseQuotaFromText(lastModalText);
        }
      }
    } finally {
      await page.keyboard.press("Escape").catch(() => undefined);
    }

    const resolveInvite = async (): Promise<MuseInviteInfo | null> =>
      passiveInvite ?? (await fetchMuseInviteOnPage(page));

    const primary = rscQuota ?? (hasDetailedLimits(fromSettingsDom) ? fromSettingsDom : null);
    if (primary) {
      const invite = await resolveInvite();
      const merged = mergeMuseQuota(mergeMuseQuota(primary, fromSettingsDom), fromAlert);
      return {
        quota: merged,
        ...(invite ? { invite } : {}),
        ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
        url: probe.url,
      };
    }

    if (isConcreteQuota(passiveQuota)) {
      const invite = await resolveInvite();
      return {
        quota: mergeMuseQuota(passiveQuota, fromAlert),
        ...(invite ? { invite } : {}),
        ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
        url: probe.url,
      };
    }

    if (isConcreteQuota(fromSettingsDom)) {
      const invite = await resolveInvite();
      return {
        quota: mergeMuseQuota(fromSettingsDom, fromAlert),
        ...(invite ? { invite } : {}),
        ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
        url: probe.url,
      };
    }

    if (isConcreteQuota(fromAlert)) {
      const invite = await resolveInvite();
      return {
        quota: fromAlert,
        ...(invite ? { invite } : {}),
        ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
        url: probe.url,
      };
    }

    // Fallback same-origin API probes in case Muse adds REST usage endpoints.
    const apiPayloads = await page
      .evaluate(async (paths: readonly string[]) => {
        const out: unknown[] = [];
        for (const p of paths) {
          try {
            const r = await fetch(p, { credentials: "same-origin", signal: AbortSignal.timeout(3_000) });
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

    const invite = await resolveInvite();
    for (const payload of apiPayloads) {
      const parsed = extractQuotaFromPayload(payload);
      if (isConcreteQuota(parsed)) {
        return {
          quota: parsed,
          ...(invite ? { invite } : {}),
          ...(probe.viewerId ? { viewerId: probe.viewerId } : {}),
          url: probe.url,
        };
      }
    }

    return {
      quota: passiveQuota ?? {
        remaining: null, total: null, used: null, checkedAt: Date.now(),
        status: "unknown", source: "auth_check", rawSummary: "Session active", error: null,
      },
      ...(invite ? { invite } : {}),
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
): Promise<{ accountId: string; quota: MuseQuotaInfo; inviteCode?: string; invite?: MuseInviteInfo }> {
  const account = await store.requireAccount(accountId);
  return browsers.runExclusive(account.id, async () => {
    const page = await browsers.pageFor(account.id);
    const { quota, invite, viewerId, url } = await checkMuseQuotaOnPage(page, museUrl);
    if (quota.status === "auth_error") {
      await store.markAccountStatus(account.id, "needs_login", { lastLoginUrl: url });
      await store.setAccountQuota(account.id, quota);
    } else if (quota.status !== "check_failed") {
      await store.markAccountStatus(account.id, "connected", {
        ...(viewerId ? { viewerId } : {}),
        ...(invite ? { invite } : {}),
        lastLoginUrl: url,
      });
      await store.setAccountQuota(account.id, quota);
    }
    const effectiveInvite = invite ?? account.invite;
    return {
      accountId: account.id,
      quota,
      ...(effectiveInvite ? { inviteCode: effectiveInvite.code, invite: effectiveInvite } : account.inviteCode ? { inviteCode: account.inviteCode } : {}),
    };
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
