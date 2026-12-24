import crypto from "node:crypto";
import { validateAccountId } from "../domain/paths.js";
import { isExplicitNoProxy, maskProxyForDisplay, parseProxyConfig } from "../domain/proxy.js";
import type {
  AccountConnectionStatus,
  AccountExportEntry,
  AccountExportFormat,
  AccountImportInputItem,
  AccountRecord,
  AccountsExportBundle,
  BrowserMode,
  TransferredCookie,
} from "../domain/types.js";
import { isMuseCookieDomain as isAllowedMuseCookieDomain } from "../infra/cookie-bridge.js";

export const MUSE_ACCOUNTS_EXPORT_FORMAT = "deti-muse-accounts.v1" as const;

const SAME_SITE_MAP: Record<string, NonNullable<TransferredCookie["sameSite"]>> = {
  none: "no_restriction",
  no_restriction: "no_restriction",
  lax: "lax",
  strict: "strict",
  unspecified: "unspecified",
};

const COOKIE_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isMuseCookieDomain(domain: string): boolean {
  return isAllowedMuseCookieDomain(domain);
}

export function normalizeExportCookie(raw: unknown, nowMs = Date.now()): TransferredCookie | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const name = typeof c.name === "string" ? c.name.trim() : "";
  const value = typeof c.value === "string" ? c.value : "";
  const domain = typeof c.domain === "string" ? c.domain.trim() : "";
  if (!name || !domain) return null;

  const expRaw =
    typeof c.expirationDate === "number" && Number.isFinite(c.expirationDate) && c.expirationDate > 0
      ? c.expirationDate
      : typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0
        ? c.expires
        : undefined;
  if (expRaw !== undefined && expRaw * 1000 < nowMs) return null;

  const sameSiteRaw = typeof c.sameSite === "string" ? SAME_SITE_MAP[c.sameSite.trim().toLowerCase()] : undefined;
  const hostOnly = typeof c.hostOnly === "boolean" ? c.hostOnly : !domain.startsWith(".");

  return {
    name,
    value,
    domain,
    path: typeof c.path === "string" && c.path.startsWith("/") ? c.path : "/",
    hostOnly,
    ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
    ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
    ...(sameSiteRaw ? { sameSite: sameSiteRaw } : {}),
    ...(expRaw !== undefined ? { expirationDate: expRaw } : {}),
  };
}

export function normalizeExportCookies(rawCookies: unknown, options: { filterMuseDomains?: boolean; nowMs?: number } = {}): TransferredCookie[] {
  const list = Array.isArray(rawCookies)
    ? rawCookies
    : rawCookies && typeof rawCookies === "object" && Array.isArray((rawCookies as { cookies?: unknown }).cookies)
      ? (rawCookies as { cookies: unknown[] }).cookies
      : [];
  const nowMs = options.nowMs ?? Date.now();
  const out: TransferredCookie[] = [];
  for (const item of list) {
    const normalized = normalizeExportCookie(item, nowMs);
    if (!normalized) continue;
    if (options.filterMuseDomains && !isMuseCookieDomain(normalized.domain)) continue;
    out.push(normalized);
  }
  return out;
}

export function parseCookieHeaderString(raw: string): TransferredCookie[] {
  const cleaned = raw.trim().replace(/^cookie\s*:\s*/i, "").trim();
  if (!cleaned || !cleaned.includes("=")) return [];
  const parts = cleaned.split(";").map((s) => s.trim()).filter(Boolean);
  const out: TransferredCookie[] = [];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) return [];
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || !value || !COOKIE_TOKEN_RE.test(name) || /[\r\n]/.test(value)) return [];
    out.push({
      name,
      value,
      domain: ".muse.ai",
      path: "/",
      hostOnly: false,
      secure: true,
    });
  }
  return out;
}

export function hashCredentialFingerprint(cookies: readonly TransferredCookie[]): string {
  const canonical = JSON.stringify(
    cookies
      .map((c) => `${c.name.trim()}=${c.value.trim()}`)
      .sort(),
  );
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

export function deriveAccountIdFromHint(hint: string, fallbackIndex: number): string {
  const trimmed = hint.trim().toLowerCase();
  const base = trimmed.includes("@") ? trimmed.split("@")[0] ?? "" : trimmed;
  const cleaned = base
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[_-]+$/, "")
    .slice(0, 48);
  if (cleaned) {
    try {
      return validateAccountId(cleaned);
    } catch {
      // Fall through to indexed fallback.
    }
  }
  return `muse_${fallbackIndex + 1}`;
}

export function buildExportEntry(
  account: AccountRecord,
  cookies: TransferredCookie[],
  options: { includeCookies: boolean; includeSecrets: boolean },
): AccountExportEntry {
  const proxyValue = options.includeSecrets ? account.proxy : maskProxyForDisplay(account.proxy);
  const videoProxyValue = options.includeSecrets ? account.videoProxy : maskProxyForDisplay(account.videoProxy);
  return {
    accountId: account.id,
    label: account.label,
    enabled: true,
    status: account.connectionStatus ?? "unverified",
    browserMode: account.browserMode,
    ...(proxyValue ? { proxy: proxyValue } : {}),
    ...(videoProxyValue ? { videoProxy: videoProxyValue } : {}),
    ...(account.gpmProfile ? { gpmProfile: account.gpmProfile } : {}),
    ...(account.cdpUrl ? { cdpUrl: account.cdpUrl } : {}),
    ...(account.viewerId ? { viewerId: account.viewerId } : {}),
    ...(account.inviteCode ? { inviteCode: account.inviteCode } : account.invite?.code ? { inviteCode: account.invite.code } : {}),
    ...(account.lastVerifiedAt ? { lastVerifiedAt: account.lastVerifiedAt } : {}),
    ...(options.includeCookies ? { cookies } : {}),
  };
}

export function serializeExportBundle(bundle: AccountsExportBundle, format: AccountExportFormat): string {
  if (format === "jsonl") {
    return bundle.accounts.map((item) => JSON.stringify(item)).join("\n") + (bundle.accounts.length > 0 ? "\n" : "");
  }
  if (format === "txt") {
    const lines = [
      `# ${bundle.format} exportedAt=${bundle.exportedAt} count=${bundle.count}`,
      "# accountId|label|cookiesJson|proxy|videoProxy",
    ];
    for (const acc of bundle.accounts) {
      const cookiesStr = Array.isArray(acc.cookies) && acc.cookies.length > 0 ? JSON.stringify(acc.cookies) : "";
      lines.push([acc.accountId, acc.label, cookiesStr, acc.proxy ?? "", acc.videoProxy ?? ""].join("|"));
    }
    return `${lines.join("\n")}\n`;
  }
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

function normalizeImportObject(raw: unknown): { item?: AccountImportInputItem; error?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Account entry must be a JSON object." };
  }
  const obj = raw as Record<string, unknown>;
  const rawId = typeof obj.accountId === "string" ? obj.accountId.trim() : typeof obj.id === "string" ? obj.id.trim() : "";
  const label = typeof obj.label === "string" ? obj.label.trim() : typeof obj.email === "string" ? obj.email.trim() : "";
  const proxy = typeof obj.proxy === "string" ? obj.proxy.trim() : undefined;
  const videoProxy = typeof obj.videoProxy === "string" ? obj.videoProxy.trim() : undefined;
  const gpmProfile = typeof obj.gpmProfile === "string" ? obj.gpmProfile.trim() : undefined;
  const cdpUrl = typeof obj.cdpUrl === "string" ? obj.cdpUrl.trim() : undefined;
  const viewerId = typeof obj.viewerId === "string" ? obj.viewerId.trim() : undefined;
  const inviteCode = typeof obj.inviteCode === "string" ? obj.inviteCode.trim() : undefined;
  const rawMode = typeof obj.browserMode === "string" ? obj.browserMode.trim() : "";
  const browserMode: BrowserMode | undefined =
    rawMode === "extension" || rawMode === "managed" || rawMode === "attach_cdp" ? rawMode : undefined;
  const rawStatus = typeof obj.status === "string"
    ? obj.status.trim()
    : typeof obj.connectionStatus === "string"
      ? obj.connectionStatus.trim()
      : "";
  const status: AccountConnectionStatus | undefined =
    rawStatus === "connected" || rawStatus === "needs_login" || rawStatus === "unverified" ? rawStatus : undefined;

  let cookies: TransferredCookie[] = [];
  if (typeof obj.cookies === "string") {
    const s = obj.cookies.trim();
    if (s.startsWith("[") || s.startsWith("{")) {
      try {
        cookies = normalizeExportCookies(JSON.parse(s));
      } catch {
        return { error: "Malformed JSON string in cookies field." };
      }
    } else if (s) {
      cookies = parseCookieHeaderString(s);
    }
  } else if (obj.cookies !== undefined && obj.cookies !== null) {
    cookies = normalizeExportCookies(obj.cookies);
  }

  if (cookies.length === 0 && !gpmProfile && !cdpUrl) {
    return { error: "Account entry requires cookies, gpmProfile, or cdpUrl." };
  }

  return {
    item: {
      ...(rawId ? { accountId: rawId } : {}),
      ...(label ? { label } : {}),
      ...(cookies.length > 0 ? { cookies } : {}),
      ...(proxy !== undefined ? { proxy } : {}),
      ...(videoProxy !== undefined ? { videoProxy } : {}),
      ...(gpmProfile ? { gpmProfile } : {}),
      ...(cdpUrl ? { cdpUrl } : {}),
      ...(viewerId ? { viewerId } : {}),
      ...(inviteCode ? { inviteCode } : {}),
      ...(browserMode ? { browserMode } : {}),
      ...(status ? { status } : {}),
    },
  };
}

export function parseBulkAccountsContent(rawText: string): Array<{ index: number; item?: AccountImportInputItem; error?: string }> {
  const trimmed = rawText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return [];

  // Try whole-file JSON first (deti-muse-accounts.v1 bundle, array of accounts, or single object)
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      let entries: unknown[];
      if (Array.isArray(parsed)) {
        entries = parsed;
      } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { accounts?: unknown }).accounts)) {
        entries = (parsed as { accounts: unknown[] }).accounts;
      } else {
        entries = [parsed];
      }
      return entries.map((entry, index) => ({ index, ...normalizeImportObject(entry) }));
    } catch {
      // Fall through to JSONL / line-based parser
    }
  }

  const lines = trimmed.split(/\r?\n/);
  const rows: Array<{ index: number; item?: AccountImportInputItem; error?: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("{")) {
      try {
        rows.push({ index: rows.length, ...normalizeImportObject(JSON.parse(line)) });
      } catch {
        rows.push({ index: rows.length, error: `Line ${i + 1}: invalid JSONL object.` });
      }
      continue;
    }

    const parts = line.split("|").map((p) => p.trim());
    if (parts.length < 2) {
      rows.push({ index: rows.length, error: `Line ${i + 1}: expected pipe-delimited format accountId|label|cookies|proxy.` });
      continue;
    }

    let accountId = "";
    let label = "";
    let rawCookies = "";
    let proxy = "";
    let videoProxy = "";

    if (parts.length >= 4 && (parts[2]!.startsWith("[") || parts[2]!.startsWith("{") || parts[2]!.includes("="))) {
      [accountId, label, rawCookies, proxy = "", videoProxy = ""] = parts as [string, string, string, string?, string?];
    } else if (parts.length >= 3 && (parts[1]!.startsWith("[") || parts[1]!.startsWith("{") || parts[1]!.includes("="))) {
      [label, rawCookies, proxy = "", videoProxy = ""] = parts as [string, string, string?, string?];
    } else if (parts.length === 2) {
      [label, rawCookies] = parts as [string, string];
    } else {
      [accountId, label, rawCookies, proxy = "", videoProxy = ""] = parts as [string, string, string, string?, string?];
    }

    const parsedObj = normalizeImportObject({
      ...(accountId ? { accountId } : {}),
      ...(label ? { label } : {}),
      cookies: rawCookies,
      ...(proxy ? { proxy } : {}),
      ...(videoProxy ? { videoProxy } : {}),
    });
    rows.push({ index: rows.length, ...parsedObj });
  }
  return rows;
}

export function normalizeOptionalProxyValue(rawProxy: string | undefined): string | undefined {
  if (rawProxy === undefined) return undefined;
  const trimmed = rawProxy.trim();
  if (!trimmed || isExplicitNoProxy(trimmed)) return undefined;
  return parseProxyConfig(trimmed)?.normalizedUrl;
}
