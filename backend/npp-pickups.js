"use strict";
const { dateMonthKey } = require("./business-report-dates");
const { serverUpdateTime } = require("./entity-write-guard");
const { editableGroup, groupKey, deletionVersionKey } = require("./npp-group-quantity");
const { pickupStockFields, pickupStockMutation } = require("./npp-pickup-stock");
const { canPermanentlyDeleteArchive, assertArchivePermanentDeleter } = require("./archive-permissions");
const nppStockBalance = require("../shared/npp-stock-balance");
const fail = (message, statusCode) => { throw Object.assign(new Error(message), { statusCode }); };

// Existing manual totals become a single undated entry on first write. Never
// invent a pickup date or migrate the original deals/sales history.
function pickupFields(kind = "actual") {
  if (!["actual", "planned"].includes(kind)) fail("Loại đợt lấy hàng không hợp lệ.", 400);
  return kind === "planned" ? { list: "planned_pickups", total: "planned_quantity" } : { list: "pickups", total: "quantity" };
}
function pickupsFor(record, kind = "actual") {
  const fields = pickupFields(kind);
  if (kind === "planned") return Array.isArray(record?.[fields.list]) ? record[fields.list] : [];
  if (Array.isArray(record?.pickups)) return record.pickups;
  return record?.quantity == null ? [] : [{ id: "legacy", date: "", quantity: record.quantity, legacy: true }];
}
function pickupTotal(pickups) {
  const total = pickups.filter(row => !row.deleted_at).reduce((sum, row) => sum + row.quantity, 0);
  if (!Number.isFinite(total) || total < 0 || total > Number.MAX_SAFE_INTEGER) fail("Tổng SL hàng lấy vượt giới hạn hợp lệ.", 400);
  return total;
}
function validDate(value) {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
// Old single-day plans remain readable; reading never rewrites stored data.
function plannedPickupRange(row = {}) {
  return { date_from: row.date_from ?? row.date ?? "", date_to: row.date_to ?? row.date ?? "" };
}
// Missing historical prices stay unknown; never borrow a hospital tender price.
function pickupUnitPrice(pickup = {}) {
  const value = pickup.unit_price;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
}
function preparePickup(before, payload, user) {
  if (payload.action === "permanent-delete") return preparePickupPermanentDeletion(before, payload, user);
  if (["archive", "restore"].includes(payload.action)) return preparePickupArchive(before, payload, user);
  const { all, baseline } = editableGroup(before, payload.groupKey, user);
  const product = baseline.product || (before.businessPlan?.npp || []).find(row => groupKey(row) === payload.groupKey)?.product_name;
  const kind = payload.kind === undefined ? "actual" : payload.kind, fields = pickupFields(kind);
  const { action, pickupId, baseUpdatedAt, date, quantity } = payload;
  if (!["create", "update", "delete"].includes(action) || typeof pickupId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,160}$/.test(pickupId) || typeof baseUpdatedAt !== "string") fail("Đợt lấy hàng không hợp lệ.", 400);
  const range = Object.hasOwn(payload, "date_from") || Object.hasOwn(payload, "date_to")
    ? { date_from: payload.date_from, date_to: payload.date_to } : plannedPickupRange(payload);
  const validPeriod = kind === "planned"
    ? validDate(range.date_from) && validDate(range.date_to) && range.date_from <= range.date_to
    : validDate(date);
  if (action !== "delete" && (!validPeriod || typeof quantity !== "number" || !Number.isFinite(quantity) || quantity < 0 || quantity > Number.MAX_SAFE_INTEGER)) {
    fail(kind === "planned" ? "Nhập khoảng thời gian hợp lệ (Từ ngày không sau Đến ngày) và số lượng không âm." : "Nhập ngày lấy hàng hợp lệ và số lượng không âm.", 400);
  }
  const pickups = pickupsFor(baseline, kind), existing = pickups.find(row => row.id === pickupId);
  if (action !== "create" && !existing) fail("Không còn tìm thấy đợt lấy hàng. Hãy tải lại danh sách.", 404);
  const price = Object.hasOwn(payload, "unit_price") ? payload.unit_price : existing?.unit_price ?? null;
  if (kind === "actual" && action !== "delete" && price !== null &&
      (typeof price !== "number" || !Number.isFinite(price) || price < 0 || price > Number.MAX_SAFE_INTEGER || quantity * price > Number.MAX_SAFE_INTEGER)) {
    fail("Nhập đơn giá không âm hợp lệ; thành tiền không được vượt giới hạn cho phép.", 400);
  }
  const sameStock = kind === "planned" || !Object.hasOwn(payload, "stock_row_id") || payload.stock_row_id === (existing?.stock_row_id || "");
  const sameTracking = kind === "planned" || !Object.hasOwn(payload, "stock_tracking") || payload.stock_tracking === (existing?.stock_tracking || "lot-v1");
  const samePrice = kind === "planned" || price === pickupUnitPrice(existing);
  const samePeriod = kind === "planned"
    ? plannedPickupRange(existing).date_from === range.date_from && plannedPickupRange(existing).date_to === range.date_to
    : existing?.date === date;
  // A retry after losing the receipt must not add a duplicate pickup.
  if ((action === "delete" && existing?.deleted_at) || (action !== "delete" && existing && !existing.deleted_at && samePeriod && samePrice && sameStock && sameTracking && existing.quantity === quantity)) {
    return { changed: false, record: { ...baseline, [fields.list]: pickups, [fields.total]: pickupTotal(pickups) } };
  }
  if (baseUpdatedAt !== (baseline.updated_at || "") || (action === "create" && existing) || existing?.deleted_at) {
    fail("Các đợt lấy hàng vừa được cập nhật. Nội dung bạn nhập được giữ; đóng và mở lại đợt để xem dữ liệu mới.", 409);
  }
  const updatedAt = serverUpdateTime({ updatedAt: before.updatedAt, updated_at: baseline.updated_at });
  const next = action === "delete" ? { ...existing, deleted_at: updatedAt, deleted_by: user.username, updated_at: updatedAt, updated_by: user.username }
    : { ...existing, id: pickupId, ...(kind === "planned" ? range : { date, unit_price: price, ...pickupStockFields(before, payload, existing, product, quantity) }), quantity, legacy: false, created_at: existing?.created_at || updatedAt, created_by: existing?.created_by || (action === "create" ? user.username : ""), updated_at: updatedAt, updated_by: user.username };
  if (kind === "planned" && action !== "delete") delete next.date;
  const updated = existing ? pickups.map(row => row.id === pickupId ? next : row) : [...pickups, next];
  const record = { ...baseline, [fields.list]: updated, [fields.total]: pickupTotal(updated), updated_at: updatedAt, updated_by: user.username };
  const stockPatch = kind === "actual" ? pickupStockMutation(before, pickups, updated, product) : {};
  return { changed: true, record, patch: { ...stockPatch, businessNppGroupQuantities: [...all.filter(item => item.groupKey !== payload.groupKey), record], updatedAt } };
}
function preparePickupArchive(before, payload, user) {
  const { all, baseline } = editableGroup(before, payload.groupKey, user);
  const product = baseline.product || (before.businessPlan?.npp || []).find(row => groupKey(row) === payload.groupKey)?.product_name;
  const kind = payload.kind === undefined ? "actual" : payload.kind, fields = pickupFields(kind);
  const ids = payload.pickupIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) || typeof payload.baseUpdatedAt !== "string") {
    fail("Danh sách đợt lấy hàng không hợp lệ.", 400);
  }
  const pickups = pickupsFor(baseline, kind), selected = new Set(ids);
  const matches = pickups.filter(row => selected.has(row.id));
  if (matches.length !== ids.length) fail("Không còn tìm thấy đủ các đợt đã chọn. Hãy tải lại danh sách.", 404);
  const archive = payload.action === "archive";
  if (matches.every(row => archive ? Boolean(row.deleted_at) : !row.deleted_at)) {
    return { changed: false, record: { ...baseline, [fields.list]: pickups, [fields.total]: pickupTotal(pickups) } };
  }
  if (payload.baseUpdatedAt !== (baseline.updated_at || "")) {
    fail("Các đợt lấy hàng vừa thay đổi. Hãy tải lại danh sách và chọn lại trước khi lưu trữ hoặc khôi phục.", 409);
  }
  const updatedAt = serverUpdateTime({ updatedAt: before.updatedAt, updated_at: baseline.updated_at });
  const updated = pickups.map(row => {
    if (!selected.has(row.id) || (archive ? row.deleted_at : !row.deleted_at)) return row;
    if (archive) return { ...row, deleted_at: updatedAt, deleted_by: user.username, updated_at: updatedAt, updated_by: user.username };
    const { deleted_at, deleted_by, ...restored } = row;
    return { ...restored, restored_at: updatedAt, restored_by: user.username, updated_at: updatedAt, updated_by: user.username };
  });
  const record = { ...baseline, [fields.list]: updated, [fields.total]: pickupTotal(updated), updated_at: updatedAt, updated_by: user.username };
  const stockPatch = kind === "actual" ? pickupStockMutation(before, pickups, updated, product) : {};
  return { changed: true, record, patch: { ...stockPatch, businessNppGroupQuantities: [...all.filter(item => item.groupKey !== payload.groupKey), record], updatedAt } };
}

function removableEmptyPickupGroup(record) {
  // Zero totals alone are not enough: archived/zero-quantity entries and legacy
  // manual totals remain meaningful. Unknown fields may hold business metadata.
  const known = new Set(["groupKey", "product", "npp", "quantity", "planned_quantity", "pickups", "planned_pickups",
    "created_at", "created_by", "updated_at", "updated_by"]);
  return Object.keys(record).every(key => known.has(key)) &&
    ["pickups", "planned_pickups"].every(key => record[key] === undefined || Array.isArray(record[key])) &&
    [record.quantity, record.planned_quantity].every(value => value == null || value === 0) &&
    pickupsFor(record).length === 0 && pickupsFor(record, "planned").length === 0;
}

// Archived pickups outlive their deals; only Admin can permanently remove them.
function preparePickupPermanentDeletion(before, payload, user) {
  assertArchivePermanentDeleter(user);
  const kind = payload.kind === undefined ? "actual" : payload.kind, fields = pickupFields(kind), ids = payload.pickupIds;
  if (typeof payload.groupKey !== "string" || !payload.groupKey || typeof payload.baseUpdatedAt !== "string" ||
      !Array.isArray(ids) || ids.length > 500 || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,160}$/.test(id))) fail("Danh sách đợt lấy hàng không hợp lệ.", 400);
  const all = before.businessNppGroupQuantities || [], baseline = all.find(row => row.groupKey === payload.groupKey);
  if (!baseline) fail("Không còn tìm thấy cặp NPP – sản phẩm này. Hãy tải lại danh sách.", 404);
  if (payload.baseUpdatedAt !== (baseline.updated_at || "")) fail("Các đợt lấy hàng vừa thay đổi. Hãy tải lại danh sách trước khi xóa vĩnh viễn.", 409);
  // An explicitly targeted, version-checked empty selection can clean an old
  // empty container. Never interpret it as "delete all" or scan other groups.
  if (!ids.length && !removableEmptyPickupGroup(baseline)) fail("Danh sách đợt lấy hàng không hợp lệ.", 400);
  const pickups = pickupsFor(baseline, kind), selected = new Set(ids), matches = pickups.filter(row => selected.has(row.id));
  if (matches.length !== ids.length) fail("Không còn tìm thấy đủ các đợt đã chọn. Hãy tải lại danh sách.", 404);
  if (matches.some(row => !row.deleted_at)) fail("Chỉ được xóa vĩnh viễn đợt lấy hàng đang trong Lưu trữ.", 409);
  const updatedAt = serverUpdateTime({ updatedAt: before.updatedAt, updated_at: baseline.updated_at });
  // Active totals and the other pickup list are untouched by archive cleanup.
  const record = { ...baseline, [fields.list]: pickups.filter(row => !selected.has(row.id)), updated_at: updatedAt, updated_by: user.username };
  if (removableEmptyPickupGroup(record)) {
    return { changed: true, groupRemoved: true, record, patch: {
      businessNppGroupQuantities: all.filter(row => row !== baseline),
      businessNppGroupDeletionVersions: { ...before.businessNppGroupDeletionVersions, [deletionVersionKey(payload.groupKey)]: updatedAt }, updatedAt
    } };
  }
  return { changed: true, record, patch: { businessNppGroupQuantities: all.map(row => row === baseline ? record : row), updatedAt } };
}

function archivedPickups(before, user) {
  if (!["admin", "manager", "viewer", "admin_bhcdcc", "admin_xddm", "manager_xddm"].includes(user?.role)) fail("Bạn không có quyền xem lưu trữ đợt lấy hàng NPP.", 403);
  const liveRows = before.businessPlan?.npp || [];
  const archivedRows = (before.archive?.sales || []).filter(entry => entry.source_tab === "npp").map(entry => entry.record || {});
  const username = String(user.username || "").toLowerCase();
  const allowedKeys = new Set([...liveRows, ...archivedRows]
    .filter(row => String(row.assigned_username || row.assignedUsername || row.assigned_to || "").toLowerCase() === username).map(groupKey));
  return (before.businessNppGroupQuantities || []).filter(record => user.role !== "admin_xddm" || allowedKeys.has(record.groupKey))
    .flatMap(record => {
      const source = [...liveRows, ...archivedRows].find(row => groupKey(row) === record.groupKey) || {};
      let canRestore = false;
      try { editableGroup(before, record.groupKey, user); canRestore = true; } catch {}
      return ["actual", "planned"].flatMap(kind => pickupsFor(record, kind).filter(row => row.deleted_at).map(row => ({
        groupKey: record.groupKey, product: record.product || source.product_name || source.product || "", npp: record.npp || source.unit || source.partner || "",
        kind, pickup: row, baseUpdatedAt: record.updated_at || "", canRestore,
        canPermanentlyDelete: canPermanentlyDeleteArchive(user)
      })));
    }).sort((a, b) => b.pickup.deleted_at.localeCompare(a.pickup.deleted_at));
}
// One sales source per NPP–product pair. Hospital deal sales remain sell-through
// only; planned/archived pickups never contribute to realized sales.
function pickupSalesTotals(record = {}) {
  const byMonth = {};
  let quantity = 0, undatedQuantity = 0;
  for (const pickup of pickupsFor(record)) {
    if (pickup.deleted_at) continue;
    const qty = Number(pickup.quantity) || 0;
    quantity += qty;
    if (validDate(pickup.date)) {
      const month = pickup.date.slice(0, 7);
      byMonth[month] = (byMonth[month] || 0) + qty;
    } else undatedQuantity += qty;
  }
  return { quantity, byMonth, undatedQuantity };
}

function nppPickupSales(state = {}) {
  const archived = (state.archive?.sales || []).filter(entry => entry.source_tab === "npp").map(entry => entry.record || {});
  const members = new Map();
  for (const row of [...(state.businessPlan?.npp || []), ...archived]) {
    const key = groupKey(row);
    if (!members.has(key)) members.set(key, []);
    members.get(key).push(row);
  }
  const seen = new Set(), sales = [];
  for (const record of state.businessNppGroupQuantities || []) {
    if (!members.has(record.groupKey) || seen.has(record.groupKey)) continue;
    seen.add(record.groupKey);
    const rows = members.get(record.groupKey), first = rows[0];
    const names = field => [...new Set(rows.map(field).filter(Boolean))].join("; ");
    pickupsFor(record).forEach((pickup, index) => {
      if (pickup.deleted_at || !(Number(pickup.quantity) > 0)) return;
      sales.push({
        id: `npp-pickup:${record.groupKey}:${pickup.id || index}`,
        groupKey: record.groupKey,
        product_name: first.product_name || first.product || record.product || "",
        unit: first.unit || first.partner || record.npp || "",
        manager: names(row => row.staff_name || row.manager || ""),
        region: names(row => row.region || ""),
        sold_date: validDate(pickup.date) ? pickup.date : "",
        created_at: pickup.created_at || "",
        recorded_by: pickup.created_by || (pickup.created_at === pickup.updated_at ? pickup.updated_by : "") || "",
        stock_row_id: pickup.stock_row_id || "",
        stock_tracking: pickup.stock_tracking || "",
        quantity: Number(pickup.quantity), unit_price: pickupUnitPrice(pickup), note: pickup.note || ""
      });
    });
  }
  return sales;
}

// Same source rule as Ghi nhận KD: historical re-entry is a copy, not a new sale.
function nppReportablePickups(state = {}) {
  return nppPickupSales(state).filter(pickup => pickup.stock_tracking !== "already-deducted-v1");
}

// Old company sales remain a separate, immutable reporting source. New
// hospital deliveries carry reporting_basis and must never become stock sales.
function nppHistoricalQuantity(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const text = String(value || "").trim();
  if (!text) return 0;

  let cleaned = text.replace(/[^\d,.-]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === "." || cleaned === ",") return 0;

  const hasComma = cleaned.includes(",");
  const hasDot = cleaned.includes(".");

  if (hasComma && hasDot) {
    cleaned = cleaned.replace(/\./g, "").replace(",", ".");
  } else if (hasDot && (cleaned.match(/\./g) || []).length > 1) {
    cleaned = cleaned.replace(/\./g, "");
  } else if (hasComma && (cleaned.match(/,/g) || []).length > 1) {
    cleaned = cleaned.replace(/,/g, "");
  } else if (hasComma) {
    const [, decimal = ""] = cleaned.split(",");
    cleaned = decimal.length === 3 ? cleaned.replace(",", "") : cleaned.replace(",", ".");
  } else if (hasDot) {
    const [, decimal = ""] = cleaned.split(".");
    if (decimal.length === 3) cleaned = cleaned.replace(".", "");
  }

  return Number(cleaned) || 0;
}

function nppLegacySales(state = {}) {
  const archived = (state.archive?.sales || []).filter(entry => entry.source_tab === "npp").map(entry => entry.record || {});
  const seen = new Set(), sales = [];
  for (const row of [...(state.businessPlan?.npp || []), ...archived]) {
    (row.sales_records || []).forEach((record, index) => {
      if (record.deleted_at || record.reporting_basis === "npp-hospital-delivery-v1") return;
      const id = JSON.stringify([row.id || groupKey(row), record.id || index]);
      if (seen.has(id)) return;
      seen.add(id);
      sales.push({ ...record, id: `npp-legacy:${id}`, groupKey: groupKey(row),
        source_business_id: String(row.id || row.row_id || ""),
        product_name: row.product_name || row.product || "",
        quantity: nppHistoricalQuantity(record.quantity || record.sold_quantity || record.qty) });
    });
    // Imported cumulative totals can predate individual sale records. Keep the
    // unrecorded remainder as undated history, never fabricate a date or lot.
    const delivered = nppHistoricalQuantity(row.delivered_quantity ?? row.sldb ?? row.sold_quantity);
    const recorded = (row.sales_records || []).filter(record => !record.deleted_at)
      .reduce((sum, record) => sum + (nppHistoricalQuantity(record.quantity || record.sold_quantity || record.qty)), 0);
    const baseline = Math.max(0, delivered - recorded);
    const baselineId = JSON.stringify([row.id || groupKey(row), "legacy-baseline"]);
    if (baseline > 0 && !seen.has(baselineId)) {
      seen.add(baselineId);
      sales.push({ id: `npp-legacy:${baselineId}`, groupKey: groupKey(row),
        product_name: row.product_name || row.product || "", quantity: baseline, legacy_baseline: true });
    }
  }
  return sales;
}

// Company-to-NPP sales, dated by the sale/pickup date (never by creation time).
// Undated cumulative history cannot be assigned to a reporting month.
function nppCompanySales(state = {}) {
  return [...nppLegacySales(state).filter(sale => !sale.legacy_baseline), ...nppReportablePickups(state)]
    .filter(sale => sale.quantity > 0)
    .map(sale => ({ ...sale, reporting_month: dateMonthKey(
      [sale.sold_date, sale.sale_date, sale.transaction_date].find(value => String(value ?? "").trim()) || ""
    ) }));
}

// Prepared copy uses the same old/new company sales as Ghi nhận KD.
// Reading this projection never migrates deals or applies a stock movement.
function cdccNppSalesQuantities(state = {}, visibleRows = [], stockDeals = visibleRows) {
  const keys = [...new Set(visibleRows.map(groupKey))];
  const visibleDealIds = new Set(visibleRows.map(row => String(row.id || row.row_id || "")).filter(Boolean));
  const stored = new Map((state.businessNppGroupQuantities || []).map(record => [record.groupKey, record]));
  const stockDealsByGroup = new Map();
  for (const deal of stockDeals) {
    const key = groupKey(deal);
    if (!stockDealsByGroup.has(key)) stockDealsByGroup.set(key, []);
    stockDealsByGroup.get(key).push(deal);
  }
  const legacy = nppLegacySales(state), companyByGroup = new Map();
  for (const sale of nppCompanySales(state)) {
    if (!companyByGroup.has(sale.groupKey)) companyByGroup.set(sale.groupKey, []);
    companyByGroup.get(sale.groupKey).push(sale);
  }
  return keys.map(key => {
    const record = stored.get(key) || {}, totals = pickupSalesTotals(record);
    const actualByMonth = {}, stockByMonth = {}, dealActualById = Object.create(null);
    const legacyQuantity = legacy.filter(sale => sale.groupKey === key)
      .reduce((sum, sale) => sum + Math.max(0, sale.quantity), 0);
    for (const sale of companyByGroup.get(key) || []) {
      const month = sale.reporting_month;
      if (!month) continue;
      actualByMonth[month] = (actualByMonth[month] || 0) + sale.quantity;
      // Keep accepted history attached to its original deal. Pickups belong
      // to the NPP/product pair and must never be assigned to a hospital.
      if (visibleDealIds.has(sale.source_business_id) && sale.id.startsWith("npp-legacy:")) {
        const dealMonths = dealActualById[sale.source_business_id] ||= {};
        dealMonths[month] = (dealMonths[month] || 0) + sale.quantity;
      }
      // Only reconstruct deductions backed by a lot. This is arithmetic on the
      // display copy; it does not write to inventory or deduct anything again.
      if (sale.stock_row_id) stockByMonth[month] = (stockByMonth[month] || 0) + sale.quantity;
    }
    const reentered = pickupsFor(record).filter(pickup => !pickup.deleted_at && pickup.stock_tracking === "already-deducted-v1")
      .reduce((sum, pickup) => sum + (Number(pickup.quantity) || 0), 0);
    const planned = pickupsFor(record, "planned").filter(pickup => !pickup.deleted_at);
    const deals = stockDealsByGroup.get(key);
    return { groupKey: key, quantity: totals.quantity,
      stock_balance: deals ? nppStockBalance(record, deals, nppHistoricalQuantity) : null,
      legacy_sold_quantity: legacyQuantity, sold_quantity: Math.max(legacyQuantity, reentered) + totals.quantity - reentered,
      actual_by_month: actualByMonth, stock_restoration_by_month: stockByMonth,
      deal_actual_by_id: { ...dealActualById },
      undated_quantity: totals.undatedQuantity,
      planned_pickups: planned.map(pickup => ({ id: pickup.id, ...plannedPickupRange(pickup), quantity: Number(pickup.quantity) || 0 })),
      planned_quantity: planned.reduce((sum, pickup) => sum + (Number(pickup.quantity) || 0), 0) };
  });
}

module.exports = { nppCompanySales, nppReportablePickups, nppLegacySales, cdccNppSalesQuantities, pickupUnitPrice, plannedPickupRange, pickupSalesTotals, nppPickupSales, pickupFields, pickupsFor, pickupTotal, validDate, preparePickup, preparePickupArchive, archivedPickups };
