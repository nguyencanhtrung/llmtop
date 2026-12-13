# Hạn mức (Quota)

[README](../README_VI.md) · [Giới hạn đã biết](known-limitations-vi.md)

Tab **Hạn mức** cho thấy hạn mức của từng gói đã dùng bao nhiêu: phần trăm, giờ reset, đếm ngược và vị trí hiện tại trong cửa sổ. Các cửa sổ lấy từ nhà cung cấp, nên gói có cửa sổ khác (hoặc chỉ một cửa sổ) sẽ hiện đúng như vậy.

| Nhà cung cấp | Nguồn | Cập nhật |
| --- | --- | --- |
| Claude | JSON statusline mà Claude Code gửi cho `llmtop statusline` (`rate_limits.five_hour`, `rate_limits.seven_day`) | Khi có phiên Claude đang chạy |
| Codex | Sự kiện `rate_limits` mới nhất (theo timestamp của chính nó) trong 20 rollout gần nhất, kèm plan và credits | Khi có phiên Codex đang chạy |
| agy | `agy --print "/usage" --output-format json`, chạy khi bạn bấm **Làm mới** | Chỉ khi bấm |

Không có gì liên lạc với nhà cung cấp ở chế độ nền; khi tab đang mở, trang đọc lại các file cục bộ mỗi 10 giây. Số liệu là những gì nhà cung cấp gửi kèm phản hồi của chính họ, nên đứng yên khi không có phiên nào chạy; trang hiện thời điểm cập nhật và đánh dấu "cũ" khi quá 10 phút.

## Cài cho Claude

Claude Code chỉ cho một lệnh `statusLine`. Trong `~/.claude/settings.json`:

```json
{ "statusLine": { "type": "command", "command": "llmtop statusline" } }
```

Muốn giữ statusline đang dùng, thêm `--then`: llmtop lưu hạn mức, rồi chạy lệnh đó với cùng đầu vào và in nguyên kết quả, kể cả khi việc lưu thất bại.

```json
{ "statusLine": { "type": "command", "command": "llmtop statusline --then 'bash /path/to/your-statusline.sh'" } }
```

Script của plugin thường nằm trong thư mục có số phiên bản (`…/plugins/cache/<tên>/<tên>/4.7.0/…`), đổi khi plugin cập nhật. Muốn luôn dùng bản mới nhất, để shell chọn:

```json
{ "statusLine": { "type": "command", "command": "llmtop statusline --then 'bash \"$(ls -d /path/to/plugins/cache/<tên>/<tên>/*/hooks/<script>.sh | sort -V | tail -1)\"'" } }
```

llmtop không bao giờ tự sửa `settings.json`.

`llmtop statusline` lưu bản mới nhất ở `<data>/quota/claude.json`. Nhiều phiên dùng chung file này: với mỗi cửa sổ, số có giờ reset muộn hơn thắng, và trong cùng một cửa sổ số % đã dùng cao hơn thắng, nên phiên chậm không ghi đè số mới hơn. Cái giá: sau khi đổi tài khoản, hoặc khi nhà cung cấp hạ hạn mức, số cũ vẫn giữ đến khi cửa sổ reset, vì không phân biệt được lần đọc cũ với mức giảm thật; xóa `<data>/quota/claude.json` để xóa ngay. Không có `--then` thì in một dòng ngắn như `5h 31% · 7d 13%`. Hạn mức chỉ có với gói Claude.ai Pro, Max, Ultra, sau phản hồi đầu tiên của phiên.

## agy

**Làm mới** chạy CLI `agy` chính thức một lần. Đây là chỗ duy nhất trang khởi chạy một lệnh chạm tới nhà cung cấp, và chỉ khi bạn bấm. Khi chạy thử, nó báo không dùng token. Chạy lỗi thì hiện lỗi và giữ số liệu cũ. Hãy xem điều khoản Antigravity hiện hành của Google trước khi dùng: điều khoản hạn chế dùng lại credential Antigravity trong phần mềm bên thứ ba, và llmtop không bao giờ đọc credential của agy.

## Giới hạn

- Codex: sự kiện mới nhất được tìm trong 20 rollout gần nhất, đọc lùi từ cuối mỗi file cho đến khi gặp các cửa sổ giới hạn, tối đa 16 MiB. Dữ liệu cũ hơn trong file lớn hơn sẽ không thấy.
- Claude: cửa sổ mà một lần đọc không mang theo giữ giá trị cuối cho đến khi reset; cửa sổ đã qua giờ reset hiện là đã reset.

## Không có

- Thanh tuần theo model của Claude (ví dụ Fable): statusline không mang.
- Danh sách reset hạn mức khả dụng của Codex: không có trong rollout.
- Số lần reset đã xảy ra.
