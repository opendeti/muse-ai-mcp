// Pure Muse AI quota parsers for JSON/RSC subscription payloads and Settings/page DOM text (EN + VI).

export type MuseQuotaStatus =
  | "available"
  | "low"
  | "exhausted"
  | "unlimited"
  | "unknown"
  | "auth_error"
  | "check_failed";

export interface MuseLimitBucket {
  label?: string | null;
  percentUsed?: number | null;
  remaining?: number | null;
  total?: number | null;
  used?: number | null;
  unit?: string | null;
  resetAt?: string | null;
  status?: MuseQuotaStatus | null;
  rawText?: string | null;
}

export interface MuseInviteInfo {
  code: string;
  state?: string | null;
  useCount?: number | null;
  maxUses?: number | null;
  usesLeft?: number | null;
  hasRedeemedInviteCode?: boolean | null;
  inviteLink?: string | null;
  checkedAt?: number;
}

/** Parse Muse's `/api/hatch/invite` JSON payload into normalized invite code metadata. */
export function extractInviteFromPayload(payload: unknown, now = Date.now()): MuseInviteInfo | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;
  const rawCode = typeof obj.code === "string" ? obj.code.trim() : "";
  if (!rawCode || rawCode.length > 64) return null;

  const state = typeof obj.invite_state === "string" && obj.invite_state.trim()
    ? obj.invite_state.trim()
    : typeof obj.state === "string" && obj.state.trim()
      ? obj.state.trim()
      : null;
  const useCount = toFiniteNumber(obj.use_count ?? obj.useCount);
  const maxUses = toFiniteNumber(obj.max_uses ?? obj.maxUses);
  const explicitUsesLeft = toFiniteNumber(obj.uses_left ?? obj.usesLeft);
  const usesLeft =
    explicitUsesLeft !== null
      ? explicitUsesLeft
      : maxUses !== null && useCount !== null
        ? Math.max(0, maxUses - useCount)
        : null;
  const hasRedeemedInviteCode =
    typeof obj.has_redeemed_invite_code === "boolean"
      ? obj.has_redeemed_invite_code
      : typeof obj.hasRedeemedInviteCode === "boolean"
        ? obj.hasRedeemedInviteCode
        : null;
  const inviteLink =
    typeof obj.invite_link === "string" && obj.invite_link.trim()
      ? obj.invite_link.trim()
      : typeof obj.inviteLink === "string" && obj.inviteLink.trim()
        ? obj.inviteLink.trim()
        : null;

  return {
    code: rawCode,
    state,
    useCount,
    maxUses,
    usesLeft,
    hasRedeemedInviteCode,
    inviteLink,
    checkedAt: now,
  };
}

export interface MuseQuotaInfo {
  remaining: number | null;
  total: number | null;
  used: number | null;
  unit?: string | null;
  plan?: string | null;
  resetAt?: string | null;
  checkedAt: number;
  status: MuseQuotaStatus;
  source: "api" | "dom" | "runtime_limit" | "auth_check";
  rawSummary?: string | null;
  error?: string | null;
  /** Weekly plan usage limit (e.g. "Weekly limit resets on Dec 28 · 63% used"). */
  weeklyLimit?: MuseLimitBucket | null;
  /** Temporary / short-term / burst / cooldown limit (blocks image & video temporarily). */
  temporaryLimit?: MuseLimitBucket | null;
  /** Weekly 7-day video generation limit (video blocked, image generation still works). */
  weeklyVideoLimit?: MuseLimitBucket | null;
  /** Total / additional token pool (e.g. "Additional tokens · 0% used (1B tokens left)"). */
  totalTokens?: MuseLimitBucket | null;
}

const REMAINING_KEYS = new Set([
  "remaining", "remaining_credits", "remainingcredits", "credits_remaining", "creditsremaining",
  "credit_balance", "creditbalance", "balance", "available", "available_credits", "availablecredits",
  "generations_remaining", "generationsremaining", "quota_remaining", "quotaremaining", "left",
]);
const TOTAL_KEYS = new Set([
  "total", "total_credits", "totalcredits", "limit", "quota", "quota_limit", "quotalimit",
  "monthly_limit", "monthlylimit", "daily_limit", "dailylimit", "max", "max_credits", "maxcredits",
  "allowance", "cap",
]);
const USED_KEYS = new Set([
  "used", "used_credits", "usedcredits", "credits_used", "creditsused", "consumed", "spent",
  "usage_count", "usagecount",
]);
const PLAN_KEYS = new Set(["plan", "plan_name", "planname", "tier", "subscription_tier", "subscriptiontier", "subscription_plan"]);
const RESET_KEYS = new Set(["reset_at", "resetat", "resets_at", "resetsat", "next_reset", "nextreset", "renewal_at", "period_end"]);
const UNLIMITED_KEYS = new Set(["unlimited", "is_unlimited", "isunlimited"]);
const EXHAUSTED_KEYS = new Set(["exhausted", "is_exhausted", "limit_reached", "limitreached", "quota_exceeded", "out_of_credits"]);

const TEMPORARY_LIMIT_RE =
  /\b(?:temporary|temporarily|short[\s_-]?term|hourly|session|burst|cooldown|rate[\s_-]?limit|tam\s*thoi|gioi\s*han\s*tam\s*thoi|han\s*muc\s*tam\s*thoi|\d+\s*(?:h|hr|hrs|hour|hours|gio|m|min|mins|minute|minutes|phut)\s+limit)\b/i;
const WEEKLY_LIMIT_RE = /\b(?:weekly|7[\s-]?day|week|hang\s*tuan|tuan)\b/i;
const WEEKLY_VIDEO_LIMIT_RE =
  /\b(?:weekly\s+video(?:\s+generation)?\s+limit|video(?:\s+generation)?\s+limit\s+for\s+the\s+last\s+7\s*days?|reached\s+(?:your|the)\s+weekly\s+video|gioi\s*han\s*(?:tao\s*)?video\s*(?:hang\s*)?tuan|gioi\s*han\s*video\s*7\s*ngay|het\s*luot\s*(?:tao\s*)?video\s*(?:trong\s*)?tuan)\b/i;

function foldAscii(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\u0110\u0111]/g, "d");
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function toResetIso(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim().slice(0, 80);
  if (typeof value === "number" && Number.isFinite(value) && value > 1_000_000_000) {
    const ms = value > 1_000_000_000_000 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  return null;
}

/** Parse compact human counts in EN & VI: "1B", "500M", "12.5K", "1,5 ty", "500 trieu", "1,250". */
export function parseCompactTokenCount(raw: string): number | null {
  const folded = foldAscii(raw).trim().toLowerCase();
  const m = folded.match(/^(\d[\d.,]*)\s*(b|m|k|ty|trieu|tr|nghin|ngan)?$/i);
  if (!m) return null;
  const suffix = (m[2] ?? "").toLowerCase();
  let numStr = m[1]!;
  // Vietnamese decimal comma when paired with a scale suffix (e.g. "1,5 ty", "2,5 trieu", "1,2B").
  if (suffix && /^\d+,\d+$/.test(numStr)) {
    numStr = numStr.replace(",", ".");
  } else {
    numStr = numStr.replace(/,/g, "");
  }
  const base = Number(numStr);
  if (!Number.isFinite(base) || base < 0) return null;
  const mult =
    suffix === "b" || suffix === "ty"
      ? 1_000_000_000
      : suffix === "m" || suffix === "trieu" || suffix === "tr"
        ? 1_000_000
        : suffix === "k" || suffix === "nghin" || suffix === "ngan"
          ? 1_000
          : 1;
  return Math.round(base * mult);
}

/** Format large token counts compactly (e.g. 1_000_000_000 -> "1B", 250_000_000 -> "250M"). */
export function formatCompactTokenCount(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${Number((value / 1_000_000_000).toFixed(2))}B`;
  if (abs >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (abs >= 10_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return String(Math.round(value));
}

function classifyPercentStatus(percentUsed: number | null, quotaStatusRaw?: string | null, stateRaw?: string | null): MuseQuotaStatus {
  const qs = (quotaStatusRaw ?? "").trim().toUpperCase();
  const st = (stateRaw ?? "").trim().toUpperCase();
  if (qs === "UNLIMITED" || st === "UNLIMITED") return "unlimited";
  if (
    qs === "EXHAUSTED" ||
    qs === "DEPLETED" ||
    qs === "LIMIT_REACHED" ||
    qs === "EXCEEDED" ||
    st === "EXHAUSTED" ||
    st === "RATE_LIMITED" ||
    st === "TEMPORARILY_LIMITED" ||
    (percentUsed !== null && percentUsed >= 100)
  ) {
    return "exhausted";
  }
  if (qs === "LOW" || qs === "WARNING" || (percentUsed !== null && percentUsed >= 80)) {
    return "low";
  }
  if (qs === "SUFFICIENT" || qs === "OK" || qs === "AVAILABLE" || (percentUsed !== null && percentUsed < 80)) {
    return "available";
  }
  return "unknown";
}

export function classifyQuotaStatus(opts: {
  remaining: number | null;
  total: number | null;
  unlimited?: boolean;
  exhaustedHint?: boolean;
}): MuseQuotaStatus {
  if (opts.unlimited) return "unlimited";
  if (opts.remaining === 0 || opts.exhaustedHint) return "exhausted";
  if (opts.remaining !== null && opts.remaining > 0) {
    if (opts.remaining <= 3 || (opts.total !== null && opts.total > 0 && opts.remaining / opts.total <= 0.2)) {
      return "low";
    }
    return "available";
  }
  return "unknown";
}

function buildSummary(remaining: number | null, total: number | null, unit: string | null, status: MuseQuotaStatus): string {
  const u = unit || "credits";
  if (status === "unlimited") return `Unlimited ${u}`;
  if (remaining !== null && total !== null) return `${formatCompactTokenCount(remaining)}/${formatCompactTokenCount(total)} ${u}`;
  if (remaining !== null) return `${formatCompactTokenCount(remaining)} ${u} remaining`;
  if (status === "exhausted") return `0 ${u} remaining`;
  return "Quota unknown";
}

function formatShortReset(resetAt: string | null | undefined, subtitle?: string | null): string | null {
  if (subtitle) {
    const ascii = foldAscii(subtitle);
    const en = ascii.match(/\bresets?\s+(?:on|in|at)\s+([A-Za-z0-9:,\-\/\s]{2,32})/i);
    if (en) return en[1]!.trim();
    const vi = ascii.match(/\b(?:dat\s+lai|lam\s+moi)\s+(?:vao|sau|luc)\s+([A-Za-z0-9:,\-\/\s]{2,32})/i);
    if (vi) return vi[1]!.trim();
  }
  if (!resetAt) return null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(resetAt)) return resetAt.slice(0, 10);
  return resetAt;
}

export function buildStructuredMuseSummary(opts: {
  weeklyLimit?: MuseLimitBucket | null;
  temporaryLimit?: MuseLimitBucket | null;
  weeklyVideoLimit?: MuseLimitBucket | null;
  totalTokens?: MuseLimitBucket | null;
  fallbackRemaining: number | null;
  fallbackTotal: number | null;
  fallbackUnit: string | null;
  status: MuseQuotaStatus;
}): string {
  const parts: string[] = [];
  const wk = opts.weeklyLimit;
  if (wk) {
    const pct = wk.percentUsed !== null && wk.percentUsed !== undefined ? `${Math.round(wk.percentUsed)}% used` : wk.status ?? "checked";
    const rst = formatShortReset(wk.resetAt, wk.rawText);
    parts.push(`Weekly: ${pct}${rst ? ` (resets ${rst})` : ""}`);
  }
  const tmp = opts.temporaryLimit;
  if (tmp) {
    const pct =
      tmp.percentUsed !== null && tmp.percentUsed !== undefined
        ? `${Math.round(tmp.percentUsed)}% used`
        : tmp.status === "exhausted"
          ? "limited"
          : tmp.status ?? "OK";
    const rst = formatShortReset(tmp.resetAt, tmp.rawText);
    parts.push(`Temp: ${pct}${rst ? ` (resets ${rst})` : ""}`);
  }
  const vid = opts.weeklyVideoLimit;
  if (vid && vid.status === "exhausted") {
    const rst = formatShortReset(vid.resetAt, vid.rawText);
    parts.push(`Video weekly: limit reached (images OK)${rst ? ` (resets ${rst})` : ""}`);
  }
  const tok = opts.totalTokens;
  if (tok) {
    const leftText =
      tok.remaining !== null && tok.remaining !== undefined
        ? `${formatCompactTokenCount(tok.remaining)} left`
        : tok.rawText ?? "checked";
    const pct = tok.percentUsed !== null && tok.percentUsed !== undefined ? ` (${Math.round(tok.percentUsed)}% used)` : "";
    parts.push(`Tokens: ${leftText}${pct}`);
  }
  if (parts.length > 0) return parts.join(" · ");
  return buildSummary(opts.fallbackRemaining, opts.fallbackTotal, opts.fallbackUnit, opts.status);
}

/** Parse percentage in EN or VI ("63% used", "63% da dung", "Da dung 63%", "Da su dung 63%"). */
export function parsePercentFromLabel(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ascii = foldAscii(raw);
  const m =
    ascii.match(/(\d+(?:[.,]\d+)?)\s*%\s*(?:used|da\s+dung|da\s+su\s+dung)/i) ??
    ascii.match(/(?:used|da\s+dung|da\s+su\s+dung)\s*(\d+(?:[.,]\d+)?)\s*%/i);
  if (!m) return null;
  const n = Number(m[1]!.replace(",", "."));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function parseLimitBucketObject(
  node: Record<string, unknown>,
  defaultLabel: string,
  subtitleHint?: string | null,
): MuseLimitBucket | null {
  const percentUsed =
    toFiniteNumber(node.percentUsed ?? node.percent_used ?? node.usedPercent ?? node.used_percent) ??
    parsePercentFromLabel(typeof node.valueLabel === "string" ? node.valueLabel : null);
  const remaining = toFiniteNumber(node.remaining ?? node.balance ?? node.left);
  const total = toFiniteNumber(node.total ?? node.limit ?? node.cap);
  const used = toFiniteNumber(node.used ?? node.consumed);
  const resetAt = toResetIso(node.resetsAt ?? node.resets_at ?? node.resetAt ?? node.reset_at);
  const quotaStatusRaw = typeof node.quotaStatus === "string" ? node.quotaStatus : typeof node.status === "string" ? node.status : null;
  const stateRaw = typeof node.state === "string" ? node.state : null;
  const rawText =
    typeof node.subtitle === "string" && node.subtitle.trim()
      ? node.subtitle.trim()
      : subtitleHint?.trim() || null;

  if (percentUsed === null && remaining === null && total === null && used === null && !quotaStatusRaw && !resetAt) {
    return null;
  }

  const effectivePercent =
    percentUsed ??
    (total !== null && total > 0 && used !== null
      ? Math.min(100, Math.round((used / total) * 100))
      : total !== null && total > 0 && remaining !== null
        ? Math.min(100, Math.round(((total - remaining) / total) * 100))
        : null);

  const status =
    effectivePercent !== null || quotaStatusRaw || stateRaw
      ? classifyPercentStatus(effectivePercent, quotaStatusRaw, stateRaw)
      : classifyQuotaStatus({ remaining, total });

  return {
    label: typeof node.label === "string" && node.label.trim() ? node.label.trim() : defaultLabel,
    percentUsed: effectivePercent,
    remaining: remaining ?? (effectivePercent !== null ? Math.max(0, 100 - effectivePercent) : null),
    total: total ?? (effectivePercent !== null ? 100 : null),
    used: used ?? effectivePercent,
    unit: remaining !== null || total !== null ? "tokens" : effectivePercent !== null ? "%" : null,
    resetAt,
    status,
    rawText,
  };
}

function extractRemainingTokensFromLabel(valueLabel: string | null): number | null {
  if (!valueLabel) return null;
  const ascii = foldAscii(valueLabel);
  // EN: "0% used (1B tokens left)" / "500M tokens remaining"
  // VI: "Da dung 0% (con 1B token)" / "con 1 ty token" / "con lai 500 trieu token" / "0 token con lai"
  const enMatch = ascii.match(
    /(\d[\d.,]*\s*(?:[kmb]|ty|trieu|tr|nghin|ngan)?)\s*(?:tokens?|credits?)\s*(?:left|remaining|con\s*lai)/i,
  );
  if (enMatch) return parseCompactTokenCount(enMatch[1]!);
  const viMatch = ascii.match(
    /\bcon(?:\s+lai)?\s+(\d[\d.,]*\s*(?:[kmb]|ty|trieu|tr|nghin|ngan)?)\s*(?:tokens?|credits?)?/i,
  );
  if (viMatch) return parseCompactTokenCount(viMatch[1]!);
  return null;
}

function parseTopupTokens(sub: Record<string, unknown>): MuseLimitBucket | null {
  const rowLabel = typeof sub.topupRowLabel === "string" && sub.topupRowLabel.trim() ? sub.topupRowLabel.trim() : "Additional tokens";
  const valueLabel = typeof sub.topupRowValueLabel === "string" && sub.topupRowValueLabel.trim() ? sub.topupRowValueLabel.trim() : null;
  const rawBalance = toFiniteNumber(sub.topupBalance ?? sub.topup_balance);
  const rawTotal = toFiniteNumber(sub.topupTotal ?? sub.topup_total);

  if (rawBalance === null && rawTotal === null && !valueLabel) return null;

  let percentUsed = parsePercentFromLabel(valueLabel);
  if (percentUsed === null && rawBalance !== null && rawTotal !== null && rawTotal > 0) {
    percentUsed = Math.max(0, Math.min(100, Math.round(((rawTotal - rawBalance) / rawTotal) * 100)));
  }

  let remainingTokens = extractRemainingTokensFromLabel(valueLabel);
  let totalTokens: number | null = null;
  let usedTokens: number | null = null;

  if (remainingTokens !== null) {
    if (rawBalance !== null && rawTotal !== null && rawBalance > 0 && rawTotal >= rawBalance) {
      totalTokens = Math.round(remainingTokens * (rawTotal / rawBalance));
      usedTokens = Math.max(0, totalTokens - remainingTokens);
    } else if (percentUsed !== null && percentUsed < 100) {
      totalTokens = Math.round(remainingTokens / (1 - percentUsed / 100));
      usedTokens = Math.max(0, totalTokens - remainingTokens);
    } else if (percentUsed === 0) {
      totalTokens = remainingTokens;
      usedTokens = 0;
    }
  } else if (rawBalance !== null || rawTotal !== null) {
    remainingTokens = rawBalance;
    totalTokens = rawTotal;
    usedTokens = rawBalance !== null && rawTotal !== null ? Math.max(0, rawTotal - rawBalance) : null;
  }

  const status =
    remainingTokens === 0 || (percentUsed !== null && percentUsed >= 100)
      ? "exhausted"
      : classifyQuotaStatus({ remaining: remainingTokens, total: totalTokens });

  return {
    label: rowLabel,
    percentUsed,
    remaining: remainingTokens,
    total: totalTokens,
    used: usedTokens,
    unit: "tokens",
    resetAt: null,
    status,
    rawText: valueLabel,
  };
}

/**
 * Resolve overall account quota status, separating:
 * - temporaryLimit (blocks image & video until cooldown ends -> exhausted)
 * - weeklyVideoLimit (blocks ONLY video; account stays available/low for images!)
 * - totalTokens exhausted + weeklyLimit exhausted -> exhausted
 */
function resolveOverallQuotaStatus(opts: {
  weeklyLimit?: MuseLimitBucket | null;
  temporaryLimit?: MuseLimitBucket | null;
  weeklyVideoLimit?: MuseLimitBucket | null;
  totalTokens?: MuseLimitBucket | null;
}): MuseQuotaStatus {
  const { weeklyLimit, temporaryLimit, weeklyVideoLimit, totalTokens } = opts;
  if (temporaryLimit?.status === "exhausted") return "exhausted";
  const hasAdditionalTokens = totalTokens?.remaining !== null && totalTokens?.remaining !== undefined && totalTokens.remaining > 0;
  if (weeklyLimit?.status === "exhausted") {
    return hasAdditionalTokens ? "low" : "exhausted";
  }
  if (temporaryLimit?.status === "low" || weeklyLimit?.status === "low") return "low";
  if (weeklyLimit?.status === "unlimited" || totalTokens?.status === "unlimited") return "unlimited";
  if (weeklyLimit?.status === "available" || temporaryLimit?.status === "available" || hasAdditionalTokens) return "available";
  if (totalTokens?.status === "exhausted") return "exhausted";
  // Only weekly video limit hit with no other token info -> still usable for images!
  if (weeklyVideoLimit?.status === "exhausted") return "available";
  return "unknown";
}

/** Extract structured quota/limits from Muse's Settings `subscription` object (EN or VI localized labels). */
export function extractQuotaFromMuseSubscription(sub: Record<string, unknown>, now = Date.now()): MuseQuotaInfo | null {
  const tier = sub.tier && typeof sub.tier === "object" ? (sub.tier as Record<string, unknown>) : null;
  const usage = sub.usage && typeof sub.usage === "object" ? (sub.usage as Record<string, unknown>) : null;
  const statusSubtitle = typeof sub.statusSubtitle === "string" && sub.statusSubtitle.trim() ? sub.statusSubtitle.trim() : null;
  const usageRowLabel = typeof sub.usageRowLabel === "string" && sub.usageRowLabel.trim() ? sub.usageRowLabel.trim() : null;
  const usageRowValueLabel = typeof sub.usageRowValueLabel === "string" && sub.usageRowValueLabel.trim() ? sub.usageRowValueLabel.trim() : null;
  const usageRowFooter = typeof sub.usageRowFooter === "string" && sub.usageRowFooter.trim() ? sub.usageRowFooter.trim() : null;
  const plan =
    (typeof tier?.name === "string" && tier.name.trim()) ||
    usageRowLabel ||
    (typeof sub.subscriptionType === "string" && sub.subscriptionType.trim()) ||
    null;

  let weeklyLimit: MuseLimitBucket | null = null;
  let temporaryLimit: MuseLimitBucket | null = null;
  let weeklyVideoLimit: MuseLimitBucket | null = null;

  const nestedTemp = (sub.temporaryLimit ?? sub.temporaryUsage ?? sub.shortTermLimit ?? sub.shortTermUsage ?? sub.burstLimit ?? sub.sessionLimit) as
    | Record<string, unknown>
    | undefined;
  if (nestedTemp && typeof nestedTemp === "object") {
    temporaryLimit = parseLimitBucketObject(nestedTemp, "Temporary limit");
  }
  const nestedWeekly = (sub.weeklyLimit ?? sub.weeklyUsage) as Record<string, unknown> | undefined;
  if (nestedWeekly && typeof nestedWeekly === "object") {
    weeklyLimit = parseLimitBucketObject(nestedWeekly, "Weekly limit", statusSubtitle);
  }
  const nestedVideo = (sub.weeklyVideoLimit ?? sub.videoLimit ?? sub.videoUsage) as Record<string, unknown> | undefined;
  if (nestedVideo && typeof nestedVideo === "object") {
    weeklyVideoLimit = parseLimitBucketObject(nestedVideo, "Weekly video limit");
  }

  if (usage) {
    const primaryBucket = parseLimitBucketObject(
      { ...usage, valueLabel: usageRowValueLabel ?? undefined },
      usageRowLabel ?? "Plan usage",
      statusSubtitle,
    );
    if (primaryBucket) {
      const hintText = `${statusSubtitle ?? ""} ${usageRowLabel ?? ""} ${String(usage.state ?? "")} ${String(usage.quotaStatus ?? "")}`;
      const foldedHint = foldAscii(hintText);
      if (!temporaryLimit && TEMPORARY_LIMIT_RE.test(foldedHint)) {
        primaryBucket.label = "Temporary limit";
        temporaryLimit = primaryBucket;
      } else if (!weeklyLimit) {
        primaryBucket.label = WEEKLY_LIMIT_RE.test(foldedHint) ? "Weekly limit" : (primaryBucket.label ?? null);
        weeklyLimit = primaryBucket;
      }
    }
  }

  if (usageRowFooter) {
    const foldedFooter = foldAscii(usageRowFooter);
    if (!temporaryLimit && TEMPORARY_LIMIT_RE.test(foldedFooter)) {
      const pct = parsePercentFromLabel(usageRowFooter);
      const rst = formatShortReset(null, usageRowFooter);
      temporaryLimit = {
        label: "Temporary limit",
        percentUsed: pct,
        remaining: pct !== null ? Math.max(0, 100 - pct) : null,
        total: pct !== null ? 100 : null,
        used: pct,
        unit: pct !== null ? "%" : null,
        resetAt: rst,
        status: /reached|exhausted|exceeded|limit|wait|try again|dat gioi han|het luot|thu lai/i.test(foldedFooter)
          ? "exhausted"
          : classifyPercentStatus(pct),
        rawText: usageRowFooter,
      };
    } else if (!weeklyVideoLimit && WEEKLY_VIDEO_LIMIT_RE.test(foldedFooter)) {
      weeklyVideoLimit = {
        label: "Weekly video limit",
        percentUsed: 100,
        remaining: 0,
        total: 100,
        used: 100,
        unit: "%",
        resetAt: formatShortReset(null, usageRowFooter) ?? weeklyLimit?.resetAt ?? null,
        status: "exhausted",
        rawText: usageRowFooter,
      };
    }
  }

  const totalTokens = parseTopupTokens(sub);

  if (!weeklyLimit && !temporaryLimit && !weeklyVideoLimit && !totalTokens) return null;

  const status = resolveOverallQuotaStatus({ weeklyLimit, temporaryLimit, weeklyVideoLimit, totalTokens });
  const remaining =
    totalTokens?.remaining !== null && totalTokens?.remaining !== undefined
      ? totalTokens.remaining
      : weeklyLimit?.remaining ?? temporaryLimit?.remaining ?? null;
  const total =
    totalTokens?.remaining !== null && totalTokens?.remaining !== undefined
      ? totalTokens.total ?? null
      : weeklyLimit?.total ?? temporaryLimit?.total ?? null;
  const used =
    totalTokens?.remaining !== null && totalTokens?.remaining !== undefined
      ? totalTokens.used ?? null
      : weeklyLimit?.used ?? temporaryLimit?.used ?? null;
  const unit =
    totalTokens?.remaining !== null && totalTokens?.remaining !== undefined
      ? totalTokens.unit ?? "tokens"
      : weeklyLimit?.unit ?? temporaryLimit?.unit ?? "%";
  const resetAt =
    (temporaryLimit?.status === "exhausted" ? temporaryLimit.resetAt ?? null : null) ??
    weeklyLimit?.resetAt ??
    temporaryLimit?.resetAt ??
    weeklyVideoLimit?.resetAt ??
    formatShortReset(null, statusSubtitle);

  return {
    remaining,
    total,
    used,
    unit,
    plan,
    resetAt,
    checkedAt: now,
    status,
    source: "api",
    rawSummary: buildStructuredMuseSummary({
      weeklyLimit,
      temporaryLimit,
      weeklyVideoLimit,
      totalTokens,
      fallbackRemaining: remaining,
      fallbackTotal: total,
      fallbackUnit: unit,
      status,
    }),
    error: null,
    weeklyLimit,
    temporaryLimit,
    weeklyVideoLimit,
    totalTokens,
  };
}

/** Parse Next.js RSC (`text/x-component`) response lines containing a Muse `subscription` JSON payload. */
export function extractQuotaFromMuseRsc(rawBody: string, now = Date.now()): MuseQuotaInfo | null {
  if (!rawBody || !rawBody.includes('"subscription"')) return null;
  for (const line of rawBody.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.includes('"subscription"')) continue;
    const jsonStart = trimmed.indexOf("{");
    if (jsonStart < 0) continue;
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart)) as Record<string, unknown>;
      if (parsed.subscription && typeof parsed.subscription === "object") {
        const quota = extractQuotaFromMuseSubscription(parsed.subscription as Record<string, unknown>, now);
        if (quota) return quota;
      }
    } catch {
      // Ignore non-JSON RSC lines.
    }
  }
  return null;
}

/** Extract quota/credit metrics from a JSON API response payload. */
export function extractQuotaFromPayload(payload: unknown, now = Date.now()): MuseQuotaInfo | null {
  if (!payload || typeof payload !== "object") return null;

  const root = payload as Record<string, unknown>;
  if (root.subscription && typeof root.subscription === "object") {
    const fromSub = extractQuotaFromMuseSubscription(root.subscription as Record<string, unknown>, now);
    if (fromSub) return fromSub;
  }
  if ("topupBalance" in root || "usageRowValueLabel" in root || "topupRowValueLabel" in root) {
    const fromDirectSub = extractQuotaFromMuseSubscription(root, now);
    if (fromDirectSub) return fromDirectSub;
  }

  let remaining: number | null = null;
  let total: number | null = null;
  let used: number | null = null;
  let unit: string | null = null;
  let plan: string | null = null;
  let resetAt: string | null = null;
  let unlimited = false;
  let exhaustedHint = false;

  const visited = new Set<unknown>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 6 || !node || typeof node !== "object" || visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 20)) walk(item, depth + 1);
      return;
    }
    for (const [rawKey, val] of Object.entries(node as Record<string, unknown>)) {
      const k = rawKey.toLowerCase();
      if (UNLIMITED_KEYS.has(k) && val === true) unlimited = true;
      if (EXHAUSTED_KEYS.has(k) && val === true) exhaustedHint = true;
      if (typeof val === "string" && /^unlimited$/i.test(val.trim()) && (REMAINING_KEYS.has(k) || TOTAL_KEYS.has(k) || PLAN_KEYS.has(k))) {
        unlimited = true;
      }
      if (remaining === null && REMAINING_KEYS.has(k)) {
        const n = toFiniteNumber(val);
        if (n !== null) {
          remaining = n;
          if (!unit && k.includes("generation")) unit = "generations";
          else if (!unit && k.includes("credit")) unit = "credits";
        }
      }
      if (total === null && TOTAL_KEYS.has(k)) {
        const n = toFiniteNumber(val);
        if (n !== null) {
          total = n;
          if (!unit && k.includes("credit")) unit = "credits";
        }
      }
      if (used === null && USED_KEYS.has(k)) {
        const n = toFiniteNumber(val);
        if (n !== null) used = n;
      }
      if (!unit && (k === "unit" || k === "quota_unit" || k === "credit_unit") && typeof val === "string" && val.trim()) {
        unit = val.trim().slice(0, 32);
      }
      if (!plan && PLAN_KEYS.has(k) && typeof val === "string" && val.trim()) {
        plan = val.trim().slice(0, 48);
      }
      if (!resetAt && RESET_KEYS.has(k)) {
        const iso = toResetIso(val);
        if (iso) resetAt = iso;
      }
      if (val && typeof val === "object") walk(val, depth + 1);
    }
  };

  walk(payload, 0);

  if (remaining === null && total !== null && used !== null) remaining = Math.max(0, total - used);
  if (used === null && total !== null && remaining !== null) used = Math.max(0, total - remaining);
  if (remaining === null && total === null && used === null && !unlimited && !exhaustedHint) return null;
  if (exhaustedHint && remaining === null) remaining = 0;

  const status = classifyQuotaStatus({ remaining, total, unlimited, exhaustedHint });
  const effectiveUnit = unit ?? "credits";
  return {
    remaining,
    total,
    used,
    unit: effectiveUnit,
    plan,
    resetAt,
    checkedAt: now,
    status,
    source: "api",
    rawSummary: buildSummary(remaining, total, effectiveUnit, status),
    error: null,
  };
}

function parseIntToken(raw: string): number {
  return Number.parseInt(raw.replace(/,/g, ""), 10);
}

/** Extract structured Muse Settings Usage blocks (EN & VI: weekly limit, temporary limit, video weekly limit, additional tokens). */
function parseMuseSettingsUsageText(clean: string, ascii: string, now: number): MuseQuotaInfo | null {
  const enPlan = ascii.match(/\b(Free|Plus|Pro|Ultra|Max|Team|Enterprise)\s+plan\b/i);
  const viPlan = ascii.match(/\bgoi\s+(mien\s+phi|free|plus|pro|ultra|max|team|enterprise)\b/i);
  const plan = enPlan
    ? `${enPlan[1]!} plan`
    : viPlan
      ? /mien\s+phi/i.test(viPlan[1]!)
        ? "Free plan"
        : `${viPlan[1]!} plan`
      : null;

  let weeklyLimit: MuseLimitBucket | null = null;
  let temporaryLimit: MuseLimitBucket | null = null;
  let weeklyVideoLimit: MuseLimitBucket | null = null;
  let totalTokens: MuseLimitBucket | null = null;

  // Weekly limit in EN ("Weekly limit resets on Dec 28 63% used") or VI ("Gioi han hang tuan dat lai vao 28 thg 12 Da dung 63%" / "63% da dung").
  const weeklyMatch =
    ascii.match(
      /(?:weekly\s+limit|(?:gioi\s+han|han\s+muc)\s+(?:hang\s+)?tuan)(?:\s+(?:resets?|dat\s+lai|lam\s+moi)\s+(?:on|in|at|vao|sau|luc)\s+([A-Za-z0-9:,\-\/\s]{2,28}?))?\s+(?:(?:da\s+(?:su\s+)?dung|used)\s+(\d+(?:[.,]\d+)?)\s*%|(\d+(?:[.,]\d+)?)\s*%\s*(?:used|da\s+(?:su\s+)?dung))/i,
    );
  if (weeklyMatch) {
    const pctStr = weeklyMatch[2] ?? weeklyMatch[3]!;
    const percentUsed = Number(pctStr.replace(",", "."));
    const resetAt = weeklyMatch[1]?.trim() || null;
    const status = classifyPercentStatus(percentUsed);
    weeklyLimit = {
      label: "Weekly limit",
      percentUsed,
      remaining: Math.max(0, 100 - percentUsed),
      total: 100,
      used: percentUsed,
      unit: "%",
      resetAt,
      status,
      rawText: weeklyMatch[0]!.trim(),
    };
  }

  // Temporary / short-term limit in EN or VI.
  const tempPctMatch = ascii.match(
    /(?:(?:temporary|short[\s-]?term|session|hourly|burst)\s+limit|(?:gioi\s+han|han\s+muc)\s+tam\s+thoi)(?:\s+(?:resets?|dat\s+lai|lam\s+moi)\s+(?:on|in|at|vao|sau|luc)\s+([A-Za-z0-9:,\-\/\s]{2,28}?))?\s+(?:(?:da\s+(?:su\s+)?dung|used)\s+(\d+(?:[.,]\d+)?)\s*%|(\d+(?:[.,]\d+)?)\s*%\s*(?:used|da\s+(?:su\s+)?dung))/i,
  );
  if (tempPctMatch) {
    const pctStr = tempPctMatch[2] ?? tempPctMatch[3]!;
    const percentUsed = Number(pctStr.replace(",", "."));
    const resetAt = tempPctMatch[1]?.trim() || null;
    temporaryLimit = {
      label: "Temporary limit",
      percentUsed,
      remaining: Math.max(0, 100 - percentUsed),
      total: 100,
      used: percentUsed,
      unit: "%",
      resetAt,
      status: classifyPercentStatus(percentUsed),
      rawText: tempPctMatch[0]!.trim(),
    };
  } else {
    const tempBannerMatch = ascii.match(
      /(?:temporary\s+limit|temporarily\s+limited|rate\s+limit(?:ed)?|short[\s-]?term\s+limit|cooldown|gioi\s+han\s+tam\s+thoi|tam\s+thoi\s+bi\s+gioi\s+han)[^.\n]{0,100}/i,
    );
    if (tempBannerMatch) {
      const rst = formatShortReset(null, tempBannerMatch[0]);
      temporaryLimit = {
        label: "Temporary limit",
        percentUsed: 100,
        remaining: 0,
        total: 100,
        used: 100,
        unit: "%",
        resetAt: rst,
        status: "exhausted",
        rawText: tempBannerMatch[0]!.trim(),
      };
    }
  }

  // Weekly video generation limit (video-only; image generation remains available).
  const videoWeeklyMatch = ascii.match(WEEKLY_VIDEO_LIMIT_RE);
  if (videoWeeklyMatch) {
    const rst = formatShortReset(null, ascii) ?? weeklyLimit?.resetAt ?? null;
    weeklyVideoLimit = {
      label: "Weekly video limit",
      percentUsed: 100,
      remaining: 0,
      total: 100,
      used: 100,
      unit: "%",
      resetAt: rst,
      status: "exhausted",
      rawText: clean.slice(0, 160),
    };
  }

  // Additional / total tokens in EN ("Additional tokens Never expires 0% used (1B tokens left)")
  // or VI ("Token bo sung Khong bao gio het han Da dung 0% (con 1B token)" / "0% da dung (con 1 ty token)").
  const addTokensBlock = ascii.match(
    /(?:additional\s+tokens?|token\s+(?:bo\s+sung|them))(?:\s+(?:never\s+expires?|khong(?:\s+bao\s+gio)?\s+het\s+han))?\s+([^\n]{3,90})/i,
  );
  const tokenSnippet = addTokensBlock ? addTokensBlock[1]! : ascii;
  const parsedRemFromSnippet = extractRemainingTokensFromLabel(tokenSnippet);
  const parsedPctFromSnippet = addTokensBlock ? parsePercentFromLabel(tokenSnippet) : null;
  if (
    parsedRemFromSnippet !== null &&
    (addTokensBlock ||
      /\(\s*(?:con(?:\s+lai)?\s+)?\d[\d.,]*\s*(?:[kmb]|ty|trieu|tr|nghin|ngan)?\s*tokens?(?:\s*(?:left|remaining|con\s*lai))?\s*\)/i.test(ascii))
  ) {
    const percentUsed =
      parsedPctFromSnippet ??
      parsePercentFromLabel(
        ascii.match(/(?:da\s+(?:su\s+)?dung\s+\d+(?:[.,]\d+)?\s*%|\d+(?:[.,]\d+)?\s*%\s*(?:used|da\s+(?:su\s+)?dung))\s*\([^)]*token/i)?.[0] ?? null,
      );
    let total: number | null = null;
    let used: number | null = null;
    if (percentUsed !== null) {
      if (percentUsed === 0) {
        total = parsedRemFromSnippet;
        used = 0;
      } else if (percentUsed < 100) {
        total = Math.round(parsedRemFromSnippet / (1 - percentUsed / 100));
        used = Math.max(0, total - parsedRemFromSnippet);
      }
    }
    totalTokens = {
      label: "Additional tokens",
      percentUsed,
      remaining: parsedRemFromSnippet,
      total,
      used,
      unit: "tokens",
      resetAt: null,
      status:
        parsedRemFromSnippet === 0 || (percentUsed !== null && percentUsed >= 100)
          ? "exhausted"
          : classifyQuotaStatus({ remaining: parsedRemFromSnippet, total }),
      rawText: (addTokensBlock ? addTokensBlock[0]! : tokenSnippet).trim().slice(0, 120),
    };
  }

  if (!weeklyLimit && !temporaryLimit && !weeklyVideoLimit && !totalTokens) return null;

  const status = resolveOverallQuotaStatus({ weeklyLimit, temporaryLimit, weeklyVideoLimit, totalTokens });
  const remaining = totalTokens?.remaining ?? weeklyLimit?.remaining ?? temporaryLimit?.remaining ?? null;
  const total =
    totalTokens?.remaining !== null && totalTokens?.remaining !== undefined
      ? totalTokens.total ?? null
      : weeklyLimit?.total ?? temporaryLimit?.total ?? null;
  const used =
    totalTokens?.remaining !== null && totalTokens?.remaining !== undefined
      ? totalTokens.used ?? null
      : weeklyLimit?.used ?? temporaryLimit?.used ?? null;
  const unit =
    totalTokens?.remaining !== null && totalTokens?.remaining !== undefined
      ? "tokens"
      : weeklyLimit || temporaryLimit
        ? "%"
        : "credits";
  const resetAt =
    (temporaryLimit?.status === "exhausted" ? temporaryLimit.resetAt ?? null : null) ??
    weeklyLimit?.resetAt ??
    temporaryLimit?.resetAt ??
    weeklyVideoLimit?.resetAt ??
    null;

  return {
    remaining,
    total,
    used,
    unit,
    plan,
    resetAt,
    checkedAt: now,
    status,
    source: "dom",
    rawSummary: buildStructuredMuseSummary({
      weeklyLimit,
      temporaryLimit,
      weeklyVideoLimit,
      totalTokens,
      fallbackRemaining: remaining,
      fallbackTotal: total,
      fallbackUnit: unit,
      status,
    }),
    error: null,
    weeklyLimit,
    temporaryLimit,
    weeklyVideoLimit,
    totalTokens,
  };
}

/** Merge structured Settings quota with any secondary DOM/alert signal (e.g. active temporary or weekly video limit). */
export function mergeMuseQuota(primary: MuseQuotaInfo, secondary: MuseQuotaInfo | null): MuseQuotaInfo {
  if (!secondary) return primary;
  const weeklyLimit = primary.weeklyLimit ?? secondary.weeklyLimit ?? null;
  const temporaryLimit =
    primary.temporaryLimit?.status === "exhausted"
      ? primary.temporaryLimit
      : secondary.temporaryLimit?.status === "exhausted"
        ? secondary.temporaryLimit
        : primary.temporaryLimit ?? secondary.temporaryLimit ?? null;
  const weeklyVideoLimit =
    primary.weeklyVideoLimit?.status === "exhausted"
      ? primary.weeklyVideoLimit
      : secondary.weeklyVideoLimit?.status === "exhausted"
        ? secondary.weeklyVideoLimit
        : primary.weeklyVideoLimit ?? secondary.weeklyVideoLimit ?? null;
  const totalTokens = primary.totalTokens ?? secondary.totalTokens ?? null;
  if (!weeklyLimit && !temporaryLimit && !weeklyVideoLimit && !totalTokens) return primary;

  const status = resolveOverallQuotaStatus({ weeklyLimit, temporaryLimit, weeklyVideoLimit, totalTokens });
  const remaining = totalTokens?.remaining ?? primary.remaining ?? weeklyLimit?.remaining ?? temporaryLimit?.remaining ?? null;
  const total =
    totalTokens?.remaining !== null && totalTokens?.remaining !== undefined
      ? totalTokens.total ?? null
      : primary.total ?? weeklyLimit?.total ?? temporaryLimit?.total ?? null;
  const used =
    totalTokens?.remaining !== null && totalTokens?.remaining !== undefined
      ? totalTokens.used ?? null
      : primary.used ?? weeklyLimit?.used ?? temporaryLimit?.used ?? null;
  const unit = totalTokens?.remaining !== null && totalTokens?.remaining !== undefined ? "tokens" : primary.unit ?? "%";
  const resetAt =
    (temporaryLimit?.status === "exhausted" ? temporaryLimit.resetAt ?? null : null) ??
    primary.resetAt ??
    weeklyLimit?.resetAt ??
    temporaryLimit?.resetAt ??
    weeklyVideoLimit?.resetAt ??
    null;

  return {
    ...primary,
    remaining,
    total,
    used,
    unit,
    resetAt,
    status,
    weeklyLimit,
    temporaryLimit,
    weeklyVideoLimit,
    totalTokens,
    rawSummary: buildStructuredMuseSummary({
      weeklyLimit,
      temporaryLimit,
      weeklyVideoLimit,
      totalTokens,
      fallbackRemaining: remaining,
      fallbackTotal: total,
      fallbackUnit: unit,
      status,
    }),
  };
}

/** Extract quota/credit signals from page alert banners or Settings DOM text (EN & VI). */
export function parseQuotaFromText(text: string, now = Date.now()): MuseQuotaInfo | null {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  const ascii = foldAscii(clean);

  // Prefer structured Muse Settings Usage parsing (weekly limit + temporary limit + weekly video limit + additional tokens).
  const structured = parseMuseSettingsUsageText(clean, ascii, now);
  if (structured) return structured;

  const resetAt = formatShortReset(null, clean);
  const planMatch = ascii.match(/\b(Free|Plus|Pro|Ultra|Max|Team|Enterprise)\s+plan\b/i);
  const plan = planMatch ? planMatch[1]! : null;

  if (/\bunlimited\s+(?:credits?|generations?|images?|videos?|plan)\b/i.test(ascii)) {
    return {
      remaining: null, total: null, used: null, unit: "credits", plan, resetAt,
      checkedAt: now, status: "unlimited", source: "dom", rawSummary: "Unlimited credits", error: null,
    };
  }

  const exhaustedRe =
    /(?:^|[\W_])(?:out of credits|no credits? (?:left|remaining)|0\s*(?:credits?|generations?|videos?|images?|tokens?)\s*(?:left|remaining)|(?:daily|weekly|monthly|temporary|usage|credit)\s+(?:generation\s+)?limit\s+(?:reached|has been reached)|reached (?:your|the) (?:daily |weekly |monthly |temporary )?(?:image )?(?:generation )?(?:limit|quota)|quota exceeded|insufficient credits|het (?:luot|credit|han muc|token))\b/i;
  if (exhaustedRe.test(ascii)) {
    const isTemp = TEMPORARY_LIMIT_RE.test(ascii);
    const isWeekly = WEEKLY_LIMIT_RE.test(ascii);
    const bucket: MuseLimitBucket = {
      label: isTemp ? "Temporary limit" : isWeekly ? "Weekly limit" : "Usage limit",
      percentUsed: 100,
      remaining: 0,
      total: 100,
      used: 100,
      unit: "%",
      resetAt,
      status: "exhausted",
      rawText: clean.slice(0, 140),
    };
    return {
      remaining: 0, total: null, used: null, unit: "credits", plan, resetAt,
      checkedAt: now, status: "exhausted", source: "dom", rawSummary: clean.slice(0, 140), error: null,
      ...(isTemp ? { temporaryLimit: bucket } : isWeekly ? { weeklyLimit: bucket } : {}),
    };
  }

  const fracMatch = ascii.match(
    /(\d[\d,]*)\s*(?:\/|of)\s*(\d[\d,]*)\s*(credits?|generations?|videos?|images?|prompts?|uses?|tokens?|luot)?\s*(remaining|left|available|used|con lai)?/i,
  );
  if (fracMatch) {
    const first = parseIntToken(fracMatch[1]!);
    const total = parseIntToken(fracMatch[2]!);
    const unit = fracMatch[3]?.toLowerCase() ?? "credits";
    const qualifier = (fracMatch[4] ?? "").toLowerCase();
    const isUsed = qualifier === "used";
    if (total > 0 && first <= total * 2 && (fracMatch[3] || qualifier)) {
      const remaining = isUsed ? Math.max(0, total - first) : first;
      const used = isUsed ? first : Math.max(0, total - first);
      const status = classifyQuotaStatus({ remaining, total });
      return {
        remaining, total, used, unit, plan, resetAt,
        checkedAt: now, status, source: "dom", rawSummary: buildSummary(remaining, total, unit, status), error: null,
      };
    }
  }

  const remMatch =
    ascii.match(/(\d[\d.,]*\s*(?:[kmb]|ty|trieu|tr|nghin|ngan)?)\s*(tokens?|credits?|generations?|videos?|images?|luot)\s*(?:remaining|left|available|con lai)\b/i) ??
    ascii.match(/\b(?:remaining|balance|credits?\s+left|tokens?\s+left|con\s*lai|con)\s*[:\-]?\s*(\d[\d.,]*\s*(?:[kmb]|ty|trieu|tr|nghin|ngan)?)\s*(tokens?|credits?|generations?|videos?|images?|luot)\b/i);
  if (remMatch) {
    const numFirst = /^\d/.test(remMatch[1]!);
    const remaining = parseCompactTokenCount(numFirst ? remMatch[1]! : remMatch[2]!);
    if (remaining !== null) {
      const unit = (numFirst ? remMatch[2] : remMatch[3])?.toLowerCase() || "credits";
      const status = classifyQuotaStatus({ remaining, total: null });
      return {
        remaining, total: null, used: null, unit, plan, resetAt,
        checkedAt: now, status, source: "dom", rawSummary: buildSummary(remaining, null, unit, status), error: null,
      };
    }
  }

  return null;
}
