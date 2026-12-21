# Supply Demo

Bản chạy cục bộ để xem giao diện, đọc mã nguồn và thử quy trình quản lý cung ứng. Bộ mẫu có 6 sản phẩm, 6 lô hàng, 9 tài khoản và 8 vai trò. Tên người, đối tác, giá, số lượng và chứng từ đều được mô phỏng.

## Mở giao diện

1. Giải nén vào thư mục mới. Mở Terminal hoặc PowerShell tại thư mục `Supply-Demo` chứa `start.js`.
2. Dùng Node.js từ phiên bản 20 trở lên. Chạy lệnh sau, không cần cài thêm gói.

```sh
node start.js
```

3. Giữ cửa sổ lệnh mở. Truy cập [CDCC trên máy này](http://127.0.0.1:43170/admin/index.html). Bản mẫu tự mở bằng `demo.admin`. Nếu cổng đang bận, dùng `node start.js 43171` và mở địa chỉ mới in trong cửa sổ lệnh.
4. Để thử vai trò khác, bấm **Đăng xuất**. Nhập tên và mật khẩu mẫu do chương trình in ở lần chạy đầu. Để quay lại quyền quản trị, chọn **Đăng xuất → Mở CDCC bằng demo.admin**.

## Thử một quy trình

Tại **Tồn kho & Mua hàng**, tìm **MẪU ALPHA** rồi mở **Chi tiết** của lô **LO-A01**. Kho ban đầu có 2.000 viên. Ba lần xuất tổng cộng 600 viên nên còn 1.400 viên. Vào **Bán hàng → NPP** rồi mở chi tiết cùng sản phẩm trong **CDCC**. Hai nơi đều phải thể hiện tồn tại nhà phân phối là 120 viên.

Xem [8 kịch bản nghiệp vụ và điều kiện đạt](docs/NGHIEP-VU.md) để kiểm tra chi tiết. Có thể chạy các bài kiểm thử độc lập mà không cần bật máy chủ.

```sh
node --test test/demo.test.js
```

## Cấu trúc mã nguồn

| Thư mục hoặc tệp | Vai trò |
|---|---|
| [start.js](start.js) | Khởi tạo dữ liệu và tài khoản mẫu, sau đó chạy máy chủ |
| [frontend/](frontend/) | Màn hình trong [admin/](frontend/admin/), xử lý chung trong [script.js](frontend/script.js) và [style.css](frontend/style.css) |
| [backend/](backend/) | [API cục bộ](backend/server.js), quyền truy cập, kiểm tra dữ liệu và lưu JSON |
| [shared/](shared/) | Quy tắc tồn NPP và danh mục sản phẩm dùng chung cho giao diện và máy chủ |
| [sample/](sample/) | Dữ liệu ban đầu trong [state.json](sample/state.json), [accounts.json](sample/accounts.json) và [workflows.json](sample/workflows.json) |
| [test/](test/) | Kiểm thử nghiệp vụ bằng thư viện chuẩn của Node.js |
| [docs/](docs/) | Các bước thao tác, cách đọc dữ liệu và kết quả đối chiếu |

Để theo dõi một lượt NPP lấy hàng, xem [xử lý đợt lấy](backend/npp-pickups.js), [tính số dư](shared/npp-stock-balance.js) và [lịch sử theo lô](backend/inventory-stock-history.js). Quy tắc phân công công việc nằm ở [task-drafts.js](backend/task-drafts.js).

## Tài khoản mẫu

| Tài khoản | Phạm vi nên thử |
|---|---|
| `demo.admin` | Quản trị và kiểm soát tài khoản |
| `demo.ops` | Quản lý vận hành, Đại lý và Đánh giá triển khai |
| `demo.lead` | Quản lý XDDM, phân công QLĐB và NPP |
| `demo.area1`, `demo.area2` | Dòng được giao tại khu vực A và B |
| `demo.sales` | Xem QLĐB và NPP, sửa Đại lý được giao |
| `demo.supply` | Cân đối cung cầu |
| `demo.catalog` | Sản phẩm, kho và kế hoạch mua |
| `demo.read` | Xem dữ liệu và công việc được chia sẻ |

Dùng hai hồ sơ trình duyệt riêng để đối chiếu hai vai trò cùng lúc. Các tab trong cùng hồ sơ có thể dùng chung phiên.

## Phạm vi sử dụng

- Chỉ dùng dữ liệu mô phỏng trên máy cá nhân. Người mở bản mẫu trên máy này có thể vào quyền quản trị mẫu. Không đưa bản này lên mạng hoặc nhập thông tin thật.
- Ứng dụng chỉ lắng nghe trên `127.0.0.1`. Dữ liệu lưu ở `.demo-local/` trong thư mục đã giải nén. Chương trình điều chỉnh tháng của các ví dụ theo tháng chạy lần đầu.
- Bản này không kết nối dịch vụ AI, email hay cơ sở dữ liệu bên ngoài. Các thao tác đọc và ghi tệp Excel đã được lược bỏ. Lịch sử hoạt động chỉ phản ánh các nghiệp vụ có ghi nhật ký cục bộ.
- Dừng bằng **Ctrl+C**. Chạy lại trong cùng thư mục để tiếp tục. Để làm lại từ đầu, giải nén bản gốc vào thư mục mới.
- Khi chia sẻ, chỉ dùng tệp ZIP gốc. Thư mục đã chạy có thể chứa dữ liệu vừa nhập, thông tin phiên và mật khẩu đã băm. Nếu cần quản lý phiên bản, dùng kho Git riêng tư và giữ nguyên `.gitignore`.
