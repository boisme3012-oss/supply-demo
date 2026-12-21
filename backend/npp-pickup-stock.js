"use strict";
const { serverUpdateTime } = require("./entity-write-guard");
const fail = (message, statusCode = 409) => { throw Object.assign(new Error(message), { statusCode }); };
const normalizeText = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
// Same lot identity as the inventory and Ghi bán commands, including imports
// that predate explicit row IDs. Product matching must not accept a different strength.
function stockRowId(row) {
  const id = String(row.id || row.row_id || row.key || row.source_id || "").trim();
  if (id) return id;
  if (row.source_sheet && row.source_row) return normalizeText(`${row.source_sheet} ${row.source_row}`);
  return normalizeText([row.product_code, row.product_name, row.warehouse || row.warehouse_info,
    row.batch_number || row.batch || row.lot, row.expiry_date].filter(Boolean).join(" "));
}
const productKey = value => normalizeText(String(value || "").split(/\s*;\s*/)[0]).replace(/đ/g, "d").replace(/[^a-z0-9]/g, "");
function findStock(state, id, product) {
  const matches = (state.inventoryPurchase?.stock || []).filter(row => stockRowId(row) === id);
  if (matches.length !== 1) fail("Lô tồn kho không còn tồn tại hoặc bị trùng mã. Hãy tải lại kho trước khi lưu đợt lấy hàng.");
  const row = matches[0];
  if (!productKey(product) || productKey(row.product_name || row.product) !== productKey(product)) {
    fail("Lô tồn kho đã chọn không đúng sản phẩm của đợt lấy hàng.", 400);
  }
  return row;
}
function pickupStockFields(state, payload, existing, product, quantity) {
  if (Object.hasOwn(payload, "stock_row_id") && typeof payload.stock_row_id !== "string") fail("Lô tồn kho không hợp lệ.", 400);
  const id = String(payload.stock_row_id ?? existing?.stock_row_id ?? "").trim();
  const tracking = payload.stock_tracking ?? existing?.stock_tracking ?? "lot-v1";
  if (!["lot-v1", "already-deducted-v1"].includes(tracking)) fail("Cách ghi nhận tồn kho không hợp lệ.", 400);
  if (existing && (tracking === "already-deducted-v1") !== (existing.stock_tracking === "already-deducted-v1")) {
    fail("Không thể đổi cách ghi nhận kho của đợt đã lưu. Hãy lưu trữ đợt sai và tạo lại.", 400);
  }
  if (tracking === "already-deducted-v1") {
    if (id) fail("Nhập lại hàng đã trừ kho không được chọn lô trừ thêm.", 400);
    return { stock_tracking: tracking, stock_row_id: "" };
  }
  // Historical unlinked pickups remain unlinked unless the user explicitly
  // allocates a lot. Never retroactively deduct their old quantities on load.
  if (!id) {
    if (quantity > 0 && (!existing || existing.stock_row_id || existing.stock_tracking)) fail("Vui lòng chọn lô tồn kho để trừ hàng lấy.", 400);
    return { stock_row_id: "", ...(!existing || existing.stock_tracking ? { stock_tracking: "lot-v1" } : {}) };
  }
  const row = findStock(state, id, product);
  return { stock_tracking: "lot-v1", stock_row_id: id, stock_batch_number: row.batch_number || row.batch || row.lot || "",
    stock_expiry_date: row.expiry_date || "", stock_warehouse: row.warehouse || row.warehouse_info || "",
    stock_unit: row.unit || "" };
}
// Compute every delta first, then return one atomic patch. Always use the
// latest stock, not the browser's old copy; unrelated sales are preserved.
function pickupStockMutation(state, previous, next, product) {
  const deltas = new Map();
  const add = (rows, sign) => rows.forEach(row => {
    if (!row.stock_row_id || row.deleted_at) return;
    const quantity = Number(row.quantity);
    if (!Number.isFinite(quantity) || quantity < 0) fail("Số lượng đã gắn lô không hợp lệ.");
    deltas.set(row.stock_row_id, (deltas.get(row.stock_row_id) || 0) + sign * quantity);
  });
  add(previous, 1); add(next, -1);
  const changed = new Map();
  for (const [id, delta] of deltas) {
    if (delta === 0) continue;
    const row = findStock(state, id, product);
    const current = Number(row.quantity ?? row.stock_quantity ?? row.qty ?? 0), quantity = current + delta;
    if (!Number.isFinite(current) || current < 0 || !Number.isFinite(quantity) || quantity > Number.MAX_SAFE_INTEGER) fail("Số lượng tồn kho không hợp lệ.", 400);
    if (quantity < 0) fail("Lô tồn kho hiện tại không đủ số lượng cho đợt lấy hàng. Hãy tải lại kho và kiểm tra số lượng.");
    const updatedAt = serverUpdateTime(row);
    changed.set(id, { ...row, quantity, updated_at: updatedAt, ...("updatedAt" in row ? { updatedAt } : {}),
      ...("stock_quantity" in row ? { stock_quantity: quantity } : {}), ...("qty" in row ? { qty: quantity } : {}) });
  }
  return changed.size ? { inventoryPurchase: { ...state.inventoryPurchase,
    stock: state.inventoryPurchase.stock.map(row => changed.get(stockRowId(row)) || row) } } : {};
}
module.exports = { stockRowId, productKey, pickupStockFields, pickupStockMutation };
