<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/svg/llmtop-lockup-reversed.svg">
  <img alt="llmtop" src="docs/brand/svg/llmtop-lockup.svg" width="320">
</picture>

**Theo dõi mức sử dụng và chi phí Claude Code, Codex và Antigravity ngay trên máy**

[English](README.md) · [Bắt đầu](#bắt-đầu) · [Dashboard](#dashboard) · [CLI](#cli)

[![npm](https://img.shields.io/npm/v/llmtop?color=blue)](https://www.npmjs.com/package/llmtop)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.15-blue)](package.json)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
  <img src="docs/assets/overview-light.png" alt="Tổng quan Console với token đầu ra, chi phí, số phiên, cache tiết kiệm và hoạt động theo ngày" width="900">
</picture>

<sub>Giao diện Console mặc định với 14 ngày dữ liệu giả lập của Claude Code, Codex và Antigravity.</sub>

</div>

## Bắt đầu

Cần **Node.js 22.15 trở lên**.

```bash
npm install -g llmtop
llmtop start        # Chạy nền. Dùng llmtop stop để dừng.
```

Mở <http://localhost:4310>. Để chạy trong terminal, dùng `llmtop serve` hoặc `npx llmtop serve` nếu chưa cài đặt.

- **Chạy trên máy.** Dashboard chỉ lắng nghe trên `127.0.0.1`. llmtop không thu thập telemetry hay gửi yêu cầu mạng trong nền. Lệnh `llmtop update` chỉ liên hệ npmjs khi bạn chạy lệnh.
- **Tự phát hiện công cụ.** llmtop đọc transcript của Claude Code, Codex và Antigravity trên máy, bỏ qua những công cụ chưa có dữ liệu.
- **Lưu trữ cục bộ.** llmtop lưu transcript theo dạng `.jsonl.zst` chỉ ghi thêm và lập chỉ mục SQLite bằng `node:sqlite` trong `~/.config/llmtop/data/`.

## Dashboard

Khi truy cập lần đầu, dashboard mở ở kiểu **Console** và dùng tiếng Anh. Trong lúc tải dữ liệu, Console hiển thị nhật ký khởi động, còn Donut hiển thị vòng tiến độ. Màn hình khởi động dùng kiểu, chủ đề và ngôn ngữ đã lưu. Bạn có thể chuyển sang **Donut** hoặc **Cổ điển** trong **Cài đặt**. Cùng khoảng ngày và bộ lọc sẽ cho cùng số liệu ở cả ba kiểu. Console dùng thanh sọc, Donut dùng biểu đồ vòng và thanh đặc, còn Cổ điển giữ bố cục thanh bên. Đổi ngôn ngữ (VI/EN) và chủ đề ngay trên thanh tiêu đề. Trình duyệt lưu các lựa chọn này và danh sách provider bạn muốn hiển thị.

Khoảng mặc định là **14 ngày**. Bạn có thể chọn hôm nay, 7, 14, 30 ngày, toàn bộ hoặc một khoảng tùy chỉnh. Lọc theo provider, dự án, model và effort. Trên điện thoại, mở **Bộ lọc**, chỉnh các lựa chọn rồi áp dụng. Đường dẫn lưu tab và bộ lọc đang dùng.

Để thử dashboard bằng dữ liệu giả lập từ mã nguồn, chạy `make demo` rồi mở <http://localhost:4311>.

Nhấn **⌘K** hoặc **Ctrl+K** để tìm phiên, áp dụng bộ lọc như `model:opus` hoặc chạy lệnh. Trên máy tính, nhấn **1–7** để chuyển tab, **/** để tìm và **?** hoặc **F1** để xem phím tắt.

Từ Tổng quan, mở các phiên của một ngày hoặc xem danh sách phiên theo chỉ số đang chọn. Dự án và Model có liên kết đến các phiên tương ứng. Hoạt động, Context và Subagent dẫn đến các phiên có hoạt động liên quan khi có dữ liệu. Chọn tiêu đề phiên hoặc kết quả trong bảng lệnh để mở chi tiết. Dùng Quay lại để trở về danh sách hoặc biểu đồ đang xem.

## Các tab

- **Tổng quan và Dự án.** Xem chi phí, token đầu ra, cache tiết kiệm, tốc độ và biểu đồ theo ngày. Dự án có sơ đồ tỷ trọng theo kho mã. Console và Donut có thêm xu hướng token đầu ra theo ngày của từng dự án.
- **Model và Subagent.** So sánh cách các model xử lý request, mức effort và phần công việc được giao cho subagent.
- **Hoạt động.** Xem khung giờ làm việc, lượt gọi công cụ, nguồn skill và số lần dựng lại cache theo nguyên nhân.
- **Context và Phiên.** So sánh chi phí context trước và sau khi nén, thử các ngưỡng nén, tìm kiếm và sắp xếp phiên.

<details>
<summary><strong>Ảnh giao diện Console sáng và tối</strong></summary>

| Tab | Sáng | Tối |
| --- | --- | --- |
| Tổng quan | [Ảnh](docs/assets/overview-light.png) | [Ảnh](docs/assets/overview-dark.png) |
| Subagent | [Ảnh](docs/assets/models-light.png) | [Ảnh](docs/assets/models-dark.png) |
| Dự án theo tỷ trọng chi phí | [Ảnh](docs/assets/treemap-light.png) | [Ảnh](docs/assets/treemap-dark.png) |
| Hoạt động | [Ảnh](docs/assets/cache-light.png) | [Ảnh](docs/assets/cache-dark.png) |
| Context | [Ảnh](docs/assets/context-light.png) | [Ảnh](docs/assets/context-dark.png) |
| Phiên | [Ảnh](docs/assets/sessions-light.png) | [Ảnh](docs/assets/sessions-dark.png) |

</details>

## CLI

CLI và dashboard cho cùng tổng số khi dùng chung khoảng ngày và bộ lọc. Các lệnh liệt kê hỗ trợ `--json`.

```bash
llmtop start                        # Khởi động dashboard ở chế độ chạy nền
llmtop serve                        # Chạy dashboard trong terminal
llmtop stop                         # Dừng dashboard
llmtop scan                         # Quét và lập chỉ mục transcript mới
llmtop usage --days 14 --by model   # Xem mức sử dụng theo model trong 14 ngày
llmtop prices                       # Đối chiếu bảng giá với dữ liệu chi phí
llmtop show <session>:<line>        # In một bản ghi lưu trữ
llmtop --help
```

## Cập nhật và gỡ cài đặt

```bash
llmtop update --check
llmtop update
llmtop uninstall --dry-run
llmtop uninstall
llmtop uninstall --purge
```

Gỡ cài đặt thông thường giữ cấu hình, kho lưu trữ và cơ sở dữ liệu. Chỉ dùng `--purge` khi muốn xóa các dữ liệu llmtop đó. Các transcript gốc của provider được giữ nguyên.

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
git clone https://github.com/nguyencanhtrung/llmtop.git && cd llmtop
make demo         # Phục vụ dữ liệu minh họa ở http://localhost:4311
make test
make check
make build
make screenshots  # Chụp lại ảnh README bằng Google Chrome
```

## Giấy phép

llmtop dùng [giấy phép MIT](LICENSE).
