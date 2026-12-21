"use strict";
const crypto = require("node:crypto");
const { publicUser, parseHash } = require("./password-auth");
const ROLES = {
  admin: "Admin", manager: "Manager", viewer: "Viewer (chỉ xem)",
  admin_xddm: "XDDM", manager_xddm: "Manager XDDM", admin_bhcdcc: "BHCDCC",
  admin_cdcc: "CDCC", admin_ptsp: "Phát triển sản phẩm"
};
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const name = value => String(value || "").trim().toLowerCase();
function assertNewPassword(value) {
  if (typeof value !== "string" || value.length < 8) fail("Mật khẩu mới cần ít nhất 8 ký tự.");
  if (Buffer.byteLength(value, "utf8") > 1024) fail("Mật khẩu không được vượt quá 1024 byte.");
}
function assertAdmin(user) {
  if (user?.role !== "admin" || user.active === false) fail("Chỉ Admin được quản lý tài khoản.", 403);
  return user;
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
function revision(state, secret) {
  return crypto.createHmac("sha256", secret).update(JSON.stringify(canonical([
    "account-directory-v1", [...(state.authUsers || [])].sort((a,b) => a.username.localeCompare(b.username)), [...(state.authDeletedUsernames || [])].sort()
  ]))).digest("base64url");
}
function snapshot(state, user, secret) {
  assertAdmin(user);
  return { accounts: (state.authUsers || []).map(u => ({ username: u.username,
    displayName: u.displayName || u.display || u.username, role: u.role, active: u.active !== false })),
    roles: ROLES, currentUsername: user.username, revision: revision(state, secret) };
}
function command(payload, state, secret) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) fail("Yêu cầu tài khoản không hợp lệ.");
  if (typeof payload.expectedRevision !== "string" || payload.expectedRevision !== revision(state, secret)) {
    fail("Danh sách tài khoản đã thay đổi. Vui lòng tải lại trước khi thao tác.", 409);
  }
  const users = state.authUsers || [], username = name(payload.username), old = users.find(u => u.username === username);
  const next = users.map(publicUser);
  if (payload.action === "create") {
    if (old) fail("Tên tài khoản đã tồn tại.", 409);
    if ((state.authDeletedUsernames || []).includes(username)) fail("Tên tài khoản đã bị xóa và không thể dùng lại. Hãy chọn tên mới.", 409);
    if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username)) fail("Tên đăng nhập gồm 3–64 ký tự: chữ không dấu, số, dấu chấm, gạch dưới hoặc gạch ngang.");
    if (!Object.hasOwn(ROLES, payload.role)) fail("Vai trò không hợp lệ.");
    assertNewPassword(payload.password);
    const displayName = String(payload.displayName || "").trim();
    if (!displayName || displayName.length > 120) fail("Tên hiển thị cần từ 1 đến 120 ký tự.");
    next.push({ username, displayName, password: payload.password, role: payload.role, active: true });
  } else {
    if (!old) fail("Không tìm thấy tài khoản.", 404);
    if (payload.action === "change_password") {
      assertNewPassword(payload.password);
      if (payload.password !== payload.passwordConfirm) fail("Mật khẩu nhập lại chưa khớp.");
      // Never accept role, active, scope or credential metadata in a reset.
      next.find(u => u.username === username).password = payload.password;
      return next;
    }
    if (payload.action === "delete") return next.filter(u => u.username !== username);
    if (!["disable", "enable"].includes(payload.action)) fail("Thao tác tài khoản không hợp lệ.");
    next.find(u => u.username === username).active = payload.action === "enable";
  }
  return next;
}
// Shared by the command API and the existing bulk API. No alternate route may
// remove the last usable Admin or recreate a deleted username with old scope.
function validate(before, next, actor, state) {
  assertAdmin(actor);
  const self = next.find(u => u.username === name(actor.username));
  if (!self || self.active === false || self.role !== "admin") fail("Không thể xóa, vô hiệu hóa hoặc hạ quyền tài khoản Admin đang sử dụng.", 400);
  if (!next.some(u => u.role === "admin" && u.active !== false && parseHash(u.passwordHash))) fail("Cần giữ ít nhất một tài khoản Admin hoạt động.");
  for (const u of next) {
    const old = before.find(x => x.username === u.username);
    if ((!old || old.role !== u.role) && !Object.hasOwn(ROLES, u.role)) fail("Vai trò không hợp lệ.");
    if (!old && (state.authDeletedUsernames || []).includes(u.username)) fail("Tên tài khoản đã bị xóa và không thể dùng lại. Hãy chọn tên mới.", 409);
  }
}
module.exports = { ROLES, assertAdmin, revision, snapshot, command, validate };
