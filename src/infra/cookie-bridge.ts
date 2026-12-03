import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  BRIDGE_MAX_BODY_BYTES,
  BRIDGE_SESSION_TTL_MS,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_BRIDGE_PORTS,
  MUSE_COOKIE_DOMAINS,
} from "../config/constants.js";
import { MuseError } from "../domain/errors.js";
import { ACCOUNT_ID_PATTERN, validateAccountId } from "../domain/paths.js";
import type {
  BridgeStatus,
  PendingBridgeAccount,
  TransferredBrowserSession,
  TransferredCookie,
} from "../domain/types.js";
import { PACKAGE_VERSION, SERVER_NAME } from "../version.js";
import { noopLogger, type Logger } from "./logger.js";

interface Waiter {
  accountId: string;
  resolve: (session: TransferredBrowserSession) => void;
  reject: (error: MuseError) => void;
  timer: NodeJS.Timeout;
}

interface ArmedEntry {
  accountId: string;
  label?: string;
  requestedAt: string;
  expiresAt: number;
  connectionId: string;
}

interface QueuedEntry {
  accountId: string;
  session: TransferredBrowserSession;
  expiresAt: number;
}

/** The header Deti sends its runtime secret in when it hands a browser session over (POST /session). */
export const RUNTIME_SECRET_HEADER = "x-deti-runtime-secret";

/**
 * Who may read the discovery endpoints (/status, /health): local tools without an Origin and browser extensions.
 * Regular websites always send an http(s) Origin header and are strictly rejected. This check never admits a session.
 */
export function isAllowedExtensionOrigin(origin: string | undefined): boolean {
  return (
    origin === undefined ||
    /^chrome-extension:\/\/[a-p]{32}$/.test(origin) ||
    /^extension:\/\/[a-p]{32}$/.test(origin)
  );
}

/**
 * Whether `given` is the runtime secret this process was started with, compared in constant time (both sides are hashed
 * first, so their lengths never leak). Without a configured secret nothing matches.
 */
export function runtimeSecretMatches(expected: string | undefined, given: unknown): boolean {
  if (!expected || typeof given !== "string" || given.length === 0) return false;
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(expected), digest(given));
}

/** Why a POST /session was refused (a short machine word; never any part of the request). */
function sessionRefusal(expected: string | undefined, given: unknown): string | undefined {
  if (!expected) return "runtime_secret_unset";
  if (typeof given !== "string" || given.length === 0) return "runtime_secret_required";
  return runtimeSecretMatches(expected, given) ? undefined : "runtime_secret_mismatch";
}

/** The kind of Origin a request carried, for the refusal log (never the full value of an unknown one). */
function originKind(origin: string | undefined): string {
  if (origin === undefined) return "none";
  return /^(?:chrome-)?extension:\/\//.test(origin) ? "extension" : "other";
}

export function isMuseCookieDomain(domain: string): boolean {
  const normalized = domain.replace(/^\./, "").toLowerCase();
  return MUSE_COOKIE_DOMAINS.some(
    (allowed) => normalized === allowed || normalized.endsWith(`.${allowed}`),
  );
}

export function validateTransferredCookies(value: unknown): TransferredCookie[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2_000) {
    throw new MuseError("validation_error", "The bridge payload must contain 1-2000 browser cookies.");
  }

  const cookies: TransferredCookie[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.name !== "string" || typeof raw.value !== "string" || typeof raw.domain !== "string") {
      continue;
    }
    if (!isMuseCookieDomain(raw.domain) || raw.name.length > 256 || raw.value.length > 16_384) {
      continue;
    }
    cookies.push({
      name: raw.name,
      value: raw.value,
      domain: raw.domain,
      ...(typeof raw.path === "string" ? { path: raw.path } : {}),
      ...(typeof raw.hostOnly === "boolean" ? { hostOnly: raw.hostOnly } : {}),
      ...(typeof raw.secure === "boolean" ? { secure: raw.secure } : {}),
      ...(typeof raw.httpOnly === "boolean" ? { httpOnly: raw.httpOnly } : {}),
      ...(raw.sameSite === "no_restriction" ||
      raw.sameSite === "lax" ||
      raw.sameSite === "strict" ||
      raw.sameSite === "unspecified"
        ? { sameSite: raw.sameSite }
        : {}),
      ...(typeof raw.expirationDate === "number" ? { expirationDate: raw.expirationDate } : {}),
    });
  }

  if (cookies.length === 0) {
    throw new MuseError(
      "validation_error",
      "No Muse AI / Meta session cookies were present in the bridge payload.",
    );
  }
  return cookies;
}

export class CookieBridge {
  private server: Server | undefined;
  private port: number | undefined;
  private readonly waiters: Waiter[] = [];
  private readonly armedAccounts = new Map<string, ArmedEntry>();
  private readonly queuedSessions = new Map<string, QueuedEntry>();
  private readonly logger: Logger;
  private readonly runtimeSecret: string | undefined;

  /**
   * `options.runtimeSecret`: the DETI_RUNTIME_SECRET this process was started with. POST /session accepts a session only
   * when its X-Deti-Runtime-Secret header equals it; without one, every session is refused.
   */
  constructor(
    private readonly candidatePorts: readonly number[] = DEFAULT_BRIDGE_PORTS,
    logger: Logger = noopLogger,
    options: { runtimeSecret?: string | undefined } = {},
  ) {
    this.logger = logger.child("cookie-bridge");
    this.runtimeSecret = options.runtimeSecret?.trim() || undefined;
  }

  async start(): Promise<number> {
    if (this.server && this.port !== undefined) return this.port;

    for (const candidatePort of this.candidatePorts) {
      try {
        const server = createServer((request, response) => void this.handleRequest(request, response));
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(candidatePort, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });
        this.server = server;
        const address = server.address();
        this.port = typeof address === "object" && address ? address.port : candidatePort;
        this.logger.info("Cookie bridge listening", { port: this.port });
        return this.port;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      }
    }

    throw new MuseError(
      "browser_error",
      `Deti Bridge could not bind any localhost port in [${this.candidatePorts.join(", ")}].`,
    );
  }

  status(): BridgeStatus {
    this.pruneExpired();
    const pendingAccounts: PendingBridgeAccount[] = [...this.armedAccounts.values()].map((entry) => ({
      accountId: entry.accountId,
      ...(entry.label ? { label: entry.label } : {}),
      requestedAt: entry.requestedAt,
    }));
    const waitingFromWaiters = this.waiters.map((w) => w.accountId);
    const pendingAccountIds = [...new Set([...pendingAccounts.map((p) => p.accountId), ...waitingFromWaiters])];
    const latestRequestedAt = pendingAccounts[pendingAccounts.length - 1]?.requestedAt;

    return {
      running: Boolean(this.server),
      ...(this.port !== undefined ? { port: this.port } : {}),
      pluginId: "muse-ai",
      pluginTitle: "Muse AI",
      domains: MUSE_COOKIE_DOMAINS,
      waitingForBrowser: this.waiters.length > 0 || pendingAccounts.length > 0,
      queuedSession: this.queuedSessions.size > 0,
      ...(latestRequestedAt ? { connectionRequestedAt: latestRequestedAt } : {}),
      ...(pendingAccountIds.length > 0 ? { pendingAccountIds } : {}),
      ...(pendingAccounts.length > 0 ? { pendingAccounts } : {}),
    };
  }

  /** What the discovery endpoints answer: the bridge's own metadata, never an account id, a label or a session. */
  publicStatus(): BridgeStatus {
    const { pendingAccountIds: _ids, pendingAccounts: _accounts, ...open } = this.status();
    return open;
  }

  armForSession(
    timeoutSeconds = 600,
    options: { accountId?: string; label?: string } = {},
  ): BridgeStatus & { connectionId: string; accountId: string } {
    this.pruneExpired();
    const accountId = validateAccountId(options.accountId ?? DEFAULT_ACCOUNT_ID);
    const entry: ArmedEntry = {
      accountId,
      ...(options.label?.trim() ? { label: options.label.trim() } : {}),
      requestedAt: new Date().toISOString(),
      expiresAt: Date.now() + timeoutSeconds * 1_000,
      connectionId: randomUUID(),
    };
    this.armedAccounts.set(accountId, entry);
    return { ...this.status(), connectionId: entry.connectionId, accountId };
  }

  consumeQueuedSession(accountId?: string): TransferredBrowserSession | undefined {
    this.pruneExpired();
    if (this.queuedSessions.size === 0) return undefined;

    if (accountId !== undefined) {
      const normalized = validateAccountId(accountId);
      const exact = this.queuedSessions.get(normalized);
      if (!exact) return undefined;
      this.queuedSessions.delete(normalized);
      this.armedAccounts.delete(normalized);
      return exact.session;
    }

    const defaultEntry = this.queuedSessions.get(DEFAULT_ACCOUNT_ID);
    if (defaultEntry) {
      this.queuedSessions.delete(DEFAULT_ACCOUNT_ID);
      this.armedAccounts.delete(DEFAULT_ACCOUNT_ID);
      return defaultEntry.session;
    }

    const first = [...this.queuedSessions.values()][0];
    if (!first) return undefined;
    this.queuedSessions.delete(first.accountId);
    this.armedAccounts.delete(first.accountId);
    return first.session;
  }

  async waitForSession(timeoutSeconds: number, accountId: string = DEFAULT_ACCOUNT_ID): Promise<TransferredBrowserSession> {
    const normalizedId = validateAccountId(accountId);
    await this.start();
    const fresh = this.consumeQueuedSession(normalizedId);
    if (fresh) return fresh;

    this.queuedSessions.delete(normalizedId);
    if (!this.armedAccounts.has(normalizedId)) {
      this.armForSession(timeoutSeconds, { accountId: normalizedId });
    }

    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        accountId: normalizedId,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          if (!this.waiters.some((w) => w.accountId === normalizedId)) {
            this.armedAccounts.delete(normalizedId);
          }
          reject(
            new MuseError(
              "needs_login",
              `No browser session arrived from Deti Bridge for account '${normalizedId}' within ${timeoutSeconds} seconds.`,
              [
                "Open Deti Bridge in your signed-in Chrome/Edge browser, select Muse AI, and click Connect Muse AI.",
              ],
            ),
          );
        }, timeoutSeconds * 1_000),
      };
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  cancelWaiters(accountId?: string): void {
    if (accountId !== undefined) {
      const normalized = validateAccountId(accountId);
      for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
        const waiter = this.waiters[index];
        if (waiter && waiter.accountId === normalized) {
          this.waiters.splice(index, 1);
          clearTimeout(waiter.timer);
          waiter.reject(new MuseError("needs_login", `Bridge login waiter for '${normalized}' was cancelled.`));
        }
      }
      this.armedAccounts.delete(normalized);
      this.queuedSessions.delete(normalized);
      return;
    }

    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new MuseError("needs_login", "Bridge login waiter was cancelled."));
    }
    this.armedAccounts.clear();
  }

  async close(): Promise<void> {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new MuseError("browser_error", "Deti Bridge stopped while waiting for the browser."));
    }
    this.armedAccounts.clear();
    this.queuedSessions.clear();

    if (!this.server) return;
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const origin = request.headers.origin;
    if (!isAllowedExtensionOrigin(origin)) {
      this.sendJson(response, 403, { error: "extension_origin_required" });
      return;
    }
    if (origin) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
    }
    response.setHeader("Access-Control-Allow-Headers", "Content-Type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return;
    }

    const pathname = (request.url ?? "/").split("?", 1)[0];
    if (request.method === "GET" && (pathname === "/status" || pathname === "/health")) {
      this.sendJson(response, 200, {
        ...this.publicStatus(),
        server: SERVER_NAME,
        version: PACKAGE_VERSION,
      });
      return;
    }

    if (request.method !== "POST" || pathname !== "/session") {
      this.sendJson(response, 404, { error: "not_found" });
      return;
    }

    // Only Deti itself hands sessions over: the secret it started this process with. Deti Bridge seals a session to
    // Deti instead of pushing it here, so an extension Origin alone admits nothing.
    const refusal = sessionRefusal(this.runtimeSecret, request.headers[RUNTIME_SECRET_HEADER]);
    if (refusal) {
      request.resume();
      this.logger.warn("Refused a browser session", { refusal, origin: originKind(origin) });
      this.sendJson(response, 403, { error: refusal });
      return;
    }

    try {
      this.pruneExpired();
      const body = await this.readBody(request);
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const rawAccountId = typeof parsed.accountId === "string" ? parsed.accountId.trim().toLowerCase() : "";
      const explicitAccountId = rawAccountId && ACCOUNT_ID_PATTERN.test(rawAccountId) ? rawAccountId : undefined;
      const targetAccountId =
        explicitAccountId ??
        this.waiters[0]?.accountId ??
        [...this.armedAccounts.keys()].pop() ??
        DEFAULT_ACCOUNT_ID;

      const session: TransferredBrowserSession = {
        cookies: validateTransferredCookies(parsed.cookies),
        accountId: targetAccountId,
        ...(typeof parsed.browser === "string" ? { browser: parsed.browser.slice(0, 120) } : {}),
        ...(typeof parsed.profile === "string" && parsed.profile.trim()
          ? { profile: parsed.profile.trim().slice(0, 100) }
          : {}),
        receivedAt: new Date().toISOString(),
      };

      const waiterIndex = explicitAccountId
        ? this.waiters.findIndex((item) => item.accountId === explicitAccountId)
        : 0;
      const waiter = waiterIndex >= 0 ? this.waiters.splice(waiterIndex, 1)[0] : undefined;
      this.armedAccounts.delete(targetAccountId);

      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(session);
      } else {
        this.queuedSessions.set(targetAccountId, {
          accountId: targetAccountId,
          session,
          expiresAt: Date.now() + BRIDGE_SESSION_TTL_MS,
        });
      }

      this.logger.info("Received session from Deti", {
        accountId: targetAccountId,
        cookieCount: session.cookies.length,
        claimedByWaiter: Boolean(waiter),
      });
      this.sendJson(response, 200, {
        ok: true,
        accountId: targetAccountId,
        cookieCount: session.cookies.length,
        waitingRequestClaimed: Boolean(waiter),
      });
    } catch (error) {
      this.sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, armed] of this.armedAccounts) {
      if (armed.expiresAt <= now) {
        this.armedAccounts.delete(id);
      }
    }
    for (const [id, queued] of this.queuedSessions) {
      if (queued.expiresAt <= now) {
        this.queuedSessions.delete(id);
      }
    }
  }

  private async readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > BRIDGE_MAX_BODY_BYTES) {
        throw new MuseError("validation_error", "Browser session payload exceeded 5 MB.");
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private sendJson(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(value));
  }
}
