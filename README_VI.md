<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/svg/llmtop-lockup-reversed.svg">
  <img alt="llmtop" src="docs/brand/svg/llmtop-lockup.svg" width="320">
</picture>

**Theo dõi mức sử dụng và chi phí Claude Code, Codex và Antigravity ngay trên máy**

[English](README.md) · [Bắt đầu](#bắt-đầu) · [Tính năng](#tính-năng) · [Dashboard](#dashboard) · [CLI](#cli)

[![npm](https://img.shields.io/npm/v/llmtop?color=blue)](https://www.npmjs.com/package/llmtop)
[![Node.js](https://img.shields.io/badge/node-22.18%2B%20%7C%2024%2B-blue)](package.json)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
  <img src="docs/assets/overview-light.png" alt="Tổng quan Console với token đầu ra, chi phí, số phiên, cache tiết kiệm và hoạt động theo ngày" width="900">
</picture>

</div>

_Tổng quan Console với 30 ngày dữ liệu giả lập._

## Vì sao dùng llmtop?

- **Chạy ngay trên máy.** Đọc transcript có sẵn, không cần cấu hình, khóa API hay proxy. Không gửi telemetry.
- **Hiệu quả của cache.** Ước tính chi phí tiết kiệm nhờ prompt caching và so sánh chi phí ở các ngưỡng nén context.
- **Web và CLI.** Xem biểu đồ trong trình duyệt hoặc xuất `--json` cho script và thanh trạng thái.

## Bắt đầu

Cần **Node.js 22.18+ hoặc 24+** (Node 23 thiếu module SQLite FTS5).

```bash
npm install -g llmtop
llmtop start
```

Mở <http://localhost:4310>. Dùng `llmtop stop` để dừng hoặc `npx llmtop serve` để dùng thử ngay.

## Cách hoạt động

Theo mặc định, llmtop quét `~/.claude/projects`, `~/.codex/sessions` và `~/.gemini/antigravity-cli`, trên Linux và macOS. Nếu đặt `CLAUDE_CONFIG_DIR` hoặc `CODEX_HOME`, llmtop dùng các thư mục đó. Bạn không cần đổi cấu hình Claude Code, Codex hay Antigravity.
llmtop sao chép bản ghi mới vào kho cục bộ chỉ ghi thêm và lập chỉ mục bằng SQLite. Dashboard và CLI dùng chung dữ liệu này. Để đọc thư mục khác, đặt `providers.<key>.transcripts` (`claude`, `codex`, `agy`) trong cấu hình; xem [cấu hình mẫu](llmtop.config.example.json).

## Dashboard

- **Khởi động.** Lần đầu dùng Console và tiếng Anh. Khi tải dữ liệu, Console hiển thị nhật ký quét, Donut hiển thị vòng tiến độ. Đổi kiểu trong **Cài đặt**. Trình duyệt lưu kiểu giao diện, chủ đề, ngôn ngữ và các provider đang hiển thị.
- **Bộ lọc.** Mặc định là 14 ngày. Lọc theo provider, dự án, model hoặc effort. Trên điện thoại, mở **Bộ lọc**. Đường dẫn giữ tab và bộ lọc hiện tại.
- **Phiên.** Mở các phiên liên quan từ biểu đồ, dòng dự án hoặc model. Chọn tiêu đề phiên để xem chi tiết.
- **Phím tắt.** **⌘K** hoặc **Ctrl+K** mở bảng lệnh, **1–7** đổi tab, **/** tìm kiếm, **?** hoặc **F1** mở trợ giúp.

## Tính năng

- **Mức sử dụng và chi phí.** Theo dõi token, chi phí, cache tiết kiệm và tốc độ theo provider.
- **Xu hướng dự án.** So sánh token đầu ra và chi phí theo ngày, dự án hoặc model.
- **Chi tiết phiên.** Xem tổng số liệu, effort và công việc giao cho subagent.
- **Phân tích context.** So sánh các lần dựng lại cache và thử ngưỡng nén.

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

Sau khi cài, chạy `llmtop` trong terminal. Nếu đang ở thư mục mã nguồn, dùng `node bin/llmtop.mjs`. Cả hai cách cần Node.js 22.18+ hoặc 24+.

```bash
llmtop serve                       # Chạy dashboard trong terminal
llmtop scan                        # Lưu và lập chỉ mục transcript mới
llmtop usage --days 14 --by model --json
llmtop prices                      # Kiểm tra giá theo model
llmtop show <session>:<line>        # In một bản ghi lưu trữ
llmtop --help
```

CLI và dashboard cho cùng tổng số khi dùng chung khoảng ngày và bộ lọc.

Khi phiên bản mới đổi schema cơ sở dữ liệu, `usage`, `prices` và `show` dựng lại cơ sở dữ liệu từ kho lưu trữ trước rồi báo trên stderr.

## Cập nhật và gỡ cài đặt

```bash
llmtop update --check
llmtop update
llmtop uninstall --dry-run
llmtop uninstall
```

Lệnh cập nhật chỉ liên hệ npm khi được gọi. Sau khi nâng cấp, phiên bản mới chạy `llmtop scan` để cơ sở dữ liệu khớp với nó. Khi gỡ cài đặt, dùng `--purge` nếu muốn xóa cả cấu hình, kho lưu trữ và cơ sở dữ liệu. Transcript gốc được giữ nguyên.

## Cấu hình

Cấu hình tùy chọn nằm trong `~/.config/llmtop/config.json`. Bạn có thể đổi vị trí qua `XDG_CONFIG_HOME`, `LLMTOP_CONFIG` hoặc `LLMTOP_DATA`.

| Tài liệu | Nội dung |
| --- | --- |
| [Cấu hình mẫu](llmtop.config.example.json) | Các tùy chọn đọc dữ liệu và chạy dashboard |
| [Bảng giá](prices.md) | Giá token theo model và thời điểm |
| [Hướng dẫn đóng góp](CONTRIBUTING.md) | Quy trình phát triển và kiểm tra |
| [Bộ nhận diện](docs/brand/README.md) | Logo và tài nguyên thiết kế |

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
