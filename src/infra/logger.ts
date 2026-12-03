import type { LogLevel } from "../config/env.js";
import { redactSensitiveText } from "../domain/errors.js";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
};

const SENSITIVE_KEY = /(?:cookie|token|secret|password|authorization|sid|session|email|mail|credential|auth)/i;

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[TRUNCATED]";
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const nested: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(key) && item !== undefined && item !== null && item !== "") {
        nested[key] = "[REDACTED]";
      } else {
        nested[key] = sanitizeValue(item, depth + 1);
      }
    }
    return nested;
  }
  return value;
}

export function sanitizeLogContext(context?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!context) return undefined;
  return sanitizeValue(context, 0) as Record<string, unknown>;
}

export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export class StderrLogger implements Logger {
  constructor(
    private readonly minLevel: LogLevel = "info",
    private readonly scope = "deti-muse-mcp",
  ) {}

  debug(message: string, context?: Record<string, unknown>): void {
    this.emit("debug", message, context);
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.emit("info", message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.emit("warn", message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.emit("error", message, context);
  }

  child(scope: string): Logger {
    return new StderrLogger(this.minLevel, `${this.scope}:${scope}`);
  }

  private emit(level: Exclude<LogLevel, "silent">, message: string, context?: Record<string, unknown>): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.minLevel]) return;
    const safeMessage = redactSensitiveText(message);
    const safe = sanitizeLogContext(context);
    const suffix = safe && Object.keys(safe).length > 0 ? ` ${JSON.stringify(safe)}` : "";
    console.error(`[${new Date().toISOString()}] [${level.toUpperCase()}] [${this.scope}] ${safeMessage}${suffix}`);
  }
}

export const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => noopLogger,
};
