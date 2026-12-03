import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BRIDGE_PORTS,
  DEFAULT_INITIAL_WAIT_SECONDS,
  DEFAULT_MUSE_URL,
  MAX_MCP_TOOL_CALL_SECONDS,
} from "./constants.js";

export type HeadlessPolicy = "auto" | "always" | "never";
export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
export type DataDirSource = "DETI_PLUGIN_DATA_DIR" | "MUSE_MCP_DATA_DIR" | "default";

export interface RuntimeConfig {
  readonly museUrl: string;
  readonly dataDir: string;
  readonly dataDirSource: DataDirSource;
  readonly browserExecutable?: string;
  readonly headlessPolicy: HeadlessPolicy;
  readonly logLevel: LogLevel;
  readonly initialWaitSeconds: number;
  readonly bridgePorts: readonly number[];
  readonly extensionDirectory: string;
  readonly proxy?: string;
  readonly videoProxy?: string;
  readonly proxyBypass?: string;
  readonly locale: string;
  readonly acceptLanguage: string;
  readonly timezone: string;
}

export function resolveDataDirSource(env: NodeJS.ProcessEnv = process.env): DataDirSource {
  if (env.DETI_PLUGIN_DATA_DIR?.trim()) return "DETI_PLUGIN_DATA_DIR";
  if (env.MUSE_MCP_DATA_DIR?.trim()) return "MUSE_MCP_DATA_DIR";
  return "default";
}

export function resolveDefaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  if (env.DETI_PLUGIN_DATA_DIR?.trim()) {
    return path.resolve(env.DETI_PLUGIN_DATA_DIR.trim());
  }
  if (env.MUSE_MCP_DATA_DIR?.trim()) {
    return path.resolve(env.MUSE_MCP_DATA_DIR.trim());
  }
  if (platform === "win32") {
    return path.join(env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local"), "deti-muse-mcp");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "deti-muse-mcp");
  }
  return path.join(env.XDG_DATA_HOME ?? path.join(homeDir, ".local", "share"), "deti-muse-mcp");
}

export function parseHeadlessPolicy(raw: string | undefined): HeadlessPolicy {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === "auto") return "auto";
  if (normalized === "1" || normalized === "true" || normalized === "always") return "always";
  if (normalized === "0" || normalized === "false" || normalized === "never") return "never";
  return "auto";
}

export function parseLogLevel(raw: string | undefined): LogLevel {
  const normalized = raw?.trim().toLowerCase();
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error" ||
    normalized === "silent"
  ) {
    return normalized;
  }
  return "info";
}

export function parseBridgePorts(raw: string | undefined): number[] {
  if (!raw?.trim()) return [...DEFAULT_BRIDGE_PORTS];
  const parsed = raw
    .split(",")
    .map((entry) => Number.parseInt(entry.trim(), 10))
    .filter((port) => Number.isInteger(port) && port >= 0 && port <= 65_535);
  return parsed.length > 0 ? [...new Set(parsed)] : [...DEFAULT_BRIDGE_PORTS];
}

export function resolveExtensionDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DETI_BRIDGE_EXTENSION_DIR?.trim();
  if (configured) return path.resolve(configured);

  const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
  const sharedExtension = path.resolve(packageRoot, "..", "deti-bridge-extension");
  if (existsSync(sharedExtension)) return sharedExtension;

  const localExtension = path.resolve(packageRoot, "extension");
  if (existsSync(localExtension)) return localExtension;

  return sharedExtension;
}

export function resolveMuseUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_MUSE_URL;
  return trimmed.replace(/\/+$/, "");
}

/**
 * The secret Deti started this process with (DETI_RUNTIME_SECRET): the only key that lets a browser session into the
 * local session bridge. It is taken out of the environment so the browsers this process launches never inherit it.
 */
export function takeRuntimeSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.DETI_RUNTIME_SECRET?.trim();
  delete env.DETI_RUNTIME_SECRET;
  return value ? value : undefined;
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const browserExecutable = env.MUSE_MCP_BROWSER_EXECUTABLE?.trim();
  const proxy = env.MUSE_MCP_PROXY?.trim();
  const videoProxy = env.MUSE_MCP_VIDEO_PROXY?.trim();
  const proxyBypass = env.MUSE_MCP_PROXY_BYPASS?.trim();
  const locale = env.MUSE_MCP_LOCALE?.trim() || "en-US";
  const acceptLanguage = env.MUSE_MCP_ACCEPT_LANGUAGE?.trim() || `${locale},en;q=0.9`;
  const timezone = env.MUSE_MCP_TIMEZONE?.trim() || "America/New_York";
  const initialWaitRaw = Number.parseInt(env.MUSE_MCP_INITIAL_WAIT_SECONDS ?? "", 10);
  const initialWaitSeconds =
    Number.isInteger(initialWaitRaw) && initialWaitRaw >= 1 && initialWaitRaw <= MAX_MCP_TOOL_CALL_SECONDS
      ? initialWaitRaw
      : DEFAULT_INITIAL_WAIT_SECONDS;

  return {
    museUrl: resolveMuseUrl(env.MUSE_MCP_URL),
    dataDir: resolveDefaultDataDir(env),
    dataDirSource: resolveDataDirSource(env),
    ...(browserExecutable ? { browserExecutable } : {}),
    headlessPolicy: parseHeadlessPolicy(env.MUSE_MCP_HEADLESS),
    logLevel: parseLogLevel(env.MUSE_MCP_LOG_LEVEL),
    initialWaitSeconds,
    bridgePorts: parseBridgePorts(env.MUSE_MCP_BRIDGE_PORTS),
    extensionDirectory: resolveExtensionDirectory(env),
    ...(proxy ? { proxy } : {}),
    ...(videoProxy ? { videoProxy } : {}),
    ...(proxyBypass ? { proxyBypass } : {}),
    locale,
    acceptLanguage,
    timezone,
  };
}
