# Kịch bản kiểm tra nghiệp vụ

Dùng dữ liệu ngay sau khi khởi tạo theo [hướng dẫn chạy](../README.md). Các bài thay đổi dữ liệu nên làm sau phần đối chiếu ban đầu. Để chạy tự động, dùng `node --test test/demo.test.js` từ thư mục gốc.

## Theo dõi một sản phẩm từ kho đến bệnh viện

Tìm **MẪU ALPHA**. Hàng công ty xuất đi được theo dõi theo lô. Phần hàng NPP đã giao bệnh viện được theo dõi theo từng dòng hợp đồng.

| Nghiệp vụ mẫu | Xuất kho công ty | Thay đổi tồn NPP |
|---|---:|---:|
| Ghi bán trực tiếp cho bệnh viện qua QLĐB | 100 | 0 |
| NPP mô phỏng 01 lấy hàng | 300 | +300 |
| Đại lý mô phỏng 01 nhận hàng | 200 | 0 |
| NPP giao Bệnh viện mô phỏng 01 | 0 | −120 |
| NPP giao Bệnh viện mô phỏng 02 | 0 | −60 |
| NPP dự kiến lấy thêm 200 | 0 | 0 |
| **Tổng** | **600** | **+120** |

Lô LO-A01 được mô phỏng với 2.000 viên trước các lượt xuất. Tồn hiện tại là **1.400 viên**. Tồn tại NPP là **120 viên**. Hai chỉ số thuộc hai nơi giữ hàng khác nhau. Hệ thống chỉ trừ kho công ty lúc NPP thực lấy.

## Thao tác và điều kiện đạt

| Mã | Các bước trên bản mẫu | Kết quả cần đạt |
|---|---|---|
| T01 | Mở Sản phẩm, Tồn kho, Bán hàng và Thầu. So sánh tên sản phẩm. | 6 sản phẩm, 6 lô, 6 dòng mua. Có 4 dòng QLĐB, 6 dòng NPP, 3 dòng Đại lý và 6 dòng ở ba giai đoạn thầu. |
| T02 | Tại Tồn kho, mở Chi tiết của LO-A01. | Đúng 3 lượt trừ tương ứng 100, 300, 200. Tổng 600 và còn 1.400. |
| T03 | Mở Bán hàng → NPP → NPP – Sản phẩm rồi xem MẪU ALPHA trong CDCC → Chi tiết → NPP. | Hai nơi đều thể hiện tồn NPP 120. Đợt dự kiến 200 chưa làm thay đổi số thực lấy. |
| T04 | Thêm một đợt NPP thực lấy 50 viên từ LO-A01, lưu và tải lại. Kiểm thử tự động gửi lại cùng mã giao dịch. | Kho còn 1.350 và NPP còn 170. Gửi lại cùng mã chỉ trừ một lần. Hai lần tạo mới khác mã là hai giao dịch riêng. |
| T05 | Trên bản mẫu mới, dùng quản trị đổi tên toàn nhóm NPP của MẪU ALPHA, giữ nguyên sản phẩm. | Cả hai dòng theo tên mới. Vẫn có một đợt lấy thực tế 300 viên, kho còn 1.400. |
| T06 | Trên bản mẫu mới, thử lấy 1.401 viên từ LO-A01. | Từ chối do vượt tồn. Không sinh thêm lượt xuất. |
| T07 | So sánh tài khoản khu A, khu B, kinh doanh và quản trị. Mở QLĐB, NPP, Đại lý, Lưu trữ. | Khu A và B thấy dòng tương ứng. Kinh doanh chỉ xem QLĐB/NPP và sửa Đại lý được giao. Chỉ quản trị có quyền xóa vĩnh viễn. |
| T08 | So sánh Giao việc KD bằng ba tài khoản nêu dưới đây. Dùng quản trị mở Công nợ và Đánh giá triển khai. | Đúng người thực hiện và người xem. Hóa đơn 200.000 đã thu 50.000, còn 150.000. Có 2 địa bàn, 2 NPP mô phỏng. |

### Chi tiết bài T08

| Tài khoản | Việc chung kiểm tra kho | Việc từ dòng QLĐB |
|---|---|---|
| `demo.area1` | Thực hiện | Chỉ xem dù được phân công dòng nguồn |
| `demo.area2` | Không được giao | Thực hiện |
| `demo.read` | Chỉ xem | Chỉ xem |

Người thực hiện được cập nhật kết quả. Quyền xem công việc riêng không mở rộng quyền xem hoặc sửa dữ liệu gốc.

## Cách đọc tệp mẫu

- `products` chứa danh mục. Mã `id` của sản phẩm liên kết với CDCC qua khóa dạng `master-<id>`.
- `businessPlan.executing`, `npp`, `dealers` chứa dòng kinh doanh. `sales_records` lưu các lượt theo dòng.
- `businessNppGroupQuantities` gom theo cặp tên sản phẩm và NPP. `pickups` là đợt thực lấy, `planned_pickups` là kế hoạch. Tránh cộng lặp một đợt lấy cho từng bệnh viện.
- `inventoryPurchase.stock` là số dư hiện tại. `stock_row_id` trong lượt xuất trỏ đến `id` của lô. Lịch sử trừ kho là phần diễn giải số dư đã có.
- `tenders`, `upcoming`, `planned` nằm trong `businessPlan` và mô tả các giai đoạn thầu. Số dự thầu còn chờ kết quả nên cần theo dõi riêng với số bán thực tế.
- `sample/workflows.json` chứa đầu vào ví dụ cho giao việc, công nợ và địa bàn. `start.js` dùng các hàm nghiệp vụ để tạo bản ghi, mã liên kết và nhật ký cục bộ.
