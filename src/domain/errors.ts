export type MuseErrorCode =
  | "needs_login"
  | "needs_approval"
  | "quota_exceeded"
  | "timeout"
  | "blocked_prompt"
  | "validation_error"
  | "account_not_found"
  | "job_not_found"
  | "chat_not_found"
  | "ui_changed"
  | "generation_failed"
  | "download_failed"
  | "browser_error"
  | "internal_error";

export interface MuseErrorOptions {
  suggestions?: string[];
  retryable?: boolean;
  cause?: unknown;
}

export interface MuseErrorPayload {
  errorCode: MuseErrorCode;
  message: string;
  retryable: boolean;
  suggestions?: string[];
}

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const PROXY_CREDENTIAL_PATTERN = /\b((?:https?|socks[45]?):\/\/)[^/\s:@]+:[^/\s@]+@/gi;
const COOKIE_TOKEN_PATTERN =
  /\b(?:c_user|xs|fr|datr|sb|spin|access_token|notary_token|auth_token|session)=[^;\s"'&]+/gi;

export function redactSensitiveText(text: string): string {
  return text
    .replace(PROXY_CREDENTIAL_PATTERN, "$1[REDACTED]@")
    .replace(EMAIL_PATTERN, "[REDACTED_EMAIL]")
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(COOKIE_TOKEN_PATTERN, "[REDACTED_SESSION]");
}

export class MuseError extends Error {
  readonly code: MuseErrorCode;
  readonly suggestions: readonly string[];
  readonly retryable: boolean;

  constructor(code: MuseErrorCode, message: string, suggestionsOrOptions: string[] | MuseErrorOptions = []) {
    const options: MuseErrorOptions = Array.isArray(suggestionsOrOptions)
      ? { suggestions: suggestionsOrOptions }
      : suggestionsOrOptions;
    super(redactSensitiveText(message), options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "MuseError";
    this.code = code;
    this.suggestions = (options.suggestions ?? []).map(redactSensitiveText);
    this.retryable = options.retryable ?? false;
  }
}

const QUOTA_FAILURE_PATTERN =
  /rate limit|too many requests|quota exceeded|usage limit|limit reached|try again later|hết lượt|giới hạn/i;

const BLOCKED_PROMPT_PATTERN =
  /violates? (?:our )?(?:content |safety )?polic|safety (?:filter|policy|guidelines)|cannot assist|cannot generate|prohibited content|prompt injection|vi phạm chính sách|nội dung không phù hợp/i;

export function classifyMuseFailure(noticeText: string): MuseError {
  if (QUOTA_FAILURE_PATTERN.test(noticeText)) {
    return new MuseError(
      "quota_exceeded",
      "Muse AI reported a rate limit or usage quota limit.",
      {
        retryable: false,
        suggestions: ["Wait until the Muse account quota resets before retrying."],
      },
    );
  }
  if (BLOCKED_PROMPT_PATTERN.test(noticeText)) {
    return new MuseError(
      "blocked_prompt",
      "Muse AI refused or blocked the prompt due to safety or policy rules.",
      {
        retryable: false,
        suggestions: ["Adjust the prompt to comply with Meta Muse content guidelines and avoid roleplay wrappers."],
      },
    );
  }
  return new MuseError("generation_failed", `Muse AI reported an error: ${noticeText.slice(0, 200)}`, {
    retryable: true,
    suggestions: ["Inspect the prompt or run muse_dump_dom if the UI behaves unexpectedly."],
  });
}

export function toErrorPayload(error: unknown): MuseErrorPayload {
  if (error instanceof MuseError) {
    return {
      errorCode: error.code,
      message: redactSensitiveText(error.message),
      retryable: error.retryable,
      ...(error.suggestions.length > 0 ? { suggestions: [...error.suggestions] } : {}),
    };
  }
  if (error instanceof Error) {
    const cleanMessage = redactSensitiveText(error.message.split(/\r?\n/, 1)[0] || "Unexpected internal error.");
    const isTimeout = /\btimeout\b|\btimed out\b/i.test(cleanMessage);
    return {
      errorCode: isTimeout ? "timeout" : "internal_error",
      message: cleanMessage,
      retryable: isTimeout,
    };
  }
  return {
    errorCode: "internal_error",
    message: redactSensitiveText(String(error)),
    retryable: false,
  };
}

export function formatErrorText(error: unknown): string {
  const payload = toErrorPayload(error);
  const lines = [`Error (${payload.errorCode}): ${payload.message}`];
  if (payload.suggestions && payload.suggestions.length > 0) {
    lines.push("Suggestions:");
    for (const suggestion of payload.suggestions) {
      lines.push(`- ${suggestion}`);
    }
  }
  return lines.join("\n");
}
