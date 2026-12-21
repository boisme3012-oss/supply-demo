"use strict";
const { stampEntityUpdate, serverUpdateTime } = require("./entity-write-guard");
const { groupKey: dealerGroupKey } = require("./dealer-plan");
const { isDeepStrictEqual } = require("node:util");
const { applyRegion } = require("./business-region-policy");
const salesAccess = require("./sales-access");
const TABS = new Set(["executing", "npp", "dealers", "tenders", "upcoming", "planned"]);
const assignment = row => ({
  username: String(row?.assigned_username || row?.assignedUsername || row?.assigned_to || "").trim(),
  at: String(row?.assigned_at || ""), by: String(row?.assigned_by || "")
});
const fail = (message, statusCode, extra = {}) => { throw Object.assign(new Error(message), { statusCode, ...extra }); };

function prepareAssignment(before, payload, user, rowId, { groupAssignment = false } = {}) {
  const { tab, assignedUsername, expectedAssignment } = payload;
  if (!TABS.has(tab) || typeof payload.rowId !== "string" || !payload.rowId.trim() ||
      typeof assignedUsername !== "string" || !expectedAssignment ||
      ["username", "at", "by"].some(key => typeof expectedAssignment[key] !== "string")) {
    fail("Thông tin phân quyền dòng không hợp lệ.", 400);
  }
  const tender = ["tenders", "upcoming", "planned"].includes(tab);
  if (salesAccess.SALES_TABS.has(tab) ? !salesAccess.canAssignTab(user, tab) : !["admin", "manager", ...(tender ? ["manager_xddm"] : [])].includes(user?.role)) {
    fail("Bạn không có quyền phân quyền dòng này.", 403);
  }
  if (["executing", "npp"].includes(tab)) {
    fail("QLĐB và NPP chỉ phân quyền theo khu vực. Hãy dùng Phân quyền khu vực.", 409,
      { code: tab === "npp" ? "NPP_REGION_ASSIGNMENT_REQUIRED" : "QLDB_REGION_ASSIGNMENT_REQUIRED" });
  }
  let username = assignedUsername.trim();
  if (username) {
    const target = (before.authUsers || []).find(u => String(u.username).toLowerCase() === username.toLowerCase());
    // Match the existing module-view based assignment menu; do not grant new roles.
    const roles = ["executing", "npp"].includes(tab) ? ["admin_xddm", "manager_xddm"] : ["manager", "viewer", "admin_xddm", "manager_xddm", "admin_bhcdcc", ...(!tender ? ["admin_ptsp"] : [])];
    if (!target || !roles.includes(target.role)) fail("Tài khoản không thuộc danh sách có thể phân quyền của module này.", 400);
    username = target.username;
  }
  const rows = before.businessPlan?.[tab] || [];
  const matches = rows.filter(row => rowId({ ...row, sourceKey: tab }) === payload.rowId);
  if (matches.length !== 1) fail("Dòng không còn tồn tại hoặc mã dòng không duy nhất. Hãy tải lại để kiểm tra.", 404);
  const current = matches[0], currentAssignment = assignment(current);
  // An acknowledged or retried identical assignment is a no-op, including timestamps/audit.
  if (currentAssignment.username === username) return { tab, updatedRow: current, changed: false };
  if (!isDeepStrictEqual(currentAssignment, expectedAssignment)) {
    fail("Phân quyền của dòng này đã thay đổi. Hãy kiểm tra lại trước khi thử lại.", 409,
      { code: "BUSINESS_ASSIGNMENT_CONFLICT", currentRow: current, rowId: payload.rowId, tab });
  }
  const updatedRow = stampEntityUpdate(current, { ...current,
    assigned_username: username,
    ...("assignedUsername" in current ? { assignedUsername: username } : {}),
    ...("assigned_to" in current ? { assigned_to: username } : {}),
    assigned_at: username ? serverUpdateTime(current) : "",
    assigned_by: username ? user.username : ""
  }, "businessPlan");
  const updatedAt = serverUpdateTime(before);
  return { tab, updatedRow, changed: true, patch: {
    businessPlan: { ...before.businessPlan, [tab]: rows.map(row => row === current ? updatedRow : row) },
    businessPlanUpdatedAt: { ...before.businessPlanUpdatedAt, [tab]: updatedAt }, updatedAt
  } };
}

// Group assignment belongs to the product/partner pair. Existing mixed assignments
// remain untouched until a manager explicitly assigns the whole pair.
function prepareDealerGroupAssignment(before, payload, user, rowId) {
  return prepareGroupAssignment(before, payload, user, rowId, "dealers", dealerGroupKey, "Sản phẩm – Đại lý", "DEALER");
}
function prepareNppGroupAssignment(before, payload, user, rowId) {
  if (!salesAccess.canAssignTab(user, "npp")) fail("Bạn không có quyền phân quyền NPP.", 403);
  fail("Quyền NPP – sản phẩm được kế thừa từ các deal theo khu vực. Hãy phân quyền tại Tổng các deal NPP.", 409, { code: "NPP_REGION_ASSIGNMENT_REQUIRED" });
}
function prepareGroupAssignment(before, payload, user, rowId, tab, groupKey, label, code) {
  if (payload.tab !== tab || typeof payload.groupKey !== "string" || !Array.isArray(payload.rows) || !payload.rows.length ||
      payload.rows.some(item => !item || typeof item.rowId !== "string" || !item.expectedAssignment ||
        ["username", "at", "by"].some(key => typeof item.expectedAssignment[key] !== "string"))) {
    fail(`Thông tin phân quyền cặp ${label} không hợp lệ.`, 400);
  }
  if (!salesAccess.canAssignTab(user, tab)) fail(`Bạn không có quyền phân quyền cặp ${label}.`, 403);
  const allRows = before.businessPlan?.[tab] || [];
  const rows = allRows.filter(row => groupKey(row) === payload.groupKey);
  if (!rows.length) fail(`Cặp ${label} không còn trong danh sách.`, 404);
  const requested = new Map(payload.rows.map(item => [item.rowId, item.expectedAssignment]));
  const id = row => rowId({ ...row, sourceKey: tab });
  if (requested.size !== payload.rows.length || requested.size !== rows.length || new Set(rows.map(id)).size !== rows.length || rows.some(row => !requested.has(id(row)))) {
    fail("Danh sách deal đã thay đổi. Hãy tải lại trước khi phân quyền cả cặp.", 409, { code: `${code}_GROUP_ASSIGNMENT_MEMBERSHIP_CONFLICT` });
  }
  const updated = new Map();
  try {
    for (const row of rows) {
      const result = prepareAssignment(before, { tab, rowId: id(row), assignedUsername: payload.assignedUsername,
        expectedAssignment: requested.get(id(row)) }, user, rowId, { groupAssignment: true });
      if (result.changed) updated.set(id(row), result.updatedRow);
    }
  } catch (error) {
    if (error.code === "BUSINESS_ASSIGNMENT_CONFLICT") {
      error.code = `${code}_GROUP_ASSIGNMENT_CONFLICT`;
      error.message = "Phân quyền của cặp này đã thay đổi. Kiểm tra người đang được giao trước khi thử lại.";
      error.currentRows = rows;
    }
    throw error;
  }
  const updatedRows = rows.map(row => updated.get(id(row)) || row);
  if (!updated.size) return { tab, updatedRows, changed: false };
  const updatedAt = serverUpdateTime(before);
  return { tab, updatedRows, changed: true, patch: {
    businessPlan: { ...before.businessPlan, [tab]: allRows.map(row => updated.get(id(row)) || row) },
    businessPlanUpdatedAt: { ...before.businessPlanUpdatedAt, [tab]: updatedAt }, updatedAt
  } };
}

function inheritDealerAssignments(rows, current, user) {
  return inheritGroupAssignments(rows, current, user, dealerGroupKey, "Sản phẩm – Đại lý", "DEALER");
}
function inheritNppAssignments(rows, current, user, { state = {} } = {}) {
  return rows.map(row => {
    const existing = current.find(item => item.id === row.id);
    const next = { ...row };
    if (existing) for (const field of ["assigned_username", "assignedUsername", "assigned_to", "assigned_at", "assigned_by", "npp_pair_assignment"]) {
      if (field in existing) next[field] = existing[field];
      else delete next[field];
    }
    return applyRegion(state, "npp", existing, next);
  });
}

function inheritGroupAssignments(rows, current, user, groupKey, label, code) {
  const known = [...current];
  return rows.map(row => {
    const existing = current.find(item => item.id === row.id);
    const source = existing ? [existing] : known.filter(item => groupKey(item) === groupKey(row));
    if (!source.length) { known.push(row); return row; }
    const names = new Set(source.map(item => assignment(item).username.toLowerCase()));
    if (names.size !== 1) fail(`Cặp ${label} đang có nhiều phân quyền. Quản lý cần thống nhất ở tầng 1 trước khi thêm deal.`, 409, { code: `${code}_GROUP_ASSIGNMENT_MIXED` });
    const inherited = assignment(source[0]);
    if (!existing && user?.role === "admin_bhcdcc" && inherited.username.toLowerCase() !== String(user.username || "").toLowerCase()) {
      fail(`Bạn chỉ được thêm deal vào cặp ${label} đã phân quyền cho mình.`, 403);
    }
    const next = { ...row };
    for (const field of ["assigned_username", "assignedUsername", "assigned_to", "assigned_at", "assigned_by", "npp_pair_assignment"]) {
      if (field in source[0]) next[field] = source[0][field];
      else delete next[field];
    }
    // Canonical username keeps older aliases compatible with the current client.
    if (!existing) next.assigned_username = inherited.username;
    known.push(next);
    return next;
  });
}

function createBusinessAssignmentWriter({ readState, patchState, userFromRequest, rowId, audit }) {
  return async function write(payload, req, stateId, dbTarget) {
    let before, after, mutation;
    const prepare = state => ("groupKey" in payload ? (payload.tab === "npp" ? prepareNppGroupAssignment : prepareDealerGroupAssignment) : prepareAssignment)(state, payload, userFromRequest(req, state), rowId);
    {
      before = await readState(stateId, dbTarget);
      mutation = prepare(before);
      after = mutation.changed ? await patchState(mutation.patch,
        { preserveNonEmpty: false, stampEntityWrites: false, cdccLifecycleCleanup: false }, stateId, dbTarget) : before;
    }
    return { persisted: true, businessPlanTab: mutation.tab, ...(mutation.updatedRows ? { updatedRows: mutation.updatedRows } : { updatedRow: mutation.updatedRow }),
      updatedAt: after.updatedAt || "", changed: mutation.changed };
  };
}
module.exports = { assignment, prepareAssignment, prepareDealerGroupAssignment, prepareNppGroupAssignment, inheritDealerAssignments, inheritNppAssignments, createBusinessAssignmentWriter };
