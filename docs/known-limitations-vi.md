# Hạn chế đã biết

[README](../README_VI.md) · [Nhiều server](multiple-servers-vi.md)

<a id="concurrent-scans"></a>

## Quét đồng thời

Các tiến trình llmtop hiện tại dùng chung một khóa khi quét hoặc công bố bản sao trong cùng thư mục dữ liệu. Cập nhật mọi tiến trình ghi vào thư mục đó để áp dụng cơ chế khóa. Các dòng đã trùng trước đây vẫn nằm trong archive.

<a id="consistency"></a>

## Tính nhất quán

Client đưa toàn bộ lượt tải đã kiểm tra vào sử dụng cùng lúc. Nếu máy nguồn ghi trong lúc tải, các tệp có thể phản ánh các thời điểm khác nhau.

<a id="invalid-source-files"></a>

## Tệp nguồn lỗi

Tệp transcript nén bị hỏng hoặc có dòng dài hơn 64 MiB sau khi giải nén sẽ chặn cập nhật của máy đó. Dashboard tiếp tục dùng bản sao trước. Kiểm tra tệp được nêu trong lỗi đồng bộ, khôi phục bản hợp lệ ở nguồn rồi thử lại. Ở lượt đồng bộ đầu sau khi nâng cấp, tệp hỏng chỉ còn trong thư mục mirror cũ sẽ bị bỏ qua khi tạo bản sao mới.

<a id="disk-and-transfer-cost"></a>

## Chi phí lưu trữ và đồng bộ

Rsync đọc kho lưu trữ ở cả hai máy để so sánh nội dung. Máy nhận dùng chung tệp chưa đổi giữa các bản sao và giữ thư mục mirror cũ để hỗ trợ quay lại phiên bản trước. Những tệp đã đổi có thể chiếm thêm dung lượng trên máy nhận.

<a id="exit-code"></a>

## Mã thoát

`llmtop scan` thoát với mã 0 khi chỉ có máy khác lỗi; xem dòng lỗi của máy hoặc `llmtop machine list`.

<a id="time-limit"></a>

## Giới hạn thời gian

Mỗi lệnh ssh hoặc rsync dừng sau 30 phút. rsync bị dừng có thể để lại tiến trình ssh của nó, và tiến trình nền do login profile trên server khởi động có thể khiến `machine add` chờ lâu đến mức đó.

<a id="node-on-the-server"></a>

## Node trên server

Node.js không được cài giúp. Node chỉ được nạp bởi shell tương tác (fnm, asdf hoặc mise trong `.bashrc`) có thể không được tìm thấy; hãy dùng `--command`. Gỡ phiên bản Node có đường dẫn đã lưu làm đồng bộ lỗi cho đến khi thêm lại máy.

<a id="update-on-the-server"></a>

## Cập nhật trên server

Chỉ `machine add` cài hoặc cập nhật llmtop ở đó, lần quét thì không. Nếu npm ở đó dùng prefix khác với llmtop đã đăng ký, lệnh có thể cài thêm bản thứ hai; hãy tự chạy `llmtop update` ở đó hoặc dùng `--command`.

<a id="quota-sources"></a>

## Nguồn hạn mức

Tab Hạn mức chỉ hiện những gì từng nhà cung cấp để lộ cục bộ ([hướng dẫn](quota-vi.md)). Thanh tuần theo model của Claude (ví dụ Fable) và reset hạn mức khả dụng của Codex không có nguồn cục bộ. Số của Claude và Codex đứng yên khi không có phiên nào chạy. agy chỉ cập nhật khi bấm Làm mới; các thư mục thêm trong `providers.agy.roots` không hiện hạn mức trừ khi khai báo `quotaCommand` và cũng chỉ chạy khi bấm Làm mới (khởi động lại llmtop sau khi sửa cấu hình). Hai lệnh cho cùng một tài khoản tạo hai thẻ giống nhau.

<a id="windows"></a>

## Windows

Chưa hỗ trợ ([#42](https://github.com/nguyencanhtrung/llmtop/issues/42)).
