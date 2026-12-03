import { createHash } from "node:crypto";
import { MuseError } from "./errors.js";

export type ProxyProtocol = "http" | "https" | "socks4" | "socks5";

export interface ParsedProxyConfig {
  readonly normalizedUrl: string;
  readonly maskedUrl: string;
  readonly server: string;
  readonly cacheKey: string;
  readonly protocol: ProxyProtocol;
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly bypass?: string;
}

const DIRECT_PROXY_VALUES = new Set(["", "none", "direct", "off", "false"]);

export function isExplicitNoProxy(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return DIRECT_PROXY_VALUES.has(raw.trim().toLowerCase());
}

function normalizeShorthandProxy(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return trimmed;
  }

  // Support common host:port and host:port:username:password notations (when not IPv6 bracketed without scheme).
  if (!trimmed.startsWith("[")) {
    const parts = trimmed.split(":");
    if (parts.length === 2 && /^\d{1,5}$/.test(parts[1] ?? "")) {
      return `http://${parts[0]}:${parts[1]}`;
    }
    if (parts.length >= 4 && /^\d{1,5}$/.test(parts[1] ?? "")) {
      const host = parts[0]!;
      const port = parts[1]!;
      const user = encodeURIComponent(parts[2] ?? "");
      const pass = encodeURIComponent(parts.slice(3).join(":"));
      return `http://${user}:${pass}@${host}:${port}`;
    }
  }

  return `http://${trimmed}`;
}

function defaultPortForProtocol(protocol: ProxyProtocol): number {
  switch (protocol) {
    case "https":
      return 443;
    case "socks4":
    case "socks5":
      return 1080;
    default:
      return 8080;
  }
}

export function parseProxyConfig(raw: string | undefined, bypass?: string): ParsedProxyConfig | undefined {
  if (raw === undefined || isExplicitNoProxy(raw)) {
    return undefined;
  }

  const normalizedInput = normalizeShorthandProxy(raw);
  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    throw new MuseError(
      "validation_error",
      "Invalid proxy format. Expected http(s)://[user:pass@]host:port, socks5://host:port, or host:port[:user:pass].",
    );
  }

  const rawScheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  const protocol = (rawScheme === "socks" ? "socks5" : rawScheme) as ProxyProtocol;
  if (!["http", "https", "socks4", "socks5"].includes(protocol)) {
    throw new MuseError(
      "validation_error",
      `Unsupported proxy protocol '${rawScheme}'. Supported protocols: http, https, socks4, socks5.`,
    );
  }

  if (!parsed.hostname) {
    throw new MuseError("validation_error", "Proxy URL must include a valid host.");
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPortForProtocol(protocol);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new MuseError("validation_error", "Proxy port must be an integer between 1 and 65535.");
  }

  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;

  if ((protocol === "socks4" || protocol === "socks5") && (username !== undefined || password !== undefined)) {
    throw new MuseError(
      "validation_error",
      "Chromium does not support username/password authentication directly on SOCKS4/SOCKS5 proxies.",
      [
        "Use an HTTP/HTTPS proxy with credentials (http://user:pass@host:port), or run a local unauthenticated SOCKS5 forwarder.",
      ],
    );
  }

  const hostForUrl = parsed.hostname.includes(":") && !parsed.hostname.startsWith("[")
    ? `[${parsed.hostname}]`
    : parsed.hostname;
  const server = `${protocol}://${hostForUrl}:${port}`;
  const authPrefix =
    username !== undefined
      ? `${encodeURIComponent(username)}:${encodeURIComponent(password ?? "")}@`
      : "";
  const normalizedUrl = `${protocol}://${authPrefix}${hostForUrl}:${port}`;
  const maskedUrl = `${protocol}://${username !== undefined ? "***@" : ""}${hostForUrl}:${port}`;
  const cleanBypass = bypass?.trim() || undefined;
  const cacheKey = createHash("sha256")
    .update(`${normalizedUrl}|${cleanBypass ?? ""}`)
    .digest("hex")
    .slice(0, 16);

  return {
    normalizedUrl,
    maskedUrl,
    server,
    cacheKey,
    protocol,
    host: parsed.hostname,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(cleanBypass ? { bypass: cleanBypass } : {}),
  };
}

export function maskProxyForDisplay(raw: string | undefined): string | undefined {
  if (raw === undefined || isExplicitNoProxy(raw)) return undefined;
  try {
    return parseProxyConfig(raw)?.maskedUrl;
  } catch {
    return "[INVALID_PROXY]";
  }
}
