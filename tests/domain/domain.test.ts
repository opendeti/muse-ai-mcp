import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isMuseOriginUrl } from "../../src/config/constants.js";
import { parseHeadlessPolicy, parseLogLevel, resolveMuseUrl } from "../../src/config/env.js";
import {
  classifyMuseFailure,
  MuseError,
  redactSensitiveText,
  toErrorPayload,
} from "../../src/domain/errors.js";
import {
  assertExistingFiles,
  requireAbsoluteDirectory,
  safeFileStem,
  validateAccountId,
  validateJobId,
  validateLocalCdpUrl,
} from "../../src/domain/paths.js";
import { isExplicitNoProxy, maskProxyForDisplay, parseProxyConfig } from "../../src/domain/proxy.js";

test("isMuseOriginUrl accepts valid Muse origins and rejects untrusted hosts", () => {
  assert.equal(isMuseOriginUrl("https://muse.ai"), true);
  assert.equal(isMuseOriginUrl("https://muse.ai/thread/123"), true);
  assert.equal(isMuseOriginUrl("https://agent.meta.ai/chat"), true);
  assert.equal(isMuseOriginUrl("http://muse.ai"), false);
  assert.equal(isMuseOriginUrl("https://evil-muse.ai"), false);
  assert.equal(isMuseOriginUrl("not-a-url"), false);
});

test("env parsers normalize headless policy, log level, and Muse URL", () => {
  assert.equal(parseHeadlessPolicy(undefined), "auto");
  assert.equal(parseHeadlessPolicy("1"), "always");
  assert.equal(parseHeadlessPolicy("0"), "never");
  assert.equal(parseLogLevel("DEBUG"), "debug");
  assert.equal(parseLogLevel("invalid"), "info");
  assert.equal(resolveMuseUrl("https://muse.ai///"), "https://muse.ai");
});

test("path and ID validators enforce strict boundaries", () => {
  assert.equal(validateAccountId(" Default_1 "), "default_1");
  assert.throws(() => validateAccountId("../bad"), MuseError);
  assert.equal(
    validateJobId("550e8400-e29b-41d4-a716-446655440000"),
    "550e8400-e29b-41d4-a716-446655440000",
  );
  assert.throws(() => validateJobId("not-a-uuid"), MuseError);
  assert.throws(() => requireAbsoluteDirectory("relative/dir"), MuseError);
  assert.equal(safeFileStem("Ảnh đẹp #1 / Test!"), "Anh-ep-1-Test");
  assert.equal(validateLocalCdpUrl("http://127.0.0.1:9222/"), "http://127.0.0.1:9222");
  assert.throws(() => validateLocalCdpUrl("https://example.com:9222"), MuseError);
});

test("assertExistingFiles validates absolute existing files", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "muse-domain-test-"));
  try {
    const file = path.join(tmpDir, "ref.png");
    writeFileSync(file, "png");
    assert.deepEqual(assertExistingFiles([file]), [path.resolve(file)]);
    assert.throws(() => assertExistingFiles(["relative.png"]), MuseError);
    assert.throws(() => assertExistingFiles([path.join(tmpDir, "missing.png")]), MuseError);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("errors redact sensitive info and classify quota/policy errors", () => {
  const redacted = redactSensitiveText("user@example.com Bearer abcdef123456 c_user=123456789");
  assert.equal(redacted.includes("user@example.com"), false);
  assert.equal(redacted.includes("abcdef123456"), false);
  assert.equal(redacted.includes("123456789"), false);

  assert.equal(classifyMuseFailure("Rate limit reached, too many requests").code, "quota_exceeded");
  assert.equal(classifyMuseFailure("Prompt violates safety policy").code, "blocked_prompt");
  assert.equal(toErrorPayload(new Error("Request timed out")).errorCode, "timeout");
});

test("proxy parser normalizes URL and host:port[:user:pass], masks credentials, and rejects SOCKS auth", () => {
  const httpAuth = parseProxyConfig("http://alice:s3cr3t@10.0.0.5:8080");
  assert.equal(httpAuth?.server, "http://10.0.0.5:8080");
  assert.equal(httpAuth?.maskedUrl, "http://***@10.0.0.5:8080");
  assert.equal(httpAuth?.username, "alice");
  assert.equal(httpAuth?.password, "s3cr3t");

  const shorthand = parseProxyConfig("103.1.2.3:3128:user1:pass:with:colon");
  assert.equal(shorthand?.server, "http://103.1.2.3:3128");
  assert.equal(shorthand?.username, "user1");
  assert.equal(shorthand?.password, "pass:with:colon");
  assert.equal(shorthand?.maskedUrl, "http://***@103.1.2.3:3128");

  const socks5 = parseProxyConfig("socks5://127.0.0.1:1080");
  assert.equal(socks5?.server, "socks5://127.0.0.1:1080");
  assert.equal(socks5?.maskedUrl, "socks5://127.0.0.1:1080");

  assert.equal(isExplicitNoProxy("none"), true);
  assert.equal(isExplicitNoProxy("direct"), true);
  assert.equal(parseProxyConfig("none"), undefined);
  assert.equal(maskProxyForDisplay("http://u:p@1.2.3.4:8888"), "http://***@1.2.3.4:8888");
  assert.equal(redactSensitiveText("Failed via http://u:secretpass@1.2.3.4:8888"), "Failed via http://[REDACTED]@1.2.3.4:8888");

  assert.throws(() => parseProxyConfig("socks5://u:p@127.0.0.1:1080"), MuseError);
  assert.throws(() => parseProxyConfig("ftp://127.0.0.1:21"), MuseError);
});
