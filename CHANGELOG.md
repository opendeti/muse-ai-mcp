# Changelog

## 1.0.12

- Fix: preserve matched limit notices via `extractFailureExcerpt` instead of slicing from index 0 in `classifyMuseFailure` and `classifyPendingClipReply`, and match `"weekly video generation limit"` / `"limit has been reached"` directly so video jobs fail fast instead of waiting out the polling window.
- Fix: classify `buildRuntimeMuseQuotaLimit` against the full unfolded reason text (preserving `weeklyVideoLimit`, 7-day `resetAt`, token balances, and image eligibility) and pass combined `job.error + job.reply` in `MuseStore.noteQuotaOutcome` with tightened limit patterns.

## 1.0.11

- Perf: stagger simultaneous cold Chromium launches in `BrowserPoolController` via `maxConcurrentLaunches` (default `2`, configurable via `MUSE_MCP_MAX_CONCURRENT_LAUNCHES`) so multi-account batches never cold-boot 8–10 Chrome trees in the same second, and shorten `DEFAULT_BROWSER_IDLE_MS` from `45s` to `20s` to reclaim RAM faster across rotating accounts.

## 1.0.10

- Fix: download already-rendered Muse AI videos directly (`proxy: "none"`, with automatic fallback to the account's configured proxy) instead of saturating the video proxy, stop force-reloading the thread page while a lazy video card is loading (`sleep_video_card`), and extend lazy video card reveal timeouts while `chat-video-loading` is active (`12s / 35s / 50s`), cutting large 40–50 MB video downloads from 6+ minute timeout loops down to ~15 seconds.
- Fix: prevent `CLIP_REFUSAL_RE` from falsely failing delivered videos when Muse appends disclaimers such as `"I can't listen to the audio"` alongside a video card or `Video duration:` timestamp.
- Fix: enable lazy video card reveal in `muse_download_job` (`downloadJobMedia`) and add `--account` support to `deti-muse-cli dump-dom`.

## 1.0.9

- Fix: accept all standard, Google Flow, and custom `W:H` aspect ratios (`3:2`, `2:3`, `5:4`, `4:5`, `4:1`, `1:4`, `8:1`, `1:8`, decimal ratios, `16x9`/`16/9`, aliases such as `portrait`/`landscape`/`square`/`ui-default`, with safe fallback to `auto`) in `muse_generate_image` and `muse_generate_video`, eliminating `MCP error -32602` validation failures on `aspectRatio`.

## 1.0.8

- Feat: add bulk account export & import (`muse_export_accounts`, `muse_import_accounts`, and CLI `account export` / `account import`) using the portable `deti-muse-accounts.v1` JSON/JSONL/TXT format with cookies (staged `pending-cookies` or parallel Chromium profile extraction), `proxy`, `videoProxy`, `label`, `skipExisting`, `overwrite`, and `dryRun`.
- Fix: fail fast after 45s when a job stays stuck on `/thread/new` with no thread UUID and no reply (after a one-time sidebar thread recovery lookup), preventing 6–7 minute blind timeout waits.
- Fix: expand `isVideoRegionRefusal` and `classifyPendingClipReply` to catch newer Muse AI region blocks (`returned unavailable ... country/region`, `video_not_available`, `region-availability block/restriction`, VN variants) and no-output replies (`didn't generate`, `no MP4 was produced`, `chưa ra được video`) even when preceded by `"Generating..."`.
- Feat: strictly exclude limited/exhausted accounts on auto-selection, auto-reactivate accounts when temporary or weekly reset times pass, and smoothly rotate across healthy connected accounts.

## 1.0.7

- Feat: read the full Muse AI **Usage / Mức sử dụng** panel (both English and Vietnamese) via Next.js RSC `subscription` payload and Settings DOM fallback (`weeklyLimit` % used + reset date, `temporaryLimit`, `weeklyVideoLimit` keeping images usable, and `totalTokens` additional token balance).
- Feat: automatically capture and persist per-account invite codes (`inviteCode` and `invite` usage counters from `/api/hatch/invite`) on login, status check, and single/bulk quota checks, and expose them via `muse_list_accounts`, `muse_account_status`, `muse_account_quota`, and `muse_account_quota_bulk`.
- Feat: add CLI `account quota [--account <id>|--all [--concurrency N]]` command.

## 1.0.6

- Feat: migrate plugin manifest, tool schemas, CLI, and prompt hints exclusively to **Muse Image 2** (`muse-image-2`) and **Muse Video 2** (`muse-video-2`), adding `durationSeconds` (`4`–`30`s) for video generation and `21:9` aspect ratio support.
- Fix: ignore benign background UI alerts/toasts such as `"Couldn't refresh scheduled tasks."` so unrelated sidebar notices never abort active image/video jobs (`src/muse/video-card.ts`).
- Fix: prevent `resetMuseOnPage` from re-clicking `hatch-dock-more` (which closed the opened Settings popover) and inspect open Radix menu/popover surfaces before falling back to `document.body` (`src/muse/chat-driver.ts`).

## 1.0.5

- Fix: pass `--window-size=1200,860` to `--headless=new` Chrome launches so Muse AI renders desktop layout instead of a mobile drawer overlay (`src/infra/browser-manager.ts`).
- Fix: harden cold-container warmup & hydration in `waitForHydratedChat` and `submitPrompt` so `editor.click()` waits for a live editor after hydration swaps out `prehydration-input`, retries cleanly on transient click timeouts, and lets `runSubmitWithComposerRecovery` recover from `locator.click` timeouts (`src/muse/chat-driver.ts`, `src/muse/composer-wait.ts`).

## 1.0.4

- Fix: download full-resolution original images from the Muse AI lightbox (`src/muse/image-original.ts`) instead of small chat card thumbnails (`498×280`), matching each lightbox image against the card thumbnail's 32×18 pixel fingerprint and verifying dimensions, orientation, same-origin URL, and SHA-256 cache integrity with per-card timeout budgets.

## 1.0.3

- Added rolling concurrency queue and idle browser pool cap.

## 1.0.2

- Added bulk account quota (`muse_account_quota_bulk`) and bulk Muse reset (`muse_reset_muse_bulk`) tools, plus video card extraction fixes.

## 1.0.1

- Fixed bundle `playwright-core` require shim recursion.

## 1.0.0

- Synced Deti Hub fixes, GPM CDP attach, quota parser, and standalone ESM bundle (`dist/index.mjs`).

## 0.3.0

- Security: the local session bridge (`POST /session` on `127.0.0.1:37421–37440`) now accepts a browser session only with `X-Deti-Runtime-Secret` equal to `DETI_RUNTIME_SECRET` (constant-time compare); no Origin, an extension Origin alone, or a wrong secret answer `403` and are logged with the reason only. `/status` and `/health` no longer name pending account ids or labels. Deti Bridge now seals a session to Deti, which hands it over.

## 0.2.0

- Standardized `deti-plugin.json` (`category: "media"`, `purpose`, `models`, `media`, `skill`, removed `tools`/`askAdmin`), added `SKILL.md` and `SKILL.vi.md`, split `videoProxy` for video-submit/reset only, hardened `muse_reset_muse`, and added multi-account auto-dispatch across 18 `muse_*` tools.

## 0.1.0

- Initial release of `@deti/muse-ai-mcp` with Deti Bridge session login, chat/Hatch VM execution, image/video generation, and job media download.
