"use strict";
const dealer = require("./dealer-plan");
const npp = require("./npp-group-quantity");

// Run inside the archive writer's lock. A group command must cover the entire
// current pair, including deals hidden by client filters, or fail atomically.
function validateGroupArchive(state, tab, payload, user, rowId) {
  if (payload.groups !== undefined) {
    const fail = () => { throw Object.assign(new Error("Danh sách nhóm cần lưu trữ không hợp lệ hoặc vừa thay đổi. Hãy chọn lại các dòng."), { statusCode: 409 }); };
    if (!Array.isArray(payload.groups) || !payload.groups.length) fail();
    const keys = new Set(), ids = new Set();
    for (const group of payload.groups) {
      if (!group || typeof group.groupKey !== "string" || !group.groupKey || keys.has(group.groupKey) || !Array.isArray(group.rowIds)) fail();
      keys.add(group.groupKey);
      validateGroupArchive(state, tab, { groupKey: group.groupKey, rowIds: group.rowIds }, user, rowId);
      for (const id of group.rowIds) { if (ids.has(id)) fail(); ids.add(id); }
    }
    const requested = new Set(payload.rowIds || []);
    if (ids.size !== requested.size || [...ids].some(id => !requested.has(id))) fail();
    return;
  }
  if (payload.groupKey === undefined) return;
  const fail = (message, statusCode) => { throw Object.assign(new Error(message), { statusCode }); };
  if (!["npp", "dealers"].includes(tab) || typeof payload.groupKey !== "string" || !payload.groupKey) fail("Nhóm cần xóa không hợp lệ.", 422);
  const keyOf = row => {
    if (tab === "dealers") return dealer.groupKey(row);
    const key = npp.groupKey(row), names = JSON.parse(key);
    return names.every(Boolean) ? key : JSON.stringify([...names, rowId(row)]);
  };
  const members = (state.businessPlan?.[tab] || []).filter(row => keyOf(row) === payload.groupKey);
  const expected = new Set((Array.isArray(payload.rowIds) ? payload.rowIds : []).map(id => String(id).trim()).filter(Boolean));
  const actual = new Set(members.map(rowId));
  if (!actual.size || actual.size !== expected.size || [...actual].some(id => !expected.has(id))) {
    fail("Các deal trong nhóm vừa thay đổi. Vui lòng tải lại danh sách rồi xóa lại để kiểm tra đủ các deal.", 409);
  }
  if (members.some(row => !require("./sales-access").canWriteRow(user, tab, row))) {
    fail("Nhóm có deal ngoài phạm vi chỉnh sửa của bạn. Quản lý có thể xóa nhóm này.", 403);
  }
}
module.exports = { validateGroupArchive };
