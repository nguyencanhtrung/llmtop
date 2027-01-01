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

Claude Code chỉ cho một lệnh `statusLine`, và llmtop đề nghị cài giúp bạn.

### Cài tự động

Lần `llmtop start` đầu tiên trong terminal, và cuối `llmtop update`, hỏi một lần có trỏ `statusLine` của Claude Code vào `llmtop statusline` không. Câu hỏi hiện đúng thay đổi, ví dụ `(none) -> llmtop statusline` hoặc `<lệnh của bạn> -> llmtop statusline`, và file sẽ sửa (`settings.json` trong `CLAUDE_CONFIG_DIR`, mặc định `~/.claude`). Không có thư mục cấu hình Claude thì llmtop không đọc, không hỏi, không ghi gì.

- **Lệnh của bạn vẫn chạy.** llmtop lưu nguyên đối tượng `statusLine` gốc trong config của chính nó (`claudeStatusLine`), và `llmtop statusline` tự chạy nó với cùng đầu vào, in đầu ra đúng từng byte. `settings.json` chỉ còn `llmtop statusline`; không sửa gì trong lệnh của bạn, kể cả thư mục phiên bản plugin.
- **Từ chối.** Trả lời `n` thì llmtop nhớ và không hỏi lại; trả lời trống thì lần sau hỏi tiếp. `statusLine` không phải kiểu `command` được để nguyên kèm thông báo, và chạy lần hai không đổi gì.
- **Không có terminal.** Không đổi gì nếu không có cờ riêng của bước này: `llmtop update --statusline yes` hoặc `llmtop start --statusline yes` (`no` là từ chối hẳn); cả hai chạy bước này kể cả khi llmtop đã mới nhất hoặc server đang chạy. `--yes` của các lệnh đó không bao giờ áp dụng bước này, và gợi ý in ra khi không có terminal không chứa nội dung lệnh.
- **Ghi an toàn.** llmtop tạo trước một bản sao lưu riêng (`settings.json.llmtop-backup-<giờ>`, quyền 0600, tạo độc quyền cạnh file), dùng một khóa để các lần chạy đồng thời không giẫm lên nhau, dừng nếu file hoặc bất kỳ symlink nào trên đường dẫn đổi trong lúc đang hỏi, phân giải symlink về file thật (và lưu lại, để uninstall từ chối khi link bị trỏ sang chỗ khác), từ chối link treo, giữ nguyên quyền file và thay thế nguyên tử.
- **Gỡ.** `llmtop uninstall` trả đúng đối tượng gốc, nhưng chỉ khi `settings.json` còn đúng thứ llmtop đã ghi; nếu không thì để nguyên file và nói lý do (kèm vị trí bản sao lưu). `settings.json` do llmtop tạo ra thì được xóa lại. Nếu khôi phục lỗi, `--purge` giữ lại config chứa bản gốc và lệnh thoát với mã 1. Việc khôi phục chạy trước khi `--purge` xóa config chứa bản gốc.

### Làm tay

Không dùng đề nghị trên thì sửa `~/.claude/settings.json`:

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


`llmtop statusline` lưu bản mới nhất ở `<data>/quota/claude.json`. Nhiều phiên dùng chung file này: với mỗi cửa sổ, số có giờ reset muộn hơn thắng, và trong cùng một cửa sổ số % đã dùng cao hơn thắng, nên phiên chậm không ghi đè số mới hơn. Nếu file vẫn bận sau 200 ms, lần đọc đó không được lưu; snapshot sẽ bắt kịp khi một phiên gửi lại số đó hoặc một số mới hơn. Cái giá: sau khi đổi tài khoản, hoặc khi nhà cung cấp hạ hạn mức, số cũ vẫn giữ đến khi cửa sổ reset, vì không phân biệt được lần đọc cũ với mức giảm thật; xóa `<data>/quota/claude.json` để xóa ngay. Không có `--then` và không có bản gốc đã lưu thì in một dòng ngắn như `5h 31% · 7d 13%`; có một trong hai thì in đầu ra của lệnh đó (`--then` thắng khi có cả hai). Lệnh nối chạy không giới hạn kích thước đầu ra, lỗi hoặc quá 5 giây được báo ở stderr, và lệnh nối mà lại gọi `llmtop statusline` thì không chạy lần hai. Hạn mức chỉ có với gói Claude.ai Pro, Max, Ultra, sau phản hồi đầu tiên của phiên.

## agy

**Làm mới** chạy CLI `agy` chính thức một lần. Đây là chỗ duy nhất trang khởi chạy một lệnh chạm tới nhà cung cấp, và chỉ khi bạn bấm. Khi chạy thử, nó báo không dùng token. Chạy lỗi thì hiện lỗi và giữ số liệu cũ. Hãy xem điều khoản Antigravity hiện hành của Google trước khi dùng: điều khoản hạn chế dùng lại credential Antigravity trong phần mềm bên thứ ba, và llmtop không bao giờ đọc credential của agy.

Để hiện hạn mức cho các thư mục agy thêm (`providers.agy.roots`), thêm `quotaCommand` vào từng mục có tài khoản riêng:

```json
{
  "path": "~/containers/agent-1/antigravity-cli",
  "label": "agent-1",
  "quotaCommand": ["docker", "exec", "agent-1", "agy", "--print", "/usage", "--output-format", "json"]
}
```

- Giá trị là danh sách chuỗi không rỗng (phần tử đầu không để trống), chạy trực tiếp không qua shell, với cùng giới hạn 30 giây, đầu ra 1 MiB và stdin đóng như lệnh trên máy chủ. Không mở rộng `~` hay biến môi trường.
- Chương trình được tìm trong `PATH` của server llmtop; đường dẫn tương đối được phân giải theo thư mục làm việc của server (thư mục dữ liệu khi `llmtop start` dùng systemd, nếu không thì thư mục nơi llmtop được khởi chạy), không phải thư mục chứa cấu hình như với `path`. Nên dùng đường dẫn tuyệt đối cho script.
- Lệnh phải in ra đúng định dạng JSON của `agy --print "/usage" --output-format json`.
- Lệnh chỉ chạy khi bạn bấm **Làm mới** (mở tab, tải lại mỗi 10 giây và quét nền đều không chạy lệnh nào).
- Bấm **Làm mới** trên bất kỳ thẻ agy nào sẽ làm mới máy chủ và mọi thư mục có `quotaCommand` song song; mỗi thẻ có trạng thái bận, lỗi và snapshot riêng (`<data>/quota/agy-<root key>.json`). Thẻ lỗi vẫn giữ số liệu cũ.
- Thư mục không có `quotaCommand` không hiện thẻ hạn mức.
- Nếu hai lệnh báo cùng một tài khoản, tab hiện hai thẻ giống nhau; hãy bỏ `quotaCommand` ở một trong hai mục.
- Khởi động lại llmtop sau khi sửa cấu hình.

## Giới hạn

- Codex: sự kiện mới nhất được tìm trong 20 rollout gần nhất, đọc lùi từ cuối mỗi file cho đến khi gặp các cửa sổ giới hạn, tối đa 16 MiB. Dữ liệu cũ hơn trong file lớn hơn sẽ không thấy.
- Claude: cửa sổ mà một lần đọc không mang theo giữ giá trị cuối cho đến khi reset; cửa sổ đã qua giờ reset hiện là đã reset.

## Không có

- Thanh tuần theo model của Claude (ví dụ Fable): statusline không mang.
- Danh sách reset hạn mức khả dụng của Codex: không có trong rollout.
- Số lần reset đã xảy ra.
