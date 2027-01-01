# Nhiều thư mục cho một công cụ

[English](several-folders.md)

llmtop đọc một thư mục cho mỗi công cụ: `providers.<key>.transcripts`, hoặc thư mục mặc định. Nếu công cụ còn lưu dữ liệu ở thư mục khác trên cùng máy, ví dụ nhiều profile `CLAUDE_CONFIG_DIR` hoặc `CODEX_HOME`, hay agent trong container có thư mục trạng thái nằm trên máy chủ, hãy khai báo chúng trong `providers.<key>.roots` của `~/.config/llmtop/config.json`:

```json
{
  "providers": {
    "claude": { "roots": [{ "path": "~/.claude-work/projects", "label": "work" }] },
    "codex": {},
    "agy": { "roots": [{ "path": "~/containers/agent-1/antigravity-cli", "label": "agent-1" }] }
  }
}
```

Khi có khóa `providers`, llmtop chỉ đọc các công cụ có trong đó. Giữ một mục cho mỗi công cụ bạn dùng, kể cả mục rỗng.

| Khóa | Thư mục mặc định | `path` trỏ tới |
| --- | --- | --- |
| `claude` | `~/.claude/projects` | thư mục `projects` |
| `codex` | `~/.codex/sessions` | thư mục `sessions` |
| `agy` | `~/.gemini/antigravity-cli` | thư mục `antigravity-cli` |

- **Chỉ đọc.** llmtop đọc cả tiêu đề, thư mục dự án và liên kết subagent trong từng thư mục, và không ghi gì vào đó.
- **Nhãn.** `label` không bắt buộc, dùng làm giá trị cho bộ lọc máy: `llmtop usage --machine work`, `--by machine` và bộ lọc Máy trên dashboard. Không có nhãn thì phiên tính cho máy này (`local`). Chỉ dùng chữ thường, số, `.`, `_`, `-` và không trùng tên máy đã đăng ký.
- **Không đếm trùng.** Phiên có ở nhiều thư mục chỉ tính một lần. Phiên lấy nhãn của thư mục có bản dài nhất. Nếu các bản dài bằng nhau, phiên lấy nhãn của thư mục thêm; nếu nhiều thư mục có nhãn cùng chứa phiên, phiên lấy một trong các nhãn đó.
- **Thiếu thư mục.** Khi quét, llmtop báo thư mục bị thiếu hoặc không đọc được và vẫn quét phần còn lại. Nếu một thư mục con bên trong không đọc được, dữ liệu mới của cả thư mục thêm đó phải chờ tới khi đọc được.
- **Bỏ thư mục.** Dữ liệu đã lưu từ thư mục bạn bỏ khỏi danh sách vẫn còn và tính là `local`.
- **Thay đổi.** Khởi động lại dashboard đang chạy sau khi sửa danh sách.
- **Hạn mức.** Hạn mức gói của Claude và Codex chỉ đọc từ thư mục đầu tiên. Với agy, thư mục thêm chỉ hiện thẻ hạn mức khi khai báo `quotaCommand` — danh sách chuỗi in ra JSON của `agy --print "/usage" --output-format json` (ví dụ `["docker", "exec", "agent-1", "agy", "--print", "/usage", "--output-format", "json"]`); thư mục không có thì không hiện hạn mức. Lệnh chỉ chạy khi bấm **Làm mới**. Hai lệnh cho cùng một tài khoản sẽ hiện hai thẻ giống nhau. Khởi động lại llmtop sau khi sửa cấu hình; xem [Hạn mức](quota-vi.md#agy).

Mỗi thư mục thêm có kho riêng trong `archive/roots/`. Đây là định dạng kho 3. llmtop bản trước tính năng này sẽ từ chối đọc, nên hãy cập nhật llmtop trên mọi máy [đọc dữ liệu từ máy này](multiple-servers-vi.md).
