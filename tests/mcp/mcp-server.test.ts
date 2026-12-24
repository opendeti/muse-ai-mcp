import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { normalizeAspectRatio } from "../../src/config/constants.js";
import { resolveExtensionDirectory } from "../../src/config/env.js";
import { BrowserManager } from "../../src/infra/browser-manager.js";
import { CookieBridge } from "../../src/infra/cookie-bridge.js";
import { noopLogger } from "../../src/infra/logger.js";
import { MuseStore } from "../../src/infra/store.js";
import { createMuseMcpServer } from "../../src/mcp/server.js";
import { MuseService } from "../../src/muse/muse-service.js";
import { PACKAGE_VERSION } from "../../src/version.js";

test("MCP server registers all 20 muse_* tools, multi-account controls, and Deti Bridge login sessions", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "muse-mcp-test-"));
  const store = new MuseStore(dir);
  await store.initialize();
  const browsers = new BrowserManager(store, { logger: noopLogger });
  const cookieBridge = new CookieBridge([0], noopLogger);
  const extensionDirectory = resolveExtensionDirectory();
  const muse = new MuseService({
    store,
    browsers,
    cookieBridge,
    extensionDirectory,
    museUrl: "https://muse.ai",
    dataDirSource: "MUSE_MCP_DATA_DIR",
    initialWaitSeconds: 5,
    logger: noopLogger,
  });

  const server = createMuseMcpServer({ muse });
  const client = new Client({ name: "muse-test-client", version: "0.2.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "muse_account_attach",
      "muse_account_login",
      "muse_account_logout",
      "muse_account_proxy",
      "muse_account_quota",
      "muse_account_quota_bulk",
      "muse_account_status",
      "muse_chat",
      "muse_doctor",
      "muse_download_job",
      "muse_dump_dom",
      "muse_export_accounts",
      "muse_generate_image",
      "muse_generate_video",
      "muse_import_accounts",
      "muse_job_status",
      "muse_list_accounts",
      "muse_list_chats",
      "muse_list_jobs",
      "muse_new_chat",
      "muse_read_chat",
      "muse_reset_muse",
      "muse_reset_muse_bulk",
      "muse_set_default_account",
    ]);

    const imgTool = listed.tools.find((t) => t.name === "muse_generate_image");
    const vidTool = listed.tools.find((t) => t.name === "muse_generate_video");
    const imgProps = (imgTool?.inputSchema as { properties?: Record<string, { type?: string; enum?: unknown }> })?.properties ?? {};
    const vidProps = (vidTool?.inputSchema as { properties?: Record<string, { type?: string; enum?: unknown }> })?.properties ?? {};
    assert.equal("model" in imgProps, false);
    assert.equal("model" in vidProps, false);
    assert.equal("durationSeconds" in vidProps, true);
    assert.equal(imgProps.aspectRatio?.type, "string");
    assert.equal(imgProps.aspectRatio?.enum, undefined);
    assert.equal(vidProps.aspectRatio?.type, "string");
    assert.equal(vidProps.aspectRatio?.enum, undefined);

    assert.equal(normalizeAspectRatio("4:5"), "4:5");
    assert.equal(normalizeAspectRatio("3:2"), "3:2");
    assert.equal(normalizeAspectRatio("2:3"), "2:3");
    assert.equal(normalizeAspectRatio("4:1"), "4:1");
    assert.equal(normalizeAspectRatio("16x9"), "16:9");
    assert.equal(normalizeAspectRatio("2.39:1"), "2.39:1");
    assert.equal(normalizeAspectRatio("portrait"), "9:16");
    assert.equal(normalizeAspectRatio("landscape"), "16:9");
    assert.equal(normalizeAspectRatio("square"), "1:1");
    assert.equal(normalizeAspectRatio("ui-default"), "auto");
    assert.equal(normalizeAspectRatio("unknown-value"), "auto");

    // Calling muse_generate_image with non-7-enum ratios (e.g. 4:5, 4:1, ui-default) must NOT fail with MCP -32602
    const nonEnumRatioCall = await client.callTool({
      name: "muse_generate_image",
      arguments: {
        prompt: "Minimalist ceramic vase on stone table",
        aspectRatio: "4:5",
        referenceFiles: ["H:/does-not-exist-muse-aspect-ratio-test.png"],
      },
    });
    assert.equal(nonEnumRatioCall.isError, true);
    const nonEnumText = JSON.stringify(nonEnumRatioCall);
    assert.equal(nonEnumText.includes("-32602"), false);
    assert.equal(nonEnumText.includes("Invalid option"), false);

    const doctor = await client.callTool({ name: "muse_doctor", arguments: {} });
    assert.equal(doctor.isError, undefined);
    const doctorStructured = doctor.structuredContent as {
      server: string;
      version: string;
      dataDir: string;
      extensionPresent: boolean;
      extensionDirectory: string;
    };
    assert.equal(doctorStructured.server, "deti/muse-ai-mcp");
    assert.equal(doctorStructured.version, PACKAGE_VERSION);
    assert.equal(doctorStructured.dataDir, path.resolve(dir));
    assert.equal(doctorStructured.extensionPresent, true);

    const manifest = JSON.parse(
      readFileSync(path.join(doctorStructured.extensionDirectory, "manifest.json"), "utf8"),
    ) as { manifest_version: number; name: string; host_permissions: string[] };
    assert.equal(manifest.manifest_version, 3);
    assert.ok(manifest.name === "Deti Bridge" || manifest.name === "__MSG_extName__");
    assert.ok(manifest.host_permissions.includes("https://muse.ai/*"));
    assert.ok(manifest.host_permissions.includes("https://google.com/*"));

    const login = await client.callTool({ name: "muse_account_login", arguments: {} });
    assert.equal(login.isError, undefined);
    const loginStructured = login.structuredContent as {
      status: string;
      bridgePort?: number;
      extensionDirectory?: string;
    };
    assert.equal(loginStructured.status, "waiting_for_login");
    assert.ok(typeof loginStructured.bridgePort === "number" && loginStructured.bridgePort > 0);
    assert.equal(loginStructured.extensionDirectory, extensionDirectory);

    const status = await client.callTool({ name: "muse_account_status", arguments: { verifyLive: false } });
    assert.equal(status.isError, undefined);
    const statusStructured = status.structuredContent as {
      status: string;
      authenticated: boolean;
      bridge?: { waitingForBrowser: boolean };
    };
    assert.equal(statusStructured.status, "needs_login");
    assert.equal(statusStructured.authenticated, false);
    assert.equal(statusStructured.bridge?.waitingForBrowser, true);

    const jobs = await client.callTool({ name: "muse_list_jobs", arguments: {} });
    assert.equal(jobs.isError, undefined);
    assert.equal((jobs.structuredContent as { count: number }).count, 0);

    const chatMissingAuth = await client.callTool({
      name: "muse_chat",
      arguments: { prompt: "Hello Muse" },
    });
    assert.equal(chatMissingAuth.isError, true);

    const setProxy = await client.callTool({
      name: "muse_account_proxy",
      arguments: { proxy: "http://proxyuser:proxypass@127.0.0.1:8888" },
    });
    assert.equal(setProxy.isError, undefined);
    const setProxyStructured = setProxy.structuredContent as {
      accountId: string;
      proxy?: string;
      effectiveProxy?: string;
      cleared: boolean;
    };
    assert.equal(setProxyStructured.proxy, "http://***@127.0.0.1:8888");
    assert.equal(setProxyStructured.effectiveProxy, "http://***@127.0.0.1:8888");
    assert.equal(setProxyStructured.cleared, false);
    assert.equal(JSON.stringify(setProxy).includes("proxypass"), false);

    const clearProxy = await client.callTool({
      name: "muse_account_proxy",
      arguments: { proxy: "none" },
    });
    assert.equal(clearProxy.isError, undefined);
    assert.equal((clearProxy.structuredContent as { cleared: boolean }).cleared, true);

    const resetMissingAuth = await client.callTool({
      name: "muse_reset_muse",
      arguments: { proxy: "http://127.0.0.1:8888", dryRun: true },
    });
    assert.equal(resetMissingAuth.isError, true);

    // Multi-account arming, listing, switching default, and logout removal
    const loginAcc2 = await client.callTool({
      name: "muse_account_login",
      arguments: { accountId: "studio_2", label: "Studio Two" },
    });
    assert.equal(loginAcc2.isError, undefined);
    const loginAcc2Structured = loginAcc2.structuredContent as {
      accountId: string;
      status: string;
      pendingAccountIds?: string[];
    };
    assert.equal(loginAcc2Structured.accountId, "studio_2");
    assert.equal(loginAcc2Structured.status, "waiting_for_login");
    assert.ok(loginAcc2Structured.pendingAccountIds?.includes("default"));
    assert.ok(loginAcc2Structured.pendingAccountIds?.includes("studio_2"));

    await store.markAccountStatus("default", "connected", { makeDefault: true });
    await store.markAccountStatus("studio_2", "connected");

    const listedAccounts = await client.callTool({ name: "muse_list_accounts", arguments: {} });
    assert.equal(listedAccounts.isError, undefined);
    const listedStructured = listedAccounts.structuredContent as {
      defaultAccountId?: string;
      totalAccounts: number;
      connectedCount: number;
      accounts: Array<{ id: string; isDefault: boolean }>;
    };
    assert.equal(listedStructured.defaultAccountId, "default");
    assert.equal(listedStructured.totalAccounts, 2);
    assert.equal(listedStructured.connectedCount, 2);

    const switched = await client.callTool({
      name: "muse_set_default_account",
      arguments: { accountId: "studio_2" },
    });
    assert.equal(switched.isError, undefined);
    const switchedStructured = switched.structuredContent as {
      accountId: string;
      previousDefaultAccountId?: string;
    };
    assert.equal(switchedStructured.accountId, "studio_2");
    assert.equal(switchedStructured.previousDefaultAccountId, "default");

    const logoutRemoved = await client.callTool({
      name: "muse_account_logout",
      arguments: { accountId: "studio_2", removeRecord: true },
    });
    assert.equal(logoutRemoved.isError, undefined);
    assert.equal((logoutRemoved.structuredContent as { removedRecord: boolean }).removedRecord, true);

    const afterRemove = await client.callTool({ name: "muse_list_accounts", arguments: {} });
    const afterStructured = afterRemove.structuredContent as {
      defaultAccountId?: string;
      totalAccounts: number;
    };
    assert.equal(afterStructured.totalAccounts, 1);
    assert.equal(afterStructured.defaultAccountId, "default");
  } finally {
    muse.dispose();
    await Promise.allSettled([client.close(), server.close(), browsers.closeAll(), cookieBridge.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});
