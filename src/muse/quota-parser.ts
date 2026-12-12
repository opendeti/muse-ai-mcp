// Pure Muse AI quota parsers for JSON API payloads and page/Settings DOM text (ASCII-folded matching).

export type MuseQuotaStatus =
  | "available"
  | "low"
  | "exhausted"
  | "unlimited"
  | "unknown"
  | "auth_error"
  | "check_failed";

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
  if (remaining !== null && total !== null) return `${remaining}/${total} ${u}`;
  if (remaining !== null) return `${remaining} ${u} remaining`;
  if (status === "exhausted") return `0 ${u} remaining`;
  return "Quota unknown";
}

/** Extract quota/credit metrics from a JSON API response payload. */
export function extractQuotaFromPayload(payload: unknown, now = Date.now()): MuseQuotaInfo | null {
  if (!payload || typeof payload !== "object") return null;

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

/** Extract quota/credit signals from page alert banners or Settings DOM text. */
export function parseQuotaFromText(text: string, now = Date.now()): MuseQuotaInfo | null {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  const ascii = foldAscii(clean);

  const resetMatch = ascii.match(/\bresets?\s+(?:in|at|on)\s+([A-Za-z0-9:,\-\s]{2,40})/i);
  const resetAt = resetMatch ? resetMatch[1]!.trim() : null;
  const planMatch = ascii.match(/\b(Free|Plus|Pro|Ultra|Max|Team|Enterprise)\s+plan\b/i);
  const plan = planMatch ? planMatch[1]! : null;

  if (/\bunlimited\s+(?:credits?|generations?|images?|videos?|plan)\b/i.test(ascii)) {
    return {
      remaining: null, total: null, used: null, unit: "credits", plan, resetAt,
      checkedAt: now, status: "unlimited", source: "dom", rawSummary: "Unlimited credits", error: null,
    };
  }

  const exhaustedRe =
    /(?:^|[\W_])(?:out of credits|no credits? (?:left|remaining)|0\s*(?:credits?|generations?|videos?|images?)\s*(?:left|remaining)|(?:daily|monthly|usage|credit)\s+limit\s+reached|reached (?:your|the) (?:daily |monthly )?(?:limit|quota)|quota exceeded|insufficient credits|het (?:luot|credit|han muc))\b/i;
  if (exhaustedRe.test(ascii)) {
    return {
      remaining: 0, total: null, used: null, unit: "credits", plan, resetAt,
      checkedAt: now, status: "exhausted", source: "dom", rawSummary: clean.slice(0, 140), error: null,
    };
  }

  const fracMatch = ascii.match(
    /(\d[\d,]*)\s*(?:\/|of)\s*(\d[\d,]*)\s*(credits?|generations?|videos?|images?|prompts?|uses?|luot)?\s*(remaining|left|available|used|con lai)?/i,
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
    ascii.match(/(\d[\d,]*)\s*(credits?|generations?|videos?|images?|luot)\s*(?:remaining|left|available|con lai)\b/i) ??
    ascii.match(/\b(?:remaining|balance|credits?\s+left|con lai)\s*[:\-]?\s*(\d[\d,]*)\s*(credits?|generations?|videos?|images?|luot)?/i);
  if (remMatch) {
    const numFirst = /^\d/.test(remMatch[1]!);
    const remaining = parseIntToken(numFirst ? remMatch[1]! : remMatch[2]!);
    const unit = (numFirst ? remMatch[2] : remMatch[3])?.toLowerCase() || "credits";
    const status = classifyQuotaStatus({ remaining, total: null });
    return {
      remaining, total: null, used: null, unit, plan, resetAt,
      checkedAt: now, status, source: "dom", rawSummary: buildSummary(remaining, null, unit, status), error: null,
    };
  }

  return null;
}
