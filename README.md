# Deti Muse AI MCP Plugin (`@deti/muse-ai-mcp`)

Plugin MCP chuẩn **kho plugin Deti** (transport `stdio`, khai báo tại [`deti-plugin.json`](deti-plugin.json)) để chat, chạy tác vụ Hatch VM, tạo ảnh (**Muse Image**) và tạo video (**Muse Video**) qua giao diện web **Meta Muse (`https://muse.ai`)** bằng hồ sơ trình duyệt Chromium cục bộ tách biệt — **không cần API key, không lưu mật khẩu Meta**.

---

## Tính năng chính

- **Máy chủ MCP chuẩn `stdio`** với 16 tool tiền tố `muse_`, đầy đủ JSON Schema, `outputSchema`, `structuredContent` và `annotations`.
- **Không treo lượt MCP:** mọi lời gọi hoàn tất trong **≤ 25 giây**; tác vụ nghiên cứu/Hatch VM/video chạy lâu trả `jobId` ngay kèm `notifications/progress`, hỏi lại qua `muse_job_status`.
- **Chạy ẩn (headless) hoàn toàn & đăng nhập qua Deti Bridge:** không mở cửa sổ trình duyệt riêng bắt đăng nhập lại; dùng extension all-in-one [`deti-bridge-extension`](../deti-bridge-extension/README.md) để chuyển cookie phiên từ Chrome/Edge đang đăng nhập sẵn về `127.0.0.1` an toàn.
- **Tự tải media trước khi link hết hạn:** tự động trích xuất và tải ảnh/video (`blob:` hoặc `https://muse.ai/files/...`) ngay từ ngữ cảnh trang vào `outputDir` / `$DETI_PLUGIN_DATA_DIR/outputs/` kèm kiểm tra thông số (`probeMedia`).
- **Tách dữ liệu khỏi mã nguồn:** hồ sơ trình duyệt, phiên, danh sách job và tệp tải về lưu tại `DETI_PLUGIN_DATA_DIR` (hoặc `MUSE_MCP_DATA_DIR`).

---

## Yêu cầu môi trường

- **Node.js `>= 20`**
- Trình duyệt nhân Chromium đã cài sẵn trên máy (**Google Chrome**, **Chromium**, **Brave**, hoặc **Microsoft Edge**) — không tải Chromium riêng của Playwright
- Tài khoản Meta có quyền truy cập `https://muse.ai`
- Tuỳ chọn: `ffprobe` trong `PATH` để đọc thêm thông số video (`codec`, `durationSeconds`)

---

## Cài đặt & kiểm tra

```bash
npm ci
npm run build
npm run check
```

Kiểm tra nhanh môi trường bằng CLI:

```bash
npm run doctor
npm run cli -- browser detect
npm run cli -- account status
```

---

## Bộ công cụ MCP (`muse_*`)

| Công cụ | Mục đích | Quyền mặc định trong `deti-plugin.json` |
|---|---|---|
| `muse_doctor` | Kiểm tra Node.js, Chrome/Edge, FFprobe, thư mục dữ liệu và phiên đăng nhập | `allow` |
| `muse_account_status` | Kiểm tra trạng thái đăng nhập và tự nhận phiên chờ từ Deti Bridge | `allow` |
| `muse_account_login` | Mở endpoint `127.0.0.1` chờ extension **Deti Bridge** chuyển phiên `muse.ai` từ Chrome/Edge | `askAdmin` |
| `muse_account_logout` | Đóng phiên và xoá sạch hồ sơ trình duyệt / cookie của tài khoản | `askAdmin` |
| `muse_account_proxy` | Xem, đặt hoặc xoá proxy (HTTP/HTTPS/SOCKS) dùng cho trình duyệt của tài khoản | `askAdmin` |
| `muse_reset_muse` | Thực hiện **Cài đặt → Kiểm soát dữ liệu → Đặt lại Muse** trên `muse.ai` (hỗ trợ truyền `proxy` riêng và `dryRun`) | `askAdmin` |
| `muse_chat` | Gửi prompt (+ tệp đính kèm) vào chat Muse AI; trả lời ngay hoặc trả `jobId` | `allow` |
| `muse_list_chats` | Liệt kê các cuộc trò chuyện trong sidebar | `allow` |
| `muse_read_chat` | Đọc nội dung tin nhắn và link media của một cuộc trò chuyện | `allow` |
| `muse_new_chat` | Mở side chat / luồng chat mới | `ask` |
| `muse_generate_image` | Tạo 1–4 ảnh với Muse Image và tải về máy | `allow` |
| `muse_generate_video` | Tạo video (~10s, tuỳ chọn `inputImage`) và tải về máy | `allow` |
| `muse_job_status` | Tra tiến độ (`queued \| running \| done \| failed`), câu trả lời và danh sách file | `allow` |
| `muse_list_jobs` | Liệt kê các job đã lưu | `ask` |
| `muse_download_job` | Tải lại media của một job đã tạo | `ask` |
| `muse_dump_dom` | Chụp HTML & ảnh màn hình chẩn đoán vào `diagnostics/` khi UI thay đổi | `ask` |

---

## Biến môi trường

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `DETI_PLUGIN_DATA_DIR` | Thư mục dữ liệu người dùng theo HĐH | Thư mục lưu `profiles/`, `jobs/`, `outputs/`, `diagnostics/` |
| `MUSE_MCP_DATA_DIR` | *(dùng khi chưa đặt `DETI_PLUGIN_DATA_DIR`)* | Biến dự phòng cho thư mục dữ liệu |
| `MUSE_MCP_URL` | `https://muse.ai` | URL ứng dụng Muse web |
| `MUSE_MCP_BROWSER_EXECUTABLE` | Tự dò Chrome / Chromium / Brave / Edge | Đường dẫn tuyệt đối tới tệp thực thi trình duyệt |
| `MUSE_MCP_HEADLESS` | `auto` | `auto` / `1` (headless mặc định); `0` (luôn hiện cửa sổ khi gỡ lỗi) |
| `MUSE_MCP_LOG_LEVEL` | `info` | Mức log ghi ra `stderr`: `debug`, `info`, `warn`, `error`, `silent` |
| `MUSE_MCP_INITIAL_WAIT_SECONDS` | `15` | Trần chờ ban đầu (`1`–`25` giây) |
| `MUSE_MCP_BRIDGE_PORTS` | `37421..37440` | Danh sách cổng localhost cho extension **Deti Bridge** |
| `DETI_BRIDGE_EXTENSION_DIR` | `../deti-bridge-extension` | Đường dẫn tới thư mục extension **Deti Bridge** |
| `MUSE_MCP_PROXY` | *(trống — kết nối trực tiếp)* | Proxy mặc định cho Chromium (`http://[user:pass@]host:port`, `socks5://host:port`, hoặc `host:port[:user:pass]`) |
| `MUSE_MCP_PROXY_BYPASS` | *(trống)* | Danh sách domain bỏ qua proxy (phân tách bằng dấu phẩy / chấm phẩy) |

---

## Cấu trúc thư mục

```text
deti-plugin.json          # Khai báo plugin chuẩn kho Deti (stdio)
icons/muse-ai.svg         # Biểu tượng plugin
guides/muse-ai/           # Hướng dẫn ngắn cho AI Agent (vi.md, en.md)
src/
├── config/               # Biến môi trường & hằng số URL/MIME/timeout
├── domain/               # Kiểu dữ liệu, mã lỗi chuẩn, phân loại lỗi & validate đường dẫn
├── infra/                # Logger che dữ liệu nhạy cảm, store, file lock, trình duyệt, media probe
├── muse/                 # Selectors, auth detector (/api/auth/check), DOM chat driver & MuseService
└── mcp/                  # Máy chủ MCP stdio, schemas, outputSchema, 16 tool muse_*
tests/                    # Unit test & integration test cho domain, infra, muse driver và MCP server
```
