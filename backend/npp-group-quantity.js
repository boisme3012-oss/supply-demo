"use strict";
const { createHash } = require("node:crypto");
const { serverUpdateTime } = require("./entity-write-guard");
const fail = (message, statusCode, code) => { throw Object.assign(new Error(message), { statusCode, code }); };

const { groupKey } = require("./npp-assignment-policy");
const { canWriteRow } = require("./sales-access");

// A deleted container must not reset its optimistic version to "". Otherwise a
// delayed first-create request could resurrect a pickup and deduct stock again.
// Keep only a hashed identity/version, not a business record or pickup history.
function deletionVersionKey(key) {
  return createHash("sha256").update(key).digest("hex");
}
function emptyGroupCopy(state, key) {
  const version = state.businessNppGroupDeletionVersions?.[deletionVersionKey(key)];
  return typeof version === "string" && version ? {
    groupKey: key, quantity: 0, planned_quantity: 0, pickups: [], planned_pickups: [], updated_at: version
  } : null;
}

function readableQuantities(state, visibleRows = []) {
  const keys = new Set(visibleRows.map(groupKey));
  const records = (Array.isArray(state.businessNppGroupQuantities) ? state.businessNppGroupQuantities : [])
    .filter(record => keys.has(record.groupKey));
  const stored = new Set(records.map(record => record.groupKey));
  // Only live, visible deal groups need an empty editing copy/version. Orphaned
  // deleted groups never reappear in the prepared list or archive.
  return [...records, ...[...keys].filter(key => !stored.has(key)).map(key => emptyGroupCopy(state, key)).filter(Boolean)];
}

function editableGroup(before, key, user) {
  if (!['admin', 'manager_xddm', 'admin_xddm'].includes(user?.role)) fail("Bạn không có quyền sửa đợt lấy hàng của NPP.", 403);
  if (typeof key !== "string" || !key) fail("Cặp NPP – sản phẩm không hợp lệ.", 400);
  const members = (before.businessPlan?.npp || []).filter(row => groupKey(row) === key);
  if (!members.length) fail("Không còn tìm thấy cặp NPP – sản phẩm này. Vui lòng tải lại danh sách.", 404);
  const first = members[0];
  if (!String(first.product_name || first.product || "").trim() || !String(first.unit || first.partner || "").trim()) {
    fail("Cần bổ sung sản phẩm và Đơn vị thầu của deal trước khi nhập SL hàng lấy.", 422);
  }
  if (user.role === "admin_xddm" && !members.some(row => canWriteRow(user, "npp", row))) {
    fail("Bạn cần được giao ít nhất một deal của cặp NPP – sản phẩm này để cập nhật đợt lấy hàng chung.", 403);
  }
  const all = Array.isArray(before.businessNppGroupQuantities) ? before.businessNppGroupQuantities : [];
  const current = all.find(record => record.groupKey === key);
  const baseline = current || { groupKey: key, product: String(first.product_name || first.product).trim(), npp: String(first.unit || first.partner).trim(), quantity: null, updated_at: "", ...emptyGroupCopy(before, key) };
  return { all, baseline };
}

function prepareQuantity(before, payload, user) {
  const { quantity, baseUpdatedAt, groupKey: key } = payload;
  const { all, baseline } = editableGroup(before, key, user);
  if (typeof baseUpdatedAt !== "string" || (quantity !== null && (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity < 0 || quantity > Number.MAX_SAFE_INTEGER))) fail("SL hàng lấy phải là số không âm hợp lệ.", 400);
  if (Array.isArray(baseline.pickups)) fail("SL hàng lấy được cộng từ các đợt. Hãy mở Đợt lấy hàng để điều chỉnh.", 409);
  // Retrying a confirmed value is harmless even when its first receipt was lost.
  if (baseline.quantity === quantity) return { changed: false, record: baseline };
  if (baseUpdatedAt !== baseline.updated_at) fail("SL hàng lấy vừa được người khác cập nhật. Nội dung bạn nhập được giữ; đóng và mở lại Điều chỉnh để xem số mới.", 409, "NPP_GROUP_QUANTITY_CONFLICT");
  const updatedAt = serverUpdateTime({ updatedAt: before.updatedAt, updated_at: baseline.updated_at });
  const record = { ...baseline, quantity, updated_at: updatedAt, updated_by: String(user.username) };
  return { changed: true, record, patch: {
    businessNppGroupQuantities: [...all.filter(item => item.groupKey !== key), record], updatedAt
  } };
}

function createQuantityWriter({ readState, patchState, userFromRequest, audit, prepareMutation = prepareQuantity }) {
  return async function write(payload, req, stateId, dbTarget) {
    let before, after, mutation;
    const prepare = state => prepareMutation(state, payload, userFromRequest(req, state));
    {
      before = await readState(stateId, dbTarget);
      mutation = prepare(before);
      after = mutation.changed ? await patchState(mutation.patch, { preserveNonEmpty: false, stampEntityWrites: false, cdccLifecycleCleanup: false }, stateId, dbTarget) : before;
    }
    const stockId = require("./npp-pickup-stock").stockRowId;
    const oldStock = new Map((before.inventoryPurchase?.stock || []).map(row => [stockId(row), row]));
    const changedStockIds = new Set((mutation.patch?.inventoryPurchase?.stock || []).filter(row => row !== oldStock.get(stockId(row))).map(stockId));
    const linkedIds = new Set((mutation.record.pickups || []).map(row => row.stock_row_id).filter(Boolean));
    const updatedStockRows = (after.inventoryPurchase?.stock || []).filter(row =>
      linkedIds.has(stockId(row)) || changedStockIds.has(stockId(row)));
    return { inventoryChanged: Boolean(mutation.patch?.inventoryPurchase), updatedStockRows,
      persisted: true, businessPlanTab: "npp", record: mutation.record, ...(mutation.groupRemoved ? { groupRemoved: true } : {}), changed: mutation.changed, updatedAt: after.updatedAt || "" };
  };
}

module.exports = { groupKey, deletionVersionKey, readableQuantities, editableGroup, prepareQuantity, createQuantityWriter };
