# CLAUDE.md — Hướng dẫn kỹ thuật dự án Muse AI MCP

## Nguyên tắc kiến trúc
1. **Phân lớp 1 chiều nghiêm ngặt:**
   - `src/config` -> không import các tầng trên
   - `src/domain` -> thuần TypeScript, **không import Playwright**, không ghi đĩa (trừ validator đường dẫn)
   - `src/infra` -> chỉ import `config` + `domain`
   - `src/muse` -> chỉ import `config` + `domain` + `infra`
   - `src/mcp` -> chỉ đăng ký MCP tools & gọi `MuseService`
2. **Không bao giờ in log ra `stdout`:** MCP dùng `stdout` cho JSON-RPC. Mọi log bắt buộc đi qua `StderrLogger` (`console.error`).
3. **An toàn đa tiến trình trên Windows:** Mọi thao tác đọc/ghi `accounts.json` và truy cập profile trình duyệt phải đi qua `KeyedMutex` + `withFileLock` + `atomicWriteJson` (có retry `EPERM`/`EBUSY`).
4. **Không chạy `npx playwright install chromium`:** Dự án luôn dùng Chrome / Chromium / Brave / Edge có sẵn trên máy.
5. **Tác vụ MCP không treo > 25–30s:** Luôn giữ phản hồi tool trong `MAX_MCP_TOOL_CALL_SECONDS`; việc lâu trả `jobId` chạy nền và hỏi lại qua `muse_job_status`.

## Playbook nâng cấp khi web Muse AI đổi giao diện (UI)
1. Chạy `muse_dump_dom` hoặc xem ảnh chụp chẩn đoán trong `$DETI_PLUGIN_DATA_DIR/diagnostics/`.
2. Cập nhật selector trong `src/muse/selectors.ts` (composer, editor Lexical, nút stop streaming, danh sách thread, message items, approval stack).
3. Chạy `npm run check` trước khi commit.
