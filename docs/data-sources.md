# Data sources

llmtop reads the local transcripts that supported tools already write. It skips tools with no local data. You can keep using the tools with their existing configuration.

## Default transcript directories

| Tool | Config key | Path |
| --- | --- | --- |
| Claude Code | `claude` | `~/.claude/projects` |
| Codex | `codex` | `~/.codex/sessions` |
| Antigravity CLI | `agy` | `~/.gemini/antigravity-cli` |

## Local storage and overrides

A scan copies new transcript records into the append-only `archive/` directory and indexes usage in SQLite (`usage.db`). Both live in `~/.config/llmtop/data/` by default. The dashboard binds to loopback, and scanning reads local files without sending them over the network.

For a custom transcript folder, set `providers.<key>.transcripts` in `~/.config/llmtop/config.json`. Set `LLMTOP_CONFIG` to use a different config file. [Example config](../llmtop.config.example.json)

## Tiếng Việt

llmtop đọc transcript mà các công cụ đã ghi trên máy và bỏ qua công cụ chưa có dữ liệu. Xem đường dẫn và khóa cấu hình mặc định trong [bảng trên](#default-transcript-directories).

Mỗi lần quét, llmtop sao chép bản ghi mới vào kho `archive/` chỉ ghi thêm và lập chỉ mục bằng SQLite (`usage.db`). Cả hai mặc định nằm trong `~/.config/llmtop/data/`. Dashboard chỉ lắng nghe trên loopback. Dữ liệu quét không rời khỏi máy.

Nếu transcript nằm ở thư mục khác, đặt `providers.<key>.transcripts` trong `~/.config/llmtop/config.json`. Dùng `LLMTOP_CONFIG` để chọn file cấu hình khác. [Cấu hình mẫu](../llmtop.config.example.json)
