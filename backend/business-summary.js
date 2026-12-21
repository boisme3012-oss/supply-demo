"use strict";

const { nppReportablePickups } = require("./npp-pickups");
const { dateDayKey, dateMonthKey } = require("./business-report-dates");

// New NPP hospital deliveries carry this server-owned marker. Unmarked records
// are pre-transition sales: keep their original reporting dates, quantities and prices.
// Do not infer the transition from sold_date (new deliveries can be backdated).
const NPP_HOSPITAL_DELIVERY_BASIS = "npp-hospital-delivery-v1";

const SALES_TABS = ["executing", "npp", "dealers"];
const TENDER_TABS = ["tenders", "upcoming", "planned"];
const TAB_LABELS = {
  executing: "Quản lí địa bàn",
  npp: "NPP",
  dealers: "Đại lý",
  tenders: "Dự thầu",
  upcoming: "Sắp dự thầu",
  planned: "Dự kiến thầu"
};

function cleanText(value) {
  return value === null || value === undefined ? "" : String(value).trim();
}

function firstValue(...values) {
  return values.find(value => cleanText(value)) ?? "";
}

function numericValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const text = cleanText(value);
  if (!text) return 0;
  const normalized = text
    .replace(/\s/g, "")
    .replace(/\.(?=\d{3}(?:\D|$))/g, "")
    .replace(/,(?=\d{1,2}(?:\D|$))/g, ".")
    .replace(/[^\d.-]/g, "");
  const number = Number(normalized);
  return Number.isFinite(number) ? number : 0;
}

function vietnamMonthKey(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit"
  }).formatToParts(value);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}`;
}

function normalizeMonthKey(value, fallbackDate = new Date()) {
  const text = cleanText(value);
  const match = text.match(/^(\d{4})-(\d{2})$/);
  if (match && Number(match[2]) >= 1 && Number(match[2]) <= 12) return text;
  return vietnamMonthKey(fallbackDate);
}

function normalizeDayKey(value) {
  const dayKey = dateDayKey(value);
  const match = dayKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? dayKey
    : "";
}

function dateSortValue(value) {
  const parsed = Date.parse(cleanText(value));
  if (Number.isFinite(parsed)) return parsed;
  const text = cleanText(value);
  const match = text.match(/^(\d{1,2})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(\d{2,4})$/);
  if (!match) return 0;
  const year = Number(match[3].length === 2 ? `20${match[3]}` : match[3]);
  return new Date(year, Number(match[2]) - 1, Number(match[1])).getTime();
}

function rowId(row = {}, tab = "") {
  const explicitId = firstValue(row.id, row.row_id, row.record_id);
  if (explicitId) return cleanText(explicitId);
  return [tab, row.source_sheet, row.source_row, row.product_name, row.customer, row.dealer]
    .map(cleanText)
    .filter(Boolean)
    .join("|");
}

function rowProductName(row = {}) {
  return cleanText(firstValue(
    row.product_name,
    row.product,
    row.item_name,
    row.brand_name,
    row.standard_name,
    row.ten_hang
  ));
}

function rowCustomerName(row = {}, tab = "") {
  if (tab === "dealers") {
    return cleanText(firstValue(row.dealer, row.dealer_name, row.partner, row.customer, row.area));
  }
  return cleanText(firstValue(
    row.customer,
    row.customer_name,
    row.area,
    row.npp_name,
    row.dealer_name,
    row.dia_ban
  ));
}

function rowManagerName(row = {}) {
  return cleanText(firstValue(row.staff_name, row.manager, row.salesperson, row.owner_name));
}

function rowTenderUnit(row = {}) {
  return cleanText(firstValue(row.unit, row.partner, row.supplier, row.tender_unit));
}

function rowWinningPrice(row = {}, tab = "") {
  const rawPrice = tab === "npp" ? row.tender_unit_price : row.unit_price;
  const unitPrice = numericValue(rawPrice);
  return unitPrice > 0 ? unitPrice : null;
}

function saleRecordWinningPrice(row = {}, record = {}, tab = "") {
  if (tab !== "dealers") return rowWinningPrice(row, tab);
  const rawPrice = firstValue(
    record.unit_price,
    record.sale_unit_price,
    record.winning_price,
    record.price
  );
  const unitPrice = numericValue(rawPrice);
  return unitPrice > 0 ? unitPrice : null;
}

function rowRegion(row = {}) {
  return cleanText(firstValue(row.region, row.khu_vuc, row.area_region));
}

function rowEnteredAt(row = {}) {
  return cleanText(firstValue(
    row.moved_at,
    row.created_at,
    row.createdAt,
    row.imported_at,
    row.importedAt
  ));
}

function rowEventType(row = {}, tab = "") {
  const movedFrom = cleanText(row.moved_from_tab);
  if (movedFrom) return `Chuyển từ ${TAB_LABELS[movedFrom] || movedFrom}`;
  const source = cleanText(row.source_sheet);
  if (source === "Nhập tay") return "Thêm thủ công";
  return ["tenders", "upcoming", "planned"].includes(tab) ? "Thêm dòng thầu" : "Thêm dòng bán hàng";
}

function summarizeRow(row = {}, tab = "") {
  return {
    id: rowId(row, tab),
    tab,
    tabLabel: TAB_LABELS[tab] || tab,
    eventAt: rowEnteredAt(row),
    eventType: rowEventType(row, tab),
    movedFromTab: cleanText(row.moved_from_tab),
    productName: rowProductName(row),
    customerName: rowCustomerName(row, tab),
    region: rowRegion(row),
    managerName: rowManagerName(row),
    tenderUnit: rowTenderUnit(row),
    sourceSheet: cleanText(row.source_sheet),
    status: cleanText(firstValue(row.status, row.execution_status, row.tender_status))
  };
}

function saleRecordDetail(row = {}, record = {}, tab = "", recordIndex = 0) {
  const quantityRaw = firstValue(record.quantity, record.sold_quantity, record.qty);
  const quantity = numericValue(quantityRaw);
  const unitPrice = saleRecordWinningPrice(row, record, tab);
  const soldDate = cleanText(firstValue(record.sold_date, record.sale_date, record.transaction_date));
  const recordedAt = cleanText(firstValue(record.created_at, record.recorded_at, record.updated_at));
  const parentId = rowId(row, tab);
  return {
    id: cleanText(record.id) || `${parentId || tab}-sale-${recordIndex + 1}`,
    rowId: parentId,
    tab,
    tabLabel: TAB_LABELS[tab] || tab,
    productName: rowProductName(row),
    customerName: rowCustomerName(row, tab),
    region: rowRegion(row),
    managerName: rowManagerName(row),
    tenderUnit: rowTenderUnit(row),
    soldDate,
    recordedAt,
    quantity: quantity > 0 ? quantity : 0,
    unitPrice,
    amount: quantity > 0 && unitPrice !== null ? quantity * unitPrice : null,
    invalidQuantity: !(quantity > 0),
    note: cleanText(record.note),
    recordedBy: cleanText(firstValue(record.recorded_by, record.user, record.created_by)),
    source: cleanText(record.source),
    stockRowId: cleanText(record.stock_row_id),
    stockBatchNumber: cleanText(firstValue(record.stock_batch_number, record.batch_number)),
    stockExpiryDate: cleanText(firstValue(record.stock_expiry_date, record.expiry_date)),
    stockWarehouse: cleanText(firstValue(record.stock_warehouse, record.warehouse)),
    movedFromTender: ["tenders", "upcoming", "planned"].includes(cleanText(row.moved_from_tab))
  };
}

function buildBusinessSummary(state = {}, options = {}) {
  const requestedMonth = normalizeMonthKey(options.month, options.now instanceof Date ? options.now : new Date());
  const day = normalizeDayKey(options.day);
  const month = day ? day.slice(0, 7) : requestedMonth;
  const basis = cleanText(options.basis).toLowerCase() === "recorded" ? "recorded" : "sold";
  const businessPlan = state.businessPlan && typeof state.businessPlan === "object"
    ? state.businessPlan
    : {};
  const records = [];
  const missingSelectedDate = [];
  let scannedSaleRecords = 0;

  const addRecord = detail => {
    scannedSaleRecords += 1;
    const selectedDate = basis === "recorded" ? detail.recordedAt : detail.soldDate;
    const selectedPeriod = detail.source === "npp-pickup" && !detail.soldDate ? "" : day ? dateDayKey(selectedDate) : dateMonthKey(selectedDate);
    if (!selectedPeriod) {
      missingSelectedDate.push({ id: detail.id, rowId: detail.rowId, tab: detail.tab,
        quantity: detail.quantity, missingField: detail.source === "npp-pickup" && !detail.soldDate ? "soldDate" : basis === "recorded" ? "recordedAt" : "soldDate" });
      return;
    }
    if (selectedPeriod === (day || month)) records.push(detail);
  };
  for (const tab of ["executing", "dealers"]) {
    for (const row of Array.isArray(businessPlan[tab]) ? businessPlan[tab] : []) {
      (Array.isArray(row.sales_records) ? row.sales_records : []).forEach((record, index) => addRecord(saleRecordDetail(row, record, tab, index)));
    }
  }
  // Preserve old NPP sales, including archived deals, without rewriting storage.
  // A restored deal can temporarily occur in both lists; report each sale once.
  const seenNppSales = new Set();
  const archivedNpp = (Array.isArray(state.archive?.sales) ? state.archive.sales : [])
    .filter(entry => entry.source_tab === "npp").map(entry => entry.record || {});
  for (const row of [...(Array.isArray(businessPlan.npp) ? businessPlan.npp : []), ...archivedNpp]) {
    (Array.isArray(row.sales_records) ? row.sales_records : []).forEach((record, index) => {
      if (record.deleted_at || record.reporting_basis === NPP_HOSPITAL_DELIVERY_BASIS) return;
      const detail = saleRecordDetail(row, record, "npp", index);
      const key = JSON.stringify([detail.rowId, detail.id]);
      if (seenNppSales.has(key)) return;
      seenNppSales.add(key);
      addRecord({ ...detail, reportingBasis: "legacy-npp-sale" });
    });
  }
  // Original sales own historical quantities/revenue; re-entered copies never add a second sale.
  nppReportablePickups(state).forEach(pickup => addRecord({
    ...saleRecordDetail({ id: pickup.groupKey, product_name: pickup.product_name,
      customer: pickup.unit, unit: pickup.unit, manager: pickup.manager, region: pickup.region }, pickup, "npp"),
    source: "npp-pickup", unitPrice: pickup.unit_price, amount: pickup.unit_price === null ? null : pickup.quantity * pickup.unit_price
  }));

  records.sort((left, right) => {
    const leftDate = basis === "recorded" ? left.recordedAt : left.soldDate;
    const rightDate = basis === "recorded" ? right.recordedAt : right.soldDate;
    return dateSortValue(rightDate) - dateSortValue(leftDate) || left.productName.localeCompare(right.productName, "vi");
  });

  const totalQuantity = records.reduce((sum, record) => sum + record.quantity, 0);
  const totalAmount = records.reduce((sum, record) => sum + (record.amount || 0), 0);
  const uniqueDealIds = new Set(records.map(record => `${record.tab}:${record.rowId}`).filter(Boolean));
  const uniqueProducts = new Set(records.map(record => record.productName).filter(Boolean));
  const uniqueCustomers = new Set(records.map(record => record.customerName).filter(Boolean));
  const dailyMap = new Map();
  records.forEach(record => {
    const date = basis === "recorded" ? record.recordedAt : record.soldDate;
    const dayKey = dateDayKey(date);
    if (!dayKey) return;
    const current = dailyMap.get(dayKey) || { date: dayKey, quantity: 0, count: 0 };
    current.quantity += record.quantity;
    current.count += 1;
    dailyMap.set(dayKey, current);
  });

  const newSalesRows = [];
  const newTenderRows = [];
  const rowMatchesPeriod = row => {
    const enteredAt = rowEnteredAt(row);
    return day ? dateDayKey(enteredAt) === day : dateMonthKey(enteredAt) === month;
  };
  SALES_TABS.forEach(tab => {
    (Array.isArray(businessPlan[tab]) ? businessPlan[tab] : []).forEach(row => {
      if (rowMatchesPeriod(row)) newSalesRows.push(summarizeRow(row, tab));
    });
  });
  TENDER_TABS.forEach(tab => {
    (Array.isArray(businessPlan[tab]) ? businessPlan[tab] : []).forEach(row => {
      if (rowMatchesPeriod(row)) newTenderRows.push(summarizeRow(row, tab));
    });
  });
  const sortRows = (left, right) => dateSortValue(right.eventAt) - dateSortValue(left.eventAt);
  newSalesRows.sort(sortRows);
  newTenderRows.sort(sortRows);

  const detailQuantityTotal = records.reduce((sum, record) => sum + record.quantity, 0);
  return {
    ok: true,
    month,
    day,
    basis,
    generatedAt: new Date().toISOString(),
    definitions: {
      totalQuantity: "QLĐB/Đại lý: các lần ghi bán. NPP: giữ các lần ghi bán trước chuyển đổi; từ cơ chế mới tính theo đợt lấy hàng thực tế, mỗi đợt một lần.",
      totalAmount: "QLĐB: SL bán nhân giá trên dòng. Đại lý: giá của lần bán. NPP: giữ doanh thu ghi bán cũ; đợt lấy hàng thực tế tính SL lấy × đơn giá của chính đợt đó. Chưa có đơn giá thì chưa tính doanh thu.",
      soldBasis: "Phân tháng theo ngày bán; NPP theo ngày lấy hàng. Đợt chưa có ngày chưa được tính vào kỳ.",
      recordedBasis: "Phân tháng theo created_at/recorded_at của từng lần ghi nhận bán.",
      dayFilter: "Khi có ngày, chỉ lấy dữ liệu đúng ngày đó; nếu để trống, lấy toàn bộ tháng.",
      newRows: "Dòng có moved_at, created_at hoặc imported_at thuộc kỳ đang chọn."
    },
    sales: {
      totalQuantity,
      totalAmount,
      recordCount: records.length,
      dealCount: uniqueDealIds.size,
      productCount: uniqueProducts.size,
      customerCount: uniqueCustomers.size,
      records,
      monthly: [{ month, quantity: totalQuantity, count: records.length }],
      daily: [...dailyMap.values()].sort((left, right) => left.date.localeCompare(right.date))
    },
    newRows: {
      salesCount: newSalesRows.length,
      tenderCount: newTenderRows.length,
      sales: newSalesRows,
      tenders: newTenderRows
    },
    quality: {
      scannedSaleRecords,
      missingSelectedDateCount: missingSelectedDate.length,
      invalidQuantityCount: records.filter(record => record.invalidQuantity).length,
      missingWinningPriceCount: records.filter(record => record.unitPrice === null).length,
      missingSelectedDate
    },
    reconciliation: {
      summaryQuantity: totalQuantity,
      detailQuantityTotal,
      matches: totalQuantity === detailQuantityTotal
    }
  };
}

module.exports = {
  NPP_HOSPITAL_DELIVERY_BASIS,
  SALES_TABS,
  TENDER_TABS,
  buildBusinessSummary,
  dateDayKey,
  dateMonthKey,
  normalizeDayKey,
  normalizeMonthKey
};
