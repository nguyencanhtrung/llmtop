# Nhiều server

llmtop có thể tính chung mức sử dụng trên các máy khác của bạn, ví dụ một máy phát triển từ xa, với máy này. llmtop đọc các máy đó qua ssh và chỉ khi bạn yêu cầu quét.

Xem [các lệnh quản lý máy](command.md#operations) để đăng ký, đồng bộ hoặc gỡ máy.

## Ví dụ nhanh

```bash
llmtop machine add devbox me@devbox.example
llmtop scan
llmtop machine list
```

## Thiết lập

`machine add` ghi máy vào cấu hình rồi kiểm tra bằng `llmtop --version` qua ssh. Trong terminal, lệnh để ssh hỏi bạn chấp nhận host key mới; nếu chưa có khóa nào dùng được, lệnh chạy `ssh-copy-id`, hỏi mật khẩu một lần và cấp quyền cho khóa công khai của bạn ở đó. llmtop không bao giờ thấy mật khẩu. Dù có terminal hay không, lệnh tìm llmtop trong login shell và các thư mục nvm của máy kia; nếu chưa có thì cài `llmtop@latest` bằng npm của máy đó (vào `~/.local` khi không ghi được thư mục global; không bao giờ dùng sudo) và lưu đường dẫn đầy đủ vào `command`. Node.js phải có sẵn ở đó. llmtop cũ ở đó được chính lệnh `llmtop update` của nó đưa lên bản mới nhất (tra trên npmjs); nếu máy này cũ hơn, lệnh nhắc bạn chạy `llmtop update` tại đây. Với `--command`, không có gì được cài hay cập nhật ở đó. Nếu kiểm tra vẫn lỗi, lệnh in lý do kèm gợi ý, còn máy vẫn được đăng ký. Tên máy gồm chữ thường, chữ số, `.`, `_` và `-`; `local` dành riêng cho máy này.
## Quét

`llmtop scan` và nút **Làm mới** của dashboard làm ba việc với từng máy: chạy `llmtop scan` ở đó qua ssh, sao chép kho lưu trữ của nó về đây bằng `rsync`, rồi tính bản sao trong lần quét cục bộ. Khi bấm **Làm mới**, dashboard quét cục bộ và cập nhật trang trước, rồi mới đồng bộ các máy đã đăng ký và cập nhật lại. Sau lần đồng bộ đầu, `rsync` chỉ truyền phần thay đổi. Mỗi nguồn được đăng ký trực tiếp. Nếu A đọc B và B đọc C, A cần đăng ký C để tính dữ liệu của C. Mở dashboard chỉ quét máy này, và không có gì chạy theo lịch. `LLMTOP_NO_SYNC=1` giữ lần quét trong máy này.
## Yêu cầu

Một khóa ssh không có passphrase hoặc đã nạp vào `ssh-agent` (tạo bằng `ssh-keygen`). `rsync` trên cả hai máy. Node.js 22.18+ hoặc 24+ và npm trên máy kia. Host là bí danh ssh hoặc `user@host`; nếu cần cổng hay địa chỉ IPv6, khai báo bí danh trong `~/.ssh/config`.
## Lưu trữ

Bản sao mỗi máy nằm trong `remotes/<name>/` dưới thư mục dữ liệu (mặc định `~/.config/llmtop/data/`). llmtop tải vào vùng tạm, kiểm tra rồi mới đưa vào sử dụng. Tệp đã xóa ở nguồn vẫn còn trong bản sao. `status.json` ghi trạng thái đồng bộ, còn `scan-errors.json` trong thư mục dữ liệu ghi lỗi mà lần quét cuối tìm thấy trong bản sao (tự xóa khi không còn lỗi). `machine list` và dashboard hiển thị cả hai. `machine remove` xóa bản sao và bỏ lỗi quét đã lưu của máy đó, và lần quét kế tiếp dựng lại cơ sở dữ liệu không có máy đó.
## Quyền riêng tư

Bản sao chứa transcript gốc của máy kia: prompt, kết quả công cụ và đường dẫn tệp. Chỉ đăng ký máy của chính bạn.
## Khi có lỗi

Máy ngoại tuyến hoặc gặp lỗi được báo trên một dòng riêng, kèm thời điểm của dữ liệu đang hiển thị. Bản sao trước đó được giữ và vẫn được tính, các máy khác đồng bộ như thường. Nếu chỉ lần quét ở máy kia lỗi, llmtop vẫn thử lấy một bản sao hợp lệ của kho lưu trữ. Lượt truyền lỗi hoặc dữ liệu hỏng giữ lại bản sao trước. Các máy khác vẫn đồng bộ. Liên kết (symlink) trong kho lưu trữ của máy kia không được sao chép.
## Cách tính

Một request có trên hai máy chỉ được tính một lần. Các phiên có định danh Git remote đã xác thực (`git:<host>/<namespace>/<repo>`) được gộp chung qua các checkout và máy khác nhau, kể cả khi tên thư mục cục bộ khác nhau. Các phiên chưa có định danh xác thực giữ phạm vi theo máy nguồn và tên dự án (`unknown:<machine>:<name>`).

## Bí danh dự án

Dùng `projectAliases` trong `config.json` để ánh xạ chính xác các ID dự án gốc (`git:<host>/<path>` hoặc `unknown:<machine>:<name>`) về một ID chuẩn—ví dụ để gộp mirror GitHub/GitLab, đường dẫn repository đã đổi tên, hoặc thư mục chưa có remote:

```json
{
  "projectAliases": {
    "git:gitlab.example/team/app": "git:github.com/team/app",
    "unknown:devbox:app": "git:github.com/team/app"
  }
}
```

Ánh xạ chỉ cho phép một cấp: chuỗi nối tiếp, vòng lặp, tự ánh xạ, ký tự đại diện và ID chứa thông tin đăng nhập đều bị từ chối. Thay đổi có hiệu lực ngay ở thời điểm truy vấn mà không cần quét lại transcript; dashboard đang chạy nhận cấu hình mới khi tải lại hoặc làm mới trang mà không cần khởi động lại server, trong khi định danh gốc trong archive và mirror vẫn giữ nguyên. Nhóm đã gộp giữ tên hiển thị của chính ID chuẩn nếu có (ngược lại lấy tên đầu tiên theo thứ tự chữ cái trong các bí danh). Liên kết hoặc bộ lọc `--project` dùng ID gốc đã ánh xạ sẽ tự chuyển về ID chuẩn; nếu ID chuẩn đó chưa có dữ liệu, CLI báo lỗi và dashboard hiển thị thông báo không tìm thấy dự án.

## Phiên bản

Các máy có thể chạy phiên bản llmtop khác nhau; chỉ định dạng kho lưu trữ là quan trọng. Hãy nâng cấp máy nhận trước khi phiên bản định dạng kho lưu trữ tăng (định dạng 2 bổ sung `project-ids.json`). Bản sao ghi bằng định dạng kho mới hơn mức llmtop này đọc được sẽ bị bỏ qua khi quét và được báo là lỗi của máy đó; phần còn lại vẫn được quét.

Khi `SCHEMA_VERSION` tăng, lần quét hoặc truy vấn kế tiếp dựng lại `usage.db` một lần từ kho lưu trữ cục bộ và các bản sao. Sau khi nâng cấp máy nguồn, một lượt đồng bộ chỉ mang theo `project-ids.json` sẽ làm mới định danh dự án trên máy nhận mà không cần bản ghi transcript mới.
## Dashboard

Khi có máy đã đăng ký, dashboard lọc theo máy và hiển thị trạng thái đồng bộ cuối và lỗi của lần quét cuối (nếu có) của từng máy.
## Cấu hình máy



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

Xem [hạn chế đã biết](known-limitations-vi.md) trước khi đồng bộ kho lớn hoặc xử lý lỗi.
