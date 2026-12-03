export const MUSE_AGENT_INSTRUCTIONS = `
Deti Muse AI MCP Server (https://muse.ai):
1. Check account readiness with muse_account_status or muse_list_accounts before running prompts if login state is unknown.
2. Connect one or multiple isolated accounts using muse_account_login(accountId: "...") via the localhost Deti Bridge extension (each account keeps its own browser profile, proxy, and session). Switch defaults anytime with muse_set_default_account.
3. Multi-account concurrency: pass explicit accountId to pin a specific account, or pass accountId: "auto" (or omit accountId on generation/new-thread calls) to dispatch parallel calls concurrently across idle connected accounts.
4. All MCP calls return within <= 25s. If muse_chat, muse_generate_image, or muse_generate_video returns status "queued" or "running", poll muse_job_status with the same jobId until "done" or "failed". Never resubmit an already running prompt.
5. Muse media links expire after a few days; generated images and videos are automatically downloaded to outputDir / plugin outputs.
6. If a job returns errorCode "needs_approval", tell the user to click the in-app approval button in Muse's web UI.
7. Proxy support: configure per-account proxy via muse_account_proxy (or MUSE_MCP_PROXY env), or pass an override proxy to muse_reset_muse when running Settings -> Data Controls -> Đặt lại Muse (Reset Muse).
`.trim();
