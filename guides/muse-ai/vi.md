# Muse AI (Meta Muse) — Hướng dẫn cho AI Agent

Plugin này điều khiển giao diện web **Meta Muse (`https://muse.ai`)** thông qua hồ sơ trình duyệt Chromium cục bộ tách biệt.

## Quy trình dùng chuẩn
1. **Kiểm tra trạng thái:** gọi `muse_account_status` (hoặc `muse_doctor`) trước nếu chưa chắc tài khoản đã kết nối.
2. **Kết nối phiên (chỉ khi `needs_login`):** gọi `muse_account_login` (KHÔNG mở cửa sổ trình duyệt riêng). Người dùng mở extension **Deti Bridge** ngay trên Chrome/Edge đã đăng nhập sẵn `https://muse.ai`, chọn **Muse AI** rồi bấm **Connect Muse AI**; sau đó gọi lại `muse_account_status` để xác nhận.
3. **Gửi yêu cầu / tạo ảnh / tạo video:**
   - Chat / research / tác vụ Hatch VM: dùng `muse_chat` (trả lời ngay nếu xong trong ~20s, quá giờ trả `jobId`).
   - Tạo ảnh (Muse Image 2): dùng `muse_generate_image` (tối đa 4 ảnh gốc/lần).
   - Tạo video (Muse Video 2): dùng `muse_generate_video` (clip 4–30s 720p kèm âm thanh gốc, hỗ trợ `durationSeconds` và ảnh đầu vào).
   - Nếu trạng thái trả về là `queued` hoặc `running`, gọi `muse_job_status` theo `jobId` cho đến khi `done` hoặc `failed` (không gửi lại prompt đang chạy).
4. **Lưu ý chất lượng media từ Muse:**
   - Link media chia sẻ trong Muse có thời hạn (~vài ngày); plugin tự tải file về `outputDir` / `outputs/`.
   - Không để AI vẽ chữ/logo tiếng Việt có dấu trực tiếp lên ảnh/video (dễ sai dấu); tạo nền sạch rồi hậu kỳ bằng công cụ xử lý ảnh/ffmpeg.
   - Nếu gặp `needs_approval`, Muse đang chờ người dùng bấm xác nhận trực tiếp trên giao diện chat của nó.
5. **Proxy & Đặt lại Muse:**
   - Cấu hình proxy cố định cho tài khoản qua `muse_account_proxy` (hỗ trợ `http://[user:pass@]host:port`, `socks5://host:port`, `host:port[:user:pass]`, hoặc biến môi trường `MUSE_MCP_PROXY`).
   - Để thực hiện **Đặt lại Muse** (*Cài đặt → Kiểm soát dữ liệu → Đặt lại Muse*), gọi `muse_reset_muse` (có thể truyền `proxy` riêng cho lần đặt lại, và `dryRun: true` để kiểm tra nút trước khi xác nhận).
