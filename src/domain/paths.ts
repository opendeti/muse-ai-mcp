import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { MuseError } from "./errors.js";

export const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateAccountId(accountId: string): string {
  const normalized = accountId.trim().toLowerCase();
  if (!ACCOUNT_ID_PATTERN.test(normalized)) {
    throw new MuseError(
      "validation_error",
      "accountId must be 1-48 lowercase letters, numbers, underscores, or hyphens and start with a letter or number.",
      ["Use an ID such as default, personal, or team_1."],
    );
  }
  return normalized;
}

export function validateJobId(jobId: string): string {
  const trimmed = jobId.trim();
  if (!UUID_PATTERN.test(trimmed)) {
    throw new MuseError("validation_error", "jobId must be a valid UUID returned by a Muse AI tool.");
  }
  return trimmed;
}

export function requireAbsoluteDirectory(value: string, field = "outputDir"): string {
  if (!value || !path.isAbsolute(value)) {
    throw new MuseError("validation_error", `${field} must be an absolute path. Received: ${value}`);
  }
  return path.resolve(value);
}

export function safeFileStem(value: string): string {
  const stem = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9-_ ]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return stem || "muse-asset";
}

export function assertExistingFiles(files: string[]): string[] {
  return files.map((file) => {
    if (!path.isAbsolute(file)) {
      throw new MuseError("validation_error", `Attachment file paths must be absolute: ${file}`);
    }
    const resolved = path.resolve(file);
    if (!existsSync(resolved)) {
      throw new MuseError("validation_error", `Attachment file does not exist: ${resolved}`);
    }
    const info = statSync(resolved);
    if (!info.isFile()) {
      throw new MuseError("validation_error", `Attachment path is not a regular file: ${resolved}`);
    }
    return resolved;
  });
}

export function validateLocalCdpUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new MuseError("validation_error", `Invalid Chromium CDP URL: ${value}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    throw new MuseError(
      "validation_error",
      "cdpUrl must be a localhost HTTP(S) endpoint. Remote browser-control endpoints are intentionally rejected.",
    );
  }
  return parsed.toString().replace(/\/$/, "");
}
