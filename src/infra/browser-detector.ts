import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MuseError } from "../domain/errors.js";

export function systemBrowserCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string[] {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    return [
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(local, "Chromium", "Application", "chrome.exe"),
      path.join(programFiles, "Chromium", "Application", "chrome.exe"),
      path.join(programFilesX86, "Chromium", "Application", "chrome.exe"),
      path.join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    ];
  }
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/brave-browser",
    "/usr/bin/microsoft-edge",
  ];
}

export function findBrowserExecutable(
  explicitOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = explicitOverride?.trim() || env.MUSE_MCP_BROWSER_EXECUTABLE?.trim();
  if (configured) {
    if (!existsSync(configured)) {
      throw new MuseError("browser_error", `MUSE_MCP_BROWSER_EXECUTABLE does not exist: ${configured}`);
    }
    return path.resolve(configured);
  }
  return systemBrowserCandidates(process.platform, env).find((candidate) => existsSync(candidate));
}
