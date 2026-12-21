"use strict";
const { stockRowId } = require("./npp-pickup-stock");
const { groupKey } = require("./npp-group-quantity");
const { canReadRow } = require("./sales-access");
const { dateDayKey } = require("./business-report-dates");

const text = value => String(value ?? "").trim();
const list = value => Array.isArray(value) ? value : [];
const fail = (message, statusCode) => { throw Object.assign(new Error(message), { statusCode }); };

// Read the effective deductions, not a second stock ledger. Deleted sales and
// archived pickups have already returned stock; archived deals have not.
function prepareStockHistories(state, user, onlyRowId) {
  const lots = new Map(), byId = Object.create(null);
  for (const stock of list(state.inventoryPurchase?.stock)) {
    const rowId = stockRowId(stock);
    if (onlyRowId !== undefined && rowId !== onlyRowId) continue;
    if (lots.has(rowId)) {
      byId[rowId] = { rowId, statusCode: 409, error: "Mã dòng tồn kho bị trùng. Chưa thể xác định lịch sử của lô này." };
      continue;
    }
    lots.set(rowId, { stock, seen: new Set() });
    byId[rowId] = { rowId, stock: {
      product: text(stock.product_name || stock.product), productCode: text(stock.product_code),
      warehouse: text(stock.warehouse || stock.warehouse_info), batch: text(stock.batch_number || stock.batch || stock.lot),
      expiryDate: dateDayKey(stock.expiry_date), unit: text(stock.unit),
      quantity: Number(stock.quantity ?? stock.stock_quantity ?? stock.qty) || 0
    }, rows: [], count: 0, totalQuantity: 0, scoped: user?.role === "admin_xddm", updatedAt: state.updatedAt || "" };
  }
  const archived = list(state.archive?.sales);
  const add = (record, identity, details) => {
    const rowId = text(record.stock_row_id), lot = lots.get(rowId), result = byId[rowId];
    if (!rowId || !lot || result.error || record.deleted_at || record.stock_tracking === "already-deducted-v1") return;
    const quantity = Number(record.quantity ?? record.sold_quantity ?? record.qty);
    if (!(quantity > 0) || !Number.isFinite(quantity) || lot.seen.has(identity)) return;
    lot.seen.add(identity);
    result.rows.push({ ...details, product: details.product || text(lot.stock.product_name), id: identity, quantity,
      date: dateDayKey(record.sold_date || record.date || ""),
      recordedAt: text(record.created_at || record.recorded_at),
      recordedBy: text(record.recorded_by || record.created_by || record.user),
      unit: text(lot.stock.unit) });
  };
  for (const tab of ["executing", "dealers"]) {
    const sources = [
      ...list(state.businessPlan?.[tab]).map(row => ({ row, archived: false })),
      ...archived.filter(entry => entry.source_tab === tab && entry.record).map(entry => ({ row: entry.record, archived: true }))
    ];
    for (const source of sources) {
      const row = source.row;
      if (!canReadRow(user, tab, row)) continue;
      const sourceId = text(row.id || row.row_id || row.key || row.source_id) || JSON.stringify([
        row.source_sheet, row.source_row, row.product_name, row.customer, row.area, row.dealer, row.created_at
      ]);
      list(row.sales_records).forEach((sale, index) => add(sale,
        JSON.stringify([tab, sourceId, sale.id || index]), {
          channel: tab === "executing" ? "QLĐB" : "Đại lý", kind: "Ghi bán",
          destination: text(tab === "dealers" ? row.dealer || row.partner || row.customer || row.area : row.customer || row.area),
          region: text(row.region), product: text(row.product_name || row.product),
          archived: source.archived
        }));
    }
  }
  // A pickup belongs to the NPP/product pair, not to each hospital deal.
  // Do not read sales_records from NPP deals, including their legacy sales.
  const nppMembers = new Map();
  for (const row of [...list(state.businessPlan?.npp), ...archived.filter(entry => entry.source_tab === "npp").map(entry => entry.record).filter(Boolean)]) {
    const key = groupKey(row);
    if (!nppMembers.has(key)) nppMembers.set(key, []);
    nppMembers.get(key).push(row);
  }
  for (const group of list(state.businessNppGroupQuantities)) {
    const members = nppMembers.get(group.groupKey) || [];
    if (user?.role === "admin_xddm" && !members.some(row => canReadRow(user, "npp", row))) continue;
    const first = members[0] || {};
    list(group.pickups).forEach((pickup, index) => add(pickup,
      JSON.stringify(["npp-pickup", group.groupKey, pickup.id || index]), {
        channel: "NPP", kind: "Hàng lấy",
        destination: text(group.npp || first.unit || first.partner), region: "",
        product: text(group.product || first.product_name || first.product), archived: false
      }));
  }
  for (const result of Object.values(byId)) {
    if (result.error) continue;
    result.rows.sort((a, b) => b.date.localeCompare(a.date) || b.recordedAt.localeCompare(a.recordedAt) || a.id.localeCompare(b.id));
    result.count = result.rows.length;
    result.totalQuantity = result.rows.reduce((sum, row) => sum + row.quantity, 0);
  }
  return { version: 1, byId };
}

function stockHistory(state, requestedId, user) {
  const rowId = text(requestedId);
  if (!rowId || rowId.length > 2000) fail("Mã dòng tồn kho không hợp lệ.", 400);
  const result = prepareStockHistories(state, user, rowId).byId[rowId];
  if (!result) fail("Lô tồn kho không còn trong danh sách. Hãy tải lại kho.", 404);
  if (result.error) fail(result.error, result.statusCode);
  return result;
}

function createStockHistoryReader({ readState, userFromRequest }) {
  return async (req, { stateId, dbTarget, rowId }) => {
    let state;
    state = await readState(stateId, dbTarget);
    return stockHistory(state, rowId, userFromRequest(req, state));
  };
}
module.exports = { stockHistory, prepareStockHistories, createStockHistoryReader };
