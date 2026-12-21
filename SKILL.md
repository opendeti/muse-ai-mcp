# Muse AI: how to use

## What it is for
Control Meta Muse (`https://muse.ai`) via isolated local Chromium profiles connected with Deti Bridge: send chat/Hatch VM prompts, generate images (**Muse Image 2**, 1–4 per call), generate videos (**Muse Video 2**, 4–30s 720p MP4 with synchronized audio), run multiple accounts in parallel, configure split video/reset proxies, and run Reset Muse (`Đặt lại Muse`).

## Recipes
- **Check readiness (read-only):** `muse_account_status({})` or `muse_doctor({})`.
- **Connect or add an account (Deti Bridge):**
  1. `muse_account_login({ accountId: "default" })` (returns `waiting_for_login` + `bridgePort`; opens no browser).
  2. Ask the user to click **Connect Muse AI** in Deti Bridge on their signed-in Chrome/Edge tab.
  3. Call `muse_account_status({ accountId: "default", verifyLive: true })` to import cookies and verify `connected`.
- **Chat / Hatch VM task:** `muse_chat({ prompt, newThread: true, files?: ["/abs/path"] })` → returns `{ jobId, status, reply?, files[] }`; if `queued`/`running`, poll `muse_job_status({ jobId, waitSeconds: 20 })` until `done` or `failed`.
- **Generate images (direct, no proxy):** `muse_generate_image({ prompt, aspectRatio: "16:9", count: 1, outputDir: "<project>/.tmp" })` → poll `muse_job_status({ jobId, waitSeconds: 20 })` if `queued`/`running` → read `files[].path`.
- **Generate video (`videoProxy` used ONLY for submit; polling & MP4 download stay direct):**
  1. `muse_generate_video({ prompt, aspectRatio: "16:9", durationSeconds?: 10, inputImage?: "/abs/path.png", outputDir: "<project>/.tmp" })` → returns `{ jobId, status }`.
  2. Poll `muse_job_status({ jobId, waitSeconds: 25 })` until `done` or `failed`. Never resubmit a running prompt.
  3. If `done` with empty `files`, call `muse_download_job({ jobId, outputDir })`.
- **Split proxy (when video/reset needs US IP):** `muse_account_proxy({ accountId: "default", videoProxy: "host:port:user:pass" })` — routes ONLY video submit and `muse_reset_muse` via proxy; chat, images, polling, and MP4 downloads stay direct. Pass `"none"` to clear.
- **Reset Muse (`Settings → Data Controls → Reset Muse`):** `muse_reset_muse({ accountId: "default", dryRun: true })`, then `muse_reset_muse({ accountId: "default", agentName: "Muse" })` (uses `videoProxy` or `proxy`).
- **Parallel multi-account:** `muse_list_accounts({})` → pass `accountId: "auto"` (or omit on image/video/new-thread chat) to dispatch across idle connected accounts.

## Tools
- `muse_doctor({ accountId? })`: Check Node, browser, `dataDir`, FFprobe, Deti Bridge, proxy, and session health (`{ ok, readyForUse, issues[] }`, no browser launch).
- `muse_account_status({ accountId?, verifyLive? })`: Auto-import queued Deti Bridge session and report readiness (`{ status, authenticated, ready, defaultAccountId?, accounts[] }`).
- `muse_account_login({ accountId?, label?, force?, proxy? })`: Arm localhost Deti Bridge for an account (`{ status, accountId, bridgePort?, extensionDirectory? }`).
- `muse_account_proxy({ accountId?, proxy?, videoProxy? })`: Inspect, set, or clear all-traffic `proxy` or video/reset-only `videoProxy` (`{ proxy?, videoProxy?, effectiveProxy?, effectiveVideoProxy?, cleared }`, credentials masked).
- `muse_reset_muse({ accountId?, proxy?, agentName?, dryRun? })`: Run Reset Muse, verify modal/HTTP completion, and reload on proxy (`{ reset, dryRun, proxyUsed?, controlsFound? }`).
- `muse_account_logout({ accountId?, removeRecord? })`: Close session and wipe local profile/cookies (`{ cleared, clearedProfile, removedRecord }`).
- `muse_list_accounts({})`: List accounts, default flag, busy state, and masked proxies (`{ defaultAccountId?, totalAccounts, connectedCount, busyAccountIds[], accounts[] }`).
- `muse_set_default_account({ accountId })`: Switch default account (`{ accountId, previousDefaultAccountId? }`).
- `muse_chat({ prompt, chat?, newThread?, files?, downloadMedia?, outputDir?, accountId? })`: Send verbatim prompt + attachments (`{ jobId, status, threadUrl?, reply?, files[] }`).
- `muse_list_chats({ query?, accountId? })`: List sidebar chats (`{ count, threadUrl, chats: [{ index, title, active, threadId?, threadUrl? }] }`).
- `muse_read_chat({ chat?, max?, accountId? })`: Read chat messages and media URLs (`{ count, threadUrl, messages: [{ role, text, mediaUrls[] }] }`).
- `muse_new_chat({ accountId? })`: Open a fresh Muse thread (`{ threadUrl }`).
- `muse_dump_dom({ accountId? })`: Save diagnostics HTML + PNG (`{ url, title, htmlPath, screenshotPath?, counts }`).
- `muse_generate_image({ prompt, aspectRatio?, count?, referenceFiles?, outputDir?, fileName?, chat?, newThread?, accountId? })`: Generate 1–4 full-res images with Muse Image 2 (`{ jobId, status, files[] }`).
- `muse_generate_video({ prompt, aspectRatio?, durationSeconds?, inputImage?, referenceFiles?, outputDir?, fileName?, chat?, newThread?, accountId?, proxy? })`: Generate 4–30s 720p MP4 with Muse Video 2 (`{ jobId, status, files[] }`).
- `muse_job_status({ jobId, waitSeconds? })`: Poll job (`{ jobId, kind, status, detailStatus, progress, reply?, files[], needsApproval?, errorCode?, error? }`).
- `muse_list_jobs({ accountId?, status?, kind?, limit? })`: List persisted jobs without launching a browser (`{ count, jobs[] }`).
- `muse_download_job({ jobId, outputDir? })`: Re-download job media into `outputDir` (`{ jobId, status, files[] }`).

## Errors and recovery
Tool errors return `{ errorCode, message, retryable, suggestions? }`; failed jobs return `{ status: "failed", errorCode, error }`:
- `timeout` / `browser_error` / `internal_error` / `download_failed`: Retry the same tool, re-poll `muse_job_status({ jobId })`, or call `muse_download_job({ jobId })` (max 2 retries); run `muse_doctor({})` if it persists.
- `needs_login`: Call `muse_account_login` and ask the user in one sentence to click **Connect Muse AI** in Deti Bridge; never open a manual browser.
- `needs_approval`: Tell the user Muse is waiting for an in-app approval click in the web UI.
- `generation_failed`: If video fails with a country/region restriction, set a US `videoProxy` via `muse_account_proxy` (or pass `proxy` to `muse_generate_video`) and retry once.
- `quota_exceeded` / `blocked_prompt`: Switch to another connected account for quota, or report cleanly in one sentence (no retry loops).
- `validation_error` / `account_not_found` / `job_not_found` / `chat_not_found`: Check absolute paths or call `muse_list_accounts`, `muse_list_jobs`, or `muse_list_chats` first.
- `ui_changed`: Call `muse_dump_dom({})` once and report the error.
- **Never** read plugin source code, `dist/`, or search disk to learn usage; never echo raw proxy passwords or cookies.

## Limits
- **Images (Muse Image 2):** `count` 1–4; `aspectRatio` in `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`, `auto`; up to 8 `referenceFiles` (absolute paths).
- **Videos (Muse Video 2):** 4–30s 720p MP4 with native audio (`durationSeconds` 4–30); optional 1 `inputImage` + `referenceFiles` (up to 8 total, absolute paths); `aspectRatio` in `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`, `auto`.
- **Polling:** `waitSeconds` `0`–`25` per call (default `5`); background timeout 240s (chat/image) / 360s (video).
- **Concurrency:** Serialized per `accountId`, parallel across distinct connected accounts (up to 4 image / 2 video recommended).
- **Media & text:** Muse web URLs expire after days — always use `files[].path`; avoid requesting Vietnamese diacritics rendered inside images/videos.
