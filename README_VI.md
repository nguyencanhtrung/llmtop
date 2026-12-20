<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/svg/llmtop-lockup-reversed.svg">
  <img alt="llmtop" src="docs/brand/svg/llmtop-lockup.svg" width="320">
</picture>

**Theo dõi mức sử dụng và chi phí Claude Code, Codex và Antigravity ngay trên máy**

[English](README.md) · [Bắt đầu](#bắt-đầu) · [Tính năng](#tính-năng) · [Dashboard](#dashboard) · [CLI](#cli)

[![npm](https://img.shields.io/npm/v/llmtop?color=blue)](https://www.npmjs.com/package/llmtop)
[![Node.js](https://img.shields.io/badge/node-22.18%2B%20%7C%2024%2B-blue)](package.json)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-blue)](#bắt-đầu)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
  <img src="docs/assets/overview-light.png" alt="Tổng quan Console với tổng token và token đầu ra, chi phí, số phiên, cache tiết kiệm và hoạt động theo ngày" width="900">
</picture>

</div>

_Tổng quan Console với 30 ngày dữ liệu giả lập._

## Vì sao dùng llmtop?

- **Chạy ngay trên máy.** Đọc transcript có sẵn, không cần cấu hình, khóa API hay proxy. Không gửi telemetry. Máy khác chỉ được đọc khi bạn đăng ký.
- **Nhiều server, một dashboard.** Tổng hợp mức sử dụng từ các máy của bạn qua SSH khi yêu cầu. [Hướng dẫn](docs/multiple-servers-vi.md).
- **Hiệu quả của cache.** Ước tính chi phí tiết kiệm nhờ prompt caching và so sánh chi phí ở các ngưỡng nén context.
- **Web và CLI.** Xem biểu đồ trong trình duyệt hoặc xuất `--json` cho script và thanh trạng thái.

## Bắt đầu

Cần **Node.js 22.18+ hoặc 24+** (Node 23 thiếu module SQLite FTS5).

```bash
npm install -g llmtop
llmtop start
```

Trên máy mới chưa có Node.js/npm, chạy trình cài đặt tương tác (kiểm tra phụ thuộc, hỏi trước khi cài Node.js cục bộ cho user, rồi cài `llmtop@latest`) hoặc `make install` từ thư mục mã nguồn:

```bash
curl -fsSL https://raw.githubusercontent.com/nguyencanhtrung/llmtop/main/scripts/install.sh | bash
```

Mở <http://localhost:4310>. Dùng `llmtop stop` để dừng hoặc `npx llmtop serve` để dùng thử ngay.

## Cách hoạt động

Theo mặc định, llmtop quét `~/.claude/projects`, `~/.codex/sessions` và `~/.gemini/antigravity-cli`, trên Linux và macOS. Nếu đặt `CLAUDE_CONFIG_DIR` hoặc `CODEX_HOME`, llmtop dùng các thư mục đó. Bạn không cần đổi cấu hình Claude Code, Codex hay Antigravity.
llmtop sao chép bản ghi mới vào kho cục bộ chỉ ghi thêm và lập chỉ mục bằng SQLite. Dashboard và CLI dùng chung dữ liệu này. Để đọc thư mục khác, đặt `providers.<key>.transcripts` (`claude`, `codex`, `agy`) trong cấu hình, hoặc `roots` để đọc [nhiều thư mục cho một công cụ](docs/several-folders-vi.md); xem [cấu hình mẫu](llmtop.config.example.json).

## Dashboard

- **Khởi động.** Lần đầu dùng Console và tiếng Anh. Khi tải dữ liệu, Console hiển thị nhật ký quét, Donut hiển thị vòng tiến độ. Đổi kiểu trong **Cài đặt**. Trình duyệt lưu kiểu giao diện, chủ đề, ngôn ngữ và các provider đang hiển thị.
- **Token.** Tổng quan hiển thị token đầu ra / tổng token. Mức thay đổi so với kỳ trước tính theo token đầu ra.
- **Bộ lọc.** Mặc định là 14 ngày. Lọc theo provider, dự án, model hoặc effort. Trên điện thoại, mở **Bộ lọc**. Đường dẫn giữ tab và bộ lọc hiện tại.
- **Phiên.** Mở các phiên liên quan từ biểu đồ, dòng dự án hoặc model. Chọn tiêu đề phiên để xem chi tiết.
- **Phím tắt.** **⌘K** hoặc **Ctrl+K** mở bảng lệnh, **1–8** đổi tab, **/** tìm kiếm, **?** hoặc **F1** mở trợ giúp.

## Tính năng

- **Mức sử dụng và chi phí.** Theo dõi token, chi phí, cache tiết kiệm và tốc độ theo provider.
- **Nhìn lại phiên.** Dùng `llmtop digest` để xem tin nhắn của người dùng trước khi nén context và tìm kiếm qua nhiều phiên. [Hướng dẫn lệnh](docs/command.md#session-digest).
- **Nhiều server.** Đồng bộ qua SSH/rsync, lọc theo máy và xem trạng thái đồng bộ. [Thiết lập](docs/multiple-servers-vi.md).
- **Xu hướng dự án.** So sánh token đầu ra và chi phí theo ngày, dự án hoặc model.
- **Định danh repository.** Tách riêng các repository trùng tên thư mục theo định danh Git remote trên một máy và nhiều máy, khôi phục định danh cho các phiên `git worktree` đã xóa qua path ledger cục bộ, con trỏ worktree và metadata push/PR, đồng thời gộp mirror hoặc repo đổi tên bằng `projectAliases`. [Chi tiết](docs/multiple-servers-vi.md#c%C3%A1ch-t%C3%ADnh).
- **Hạn mức gói.** Tab Hạn mức cho thấy các cửa sổ giới hạn của Claude, Codex và agy: % đã dùng, giờ reset và độ mới của số liệu. Claude và Codex đọc file cục bộ; agy chỉ chạy `/usage` của chính nó khi bạn bấm Làm mới. `llmtop start` và `llmtop update` hỏi một lần, hiện đúng thay đổi, có trỏ `statusLine` của Claude Code vào llmtop không (có sao lưu, lệnh cũ vẫn chạy, câu trả lời "không" được nhớ, `llmtop uninstall` khôi phục). [Cài đặt](docs/quota-vi.md).
- **Tự động quét cục bộ (tùy chọn).** Mặc định tắt; có thể bật và chỉnh chu kỳ quét nền chỉ trên máy cục bộ khi chạy `llmtop start` lần đầu hoặc trong phần Cài đặt của Dashboard để bắt các worktree ngắn hạn mà không đồng bộ SSH tới máy khác.
- **Chi tiết phiên.** Xem tổng số liệu, effort và công việc giao cho subagent.
- **Phân tích context.** So sánh các lần dựng lại cache, xem thời gian chờ nén trung vị khi log có đủ mốc thời gian, và thử ngưỡng nén.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/context-dark.png">
  <img src="docs/assets/context-light.png" alt="Chi phí context ước tính ở các ngưỡng nén khác nhau" width="760">
</picture>

_Chi phí context theo ngưỡng nén._

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/models-dark.png">
  <img src="docs/assets/models-light.png" alt="Token đầu ra của luồng chính và subagent theo model" width="760">
</picture>

_Token đầu ra của luồng chính và subagent theo model._

<details>
<summary><strong>Xem tất cả ảnh giao diện sáng và tối</strong></summary>

| Sáng | Tối |
| --- | --- |
| [Tổng quan](docs/assets/overview-light.png) | [Tổng quan](docs/assets/overview-dark.png) |
| [Subagent](docs/assets/models-light.png) | [Subagent](docs/assets/models-dark.png) |
| [Tỷ trọng chi phí dự án](docs/assets/treemap-light.png) | [Tỷ trọng chi phí dự án](docs/assets/treemap-dark.png) |
| [Hoạt động](docs/assets/cache-light.png) | [Hoạt động](docs/assets/cache-dark.png) |
| [Context](docs/assets/context-light.png) | [Context](docs/assets/context-dark.png) |
| [Phiên](docs/assets/sessions-light.png) | [Phiên](docs/assets/sessions-dark.png) |

</details>

<details>
<summary><strong>Dự án hàng đầu trong Console và Donut</strong></summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/top-projects-console-dark.png">
    <img src="docs/assets/top-projects-console-light.png" alt="Dự án hàng đầu trong Console" width="455">
  </picture>
  <br><sub>Console</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/top-projects-donut-dark.png">
    <img src="docs/assets/top-projects-donut-light.png" alt="Dự án hàng đầu trong Donut" width="455">
  </picture>
  <br><sub>Donut</sub>
</p>

</details>

## CLI

Dùng `llmtop usage --by provider --json` để truy xuất số liệu theo nhà cung cấp. Mặc định lệnh lấy 14 ngày. Từ thư mục mã nguồn, dùng `node bin/llmtop.mjs` thay cho `llmtop`.

Xem [tham khảo lệnh](docs/command.md) để biết cách agent đọc JSON, đối chiếu tổng token, đồng bộ máy và quản lý bản cài đặt.

## Hạn chế đã biết

- [Quét đồng thời](docs/known-limitations-vi.md#concurrent-scans): Cần nâng cấp mọi tiến trình ghi để áp dụng khóa quét.
- [Tính nhất quán](docs/known-limitations-vi.md#consistency): Lượt tải không phải snapshot của máy nguồn.
- [Tệp nguồn lỗi](docs/known-limitations-vi.md#invalid-source-files): Tệp hỏng hoặc dòng quá 64 MiB chặn cập nhật bản sao.
- [Chi phí lưu trữ và đồng bộ](docs/known-limitations-vi.md#disk-and-transfer-cost): Kiểm tra nội dung và giữ bản sao tốn dung lượng, I/O.
- [Mã thoát](docs/known-limitations-vi.md#exit-code): Lỗi riêng máy từ xa không làm lệnh scan trả mã khác 0.
- [Giới hạn thời gian](docs/known-limitations-vi.md#time-limit): Mỗi lệnh SSH hoặc rsync giới hạn 30 phút.
- [Node trên server](docs/known-limitations-vi.md#node-on-the-server): Server phải có Node và tìm được đường dẫn chạy.
- [Cập nhật trên server](docs/known-limitations-vi.md#update-on-the-server): Lần quét không cập nhật llmtop trên server.
- [Nguồn hạn mức](docs/known-limitations-vi.md#quota-sources): Thanh tuần theo model của Claude và reset khả dụng của Codex không có nguồn cục bộ.
- [Windows](docs/known-limitations-vi.md#windows): Chưa hỗ trợ Windows.

## Cấu hình

Cấu hình tùy chọn nằm trong `~/.config/llmtop/config.json`. Bạn có thể đổi vị trí qua `XDG_CONFIG_HOME`, `LLMTOP_CONFIG` hoặc `LLMTOP_DATA`. Khi đổi `timeZone`, dữ liệu sử dụng đã lưu sẽ tự động phân nhóm lại ở lần quét kế tiếp mà không cần xóa cơ sở dữ liệu ([chi tiết](docs/command.md#query-usage-from-an-agent-or-script)).

| Tài liệu | Nội dung |
| --- | --- |
| [Cấu hình mẫu](llmtop.config.example.json) | Các tùy chọn đọc dữ liệu và chạy dashboard |
| [Reverse proxy](#reverse-proxy) | Khóa `allowedHosts` |
| [Nhiều server](docs/multiple-servers-vi.md) | Khóa `machines` |
| [Bảng giá](prices.md) | Giá token theo model và thời điểm |
| [Hướng dẫn đóng góp](CONTRIBUTING.md) | Quy trình phát triển và kiểm tra |
| [Bộ nhận diện](docs/brand/README.md) | Logo và tài nguyên thiết kế |

### Reverse proxy

Server lắng nghe ở `127.0.0.1` và từ chối request `/api/*` có `Host` không phải `localhost`, `127.0.0.1` hoặc `[::1]`, cũng như POST có `Origin` khác `Host`. Cơ chế này chống DNS rebinding và POST từ trang khác. Để mở dashboard qua reverse proxy hoặc tunnel, liệt kê các tên host mà proxy phục vụ trong `allowedHosts`:

```json
{ "allowedHosts": ["llmtop.example.com"] }
```

Mỗi mục là một tên host chính xác, không có scheme, cổng, đường dẫn hay ký tự đại diện; mặc định là rỗng. Host được liệt kê vượt qua kiểm tra `Host`, và POST có `Origin` là host được liệt kê vượt qua kiểm tra khi proxy ghi đè `Host`. Header `x-llmtop` và kiểm tra same-site vẫn áp dụng.

llmtop không có đăng nhập, nên proxy phải xác thực mọi request trước khi tới llmtop. Khởi động lại llmtop sau khi đổi cấu hình.

## Phát triển

```bash
git clone https://github.com/nguyencanhtrung/llmtop.git
cd llmtop
make demo         # Phục vụ dữ liệu minh họa ở http://localhost:4311
make test
make check
make build
make screenshots  # Chụp lại ảnh README bằng Chrome
```

## Lời cảm ơn

llmtop được phát triển từ [claudart-insights](https://github.com/vankhaivn/claudart-insights).
Cảm ơn [vankhaivn](https://github.com/vankhaivn) đã tạo dự án gốc.

## Giấy phép

llmtop dùng [giấy phép MIT](LICENSE).
