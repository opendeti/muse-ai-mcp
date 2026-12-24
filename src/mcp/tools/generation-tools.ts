import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_MCP_TOOL_CALL_SECONDS, normalizeAspectRatio } from "../../config/constants.js";
import { MuseError } from "../../domain/errors.js";
import { assertExistingFiles, requireAbsoluteDirectory } from "../../domain/paths.js";
import type { MuseService } from "../../muse/muse-service.js";
import {
  aspectRatioSchema,
  attachmentFilesSchema,
  createProgressReporter,
  durationSecondsSchema,
  errorResult,
  jobOutputSchema,
  optionalAccountIdSchema,
  optionalProxySchema,
  outputDirSchema,
  structuredOk,
  toJobStructuredOutput,
} from "../schemas.js";

/** The most files Muse takes on one message (attachmentFilesSchema): a clip's starting picture and its other references together. */
const MUSE_MAX_ATTACHMENTS = 8;

function resolveOutputDirectory(muse: MuseService, outputDir?: string): string {
  const chosen = outputDir?.trim();
  if (!chosen) return muse.store.outputsDir;
  return requireAbsoluteDirectory(chosen, "outputDir");
}

export function registerGenerationTools(server: McpServer, muse: MuseService): void {
  server.registerTool(
    "muse_generate_image",
    {
      title: "Generate Image with Muse Image 2",
      description:
        "Generate 1-4 images using Meta Muse (Muse Image 2) and download full-resolution originals locally. Poll muse_job_status if status is queued or running.",
      inputSchema: {
        prompt: z.string().min(3).max(20_000).describe("Detailed visual prompt for Muse Image 2."),
        aspectRatio: aspectRatioSchema,
        count: z.number().int().min(1).max(4).default(1).describe("Number of images to request (1-4)."),
        referenceFiles: attachmentFilesSchema,
        outputDir: outputDirSchema,
        fileName: z.string().max(120).optional().describe("Optional safe filename stem."),
        clientRequestId: z.string().max(80).optional().describe("Optional caller key: the same key again returns the job it already started."),
        chat: z.string().max(300).optional().describe("Optional existing chat thread to continue."),
        newThread: z.boolean().default(true).describe("Start a fresh thread by default for clean generation."),
        accountId: optionalAccountIdSchema,
      },
      outputSchema: jobOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, extra) => {
      try {
        const refs = assertExistingFiles(input.referenceFiles);
        const outputDirectory = resolveOutputDirectory(muse, input.outputDir);
        const onProgress = createProgressReporter(extra);

        const job = await muse.submitJob(
          {
            ...(input.accountId ? { accountId: input.accountId } : {}),
            kind: "image",
            prompt: input.prompt,
            aspectRatio: normalizeAspectRatio(input.aspectRatio),
            count: input.count,
            referenceFiles: refs,
            outputDirectory,
            download: true,
            newThread: input.chat ? false : input.newThread,
            ...(input.chat ? { chatTarget: input.chat } : {}),
            ...(input.fileName ? { fileName: input.fileName } : {}),
            ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
          },
          {
            maxCallMs: MAX_MCP_TOOL_CALL_SECONDS * 1_000,
            ...(onProgress ? { onProgress } : {}),
          },
        );
        return structuredOk(toJobStructuredOutput(job));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_generate_video",
    {
      title: "Generate Video with Muse Video 2",
      description:
        "Start a Meta Muse Video 2 generation job (4-30s 720p clip with native synchronized audio, optional inputImage it starts from, optional referenceFiles such as casting pictures) and return jobId without blocking. Poll muse_job_status until done.",
      inputSchema: {
        prompt: z.string().min(3).max(20_000).describe("Detailed scene and motion prompt for Muse Video 2."),
        aspectRatio: aspectRatioSchema,
        durationSeconds: durationSecondsSchema,
        inputImage: z.string().optional().describe("Optional absolute path to the picture the clip starts from (attached first)."),
        referenceFiles: attachmentFilesSchema.describe(
          "Optional absolute paths of more reference pictures (casting, props, places), attached after inputImage; 8 files at most in all.",
        ),
        outputDir: outputDirSchema,
        fileName: z.string().max(120).optional().describe("Optional safe filename stem."),
        clientRequestId: z.string().max(80).optional().describe("Optional caller key: the same key again returns the job it already started."),
        chat: z.string().max(300).optional().describe("Optional existing chat thread to continue."),
        newThread: z.boolean().default(true).describe("Start a fresh thread by default for clean generation."),
        accountId: optionalAccountIdSchema,
        proxy: optionalProxySchema.describe(
          "Optional proxy URL for this clip: only the prompt is sent through it (the reply is read and the MP4 downloaded on the own route). Falls back to the account's saved videoProxy; with no proxy at all no clip is sent.",
        ),
      },
      outputSchema: jobOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, extra) => {
      try {
        // the picture it starts from first, then the other references (each once); Muse takes 8 files on a message
        const start = input.inputImage?.trim();
        const asked = [...new Set([...(start ? [start] : []), ...input.referenceFiles.map((f) => f.trim()).filter(Boolean)])];
        if (asked.length > MUSE_MAX_ATTACHMENTS) {
          throw new MuseError("validation_error", `Muse AI takes ${MUSE_MAX_ATTACHMENTS} pictures on a clip; ${asked.length} were given.`);
        }
        const refs = asked.length ? assertExistingFiles(asked) : [];
        const outputDirectory = resolveOutputDirectory(muse, input.outputDir);
        const onProgress = createProgressReporter(extra);

        const job = await muse.submitJob(
          {
            ...(input.accountId ? { accountId: input.accountId } : {}),
            kind: "video",
            prompt: input.prompt,
            aspectRatio: normalizeAspectRatio(input.aspectRatio),
            ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
            referenceFiles: refs,
            outputDirectory,
            download: true,
            newThread: input.chat ? false : input.newThread,
            ...(input.chat ? { chatTarget: input.chat } : {}),
            ...(input.fileName ? { fileName: input.fileName } : {}),
            ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
            ...(input.proxy !== undefined ? { proxy: input.proxy } : {}),
          },
          {
            maxCallMs: MAX_MCP_TOOL_CALL_SECONDS * 1_000,
            ...(onProgress ? { onProgress } : {}),
          },
        );
        return structuredOk(toJobStructuredOutput(job));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
