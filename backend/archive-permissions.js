"use strict";
const canPermanentlyDeleteArchive = user => user?.role === "admin";
function assertArchivePermanentDeleter(user) {
  if (!canPermanentlyDeleteArchive(user)) {
    throw Object.assign(new Error("Chỉ Admin được xóa vĩnh viễn dữ liệu trong Lưu trữ."), { statusCode: 403 });
  }
}
module.exports = { canPermanentlyDeleteArchive, assertArchivePermanentDeleter };
