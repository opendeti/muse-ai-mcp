import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_MCP_TOOL_CALL_SECONDS } from "../../config/constants.js";
import { requireAbsoluteDirectory, validateAccountId } from "../../domain/paths.js";
import type { MuseService } from "../../muse/muse-service.js";
import {
  accountIdSchema,
  createProgressReporter,
  errorResult,
  jobOutputSchema,
  listJobsOutputSchema,
  outputDirSchema,
  structuredOk,
  toJobStructuredOutput,
  toPublicJobStatus,
} from "../schemas.js";

const publicStatusFilterEnum = z.enum(["queued", "running", "done", "failed"]);

export function registerJobTools(server: McpServer, muse: MuseService): void {
  server.registerTool(
    "muse_job_status",
    {
      title: "Check Muse AI Job Status",
      description:
        "Poll status (queued, running, done, failed), reply text, and downloaded media files of a Muse AI job.",
      inputSchema: {
        jobId: z.string().uuid().describe("Exact job UUID returned by muse_chat, muse_generate_image, or muse_generate_video."),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_MCP_TOOL_CALL_SECONDS)
          .default(5)
          .describe("Maximum seconds (0-25) to wait for completion; pass 0 for an instant local check."),
      },
      outputSchema: jobOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ jobId, waitSeconds }, extra) => {
      try {
        const onProgress = createProgressReporter(extra);
        const job = await muse.refreshJob(jobId, waitSeconds, {
          ...(onProgress ? { onProgress } : {}),
        });
        return structuredOk(toJobStructuredOutput(job));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_list_jobs",
    {
      title: "List Muse AI Jobs",
      description: "List persisted Muse AI jobs filtered by account, status, or kind without opening a browser.",
      inputSchema: {
        accountId: accountIdSchema.optional().describe("Optional local account ID filter."),
        status: publicStatusFilterEnum.optional().describe("Optional status filter (queued, running, done, failed)."),
        kind: z.enum(["chat", "image", "video"]).optional().describe("Optional job kind filter."),
        limit: z.number().int().min(1).max(100).default(20).describe("Maximum number of jobs to return."),
      },
      outputSchema: listJobsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ accountId, status, kind, limit }) => {
      try {
        const validatedAccountId = accountId !== undefined ? validateAccountId(accountId) : undefined;
        const rawJobs = await muse.store.listJobs({
          limit: status ? 100 : limit,
          ...(validatedAccountId ? { accountId: validatedAccountId } : {}),
          ...(kind ? { kind } : {}),
        });
        const mapped = rawJobs
          .map((job) => ({
            jobId: job.id,
            accountId: job.accountId,
            kind: job.kind,
            status: toPublicJobStatus(job.status),
            detailStatus: job.status,
            promptPreview: job.promptPreview,
            ...(job.threadUrl ? { threadUrl: job.threadUrl } : {}),
            downloadedFilesCount: job.downloadedFilesCount,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
            ...(job.error ? { error: job.error } : {}),
          }))
          .filter((item) => !status || item.status === status)
          .slice(0, limit);

        return structuredOk({ count: mapped.length, jobs: mapped });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_download_job",
    {
      title: "Download Muse AI Job Media",
      description: "Re-download media assets produced by a Muse AI job into outputDir.",
      inputSchema: {
        jobId: z.string().uuid().describe("Exact job UUID."),
        outputDir: outputDirSchema,
      },
      outputSchema: jobOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ jobId, outputDir }) => {
      try {
        const targetDir = outputDir?.trim() ? requireAbsoluteDirectory(outputDir.trim(), "outputDir") : undefined;
        const job = await muse.downloadJobMedia(jobId, targetDir);
        return structuredOk(toJobStructuredOutput(job));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
