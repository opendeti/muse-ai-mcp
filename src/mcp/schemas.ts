import path from "node:path";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  MUSE_VIDEO_MAX_SECONDS,
  MUSE_VIDEO_MIN_SECONDS,
} from "../config/constants.js";
import { toErrorPayload } from "../domain/errors.js";
import type { JobStatus, MuseJob, PublicJobStatus } from "../domain/types.js";
import { inferMimeFromPath } from "../infra/media-probe.js";
import type { ProgressReporter } from "../muse/muse-service.js";

export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export interface McpStructuredResult<T extends Record<string, unknown> = Record<string, unknown>> {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: T;
  isError?: true;
}

export function structuredOk<T extends Record<string, unknown>>(value: T): McpStructuredResult<T> {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(value, null, 2),
      },
    ],
    structuredContent: value,
  };
}

export function errorResult(error: unknown): McpStructuredResult {
  const payload = toErrorPayload(error);
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: true,
  };
}

export function createProgressReporter(extra?: ToolExtra): ProgressReporter | undefined {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined || !extra?.sendNotification) {
    return undefined;
  }
  return async (progress: number, message: string): Promise<void> => {
    const clamped = Math.max(0, Math.min(100, Math.round(progress)));
    await extra
      .sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress: clamped,
          total: 100,
          message,
        },
      })
      .catch(() => undefined);
  };
}

export function toPublicJobStatus(status: JobStatus): PublicJobStatus {
  switch (status) {
    case "created":
    case "submitting":
      return "queued";
    case "running":
    case "downloading":
      return "running";
    case "completed":
      return "done";
    case "failed":
    case "needs_approval":
      return "failed";
  }
}

export interface MediaFileOutput {
  path: string;
  mime: string;
  width?: number;
  height?: number;
  durationSec?: number;
  sizeBytes?: number;
  sha256?: string;
}

export interface JobStructuredOutput {
  [key: string]: unknown;
  jobId: string;
  kind: "chat" | "image" | "video";
  status: PublicJobStatus;
  detailStatus: JobStatus;
  progress: number;
  accountId: string;
  threadUrl?: string;
  reply?: string;
  mediaUrls: string[];
  files: MediaFileOutput[];
  needsApproval?: boolean;
  errorCode?: string;
  error?: string;
}

export function toJobStructuredOutput(job: MuseJob): JobStructuredOutput {
  const files: MediaFileOutput[] = job.downloadedFiles.map((filePath, index) => {
    const absPath = path.resolve(filePath);
    const probe = job.mediaProbe?.[index];
    const mime = probe?.mime ?? inferMimeFromPath(absPath);
    return {
      path: absPath,
      mime,
      ...(probe?.width !== undefined ? { width: probe.width } : {}),
      ...(probe?.height !== undefined ? { height: probe.height } : {}),
      ...(probe?.durationSeconds !== undefined ? { durationSec: probe.durationSeconds } : {}),
      ...(probe?.sizeBytes !== undefined ? { sizeBytes: probe.sizeBytes } : {}),
      ...(probe?.sha256 ? { sha256: probe.sha256 } : {}),
    };
  });

  return {
    jobId: job.id,
    kind: job.kind,
    status: toPublicJobStatus(job.status),
    detailStatus: job.status,
    progress: job.progress,
    accountId: job.accountId,
    ...(job.threadUrl ? { threadUrl: job.threadUrl } : {}),
    ...(job.reply !== undefined ? { reply: job.reply } : {}),
    mediaUrls: job.mediaUrls,
    files,
    ...(job.needsApproval ? { needsApproval: true } : {}),
    ...(job.errorCode ? { errorCode: job.errorCode } : {}),
    ...(job.error ? { error: job.error } : {}),
  };
}

export const accountIdSchema = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/)
  .describe("Local account ID (lowercase letters, numbers, underscores, hyphens).");

export const optionalAccountIdSchema = accountIdSchema
  .optional()
  .describe(
    "Optional local account ID (e.g. 'default', 'work', or 'auto'). Pass 'auto' or omit on generation/new-thread calls to auto-select an idle connected account for parallel multi-account execution.",
  );

export const optionalProxySchema = z
  .string()
  .max(500)
  .optional()
  .describe(
    "Optional proxy URL (http://[user:pass@]host:port, https://..., socks5://host:port, or host:port[:user:pass]). Pass 'none' or 'direct' to bypass a configured proxy.",
  );

export const aspectRatioSchema = z
  .string()
  .max(32)
  .default("auto")
  .describe(
    "Requested aspect ratio hint (e.g. 16:9, 9:16, 1:1, 4:3, 3:4, 3:2, 2:3, 5:4, 4:5, 21:9, 4:1, 1:4, 8:1, 1:8, custom W:H, or auto).",
  );

export const durationSecondsSchema = z
  .number()
  .int()
  .min(MUSE_VIDEO_MIN_SECONDS)
  .max(MUSE_VIDEO_MAX_SECONDS)
  .optional()
  .describe(
    `Optional target clip length in seconds for Muse Video 2 (${MUSE_VIDEO_MIN_SECONDS}-${MUSE_VIDEO_MAX_SECONDS}s).`,
  );

export const outputDirSchema = z
  .string()
  .min(1)
  .optional()
  .describe("Optional absolute local directory to save downloaded media files.");

export const attachmentFilesSchema = z
  .array(z.string().min(1))
  .max(8)
  .default([])
  .describe("Optional list of absolute local file paths (images, videos, documents) to attach.");

export const mediaFileOutputSchema = z.object({
  path: z.string(),
  mime: z.string(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationSec: z.number().nonnegative().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
});

export const jobOutputSchema = z.object({
  jobId: z.string().uuid(),
  kind: z.enum(["chat", "image", "video"]),
  status: z.enum(["queued", "running", "done", "failed"]),
  detailStatus: z.string(),
  progress: z.number().min(0).max(100),
  accountId: z.string(),
  threadUrl: z.string().optional(),
  reply: z.string().optional(),
  mediaUrls: z.array(z.string()),
  files: z.array(mediaFileOutputSchema),
  needsApproval: z.boolean().optional(),
  errorCode: z.string().optional(),
  error: z.string().optional(),
});

export const bridgeStatusOutputSchema = z.object({
  running: z.boolean(),
  port: z.number().int().positive().optional(),
  pluginId: z.string(),
  pluginTitle: z.string(),
  domains: z.array(z.string()),
  waitingForBrowser: z.boolean(),
  queuedSession: z.boolean(),
  connectionRequestedAt: z.string().optional(),
  pendingAccountIds: z.array(z.string()).optional(),
  pendingAccounts: z
    .array(
      z.object({
        accountId: z.string(),
        label: z.string().optional(),
        requestedAt: z.string(),
      }),
    )
    .optional(),
});

export const doctorOutputSchema = z.object({
  ok: z.boolean(),
  server: z.string(),
  version: z.string(),
  museUrl: z.string(),
  nodeVersion: z.string(),
  node: z.object({
    version: z.string(),
    supported: z.boolean(),
  }),
  platform: z.string(),
  dataDir: z.string(),
  dataDirSource: z.string(),
  browserDetected: z.boolean(),
  browserExecutable: z.string().optional(),
  browser: z.object({
    detected: z.boolean(),
    executablePath: z.string().optional(),
  }),
  ffprobeAvailable: z.boolean(),
  extensionDirectory: z.string(),
  extensionPresent: z.boolean(),
  proxyConfigured: z.boolean(),
  proxy: z.string().optional(),
  videoProxy: z.string().optional(),
  bridge: bridgeStatusOutputSchema.optional(),
  session: z.object({
    hasAccount: z.boolean(),
    defaultAccountId: z.string().optional(),
    connectionStatus: z.string(),
    ready: z.boolean(),
  }),
  readyForUse: z.boolean(),
  issues: z.array(z.string()),
});

export const accountInviteSchema = z.object({
  code: z.string(),
  state: z.string().nullable().optional(),
  useCount: z.number().nullable().optional(),
  maxUses: z.number().nullable().optional(),
  usesLeft: z.number().nullable().optional(),
  hasRedeemedInviteCode: z.boolean().nullable().optional(),
  inviteLink: z.string().nullable().optional(),
  checkedAt: z.number().optional(),
});

export const accountSummaryItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  connectionStatus: z.string(),
  isDefault: z.boolean(),
  busy: z.boolean(),
  pendingLogin: z.boolean(),
  viewerId: z.string().optional(),
  inviteCode: z.string().optional(),
  invite: accountInviteSchema.optional(),
  lastVerifiedAt: z.string().optional(),
  browserMode: z.string(),
  proxy: z.string().optional(),
  videoProxy: z.string().optional(),
  videoAvailable: z.boolean().optional(),
  videoUnavailableAt: z.string().optional(),
});

export const accountStatusOutputSchema = z.object({
  status: z.enum(["connected", "needs_login"]),
  authenticated: z.boolean(),
  ready: z.boolean(),
  defaultAccountId: z.string().optional(),
  connectedCount: z.number().int().nonnegative(),
  busyAccountIds: z.array(z.string()),
  accounts: z.array(accountSummaryItemSchema),
  bridge: bridgeStatusOutputSchema.optional(),
  message: z.string(),
});

export const accountListOutputSchema = z.object({
  defaultAccountId: z.string().optional(),
  totalAccounts: z.number().int().nonnegative(),
  connectedCount: z.number().int().nonnegative(),
  busyAccountIds: z.array(z.string()),
  accounts: z.array(accountSummaryItemSchema),
  message: z.string(),
});

export const setDefaultAccountOutputSchema = z.object({
  accountId: z.string(),
  label: z.string(),
  connectionStatus: z.string(),
  previousDefaultAccountId: z.string().optional(),
  message: z.string(),
});

export const accountLoginOutputSchema = z.object({
  status: z.enum(["connected", "waiting_for_login"]),
  accountId: z.string(),
  loginUrl: z.string().optional(),
  bridgePort: z.number().int().positive().optional(),
  extensionDirectory: z.string().optional(),
  proxy: z.string().optional(),
  pendingAccountIds: z.array(z.string()).optional(),
  message: z.string(),
});

export const accountLogoutOutputSchema = z.object({
  accountId: z.string(),
  cleared: z.boolean(),
  clearedProfile: z.boolean(),
  removedRecord: z.boolean(),
});

export const accountProxyOutputSchema = z.object({
  accountId: z.string(),
  proxy: z.string().optional(),
  envProxy: z.string().optional(),
  effectiveProxy: z.string().optional(),
  videoProxy: z.string().optional(),
  envVideoProxy: z.string().optional(),
  effectiveVideoProxy: z.string().optional(),
  cleared: z.boolean(),
  message: z.string(),
});

export const resetMuseOutputSchema = z.object({
  accountId: z.string(),
  reset: z.boolean(),
  dryRun: z.boolean(),
  agentName: z.string(),
  proxyUsed: z.string().optional(),
  url: z.string(),
  controlsFound: z.array(z.string()).optional(),
  message: z.string(),
});

export const resetMuseBulkOutputSchema = z.object({
  total: z.number().int().nonnegative(),
  reset: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  results: z.array(
    z.object({
      accountId: z.string(),
      ok: z.boolean(),
      reset: z.boolean(),
      dryRun: z.boolean(),
      agentName: z.string().optional(),
      proxyUsed: z.string().optional(),
      message: z.string().optional(),
      error: z.string().optional(),
    }),
  ),
  message: z.string(),
});

export const quotaLimitBucketSchema = z.object({
  label: z.string().nullable().optional(),
  percentUsed: z.number().nullable().optional(),
  remaining: z.number().nullable().optional(),
  total: z.number().nullable().optional(),
  used: z.number().nullable().optional(),
  unit: z.string().nullable().optional(),
  resetAt: z.string().nullable().optional(),
  status: z.enum(["available", "low", "exhausted", "unlimited", "unknown", "auth_error", "check_failed"]).nullable().optional(),
  rawText: z.string().nullable().optional(),
});

export const accountQuotaBulkOutputSchema = z.object({
  checked: z.number().int().nonnegative(),
  available: z.number().int().nonnegative(),
  low: z.number().int().nonnegative(),
  exhausted: z.number().int().nonnegative(),
  authError: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  results: z.array(
    z.object({
      accountId: z.string(),
      ok: z.boolean(),
      status: z.enum(["available", "low", "exhausted", "unlimited", "unknown", "auth_error", "check_failed"]),
      remaining: z.number().nullable(),
      total: z.number().nullable(),
      used: z.number().nullable(),
      unit: z.string().nullable().optional(),
      plan: z.string().nullable().optional(),
      resetAt: z.string().nullable().optional(),
      checkedAt: z.number(),
      source: z.enum(["api", "dom", "runtime_limit", "auth_check"]),
      rawSummary: z.string().nullable().optional(),
      error: z.string().nullable().optional(),
      weeklyLimit: quotaLimitBucketSchema.nullable().optional(),
      temporaryLimit: quotaLimitBucketSchema.nullable().optional(),
      weeklyVideoLimit: quotaLimitBucketSchema.nullable().optional(),
      totalTokens: quotaLimitBucketSchema.nullable().optional(),
      inviteCode: z.string().nullable().optional(),
      invite: accountInviteSchema.nullable().optional(),
    }),
  ),
  message: z.string(),
});

export const listChatsOutputSchema = z.object({
  count: z.number().int().nonnegative(),
  threadUrl: z.string(),
  chats: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      title: z.string(),
      active: z.boolean(),
      threadId: z.string().optional(),
      threadUrl: z.string().optional(),
    }),
  ),
});

export const readChatOutputSchema = z.object({
  count: z.number().int().nonnegative(),
  threadUrl: z.string(),
  messages: z.array(
    z.object({
      role: z.enum(["user", "assistant", "unknown"]),
      text: z.string(),
      mediaUrls: z.array(z.string()),
    }),
  ),
});

export const newChatOutputSchema = z.object({
  threadUrl: z.string(),
});

export const listJobsOutputSchema = z.object({
  count: z.number().int().nonnegative(),
  jobs: z.array(
    z.object({
      jobId: z.string().uuid(),
      accountId: z.string(),
      kind: z.enum(["chat", "image", "video"]),
      status: z.enum(["queued", "running", "done", "failed"]),
      detailStatus: z.string(),
      promptPreview: z.string(),
      threadUrl: z.string().optional(),
      downloadedFilesCount: z.number().int().nonnegative(),
      createdAt: z.string(),
      updatedAt: z.string(),
      error: z.string().optional(),
    }),
  ),
});

export const dumpDomOutputSchema = z.object({
  url: z.string(),
  title: z.string(),
  htmlPath: z.string(),
  screenshotPath: z.string().optional(),
  counts: z.record(z.string(), z.number()),
});

export const accountQuotaOutputSchema = z.object({
  accountId: z.string(),
  inviteCode: z.string().optional(),
  invite: accountInviteSchema.optional(),
  quota: z.object({
    remaining: z.number().nullable(),
    total: z.number().nullable(),
    used: z.number().nullable(),
    unit: z.string().nullable().optional(),
    plan: z.string().nullable().optional(),
    resetAt: z.string().nullable().optional(),
    checkedAt: z.number(),
    status: z.enum(["available", "low", "exhausted", "unlimited", "unknown", "auth_error", "check_failed"]),
    source: z.enum(["api", "dom", "runtime_limit", "auth_check"]),
    rawSummary: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
    weeklyLimit: quotaLimitBucketSchema.nullable().optional(),
    temporaryLimit: quotaLimitBucketSchema.nullable().optional(),
    weeklyVideoLimit: quotaLimitBucketSchema.nullable().optional(),
    totalTokens: quotaLimitBucketSchema.nullable().optional(),
  }),
});

export const accountAttachOutputSchema = z.object({
  accountId: z.string(),
  status: z.enum(["connected", "connecting"]),
});

export const transferredCookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string(),
  path: z.string().optional(),
  hostOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  httpOnly: z.boolean().optional(),
  sameSite: z.enum(["no_restriction", "lax", "strict", "unspecified"]).optional(),
  expirationDate: z.number().optional(),
});

export const accountExportEntrySchema = z.object({
  accountId: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  status: z.string(),
  browserMode: z.string(),
  proxy: z.string().optional(),
  videoProxy: z.string().optional(),
  gpmProfile: z.string().optional(),
  cdpUrl: z.string().optional(),
  viewerId: z.string().optional(),
  inviteCode: z.string().optional(),
  lastVerifiedAt: z.string().optional(),
  cookies: z.array(transferredCookieSchema).optional(),
});

export const accountsExportOutputSchema = z.object({
  format: z.enum(["json", "jsonl", "txt"]),
  outputPath: z.string().optional(),
  total: z.number().int().nonnegative(),
  cookiesExported: z.number().int().nonnegative(),
  cookiesMissing: z.number().int().nonnegative(),
  accountIds: z.array(z.string()),
  accounts: z.array(accountExportEntrySchema).optional(),
  message: z.string(),
});

export const accountsImportOutputSchema = z.object({
  total: z.number().int().nonnegative(),
  added: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  dryRun: z.boolean(),
  results: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      accountId: z.string().optional(),
      label: z.string().optional(),
      action: z.enum(["added", "updated", "skipped", "failed"]),
      cookieCount: z.number().int().nonnegative().optional(),
      error: z.string().optional(),
    }),
  ),
  message: z.string(),
});
