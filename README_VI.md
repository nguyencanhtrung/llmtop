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
  <img src="docs/assets/overview-light.png" alt="Tổng quan Console với tổng token và token đầu ra, chi phí, số phiên, cache tiết kiệm và hoạt động theo ngày" width="900">
</picture>

</div>

_Tổng quan Console với 30 ngày dữ liệu giả lập._

## Vì sao dùng llmtop?

- **Chạy ngay trên máy.** Đọc transcript có sẵn, không cần cấu hình, khóa API hay proxy. Không gửi telemetry. Máy khác chỉ được đọc khi bạn đăng ký.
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
- **Token.** Tổng quan hiển thị token đầu ra / tổng token. Mức thay đổi so với kỳ trước tính theo token đầu ra.
- **Bộ lọc.** Mặc định là 14 ngày. Lọc theo provider, dự án, model hoặc effort. Trên điện thoại, mở **Bộ lọc**. Đường dẫn giữ tab và bộ lọc hiện tại.
- **Phiên.** Mở các phiên liên quan từ biểu đồ, dòng dự án hoặc model. Chọn tiêu đề phiên để xem chi tiết.
- **Phím tắt.** **⌘K** hoặc **Ctrl+K** mở bảng lệnh, **1–7** đổi tab, **/** tìm kiếm, **?** hoặc **F1** mở trợ giúp.

## Tính năng

- **Mức sử dụng và chi phí.** Theo dõi token, chi phí, cache tiết kiệm và tốc độ theo provider.
- **Xu hướng dự án.** So sánh token đầu ra và chi phí theo ngày, dự án hoặc model.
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

## Nhiều máy

llmtop có thể tính chung mức sử dụng trên các máy khác của bạn, ví dụ một máy phát triển từ xa, với máy này. llmtop đọc các máy đó qua ssh và chỉ khi bạn yêu cầu quét.

Xem [các lệnh quản lý máy](docs/command.md#operations) để đăng ký, đồng bộ hoặc gỡ máy.

- **Thiết lập.** `machine add` ghi máy vào cấu hình rồi kiểm tra bằng `llmtop --version` qua ssh. Trong terminal, lệnh để ssh hỏi bạn chấp nhận host key mới; nếu chưa có khóa nào dùng được, lệnh chạy `ssh-copy-id`, hỏi mật khẩu một lần và cấp quyền cho khóa công khai của bạn ở đó. llmtop không bao giờ thấy mật khẩu. Dù có terminal hay không, lệnh tìm llmtop trong login shell và các thư mục nvm của máy kia; nếu chưa có thì cài `llmtop@latest` bằng npm của máy đó (vào `~/.local` khi không ghi được thư mục global; không bao giờ dùng sudo) và lưu đường dẫn đầy đủ vào `command`. Node.js phải có sẵn ở đó. llmtop cũ ở đó được chính lệnh `llmtop update` của nó đưa lên bản mới nhất (tra trên npmjs); nếu máy này cũ hơn, lệnh nhắc bạn chạy `llmtop update` tại đây. Với `--command`, không có gì được cài hay cập nhật ở đó. Nếu kiểm tra vẫn lỗi, lệnh in lý do kèm gợi ý, còn máy vẫn được đăng ký. Tên máy gồm chữ thường, chữ số, `.`, `_` và `-`; `local` dành riêng cho máy này.
- **Quét.** `llmtop scan` và nút **Làm mới** của dashboard làm ba việc với từng máy: chạy `llmtop scan` ở đó qua ssh, sao chép kho lưu trữ của nó về đây bằng `rsync`, rồi tính bản sao trong lần quét cục bộ. Sau lần đồng bộ đầu, `rsync` chỉ truyền phần thay đổi. Mỗi nguồn được đăng ký trực tiếp. Nếu A đọc B và B đọc C, A cần đăng ký C để tính dữ liệu của C. Mở dashboard chỉ quét máy này, và không có gì chạy theo lịch. `LLMTOP_NO_SYNC=1` giữ lần quét trong máy này.
- **Yêu cầu.** Một khóa ssh không có passphrase hoặc đã nạp vào `ssh-agent` (tạo bằng `ssh-keygen`). `rsync` trên cả hai máy. Node.js 22.18+ hoặc 24+ và npm trên máy kia. Host là bí danh ssh hoặc `user@host`; nếu cần cổng hay địa chỉ IPv6, khai báo bí danh trong `~/.ssh/config`.
- **Lưu trữ.** Bản sao mỗi máy nằm trong `remotes/<name>/` dưới thư mục dữ liệu (mặc định `~/.config/llmtop/data/`). llmtop tải vào vùng tạm, kiểm tra rồi mới đưa vào sử dụng. Tệp đã xóa ở nguồn vẫn còn trong bản sao. `status.json` ghi trạng thái đồng bộ. `machine remove` xóa bản sao, và lần quét kế tiếp dựng lại cơ sở dữ liệu không có máy đó.
- **Quyền riêng tư.** Bản sao chứa transcript gốc của máy kia: prompt, kết quả công cụ và đường dẫn tệp. Chỉ đăng ký máy của chính bạn.
- **Khi có lỗi.** Máy ngoại tuyến hoặc gặp lỗi được báo trên một dòng riêng, kèm thời điểm của dữ liệu đang hiển thị. Bản sao trước đó được giữ và vẫn được tính, các máy khác đồng bộ như thường. Nếu chỉ lần quét ở máy kia lỗi, llmtop vẫn thử lấy một bản sao hợp lệ của kho lưu trữ. Lượt truyền lỗi hoặc dữ liệu hỏng giữ lại bản sao trước. Các máy khác vẫn đồng bộ. Liên kết (symlink) trong kho lưu trữ của máy kia không được sao chép.
- **Cách tính.** Một request có trên hai máy chỉ được tính một lần. Các dự án trùng tên trên nhiều máy hiển thị thành một dự án; tên là tên được xác định trên máy đã chạy phiên.
- **Phiên bản.** Các máy có thể chạy phiên bản llmtop khác nhau; chỉ định dạng kho lưu trữ là quan trọng. Bản sao ghi bằng định dạng kho mới hơn mức llmtop này đọc được sẽ bị bỏ qua khi quét và được báo là lỗi của máy đó; phần còn lại vẫn được quét.
- **Dashboard.** Khi có máy đã đăng ký, dashboard lọc theo máy và hiển thị trạng thái đồng bộ cuối của từng máy.
### Hạn chế đã biết

- **Trùng tên dự án.** Các repository khác nhau có cùng tên hiển thị thành một dự án ([#45](https://github.com/nguyencanhtrung/llmtop/issues/45)).
- **Quét đồng thời.** Các tiến trình llmtop hiện tại dùng chung một khóa khi quét hoặc công bố bản sao trong cùng thư mục dữ liệu. Cập nhật mọi tiến trình ghi vào thư mục đó để áp dụng cơ chế khóa. Các dòng đã trùng trước đây vẫn nằm trong archive.
- **Tính nhất quán.** Client đưa toàn bộ lượt tải đã kiểm tra vào sử dụng cùng lúc. Nếu máy nguồn ghi trong lúc tải, các tệp có thể phản ánh các thời điểm khác nhau.
- **Tệp nguồn lỗi.** Tệp transcript nén bị hỏng hoặc có dòng dài hơn 64 MiB sau khi giải nén sẽ chặn cập nhật của máy đó. Dashboard tiếp tục dùng bản sao trước. Kiểm tra tệp được nêu trong lỗi đồng bộ, khôi phục bản hợp lệ ở nguồn rồi thử lại. Ở lượt đồng bộ đầu sau khi nâng cấp, tệp hỏng chỉ còn trong thư mục mirror cũ sẽ bị bỏ qua khi tạo bản sao mới.
- **Chi phí lưu trữ và đồng bộ.** Rsync đọc kho lưu trữ ở cả hai máy để so sánh nội dung. Máy nhận dùng chung tệp chưa đổi giữa các bản sao và giữ thư mục mirror cũ để hỗ trợ quay lại phiên bản trước. Những tệp đã đổi có thể chiếm thêm dung lượng trên máy nhận.
- **Mã thoát.** `llmtop scan` thoát với mã 0 khi chỉ có máy khác lỗi; xem dòng lỗi của máy hoặc `llmtop machine list`.
- **Giới hạn thời gian.** Mỗi lệnh ssh hoặc rsync dừng sau 30 phút. rsync bị dừng có thể để lại tiến trình ssh của nó, và tiến trình nền do login profile trên server khởi động có thể khiến `machine add` chờ lâu đến mức đó.
- **Node trên server.** Node.js không được cài giúp. Node chỉ được nạp bởi shell tương tác (fnm, asdf hoặc mise trong `.bashrc`) có thể không được tìm thấy; hãy dùng `--command`. Gỡ phiên bản Node có đường dẫn đã lưu làm đồng bộ lỗi cho đến khi thêm lại máy.
- **Cập nhật trên server.** Chỉ `machine add` cài hoặc cập nhật llmtop ở đó, lần quét thì không. Nếu npm ở đó dùng prefix khác với llmtop đã đăng ký, lệnh có thể cài thêm bản thứ hai; hãy tự chạy `llmtop update` ở đó hoặc dùng `--command`.
- **Windows.** Chưa hỗ trợ ([#42](https://github.com/nguyencanhtrung/llmtop/issues/42)).

`machine add` lưu máy dưới khóa `machines` trong cấu hình. `--command` và `--archive` đặt hai khóa tùy chọn:

```json
{
  "machines": {
    "devbox": { "host": "me@devbox.example", "command": "llmtop", "archive": ".config/llmtop/data/archive" }
  }
}
```

| Khóa | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `host` | bắt buộc | Bí danh ssh hoặc `user@host` |
| `command` | `llmtop` | Cách khởi chạy llmtop ở đó, ví dụ `/full/path/to/llmtop` hoặc `/full/path/to/node /full/path/to/llmtop` |
| `archive` | `.config/llmtop/data/archive` | Thư mục kho lưu trữ của máy đó, tính từ thư mục home từ xa nếu không phải đường dẫn tuyệt đối; không chứa khoảng trắng |

## Cấu hình

Cấu hình tùy chọn nằm trong `~/.config/llmtop/config.json`. Bạn có thể đổi vị trí qua `XDG_CONFIG_HOME`, `LLMTOP_CONFIG` hoặc `LLMTOP_DATA`.

| Tài liệu | Nội dung |
| --- | --- |
| [Cấu hình mẫu](llmtop.config.example.json) | Các tùy chọn đọc dữ liệu và chạy dashboard |
| [Reverse proxy](#reverse-proxy) | Khóa `allowedHosts` |
| [Nhiều máy](#nhiều-máy) | Khóa `machines` |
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
