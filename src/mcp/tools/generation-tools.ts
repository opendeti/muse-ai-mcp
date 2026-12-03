import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_MCP_TOOL_CALL_SECONDS } from "../../config/constants.js";
import { assertExistingFiles, requireAbsoluteDirectory } from "../../domain/paths.js";
import type { MuseService } from "../../muse/muse-service.js";
import {
  aspectRatioSchema,
  attachmentFilesSchema,
  createProgressReporter,
  errorResult,
  jobOutputSchema,
  optionalAccountIdSchema,
  optionalProxySchema,
  outputDirSchema,
  structuredOk,
  toJobStructuredOutput,
} from "../schemas.js";

function resolveOutputDirectory(muse: MuseService, outputDir?: string): string {
  const chosen = outputDir?.trim();
  if (!chosen) return muse.store.outputsDir;
  return requireAbsoluteDirectory(chosen, "outputDir");
}

export function registerGenerationTools(server: McpServer, muse: MuseService): void {
  server.registerTool(
    "muse_generate_image",
    {
      title: "Generate Image with Muse AI",
      description:
        "Generate 1-4 images using Meta Muse (Muse Image) and download them locally. Poll muse_job_status if status is queued or running.",
      inputSchema: {
        prompt: z.string().min(3).max(20_000).describe("Detailed visual prompt for Muse Image."),
        aspectRatio: aspectRatioSchema,
        count: z.number().int().min(1).max(4).default(1).describe("Number of images to request (1-4)."),
        referenceFiles: attachmentFilesSchema,
        outputDir: outputDirSchema,
        fileName: z.string().max(120).optional().describe("Optional safe filename stem."),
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
            aspectRatio: input.aspectRatio,
            count: input.count,
            referenceFiles: refs,
            outputDirectory,
            download: true,
            newThread: input.chat ? false : input.newThread,
            ...(input.chat ? { chatTarget: input.chat } : {}),
            ...(input.fileName ? { fileName: input.fileName } : {}),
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
      title: "Generate Video with Muse AI",
      description:
        "Start a Meta Muse video generation job (~10s clip, optional inputImage) and return jobId without blocking. Poll muse_job_status until done.",
      inputSchema: {
        prompt: z.string().min(3).max(20_000).describe("Detailed scene and motion prompt for Muse Video."),
        aspectRatio: aspectRatioSchema,
        inputImage: z.string().optional().describe("Optional absolute path to a reference image."),
        outputDir: outputDirSchema,
        fileName: z.string().max(120).optional().describe("Optional safe filename stem."),
        chat: z.string().max(300).optional().describe("Optional existing chat thread to continue."),
        newThread: z.boolean().default(true).describe("Start a fresh thread by default for clean generation."),
        accountId: optionalAccountIdSchema,
        proxy: optionalProxySchema.describe(
          "Optional proxy URL used ONLY while submitting the video prompt (polling and downloading the resulting MP4 stay direct). Falls back to the account's saved videoProxy.",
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
        const refs = input.inputImage?.trim() ? assertExistingFiles([input.inputImage.trim()]) : [];
        const outputDirectory = resolveOutputDirectory(muse, input.outputDir);
        const onProgress = createProgressReporter(extra);

        const job = await muse.submitJob(
          {
            ...(input.accountId ? { accountId: input.accountId } : {}),
            kind: "video",
            prompt: input.prompt,
            aspectRatio: input.aspectRatio,
            referenceFiles: refs,
            outputDirectory,
            download: true,
            newThread: input.chat ? false : input.newThread,
            ...(input.chat ? { chatTarget: input.chat } : {}),
            ...(input.fileName ? { fileName: input.fileName } : {}),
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
