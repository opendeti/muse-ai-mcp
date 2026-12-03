import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_MCP_TOOL_CALL_SECONDS } from "../../config/constants.js";
import { assertExistingFiles, requireAbsoluteDirectory } from "../../domain/paths.js";
import type { MuseService } from "../../muse/muse-service.js";
import {
  attachmentFilesSchema,
  createProgressReporter,
  dumpDomOutputSchema,
  errorResult,
  jobOutputSchema,
  listChatsOutputSchema,
  newChatOutputSchema,
  optionalAccountIdSchema,
  outputDirSchema,
  readChatOutputSchema,
  structuredOk,
  toJobStructuredOutput,
} from "../schemas.js";

export function registerChatTools(server: McpServer, muse: MuseService): void {
  server.registerTool(
    "muse_chat",
    {
      title: "Send Message to Muse AI",
      description:
        "Send a prompt and optional attachments to Meta Muse (https://muse.ai). Returns the reply inline if completed within ~20s, or returns a running jobId to poll via muse_job_status.",
      inputSchema: {
        prompt: z.string().min(1).max(40_000).describe("Prompt or instruction sent verbatim to Muse AI."),
        chat: z
          .string()
          .max(300)
          .optional()
          .describe("Optional target chat (title substring, sidebar index, thread UUID, or full URL)."),
        newThread: z
          .boolean()
          .default(false)
          .describe("Set true to open a new side chat / fresh thread before sending."),
        files: attachmentFilesSchema,
        downloadMedia: z
          .boolean()
          .default(true)
          .describe("Automatically download generated images/videos from the reply into outputDir."),
        outputDir: outputDirSchema,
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
        const refs = assertExistingFiles(input.files);
        const outputDirectory = input.outputDir?.trim()
          ? requireAbsoluteDirectory(input.outputDir.trim(), "outputDir")
          : muse.store.outputsDir;

        const onProgress = createProgressReporter(extra);
        const job = await muse.submitJob(
          {
            ...(input.accountId ? { accountId: input.accountId } : {}),
            kind: "chat",
            prompt: input.prompt,
            ...(input.chat ? { chatTarget: input.chat } : {}),
            newThread: input.newThread,
            referenceFiles: refs,
            outputDirectory,
            download: input.downloadMedia,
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
    "muse_list_chats",
    {
      title: "List Muse AI Chats",
      description: "List recent Muse AI threads/chats visible in the sidebar.",
      inputSchema: {
        query: z.string().max(200).optional().describe("Optional case-insensitive title filter."),
        accountId: optionalAccountIdSchema,
      },
      outputSchema: listChatsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ query, accountId }) => {
      try {
        const res = await muse.listChats({
          ...(accountId ? { accountId } : {}),
          ...(query ? { query } : {}),
        });
        return structuredOk({
          count: res.chats.length,
          threadUrl: res.threadUrl,
          chats: res.chats,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_read_chat",
    {
      title: "Read Muse AI Chat Messages",
      description: "Read rendered messages and media links from the current or specified Muse AI chat.",
      inputSchema: {
        chat: z.string().max(300).optional().describe("Optional chat title, index, UUID, or URL to open first."),
        max: z.number().int().min(1).max(200).default(50).describe("Maximum recent messages to return."),
        accountId: optionalAccountIdSchema,
      },
      outputSchema: readChatOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ chat, max, accountId }) => {
      try {
        const res = await muse.readChat({
          ...(accountId ? { accountId } : {}),
          ...(chat ? { chatTarget: chat } : {}),
          max,
        });
        return structuredOk({ ...res });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_new_chat",
    {
      title: "Start New Muse AI Chat",
      description: "Open a new side chat or fresh composer in Muse AI.",
      inputSchema: {
        accountId: optionalAccountIdSchema,
      },
      outputSchema: newChatOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ accountId }) => {
      try {
        const res = await muse.newChat({ ...(accountId ? { accountId } : {}) });
        return structuredOk(res);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_dump_dom",
    {
      title: "Dump Muse AI DOM Diagnostics",
      description: "Save a DOM snapshot and screenshot into the plugin diagnostics folder to troubleshoot UI selector changes.",
      inputSchema: {
        accountId: optionalAccountIdSchema,
      },
      outputSchema: dumpDomOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ accountId }) => {
      try {
        const res = await muse.dumpDom(accountId);
        return structuredOk(res);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
