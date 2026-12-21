# Muse AI (Meta Muse) — Agent Guide

This plugin drives the **Meta Muse (`https://muse.ai`)** web application using an isolated local Chromium profile.

## Standard Workflow
1. **Check session:** call `muse_account_status` (or `muse_doctor`) when unsure whether the account is connected.
2. **Connect via extension (only on `needs_login`):** call `muse_account_login` (does NOT open a separate login browser window). Ask the user to open the **Deti Bridge** extension in their already signed-in Chrome/Edge browser and click **Connect Muse AI**, then call `muse_account_status` to confirm.
3. **Run tasks:**
   - General chat, research, or Hatch VM tasks: `muse_chat` (returns inline if finished within ~20s, otherwise returns `jobId`).
   - Images (Muse Image 2): `muse_generate_image` (up to 4 full-resolution images per prompt).
   - Video (Muse Video 2): `muse_generate_video` (4–30s 720p clips with native audio, optional `durationSeconds` & `inputImage` reference).
   - When `status` is `queued` or `running`, poll `muse_job_status` with the returned `jobId` until `done` or `failed`.
4. **Media notes:**
   - Muse share links expire in a few days; the plugin downloads `blob:` and share-link outputs locally into `outputDir` / `outputs/`.
   - If `needs_approval` is reported, Muse is waiting on an in-app approval button in the browser session.
5. **Proxy & Reset Muse:**
   - Configure a persistent proxy via `muse_account_proxy` (supports `http://[user:pass@]host:port`, `socks5://host:port`, `host:port[:user:pass]`, or `MUSE_MCP_PROXY` env).
   - Run **Settings → Data Controls → Reset Muse ("Đặt lại Muse")** via `muse_reset_muse` (accepts an optional per-call `proxy` override and `dryRun: true`).
