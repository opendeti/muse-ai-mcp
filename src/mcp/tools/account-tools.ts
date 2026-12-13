import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { validateAccountId } from "../../domain/paths.js";
import type { MuseService } from "../../muse/muse-service.js";
import {
  accountAttachOutputSchema,
  accountIdSchema,
  accountListOutputSchema,
  accountLoginOutputSchema,
  accountLogoutOutputSchema,
  accountProxyOutputSchema,
  accountQuotaBulkOutputSchema,
  accountQuotaOutputSchema,
  accountStatusOutputSchema,
  doctorOutputSchema,
  errorResult,
  optionalAccountIdSchema,
  optionalProxySchema,
  resetMuseBulkOutputSchema,
  resetMuseOutputSchema,
  setDefaultAccountOutputSchema,
  structuredOk,
} from "../schemas.js";

export function registerAccountTools(server: McpServer, muse: MuseService): void {
  server.registerTool(
    "muse_doctor",
    {
      title: "Run Muse AI Plugin Diagnostics",
      description:
        "Inspect local environment health (Node.js version, detected Chrome/Chromium/Edge browser, plugin data directory, FFprobe, and Muse AI login session) without opening a browser.",
      inputSchema: {
        accountId: optionalAccountIdSchema.describe("Optional local account ID to validate."),
      },
      outputSchema: doctorOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ accountId }) => {
      try {
        if (accountId !== undefined) validateAccountId(accountId);
        const report = await muse.doctor();
        return structuredOk({ ...report });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_account_status",
    {
      title: "Check Muse AI Account Status",
      description:
        "Check whether a Muse AI account is signed in and ready, and automatically import any queued Deti Bridge browser session if present.",
      inputSchema: {
        accountId: optionalAccountIdSchema,
        verifyLive: z
          .boolean()
          .default(false)
          .describe("Set true to actively verify the saved session headlessly against https://muse.ai."),
      },
      outputSchema: accountStatusOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ accountId, verifyLive }) => {
      try {
        const result = await muse.getAccountStatus({
          ...(accountId ? { accountId } : {}),
          verifyLive,
        });
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_account_login",
    {
      title: "Connect Muse AI via Deti Bridge",
      description:
        "Arm the localhost Deti Bridge extension endpoint so the user can transfer their existing signed-in Meta Muse session from Chrome/Edge without opening a separate browser window, and return waiting_for_login immediately.",
      inputSchema: {
        accountId: optionalAccountIdSchema,
        label: z.string().min(1).max(100).optional().describe("Optional display label for this account profile."),
        force: z
          .boolean()
          .default(false)
          .describe("Set true to re-arm Deti Bridge for a fresh session even if the account was marked connected."),
        proxy: optionalProxySchema,
      },
      outputSchema: accountLoginOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ accountId, label, force, proxy }) => {
      try {
        const result = await muse.beginInteractiveLogin({
          ...(accountId ? { accountId } : {}),
          ...(label ? { label } : {}),
          force,
          ...(proxy !== undefined ? { proxy } : {}),
        });
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_account_proxy",
    {
      title: "Configure Muse AI Account Proxy",
      description:
        "Inspect, set, or clear proxies for a Muse AI account: 'proxy' routes all traffic, while 'videoProxy' routes ONLY video prompt submission and Reset Muse (keeping chat, image generation, video result polling, and media downloads direct). Omit both to inspect, or pass 'none' / '' to clear.",
      inputSchema: {
        accountId: optionalAccountIdSchema,
        proxy: optionalProxySchema,
        videoProxy: optionalProxySchema.describe(
          "Optional proxy URL used ONLY when submitting video prompts (muse_generate_video) and running muse_reset_muse; polling and downloading video results remain direct.",
        ),
      },
      outputSchema: accountProxyOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ accountId, proxy, videoProxy }) => {
      try {
        const result = await muse.setAccountProxy({
          ...(accountId ? { accountId } : {}),
          ...(proxy !== undefined ? { proxy } : {}),
          ...(videoProxy !== undefined ? { videoProxy } : {}),
        });
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_reset_muse",
    {
      title: "Reset Muse AI (Đặt lại Muse)",
      description:
        "Perform Settings -> Data Controls -> Reset Muse ('Đặt lại Muse') on https://muse.ai, optionally routing Chromium through a specified proxy for the reset operation.",
      inputSchema: {
        accountId: optionalAccountIdSchema,
        proxy: optionalProxySchema,
        agentName: z
          .string()
          .min(1)
          .max(100)
          .default("Muse")
          .describe("Muse agent name typed into the Reset Muse confirmation dialog (default: 'Muse')."),
        dryRun: z
          .boolean()
          .default(false)
          .describe("Set true to navigate to Settings -> Data Controls and verify the Reset Muse button without resetting."),
      },
      outputSchema: resetMuseOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ accountId, proxy, agentName, dryRun }) => {
      try {
        const result = await muse.resetMuse({
          ...(accountId ? { accountId } : {}),
          ...(proxy !== undefined ? { proxy } : {}),
          agentName,
          dryRun,
        });
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_account_logout",
    {
      title: "Sign Out of Muse AI",
      description:
        "Close any running browser session for the account and wipe its saved local profile/cookies. Optionally remove the account record completely.",
      inputSchema: {
        accountId: optionalAccountIdSchema,
        removeRecord: z
          .boolean()
          .default(false)
          .describe("Set true to delete the account record from accounts.json in addition to clearing cookies/profile."),
      },
      outputSchema: accountLogoutOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ accountId, removeRecord }) => {
      try {
        const result = await muse.logoutAccount(accountId, { removeRecord });
        return structuredOk(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_list_accounts",
    {
      title: "List Muse AI Accounts",
      description:
        "List all configured local Muse AI account profiles, connection states, busy/parallel status, and default account ID without revealing secrets.",
      inputSchema: {},
      outputSchema: accountListOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const result = await muse.listAccounts();
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_set_default_account",
    {
      title: "Set Default Muse AI Account",
      description: "Switch the default local Muse AI account profile used when accountId is omitted on stateful calls.",
      inputSchema: {
        accountId: accountIdSchema.describe("Existing local account ID to make default."),
      },
      outputSchema: setDefaultAccountOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ accountId }) => {
      try {
        const result = await muse.setDefaultAccount(accountId);
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_account_quota",
    {
      title: "Check Muse AI Account Quota",
      description:
        "Inspect live Muse AI account quota/credits via passive API responses, same-origin usage endpoints, and page/Settings DOM without resetting the session.",
      inputSchema: {
        accountId: optionalAccountIdSchema,
      },
      outputSchema: accountQuotaOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ accountId }) => {
      try {
        const result = await muse.checkAccountQuota(accountId);
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_account_attach",
    {
      title: "Attach a Signed-In Browser to Muse AI",
      description:
        "Attach a Muse AI account to a local Chrome/GPMLogin browser over its localhost CDP endpoint and verify Muse session unless syncOnly is true.",
      inputSchema: {
        accountId: optionalAccountIdSchema,
        label: z.string().min(1).max(100).optional().describe("Optional display label for the account."),
        cdpUrl: z.string().max(200).describe("The browser's local debugging address, http://127.0.0.1:<port>."),
        gpmProfile: z.string().min(1).max(120).optional().describe("Optional GPMLogin profile ID bound to this account."),
        syncOnly: z.boolean().optional().describe("When true, syncs the live CDP endpoint without running a separate navigation auth check."),
      },
      outputSchema: accountAttachOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ accountId, label, cdpUrl, gpmProfile, syncOnly }) => {
      try {
        const result = await muse.attachBrowser({
          ...(accountId ? { accountId } : {}),
          ...(label ? { label } : {}),
          cdpUrl,
          ...(gpmProfile ? { gpmProfile } : {}),
          ...(syncOnly !== undefined ? { syncOnly } : {}),
        });
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_reset_muse_bulk",
    {
      title: "Bulk Reset Muse AI Accounts",
      description:
        "Reset multiple connected Muse AI accounts in parallel (default 6 concurrent workers) via Settings -> Data Controls -> Reset Muse.",
      inputSchema: {
        accountIds: z.array(accountIdSchema).optional().describe("Optional list of account IDs to reset; omits to reset all connected accounts."),
        proxy: optionalProxySchema,
        agentName: z.string().min(1).max(100).default("Muse").describe("Muse agent name typed into the confirmation dialog."),
        dryRun: z.boolean().default(false).describe("When true, verifies the Reset Muse dialog without resetting."),
        concurrency: z.number().int().min(1).max(10).default(6).describe("Max parallel browser workers (1-10, default 6)."),
      },
      outputSchema: resetMuseBulkOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ accountIds, proxy, agentName, dryRun, concurrency }) => {
      try {
        const result = await muse.resetMuseBulk({
          ...(accountIds ? { accountIds } : {}),
          ...(proxy !== undefined ? { proxy } : {}),
          agentName,
          dryRun,
          concurrency,
        });
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "muse_account_quota_bulk",
    {
      title: "Bulk Check Muse AI Accounts Quota",
      description:
        "Check live quota/credits across multiple Muse AI accounts in parallel (default 6 concurrent workers).",
      inputSchema: {
        accountIds: z.array(accountIdSchema).optional().describe("Optional list of account IDs to check; omits to check all connected accounts."),
        concurrency: z.number().int().min(1).max(10).default(6).describe("Max parallel browser workers (1-10, default 6)."),
      },
      outputSchema: accountQuotaBulkOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ accountIds, concurrency }) => {
      try {
        const result = await muse.checkAccountsQuotaBulk({
          ...(accountIds ? { accountIds } : {}),
          concurrency,
        });
        return structuredOk({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
