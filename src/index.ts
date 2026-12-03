#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadRuntimeConfig, takeRuntimeSecret } from "./config/env.js";
import { BrowserManager } from "./infra/browser-manager.js";
import { CookieBridge } from "./infra/cookie-bridge.js";
import { StderrLogger } from "./infra/logger.js";
import { MuseStore } from "./infra/store.js";
import { createMuseMcpServer } from "./mcp/server.js";
import { MuseService } from "./muse/muse-service.js";

const config = loadRuntimeConfig();
const runtimeSecret = takeRuntimeSecret();
const logger = new StderrLogger(config.logLevel, "deti-muse-mcp");
const store = new MuseStore(config.dataDir);
await store.initialize();

const browsers = new BrowserManager(store, {
  museUrl: config.museUrl,
  headlessPolicy: config.headlessPolicy,
  ...(config.browserExecutable ? { browserExecutable: config.browserExecutable } : {}),
  ...(config.proxy ? { defaultProxy: config.proxy } : {}),
  ...(config.videoProxy ? { defaultVideoProxy: config.videoProxy } : {}),
  ...(config.proxyBypass ? { defaultProxyBypass: config.proxyBypass } : {}),
  locale: config.locale,
  acceptLanguage: config.acceptLanguage,
  timezone: config.timezone,
  logger,
});

const cookieBridge = new CookieBridge(config.bridgePorts, logger, { runtimeSecret });
try {
  await cookieBridge.start();
} catch (error) {
  logger.warn("Deti Bridge could not pre-bind on startup; will retry on muse_account_login", {
    detail: error instanceof Error ? error.message : String(error),
  });
}

const muse = new MuseService({
  store,
  browsers,
  cookieBridge,
  extensionDirectory: config.extensionDirectory,
  museUrl: config.museUrl,
  dataDirSource: config.dataDirSource,
  initialWaitSeconds: config.initialWaitSeconds,
  ...(config.browserExecutable ? { browserExecutable: config.browserExecutable } : {}),
  logger,
});

const server = createMuseMcpServer({ muse });

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("Shutting down MCP server", { signal });
  muse.dispose();
  await Promise.allSettled([browsers.closeAll(), cookieBridge.close()]);
  process.exit(0);
};

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

const transport = new StdioServerTransport();
transport.onclose = () => void shutdown("transport_close");
process.stdin.once("end", () => void shutdown("stdin_end"));
process.stdin.once("close", () => void shutdown("stdin_close"));
await server.connect(transport);
logger.info("MCP server ready", {
  museUrl: config.museUrl,
  dataDir: store.dataDir,
  dataDirSource: config.dataDirSource,
  headlessPolicy: config.headlessPolicy,
});
