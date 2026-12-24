export const DEFAULT_MUSE_URL = "https://muse.ai";
export const MUSE_ORIGIN_HOSTS = ["muse.ai", "www.muse.ai", "agent.meta.ai"] as const;

export function isMuseOriginUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      (MUSE_ORIGIN_HOSTS as readonly string[]).includes(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

export const PAGE_DEFAULT_TIMEOUT_MS = 10_000;
export const PAGE_NAVIGATION_TIMEOUT_MS = 45_000;
export const CDP_READY_TIMEOUT_MS = 20_000;
export const LAUNCH_LOCK_TIMEOUT_MS = 25_000;
export const OPERATION_LOCK_TIMEOUT_MS = 90_000;
export const ACCOUNTS_LOCK_TIMEOUT_MS = 15_000;
export const STALE_LOCK_GRACE_MS = 30_000;
export const DEFAULT_INITIAL_WAIT_SECONDS = 15;
export const MAX_MCP_TOOL_CALL_SECONDS = 25;
export const STREAM_QUIET_MS = 600;
export const DEFAULT_ACCOUNT_ID = "default";

export const DEFAULT_BRIDGE_PORTS = Array.from({ length: 20 }, (_, index) => 37_421 + index);
export const BRIDGE_MAX_BODY_BYTES = 5 * 1024 * 1024;
export const BRIDGE_SESSION_TTL_MS = 5 * 60 * 1000;
export const MUSE_COOKIE_DOMAINS = ["muse.ai", "meta.ai", "meta.com", "facebook.com"] as const;

export const MUSE_VIDEO_MIN_SECONDS = 4;
export const MUSE_VIDEO_MAX_SECONDS = 30;

export const ASPECT_RATIO_ENUM = [
  "16:9",
  "9:16",
  "1:1",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "5:4",
  "4:5",
  "21:9",
  "4:1",
  "1:4",
  "8:1",
  "1:8",
  "auto",
] as const;

const ASPECT_RATIO_ALIASES: Readonly<Record<string, string>> = {
  auto: "auto",
  default: "auto",
  "ui-default": "auto",
  original: "auto",
  landscape: "16:9",
  horizontal: "16:9",
  wide: "16:9",
  widescreen: "16:9",
  portrait: "9:16",
  vertical: "9:16",
  tall: "9:16",
  reel: "9:16",
  reels: "9:16",
  story: "9:16",
  shorts: "9:16",
  tiktok: "9:16",
  square: "1:1",
  ultrawide: "21:9",
  cinema: "21:9",
  cinematic: "21:9",
};

/**
 * Normalize caller-supplied aspect ratios (including Google Flow ratios like 3:2, 2:3, 4:5, 5:4,
 * 4:1, 1:4, 8:1, 1:8, ui-default, aliases like landscape/portrait/square, or custom W:H values)
 * without rejecting valid ratios with MCP -32602 validation errors.
 */
export function normalizeAspectRatio(raw?: string | null): string {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (!cleaned) return "auto";
  const alias = ASPECT_RATIO_ALIASES[cleaned];
  if (alias) return alias;
  const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)$/);
  if (!match) return "auto";
  const rw = Number(match[1]);
  const rh = Number(match[2]);
  if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return "auto";
  if (Number.isInteger(rw) && Number.isInteger(rh)) return `${rw}:${rh}`;
  return `${match[1]}:${match[2]}`;
}

export const MEDIA_MIME_TO_EXT: Readonly<Record<string, string>> = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

export const EXT_TO_MEDIA_MIME: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
