"use strict";
const { stampEntityUpdate, serverUpdateTime } = require("./entity-write-guard");
const { isDeepStrictEqual } = require("node:util");
const PLAN_FIELDS = ["monthly_plan", "excel_note", "adjusted_plan", "adjusted_plan_status", "discussion", "dealer_note"];
// Identity fields include every legacy fallback used by salesApprovalBusinessRowId.
// Sales histories/raw imports are neither needed to edit a plan nor sent back.
const PLAN_ROW_FIELDS = [...new Set([...PLAN_FIELDS, "note", "general_note", "updated_at", "updatedAt",
  "id", "row_id", "key", "source_id", "source_sheet", "source_row", "sourceKey", "source_type",
  "product_name", "product", "dealer", "partner", "transaction_date", "sign_date", "start_date",
  "created_at", "createdAt", "area", "customer", "assigned_username", "assignedUsername", "assigned_to"])];
const WRITE_FIELDS = [...PLAN_FIELDS, "note", "general_note", "updated_at", "updatedAt"];
const pick = (row, fields) => Object.fromEntries(fields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
const rowVersion = row => ({ updated_at: String(row.updated_at || ""), updatedAt: String(row.updatedAt || "") });
const fail = (message, statusCode, extra = {}) => { throw Object.assign(new Error(message), { statusCode, ...extra }); };
const normalized = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").trim().toLowerCase();
function groupKey(row) {
  const key = value => String(value || "").normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("vi");
  return JSON.stringify([key(row.product_name || row.product), key(row.dealer || row.partner)]);
}
function legacyDealerNote(row) {
  const note = String(row.note || "").trim(), supplier = String(row.excel_note || "").trim();
  if (!note || !supplier) return "";
  // Match businessDealerNote/normalizeText in the editor when identifying old
  // supplier-plan duplicates. Actual note values and conflict checks stay exact.
  const identity = value => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return identity(note) === identity(supplier) ? "" : String(row.note);
}
function planValues(row = {}) {
  const supplier = String(row.excel_note || row.note || "");
  const adjusted = String(row.adjusted_plan || "");
  const status = normalized(row.adjusted_plan_status).replace(/[\s-]+/g, "_");
  return { monthly_plan: String(row.monthly_plan || ""), excel_note: supplier,
    adjusted_plan: adjusted, adjusted_plan_status: adjusted.trim() ? (["confirmed_supplier", "da_chot_voi_ncc", "da_chot_ncc"].includes(status) ? "confirmed_supplier" : "proposed") : "",
    discussion: String(row.discussion || ""), dealer_note: String(row.dealer_note || row.general_note || legacyDealerNote(row)) };
}
function commonPlanValues(rows = []) {
  const plans = rows.map(planValues), result = {};
  for (const field of PLAN_FIELDS) {
    if (field === "adjusted_plan_status") continue;
    result[field] = [...new Set(plans.map(plan => plan[field]).filter(value => value.trim()))].join("\n\n");
  }
  result.adjusted_plan_status = !result.adjusted_plan ? "" : plans.filter(p => p.adjusted_plan.trim()).every(p => p.adjusted_plan_status === "confirmed_supplier") ? "confirmed_supplier" : "proposed";
  return result;
}
function inheritDealerPlans(rows, current) {
  return rows.map(row => {
    if (PLAN_FIELDS.some(field => String(row[field] || "").trim())) return row;
    const existing = current.find(item => item.id === row.id);
    const source = existing ? [existing] : current.filter(item => groupKey(item) === groupKey(row));
    if (!source.length) return row;
    const plan = commonPlanValues(source);
    if (!PLAN_FIELDS.some(field => plan[field])) return row;
    return { ...row, ...plan, note: plan.excel_note };
  });
}
function prepareDealerPlan(before, payload, user, rowId) {
  const changes = payload.changes, bases = payload.rows;
  if (typeof payload.groupKey !== "string" || !Array.isArray(bases) || !bases.length || !changes || Array.isArray(changes) ||
      bases.some(base => typeof base.rowId !== "string" || !base.basePlan || PLAN_FIELDS.some(k => typeof base.basePlan[k] !== "string")) ||
      Object.keys(changes).some(k => !PLAN_FIELDS.includes(k) || typeof changes[k] !== "string" || changes[k].length > 500000)) {
    fail("Nội dung kế hoạch không hợp lệ.", 400);
  }
  if (!["admin", "manager", "admin_bhcdcc"].includes(user?.role)) fail("Bạn không có quyền sửa kế hoạch Đại lý.", 403);
  const rows = before.businessPlan?.dealers || [], group = rows.filter(row => groupKey(row) === payload.groupKey);
  if (!group.length) fail("Không còn tìm thấy cặp Sản phẩm – Đại lý này.", 404);
  if (user.role === "admin_bhcdcc" && group.some(row => String(row.assigned_username || row.assignedUsername || row.assigned_to || "").toLowerCase() !== String(user.username).toLowerCase())) {
    fail("Cặp này có deal ngoài phạm vi chỉnh sửa của bạn. Quản lý có thể cập nhật kế hoạch chung.", 403);
  }
  const requested = new Map(bases.map(base => [base.rowId, base.basePlan]));
  const ids = group.map(row => rowId({ ...row, sourceKey: "dealers" }));
  if (new Set(ids).size !== ids.length || requested.size !== bases.length || requested.size !== ids.length || ids.some(id => !requested.has(id))) {
    fail("Danh sách deal của cặp này vừa thay đổi. Mở lại Điều chỉnh để lấy danh sách mới; nội dung bạn nhập vẫn được giữ.", 409, { code: "DEALER_PLAN_GROUP_CONFLICT" });
  }
  const checked = new Set(Object.keys(changes));
  if (checked.has("adjusted_plan") || checked.has("adjusted_plan_status")) { checked.add("adjusted_plan"); checked.add("adjusted_plan_status"); }
  const updates = new Map();
  for (const current of group) {
    const id = rowId({ ...current, sourceKey: "dealers" }), previous = planValues(current), next = planValues({ ...previous, ...changes });
    if (isDeepStrictEqual(previous, next)) continue;
    if ([...checked].some(k => previous[k] !== requested.get(id)[k])) {
      fail("Kế hoạch chung vừa được cập nhật. Nội dung bạn nhập vẫn được giữ; mở lại bản mới trước khi sửa tiếp.", 409, { code: "DEALER_PLAN_CONFLICT" });
    }
    updates.set(id, stampEntityUpdate(current, { ...current, ...next,
      note: next.excel_note, ...("general_note" in current ? { general_note: next.dealer_note } : {}) }, "businessPlan"));
  }
  const updatedRows = group.map(row => updates.get(rowId({ ...row, sourceKey: "dealers" })) || row);
  if (!updates.size) return { tab: "dealers", updatedRows, changed: false };
  const updatedAt = serverUpdateTime(before);
  return { tab: "dealers", updatedRows, changed: true, patch: {
    businessPlan: { ...before.businessPlan, dealers: rows.map(row => updates.get(rowId({ ...row, sourceKey: "dealers" })) || row) },
    businessPlanUpdatedAt: { ...before.businessPlanUpdatedAt, dealers: updatedAt }, updatedAt
  } };
}

function createDealerPlanWriter({ readState, patchState, userFromRequest, rowId, audit }) {
  return async function write(payload, req, stateId, dbTarget) {
    let before, after, mutation, planOnly = false;
    const measure = req.dealerPlanTiming?.measure || (async (_stage, work) => work());
    const prepare = state => {
      const result = prepareDealerPlan(state, payload, userFromRequest(req, state), rowId);
      const bases = new Map(payload.rows.map(row => [row.rowId, row.rowVersion]));
      const group = state.businessPlan.dealers.filter(row => groupKey(row) === payload.groupKey);
      // A thin receipt must not give a newer version to stale quantities/history
      // in the browser. A concurrent change outside the plan gets full fresh rows.
      planOnly = payload.compact === true && group.every(row =>
        isDeepStrictEqual(bases.get(rowId({ ...row, sourceKey: "dealers" })), rowVersion(row)));
      return result;
    };
    {
      before = await readState(stateId, dbTarget);
      mutation = prepare(before);
      after = mutation.changed ? await patchState(mutation.patch,
        { preserveNonEmpty: false, stampEntityWrites: false, cdccLifecycleCleanup: false }, stateId, dbTarget) : before;
    }
    return { persisted: true, businessPlanTab: mutation.tab,
      ...(planOnly ? { planOnly: true, updatedRows: mutation.updatedRows.map(row => pick(row, PLAN_ROW_FIELDS)) }
        : { updatedRows: mutation.updatedRows }),
      updatedAt: after.updatedAt || "", changed: mutation.changed };
  };
}
module.exports = { PLAN_FIELDS, PLAN_ROW_FIELDS, rowVersion, groupKey, planValues, commonPlanValues, inheritDealerPlans, prepareDealerPlan, createDealerPlanWriter };
