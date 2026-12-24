import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BrowserManager } from "../../src/infra/browser-manager.js";
import { CookieBridge } from "../../src/infra/cookie-bridge.js";
import { noopLogger } from "../../src/infra/logger.js";
import { MuseStore } from "../../src/infra/store.js";
import { createMuseMcpServer } from "../../src/mcp/server.js";
import { MuseService } from "../../src/muse/muse-service.js";
import { MUSE_ACCOUNTS_EXPORT_FORMAT, parseBulkAccountsContent } from "../../src/muse/account-transfer.js";

test("bulk import/export round-trip preserves cookies, proxies, labels, and respects skipExisting/overwrite", async (t) => {
  const dirA = mkdtempSync(path.join(os.tmpdir(), "muse-transfer-a-"));
  const dirB = mkdtempSync(path.join(os.tmpdir(), "muse-transfer-b-"));
  t.after(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  const storeA = new MuseStore(dirA);
  await storeA.initialize();
  const browsersA = new BrowserManager(storeA, { logger: noopLogger });
  const museA = new MuseService({
    store: storeA,
    browsers: browsersA,
    cookieBridge: new CookieBridge([0], noopLogger),
    museUrl: "https://muse.ai",
    dataDirSource: "MUSE_MCP_DATA_DIR",
    initialWaitSeconds: 2,
    logger: noopLogger,
  });
  t.after(() => museA.dispose());

  const server = createMuseMcpServer({ muse: museA });
  const client = new Client({ name: "muse-transfer-test", version: "1.0.0" });
  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(sTransport);
  await client.connect(cTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const sampleCookies = [
    { name: "datr", value: "abc123datr", domain: ".muse.ai", path: "/", secure: true, httpOnly: true },
    { name: "c_user", value: "999888777", domain: ".facebook.com", path: "/", secure: true },
  ];

  // 1. Dry-run import via MCP tool
  const dryRes = await client.callTool({
    name: "muse_import_accounts",
    arguments: {
      accounts: [
        {
          accountId: "alice01",
          label: "alice01@gmail.com",
          cookies: sampleCookies,
          proxy: "http://u1:p1@10.0.0.1:3128",
        },
        {
          accountId: "bob02",
          label: "bob02@gmail.com",
          cookies: sampleCookies,
        },
      ],
      defaultProxy: "http://def:sec@10.0.0.2:3128",
      dryRun: true,
    },
  });
  assert.equal(dryRes.isError, undefined);
  assert.equal((dryRes.structuredContent as { added: number }).added, 2);
  assert.equal((await storeA.listAccounts()).accounts.length, 0);

  // 2. Real import via MCP tool
  const impRes = await client.callTool({
    name: "muse_import_accounts",
    arguments: {
      accounts: [
        {
          accountId: "alice01",
          label: "alice01@gmail.com",
          cookies: sampleCookies,
          proxy: "http://u1:p1@10.0.0.1:3128",
        },
        {
          accountId: "bob02",
          label: "bob02@gmail.com",
          cookies: sampleCookies,
        },
      ],
      defaultProxy: "http://def:sec@10.0.0.2:3128",
    },
  });
  assert.equal(impRes.isError, undefined);
  const impData = impRes.structuredContent as { added: number; failed: number };
  assert.equal(impData.added, 2);
  assert.equal(impData.failed, 0);

  // 3. Export to file via MCP tool (secrets stay in file, NOT echoed inline)
  const exportFile = path.join(dirA, "export-bundle.json");
  const expRes = await client.callTool({
    name: "muse_export_accounts",
    arguments: {
      outputPath: exportFile,
      format: "json",
      includeCookies: true,
      includeSecrets: true,
      extractFromBrowser: false,
    },
  });
  assert.equal(expRes.isError, undefined);
  const expText = (expRes.content as Array<{ text: string }>)[0]!.text;
  assert.equal(expText.includes("abc123datr"), false, "raw cookie value must not leak into MCP tool text when exporting to file");
  const expData = expRes.structuredContent as { total: number; cookiesExported: number; outputPath: string };
  assert.equal(expData.total, 2);
  assert.equal(expData.cookiesExported, 2);

  const bundle = JSON.parse(readFileSync(exportFile, "utf8")) as {
    format: string;
    count: number;
    accounts: Array<{ accountId: string; label: string; proxy?: string; videoProxy?: string; cookies?: unknown[] }>;
  };
  assert.equal(bundle.format, MUSE_ACCOUNTS_EXPORT_FORMAT);
  assert.equal(bundle.count, 2);
  assert.equal(bundle.accounts[0]!.proxy, "http://u1:p1@10.0.0.1:3128");
  assert.equal(bundle.accounts[1]!.videoProxy, "http://def:sec@10.0.0.2:3128");
  assert.equal(bundle.accounts[0]!.cookies?.length, 2);

  // 4. Import exported file into a completely fresh storeB
  const storeB = new MuseStore(dirB);
  await storeB.initialize();
  const browsersB = new BrowserManager(storeB, { logger: noopLogger });
  const museB = new MuseService({
    store: storeB,
    browsers: browsersB,
    cookieBridge: new CookieBridge([0], noopLogger),
    museUrl: "https://muse.ai",
    dataDirSource: "MUSE_MCP_DATA_DIR",
    initialWaitSeconds: 2,
    logger: noopLogger,
  });
  t.after(() => museB.dispose());

  const importedB = await museB.importAccountsBulk({ filePath: exportFile });
  assert.equal(importedB.added, 2);
  assert.equal(importedB.failed, 0);
  const listB = await storeB.listAccounts();
  assert.equal(listB.accounts.length, 2);
  assert.equal(listB.accounts[0]!.connectionStatus, "connected");
  assert.equal((await browsersB.readPendingCookies("alice01")).length, 2);

  // 5. Re-import with skipExisting (default) skips both; with overwrite updates both
  const skipAgain = await museB.importAccountsBulk({ filePath: exportFile });
  assert.equal(skipAgain.skipped, 2);
  assert.equal(skipAgain.added, 0);

  const overwriteAgain = await museB.importAccountsBulk({
    filePath: exportFile,
    overwrite: true,
    defaultProxy: "http://newu:newp@10.0.0.9:3128",
  });
  assert.equal(overwriteAgain.updated, 2);

  // 6. Export TXT & JSONL and verify parseBulkAccountsContent parses both cleanly
  const txtFile = path.join(dirB, "export.txt");
  const jsonlFile = path.join(dirB, "export.jsonl");
  await museB.exportAccountsBulk({ outputPath: txtFile, format: "txt", extractFromBrowser: false });
  await museB.exportAccountsBulk({ outputPath: jsonlFile, format: "jsonl", extractFromBrowser: false });

  const parsedTxt = parseBulkAccountsContent(readFileSync(txtFile, "utf8"));
  assert.equal(parsedTxt.length, 2);
  assert.equal(parsedTxt[0]!.item?.accountId, "alice01");
  assert.equal(parsedTxt[0]!.item?.cookies?.length, 2);

  const parsedJsonl = parseBulkAccountsContent(readFileSync(jsonlFile, "utf8"));
  assert.equal(parsedJsonl.length, 2);
  assert.equal(parsedJsonl[1]!.item?.accountId, "bob02");

  // 7. Pipe-delimited text with Cookie header
  const rawPipeFile = path.join(dirB, "raw-cookie.txt");
  writeFileSync(rawPipeFile, "charlie03|charlie03@gmail.com|datr=xyz; c_user=123|http://10.0.0.3:8080\n", "utf8");
  const parsedPipe = parseBulkAccountsContent(readFileSync(rawPipeFile, "utf8"));
  assert.equal(parsedPipe.length, 1);
  assert.equal(parsedPipe[0]!.item?.accountId, "charlie03");
  assert.equal(parsedPipe[0]!.item?.cookies?.length, 2);
});
