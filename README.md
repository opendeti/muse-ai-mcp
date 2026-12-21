# Deti Muse AI MCP Plugin (`@deti/muse-ai-mcp`)

Plugin MCP chuẩn **kho plugin Deti** (transport `stdio`, khai báo tại [`deti-plugin.json`](deti-plugin.json)) để chat, chạy tác vụ Hatch VM, tạo ảnh (**Muse Image 2**) và tạo video (**Muse Video 2**, 4–30s) qua giao diện web **Meta Muse (`https://muse.ai`)** bằng hồ sơ trình duyệt Chromium cục bộ tách biệt — **không cần API key, không lưu mật khẩu Meta**.

---

## Tính năng chính

- **Máy chủ MCP chuẩn `stdio`** với 18 tool tiền tố `muse_`, đầy đủ JSON Schema, `outputSchema`, `structuredContent` và `annotations`. Tài liệu dùng nhanh cho agent tại [`SKILL.md`](SKILL.md) (English) và [`SKILL.vi.md`](SKILL.vi.md) (Tiếng Việt); lịch sử thay đổi tại [`CHANGELOG.md`](CHANGELOG.md).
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

## Bộ công cụ MCP (`muse_*` — 18 công cụ)

Xem hướng dẫn chi tiết, công thức gọi tool, xử lý lỗi và giới hạn tại [`SKILL.md`](SKILL.md) hoặc [`SKILL.vi.md`](SKILL.vi.md).

| Công cụ | Mục đích |
|---|---|
| `muse_doctor` | Kiểm tra Node.js, Chrome/Edge, FFprobe, thư mục dữ liệu, Deti Bridge và phiên đăng nhập |
| `muse_account_status` | Kiểm tra trạng thái đăng nhập và tự nhận phiên chờ từ Deti Bridge |
| `muse_account_login` | Mở endpoint `127.0.0.1` chờ extension **Deti Bridge** chuyển phiên `muse.ai` từ Chrome/Edge |
| `muse_account_proxy` | Xem, đặt hoặc xoá `proxy` toàn bộ hoặc `videoProxy` riêng cho gửi prompt video & reset |
| `muse_reset_muse` | Thực hiện **Cài đặt → Kiểm soát dữ liệu → Đặt lại Muse** trên `muse.ai` (hỗ trợ `proxy` riêng và `dryRun`) |
| `muse_account_logout` | Đóng phiên và xoá sạch hồ sơ trình duyệt / cookie (tuỳ chọn xoá luôn bản ghi tài khoản) |
| `muse_list_accounts` | Liệt kê mọi tài khoản cục bộ, tài khoản mặc định, trạng thái bận và proxy đã che |
| `muse_set_default_account` | Đổi tài khoản mặc định dùng khi bỏ trống `accountId` |
| `muse_chat` | Gửi prompt (+ tệp đính kèm) vào chat Muse AI; trả lời ngay hoặc trả `jobId` |
| `muse_list_chats` | Liệt kê các cuộc trò chuyện trong sidebar |
| `muse_read_chat` | Đọc nội dung tin nhắn và link media của một cuộc trò chuyện |
| `muse_new_chat` | Mở side chat / luồng chat mới |
| `muse_dump_dom` | Chụp HTML & ảnh màn hình chẩn đoán vào `diagnostics/` khi UI thay đổi |
| `muse_generate_image` | Tạo 1–4 ảnh với Muse Image 2 và tải ảnh gốc về máy |
| `muse_generate_video` | Tạo video với Muse Video 2 (4–30s, tuỳ chọn `durationSeconds`, `inputImage`) và tải về máy |
| `muse_job_status` | Tra tiến độ (`queued \| running \| done \| failed`), câu trả lời và danh sách file |
| `muse_list_jobs` | Liệt kê các job đã lưu |
| `muse_download_job` | Tải lại media của một job đã tạo |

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
| `MUSE_MCP_BRIDGE_PORTS` | `37421..37440` | Danh sách cổng localhost của cổng phiên cục bộ (Deti trao phiên qua đây) |
| `DETI_RUNTIME_SECRET` | *(Deti đặt, ngẫu nhiên mỗi lần chạy)* | Khóa duy nhất `POST /session` chấp nhận, gửi qua header `X-Deti-Runtime-Secret`; không đặt = mọi phiên bị từ chối. Bị gỡ khỏi biến môi trường khi khởi động để trình duyệt con không thừa hưởng |
| `DETI_BRIDGE_EXTENSION_DIR` | `../deti-bridge-extension` | Đường dẫn tới thư mục extension **Deti Bridge** |
| `MUSE_MCP_PROXY` | *(trống — kết nối trực tiếp)* | Proxy mặc định cho Chromium (`http://[user:pass@]host:port`, `socks5://host:port`, hoặc `host:port[:user:pass]`) |
| `MUSE_MCP_VIDEO_PROXY` | *(trống)* | Proxy mặc định chỉ dùng lúc gửi prompt video (`muse_generate_video`) và `muse_reset_muse` |
| `MUSE_MCP_PROXY_BYPASS` | *(trống)* | Danh sách domain bỏ qua proxy (phân tách bằng dấu phẩy / chấm phẩy) |
| `MUSE_MCP_LOCALE` | `en-US` | Locale gắn cho Chromium |
| `MUSE_MCP_ACCEPT_LANGUAGE` | `en-US,en;q=0.9` | Header `Accept-Language` gắn cho trình duyệt |
| `MUSE_MCP_TIMEZONE` | `America/New_York` | Múi giờ gắn cho ngữ cảnh trình duyệt |

---

## Cấu trúc thư mục

```text
deti-plugin.json          # Khai báo plugin chuẩn kho Deti (stdio)
SKILL.md                  # Hướng dẫn nhanh cho AI Agent (English)
SKILL.vi.md               # Hướng dẫn nhanh cho AI Agent (Tiếng Việt)
CHANGELOG.md              # Lịch sử phiên bản
icons/muse-ai.svg         # Biểu tượng plugin
guides/muse-ai/           # Hướng dẫn tham khảo cũ (vi.md, en.md)
src/
├── config/               # Biến môi trường & hằng số URL/MIME/timeout
├── domain/               # Kiểu dữ liệu, mã lỗi chuẩn, phân loại lỗi & validate đường dẫn
├── infra/                # Logger che dữ liệu nhạy cảm, store, file lock, trình duyệt, media probe
├── muse/                 # Selectors, auth detector (/api/auth/check), DOM chat driver & MuseService
└── mcp/                  # Máy chủ MCP stdio, schemas, outputSchema, 18 tool muse_*
tests/                    # Unit test & integration test cho domain, infra, muse driver và MCP server
```
