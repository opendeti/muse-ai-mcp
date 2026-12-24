#!/usr/bin/env node
import { MUSE_VIDEO_MAX_SECONDS, MUSE_VIDEO_MIN_SECONDS } from "./config/constants.js";
import { loadRuntimeConfig, takeRuntimeSecret } from "./config/env.js";
import { assertExistingFiles, requireAbsoluteDirectory } from "./domain/paths.js";
import { findBrowserExecutable } from "./infra/browser-detector.js";
import { BrowserManager } from "./infra/browser-manager.js";
import { CookieBridge } from "./infra/cookie-bridge.js";
import { StderrLogger } from "./infra/logger.js";
import { MuseStore } from "./infra/store.js";
import { MuseService } from "./muse/muse-service.js";

function optionValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? "doctor";
  const sub = args[1];

  const config = loadRuntimeConfig();
  const runtimeSecret = takeRuntimeSecret();
  const logger = new StderrLogger(config.logLevel, "deti-muse-cli");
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

  try {
    if (command === "doctor") {
      await cookieBridge.start().catch(() => undefined);
      const report = await muse.doctor();
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    if (command === "browser" && sub === "detect") {
      const exe = findBrowserExecutable(config.browserExecutable);
      console.log(JSON.stringify({ detected: Boolean(exe), executablePath: exe ?? null }, null, 2));
      return;
    }

    if (command === "bridge" && sub === "status") {
      await cookieBridge.start().catch(() => undefined);
      console.log(JSON.stringify(cookieBridge.status(), null, 2));
      return;
    }

    if (command === "account" && sub === "list") {
      const accounts = await muse.listAccounts();
      console.log(JSON.stringify(accounts, null, 2));
      return;
    }

    if (command === "account" && sub === "export") {
      const rest = args.slice(2);
      const outputPath = optionValue(rest, "--out");
      const formatArg = optionValue(rest, "--format");
      const format = formatArg === "jsonl" || formatArg === "txt" ? formatArg : "json";
      const accountsArg = optionValue(rest, "--accounts");
      const accountIds = accountsArg
        ? accountsArg.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      const concurrencyRaw = optionValue(rest, "--concurrency");
      const concurrency = concurrencyRaw ? Number.parseInt(concurrencyRaw, 10) : undefined;
      const res = await muse.exportAccountsBulk({
        ...(accountIds?.length ? { accountIds } : {}),
        ...(outputPath ? { outputPath } : {}),
        format,
        includeCookies: !rest.includes("--no-cookies"),
        includeSecrets: !rest.includes("--mask-secrets"),
        extractFromBrowser: !rest.includes("--no-browser"),
        ...(concurrency !== undefined && Number.isFinite(concurrency) ? { concurrency } : {}),
        returnInline: !outputPath,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "account" && sub === "import") {
      const rest = args.slice(2);
      const positionalFile = rest[0] && !rest[0].startsWith("--") ? rest[0] : undefined;
      const filePath = optionValue(rest, "--file") ?? positionalFile;
      if (!filePath) {
        console.error(
          "Usage: deti-muse-cli account import <file-path> [--proxy <url>] [--video-proxy <url>] [--overwrite] [--dry-run]",
        );
        process.exitCode = 1;
        return;
      }
      const defaultProxy = optionValue(rest, "--proxy");
      const defaultVideoProxy = optionValue(rest, "--video-proxy");
      const overwrite = rest.includes("--overwrite");
      const dryRun = rest.includes("--dry-run");
      const res = await muse.importAccountsBulk({
        filePath,
        ...(defaultProxy !== undefined ? { defaultProxy } : {}),
        ...(defaultVideoProxy !== undefined ? { defaultVideoProxy } : {}),
        overwrite,
        skipExisting: !overwrite,
        dryRun,
      });
      console.log(JSON.stringify(res, null, 2));
      if (res.failed > 0 && res.added === 0 && res.updated === 0) process.exitCode = 1;
      return;
    }

    if (command === "account" && sub === "default") {
      const accountId = args[2];
      if (!accountId || accountId.startsWith("--")) {
        console.error("Usage: deti-muse-cli account default <account-id>");
        process.exitCode = 1;
        return;
      }
      const res = await muse.setDefaultAccount(accountId);
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "account" && sub === "status") {
      const verifyLive = args.includes("--live");
      const accountId = optionValue(args, "--account");
      const status = await muse.getAccountStatus({
        ...(accountId ? { accountId } : {}),
        verifyLive,
      });
      console.log(JSON.stringify(status, null, 2));
      return;
    }

    if (command === "account" && sub === "quota") {
      const accountId = optionValue(args, "--account");
      const checkAll = args.includes("--all");
      if (checkAll) {
        const concurrencyRaw = optionValue(args, "--concurrency");
        const concurrency = concurrencyRaw ? Number.parseInt(concurrencyRaw, 10) : undefined;
        const res = await muse.checkAccountsQuotaBulk({
          ...(concurrency !== undefined && Number.isFinite(concurrency) ? { concurrency } : {}),
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const res = await muse.checkAccountQuota(accountId);
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "account" && (sub === "connect" || sub === "login")) {
      const accountId = args[2] && !args[2].startsWith("--") ? args[2] : undefined;
      const waitRaw = optionValue(args, "--wait");
      const waitSeconds = waitRaw ? Number.parseInt(waitRaw, 10) : 300;
      const port = await cookieBridge.start();
      console.error(
        `Deti Bridge listening on http://127.0.0.1:${port} (waiting up to ${waitSeconds}s).`,
      );
      console.error(
        `Open the Deti Bridge extension (${config.extensionDirectory}) in your signed-in Chrome/Edge browser and click 'Connect Muse AI'.`,
      );
      const res = await muse.connectViaBridge({
        ...(accountId ? { accountId } : {}),
        waitSeconds,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "chats" && sub === "list") {
      const query = optionValue(args, "--query");
      const accountId = optionValue(args, "--account");
      const res = await muse.listChats({
        ...(accountId ? { accountId } : {}),
        ...(query ? { query } : {}),
      });
      console.log(JSON.stringify({ count: res.chats.length, ...res }, null, 2));
      return;
    }

    if (command === "chats" && sub === "read") {
      const rest = args.slice(2);
      const chatTarget = optionValue(rest, "--chat");
      const accountId = optionValue(rest, "--account");
      const maxRaw = optionValue(rest, "--max");
      const max = maxRaw ? Number.parseInt(maxRaw, 10) : 50;
      const res = await muse.readChat({
        ...(accountId ? { accountId } : {}),
        ...(chatTarget ? { chatTarget } : {}),
        max,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "chats" && sub === "new") {
      const accountId = optionValue(args.slice(2), "--account");
      const res = await muse.newChat({ ...(accountId ? { accountId } : {}) });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "chat") {
      const prompt = args[1];
      if (!prompt || prompt.startsWith("--")) {
        console.error("Usage: deti-muse-cli chat \"<prompt>\" [--new] [--chat <target>] [--account <id>] [--file <abs-path>] [--wait 60]");
        process.exitCode = 1;
        return;
      }
      const rest = args.slice(2);
      const waitRaw = optionValue(rest, "--wait");
      const waitSeconds = waitRaw ? Number.parseInt(waitRaw, 10) : 60;
      const chatTarget = optionValue(rest, "--chat");
      const accountId = optionValue(rest, "--account");
      const fileArg = optionValue(rest, "--file");
      const referenceFiles = fileArg ? assertExistingFiles([fileArg]) : [];
      let job = await muse.submitJob({
        ...(accountId ? { accountId } : {}),
        kind: "chat",
        prompt,
        newThread: rest.includes("--new"),
        ...(chatTarget ? { chatTarget } : {}),
        referenceFiles,
        outputDirectory: store.outputsDir,
        download: true,
      });
      const deadline = Date.now() + waitSeconds * 1_000;
      while (["created", "submitting", "running", "downloading"].includes(job.status) && Date.now() < deadline) {
        const remaining = Math.max(5, Math.min(20, Math.ceil((deadline - Date.now()) / 1_000)));
        job = await muse.refreshJob(job.id, remaining);
      }
      console.log(JSON.stringify(job, null, 2));
      if (job.status !== "completed") process.exitCode = 1;
      return;
    }

    if (command === "generate" && (sub === "image" || sub === "video")) {
      const prompt = args[2];
      if (!prompt || prompt.startsWith("--")) {
        console.error(
          `Usage: deti-muse-cli generate ${sub} "<prompt>" [--out <abs-dir>] [--ratio 16:9] [--duration 10] [--file <abs-path>] [--wait 120]`,
        );
        process.exitCode = 1;
        return;
      }
      const rest = args.slice(3);
      const outDir = optionValue(rest, "--out");
      const ratio = optionValue(rest, "--ratio");
      const accountId = optionValue(rest, "--account");
      const countRaw = optionValue(rest, "--count");
      const durationRaw = optionValue(rest, "--duration");
      const parsedDuration =
        sub === "video" && durationRaw !== undefined ? Number.parseInt(durationRaw, 10) : undefined;
      const durationSeconds =
        parsedDuration !== undefined && Number.isFinite(parsedDuration)
          ? Math.max(MUSE_VIDEO_MIN_SECONDS, Math.min(MUSE_VIDEO_MAX_SECONDS, parsedDuration))
          : undefined;
      const proxyArg = optionValue(rest, "--proxy");
      const fileArg = optionValue(rest, "--file");
      const referenceFiles = fileArg ? assertExistingFiles([fileArg]) : [];
      const waitRaw = optionValue(rest, "--wait");
      const waitSeconds = waitRaw ? Number.parseInt(waitRaw, 10) : sub === "video" ? 180 : 120;
      let job = await muse.submitJob({
        ...(accountId ? { accountId } : {}),
        kind: sub,
        prompt,
        newThread: true,
        ...(ratio ? { aspectRatio: ratio } : {}),
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        ...(sub === "image" && countRaw ? { count: Number.parseInt(countRaw, 10) } : {}),
        ...(proxyArg !== undefined ? { proxy: proxyArg } : {}),
        referenceFiles,
        outputDirectory: outDir ? requireAbsoluteDirectory(outDir, "--out") : store.outputsDir,
        download: true,
      });
      const deadline = Date.now() + waitSeconds * 1_000;
      while (["created", "submitting", "running", "downloading"].includes(job.status) && Date.now() < deadline) {
        const remaining = Math.max(5, Math.min(20, Math.ceil((deadline - Date.now()) / 1_000)));
        job = await muse.refreshJob(job.id, remaining);
      }
      console.log(JSON.stringify(job, null, 2));
      if (job.status !== "completed") process.exitCode = 1;
      return;
    }

    if (command === "account" && sub === "proxy") {
      const proxyArg = args[2] && !args[2].startsWith("--") ? args[2] : optionValue(args, "--proxy");
      const videoProxyArg = optionValue(args, "--video-proxy");
      const accountId = optionValue(args, "--account");
      const clear = args.includes("--clear");
      const clearVideo = args.includes("--clear-video");
      const res = await muse.setAccountProxy({
        ...(accountId ? { accountId } : {}),
        ...(clear ? { proxy: "none" } : proxyArg !== undefined ? { proxy: proxyArg } : {}),
        ...(clearVideo
          ? { videoProxy: "none" }
          : videoProxyArg !== undefined
            ? { videoProxy: videoProxyArg }
            : {}),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "reset") {
      const rest = args.slice(1);
      const proxy = optionValue(rest, "--proxy");
      const agentName = optionValue(rest, "--agent-name");
      const accountId = optionValue(rest, "--account");
      const dryRun = rest.includes("--dry-run");
      const res = await muse.resetMuse({
        ...(accountId ? { accountId } : {}),
        ...(proxy !== undefined ? { proxy } : {}),
        ...(agentName !== undefined ? { agentName } : {}),
        dryRun,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "dump-dom") {
      const chatTarget = optionValue(args.slice(1), "--chat");
      const accountId = optionValue(args.slice(1), "--account");
      const dump = await muse.dumpDom(accountId, chatTarget);
      console.log(JSON.stringify(dump, null, 2));
      return;
    }

    if (command === "job" && sub === "list") {
      const jobs = await store.listJobs({ limit: 20 });
      console.log(JSON.stringify({ count: jobs.length, jobs }, null, 2));
      return;
    }

    if (command === "job" && sub === "download") {
      const jobId = args[2];
      if (!jobId) {
        console.error("Usage: deti-muse-cli job download <job-id> [--out <abs-dir>]");
        process.exitCode = 1;
        return;
      }
      const outDir = optionValue(args.slice(3), "--out");
      const targetDir = outDir ? requireAbsoluteDirectory(outDir, "--out") : undefined;
      const job = await muse.downloadJobMedia(jobId, targetDir);
      console.log(JSON.stringify(job, null, 2));
      return;
    }

    if (command === "job" && sub === "status") {
      const jobId = args[2];
      if (!jobId) {
        console.error("Usage: deti-muse-cli job status <job-id> [--wait 15]");
        process.exitCode = 1;
        return;
      }
      const waitRaw = optionValue(args.slice(3), "--wait");
      const waitSeconds = waitRaw ? Number.parseInt(waitRaw, 10) : 0;
      const job = waitSeconds > 0 ? await muse.refreshJob(jobId, waitSeconds) : await store.getJob(jobId);
      console.log(JSON.stringify(job, null, 2));
      return;
    }

    console.error(
      "Usage: deti-muse-cli <doctor|browser detect|bridge status|account list|account export [--out <file>] [--format json|jsonl|txt] [--accounts a,b]|account import <file> [--proxy <url>] [--overwrite] [--dry-run]|account status [--live]|account connect [id] [--wait 300]|account proxy [<url>|--clear]|reset [--proxy <url>] [--agent-name Muse] [--dry-run]|chats list|chat \"<prompt>\"|generate image|video \"<prompt>\"|job list|job status <id>|dump-dom>",
    );
    process.exitCode = 1;
  } finally {
    muse.dispose();
    await Promise.allSettled([browsers.closeAll(), cookieBridge.close()]);
  }
}

void main();
