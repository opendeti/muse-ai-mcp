# Muse AI: cách dùng

## Dùng để làm gì
Điều khiển Meta Muse (`https://muse.ai`) qua hồ sơ Chromium cục bộ tách biệt kết nối bằng Deti Bridge: chat / tác vụ Hatch VM, tạo ảnh (**Muse Image 2**, 1–4 ảnh/lần), tạo video (**Muse Video 2**, clip 4–30s 720p MP4 kèm âm thanh gốc), chạy song song nhiều tài khoản, cấu hình proxy tách riêng cho gửi prompt video/reset và chạy **Đặt lại Muse**.

## Công thức
- **Kiểm tra sẵn sàng (chỉ đọc):** `muse_account_status({})` hoặc `muse_doctor({})`.
- **Kết nối hoặc thêm tài khoản (Deti Bridge):**
  1. `muse_account_login({ accountId: "default" })` (trả `waiting_for_login` + `bridgePort`, không mở trình duyệt riêng).
  2. Nhắn người dùng bấm **Connect Muse AI** trong Deti Bridge trên tab Chrome/Edge đã đăng nhập `muse.ai`.
  3. Gọi `muse_account_status({ accountId: "default", verifyLive: true })` để nhập cookie và xác nhận `connected`.
- **Chat / Hatch VM:** `muse_chat({ prompt, newThread: true, files?: ["/abs/path"] })` → trả `{ jobId, status, reply?, files[] }`; nếu `queued`/`running`, gọi lặp `muse_job_status({ jobId, waitSeconds: 20 })` tới `done`/`failed`.
- **Tạo ảnh (đi thẳng, không cần proxy):** `muse_generate_image({ prompt, aspectRatio: "16:9", count: 1, outputDir: "<dự-án>/.tmp" })` → nếu `queued`/`running`, hỏi `muse_job_status({ jobId, waitSeconds: 20 })` → lấy `files[].path`.
- **Tạo video (`videoProxy` CHỈ dùng lúc gửi prompt; chờ render & tải MP4 đi thẳng):**
  1. `muse_generate_video({ prompt, aspectRatio: "16:9", durationSeconds?: 10, inputImage?: "/abs/path.png", outputDir: "<dự-án>/.tmp" })` → nhận `{ jobId, status }`.
  2. Gọi lặp `muse_job_status({ jobId, waitSeconds: 25 })` tới `done`/`failed`. Không gửi lại prompt đang chạy.
  3. Nếu `done` mà `files` rỗng, gọi `muse_download_job({ jobId, outputDir })`.
- **Proxy tách riêng (khi video/reset cần IP Mỹ):** `muse_account_proxy({ accountId: "default", videoProxy: "host:port:user:pass" })` — chỉ đi proxy lúc gửi prompt video & `muse_reset_muse`; chat, ảnh, poll và tải MP4 luôn đi thẳng. Truyền `"none"` để gỡ.
- **Đặt lại Muse (`Cài đặt → Kiểm soát dữ liệu → Đặt lại Muse`):** `muse_reset_muse({ accountId: "default", dryRun: true })`, rồi `muse_reset_muse({ accountId: "default", agentName: "Muse" })` (tự dùng `videoProxy` hoặc `proxy`).
- **Song song nhiều tài khoản:** `muse_list_accounts({})` → truyền `accountId: "auto"` (hoặc bỏ trống khi tạo ảnh/video/mở chat mới) để tự chọn tài khoản rảnh.

## Công cụ
- `muse_doctor({ accountId? })`: Kiểm Node, trình duyệt, `dataDir`, FFprobe, Deti Bridge, proxy và phiên (`{ ok, readyForUse, issues[] }`, không mở trình duyệt).
- `muse_account_status({ accountId?, verifyLive? })`: Nhập phiên Deti Bridge đang chờ và báo trạng thái (`{ status, authenticated, ready, defaultAccountId?, accounts[] }`).
- `muse_account_login({ accountId?, label?, force?, proxy? })`: Mở cổng Deti Bridge chờ phiên (`{ status, accountId, bridgePort?, extensionDirectory? }`).
- `muse_account_proxy({ accountId?, proxy?, videoProxy? })`: Xem, đặt hoặc gỡ `proxy` toàn bộ hoặc `videoProxy` cho video/reset (`{ proxy?, videoProxy?, effectiveProxy?, effectiveVideoProxy?, cleared }`, che mật khẩu).
- `muse_reset_muse({ accountId?, proxy?, agentName?, dryRun? })`: Chạy Đặt lại Muse, kiểm modal/HTTP và tải lại trên proxy (`{ reset, dryRun, proxyUsed?, controlsFound? }`).
- `muse_account_logout({ accountId?, removeRecord? })`: Đóng phiên, xoá profile/cookie cục bộ (`{ cleared, clearedProfile, removedRecord }`).
- `muse_list_accounts({})`: Liệt kê tài khoản, mặc định, trạng thái bận, proxy đã che (`{ defaultAccountId?, totalAccounts, connectedCount, busyAccountIds[], accounts[] }`).
- `muse_set_default_account({ accountId })`: Đổi tài khoản mặc định (`{ accountId, previousDefaultAccountId? }`).
- `muse_chat({ prompt, chat?, newThread?, files?, downloadMedia?, outputDir?, accountId? })`: Gửi prompt + tệp đính kèm (`{ jobId, status, threadUrl?, reply?, files[] }`).
- `muse_list_chats({ query?, accountId? })`: Liệt kê luồng chat (`{ count, threadUrl, chats: [{ index, title, active, threadId?, threadUrl? }] }`).
- `muse_read_chat({ chat?, max?, accountId? })`: Đọc tin nhắn và link media (`{ count, threadUrl, messages: [{ role, text, mediaUrls[] }] }`).
- `muse_new_chat({ accountId? })`: Mở luồng chat mới (`{ threadUrl }`).
- `muse_dump_dom({ accountId? })`: Lưu HTML + PNG chẩn đoán (`{ url, title, htmlPath, screenshotPath?, counts }`).
- `muse_generate_image({ prompt, aspectRatio?, count?, referenceFiles?, outputDir?, fileName?, chat?, newThread?, accountId? })`: Tạo 1–4 ảnh gốc độ phân giải cao bằng Muse Image 2 (`{ jobId, status, files[] }`).
- `muse_generate_video({ prompt, aspectRatio?, durationSeconds?, inputImage?, referenceFiles?, outputDir?, fileName?, chat?, newThread?, accountId?, proxy? })`: Tạo video 4–30s 720p MP4 bằng Muse Video 2 (`{ jobId, status, files[] }`).
- `muse_job_status({ jobId, waitSeconds? })`: Hỏi job (`{ jobId, kind, status, detailStatus, progress, reply?, files[], needsApproval?, errorCode?, error? }`).
- `muse_list_jobs({ accountId?, status?, kind?, limit? })`: Liệt kê job đã lưu không mở trình duyệt (`{ count, jobs[] }`).
- `muse_download_job({ jobId, outputDir? })`: Tải lại media của job vào `outputDir` (`{ jobId, status, files[] }`).

## Lỗi và cách xử lý
Lỗi gọi tool trả `{ errorCode, message, retryable, suggestions? }`; job lỗi trả `{ status: "failed", errorCode, error }`:
- `timeout` / `browser_error` / `internal_error` / `download_failed`: Thử lại tool, hỏi `muse_job_status({ jobId })` hoặc gọi `muse_download_job({ jobId })` (tối đa 2 lần); lặp lại thì chạy `muse_doctor({})`.
- `needs_login`: Gọi `muse_account_login` và nhắn người dùng một câu bấm **Connect Muse AI** trên Deti Bridge; không tự mở trình duyệt.
- `needs_approval`: Báo người dùng một câu Muse đang chờ bấm xác nhận trên giao diện web.
- `generation_failed`: Nếu video bị chặn khu vực, đặt `videoProxy` Mỹ qua `muse_account_proxy` (hoặc truyền `proxy` vào `muse_generate_video`) rồi thử lại 1 lần.
- `quota_exceeded` / `blocked_prompt`: Đổi tài khoản khác nếu còn (khi hết lượt), hoặc báo gọn một câu, không lặp lại.
- `validation_error` / `account_not_found` / `job_not_found` / `chat_not_found`: Kiểm đường dẫn tuyệt đối hoặc gọi `muse_list_accounts` / `muse_list_jobs` / `muse_list_chats` trước.
- `ui_changed`: Gọi `muse_dump_dom({})` một lần rồi báo lỗi.
- **Không** đọc mã nguồn, lục `dist/` hay tìm đĩa để hiểu cách dùng; không nhắc lại mật khẩu proxy hay cookie.

## Giới hạn
- **Ảnh (Muse Image 2):** `count` 1–4; `aspectRatio` gồm `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`, `auto`; tối đa 8 `referenceFiles` (đường dẫn tuyệt đối).
- **Video (Muse Video 2):** Clip 4–30s 720p MP4 kèm âm thanh gốc (`durationSeconds` 4–30); 1 `inputImage` + `referenceFiles` (tối đa 8 tệp, đường dẫn tuyệt đối); `aspectRatio` gồm `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`, `auto`.
- **Hỏi trạng thái:** `waitSeconds` `0`–`25` giây/lượt (mặc định `5`); timeout nền 240s (chat/ảnh) / 360s (video).
- **Song song:** Tuần tự theo `accountId`, song song giữa các tài khoản khác nhau (khuyên tối đa 4 ảnh / 2 video).
- **Tệp & chữ:** Link web Muse hết hạn sau vài ngày — luôn dùng `files[].path`; tránh yêu cầu vẽ chữ tiếng Việt có dấu trong ảnh/video.
