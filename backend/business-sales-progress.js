"use strict";

// Sales owns progress. The prepared Business snapshot computes it once per
// source revision/day; Sales and CRM consume copies of that same snapshot.
// These legacy Sales readers preserve imported date/quantity aliases. The
// regression suite compares their result with the Sales draft calculation.
const day = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh",
  year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
function createReader(today = day()) {
const importAliasCache = new Map();
const CDCC_START_DATE_FIELDS = [
  "official_start_date",
  "expected_start_date",
  "ngay_tt",
  "sign_date",
  "transaction_date",
  "start_date",
  "bid_close_date",
  "expected_result_date"
];

const CDCC_END_DATE_FIELDS = [
  "official_end_date",
  "expected_end_date",
  "ngay_ket_thuc",
  "ngayKetThuc",
  "end_date",
  "endDate",
  "contract_end",
  "contract_end_date",
  "expiry_date",
  "expired_date",
  "valid_until",
  "validUntil",
  "expected_end_date",
  "expected_result_date",
  "thoi_gian_ket_thuc",
  "den_ngay"
];

const CDCC_END_DATE_ALIASES = [
  "Ngày kết thúc",
  "Ngày KT",
  "Ngày hết hiệu lực",
  "Ngày hết hiệu lực HĐ",
  "Ngày hết hiệu lực hợp đồng",
  "Ngày dự kiến hết hiệu lực",
  "Ngày kết thúc hợp đồng",
  "Thời gian kết thúc",
  "Đến ngày",
  "Hiệu lực đến",
  "Hạn hiệu lực",
  "HSD hợp đồng",
  "End date",
  "Valid until",
  "Contract end date"
];

const EXECUTION_PROGRESS_LABELS = [
  "Rất tốt",
  "Đạt",
  "Chú ý",
  "Rất chậm"
];

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function toNumber(value) {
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

function formatPercent(value) {
  return `${Math.round(Number(value || 0) * 100)}%`;
}

function excelSerialDateValue(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 20000 || number > 80000) return "";
  const date = new Date(Math.round((number - 25569) * 86400 * 1000));
  if (Number.isNaN(date.getTime())) return "";
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0")
  ].join("-");
}

function dateValue(value) {
  if (!value) return "";
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return [
      value.getFullYear(),
      String(value.getMonth() + 1).padStart(2, "0"),
      String(value.getDate()).padStart(2, "0")
    ].join("-");
  }

  const text = String(value).trim().replace(/\s*([\/.-])\s*/g, "$1");
  if (!text) return "";
  const excelSerial = excelSerialDateValue(text);
  if (excelSerial) return excelSerial;

  const isoLike = text.match(/^(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})/);
  if (isoLike) {
    return `${isoLike[1]}-${isoLike[2].padStart(2, "0")}-${isoLike[3].padStart(2, "0")}`;
  }

  const parts = text.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})$/);
  if (parts) {
    const first = Number(parts[1]);
    const second = Number(parts[2]);
    const year = parts[3].length === 2 ? `20${parts[3]}` : parts[3];
    const looksLikeUsDate = second > 12 && first <= 12;
    const month = looksLikeUsDate ? first : second;
    const day = looksLikeUsDate ? second : first;
    const date = new Date(Number(year), month - 1, day);

    if (
      date.getFullYear() !== Number(year) ||
      date.getMonth() !== month - 1 ||
      date.getDate() !== day
    ) {
      return text;
    }

    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  const direct = new Date(text);
  if (!Number.isNaN(direct.getTime())) {
    return [
      direct.getFullYear(),
      String(direct.getMonth() + 1).padStart(2, "0"),
      String(direct.getDate()).padStart(2, "0")
    ].join("-");
  }

  return text;
}

function dateLikeValue(value) {
  if (!cdccHasValue(value)) return "";
  if (value instanceof Date && !Number.isNaN(value.getTime())) return dateValue(value);

  const text = String(value).trim().replace(/\s*([\/.-])\s*/g, "$1");
  if (!text) return "";
  if (/^\d{4}[\/.-]\d{1,2}[\/.-]\d{1,2}/.test(text)) return dateValue(text);
  if (/^\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}$/.test(text)) return dateValue(text);

  return excelSerialDateValue(text);
}

function cdccHasValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function cdccFirstFilled(row, fields = []) {
  const field = fields.find(name => cdccHasValue(row?.[name]));
  return field ? row[field] : "";
}

function cdccDateFromRow(row, fields = [], aliases = []) {
  const direct = cdccFirstFilled(row, fields);
  const directDate = dateLikeValue(direct);
  if (directDate) return directDate;

  const aliasValue = aliases.length ? rowValue(row, aliases) : "";
  const aliasDate = dateLikeValue(aliasValue);
  if (aliasDate) return aliasDate;

  if (row?.raw_source_row) {
    const rawAliasValue = aliases.length ? rowValue(row.raw_source_row, aliases) : "";
    const rawAliasDate = dateLikeValue(rawAliasValue);
    if (rawAliasDate) return rawAliasDate;
  }

  return "";
}

function rowValue(row, aliases) {
  const normalizedAliases = normalizedImportAliases(aliases);
  const lookup = row?.__field_lookup;
  if (lookup?.exact) {
    for (const alias of normalizedAliases) {
      if (lookup.exact.has(alias)) return importLookupValue(lookup.exact.get(alias));
    }
    const looseEntry = lookup.loose.find(([normalizedKey]) =>
      normalizedAliases.some(alias =>
        normalizedKey.includes(alias) ||
        (normalizedKey.length >= 5 && alias.includes(normalizedKey))
      )
    );
    return looseEntry ? importLookupValue(looseEntry[1]) : "";
  }

  const entry = Object.entries(row).find(([key]) => normalizedAliases.includes(normalizeText(key)));
  if (entry) return importLookupValue(entry[1]);

  const looseEntry = Object.entries(row).find(([key]) => {
    const normalizedKey = normalizeText(key);
    return normalizedAliases.some(alias =>
      normalizedKey.includes(alias) ||
      (normalizedKey.length >= 5 && alias.includes(normalizedKey))
    );
  });

  return looseEntry ? importLookupValue(looseEntry[1]) : "";
}

function importLookupValue(value) {
  return value === null || value === undefined ? "" : String(value).trim();
}

function normalizedImportAliases(aliases = []) {
  const cacheKey = aliases.join("\u001f");
  if (!importAliasCache.has(cacheKey)) {
    importAliasCache.set(cacheKey, aliases.map(normalizeText));
  }
  return importAliasCache.get(cacheKey);
}

function businessExpectedStartDate(row = {}) {
  return dateValue(row?.expected_start_date || row?.planned_start_date || "");
}

function businessExpectedEndDate(row = {}) {
  return dateValue(row?.expected_end_date || row?.planned_end_date || "");
}

function businessOfficialStartDate(row = {}) {
  return dateValue(row?.official_start_date || row?.actual_start_date || "");
}

function businessOfficialEndDate(row = {}) {
  return dateValue(row?.official_end_date || row?.actual_end_date || "");
}

function businessLegacyStartDate(row = {}) {
  return dateValue(row?.sign_date || row?.transaction_date || row?.start_date || row?.ngay_tt || "");
}

function businessEffectiveStartDate(row = {}) {
  return businessOfficialStartDate(row) || businessExpectedStartDate(row) || businessLegacyStartDate(row);
}

function cdccSourceEndDate(row) {
  // Keep converted tender schedules consistent with the frontend, including clears.
  if (row?.moved_from_tab === "tenders" && row.date_schedule_phase === "expected" &&
      Object.prototype.hasOwnProperty.call(row, "expected_end_date")) {
    return businessOfficialEndDate(row) || dateValue(row.expected_end_date);
  }
  return businessOfficialEndDate(row) ||
    businessExpectedEndDate(row) ||
    cdccDateFromRow(row, CDCC_END_DATE_FIELDS, CDCC_END_DATE_ALIASES) ||
    dateLikeValue(row?.summary) ||
    dateLikeValue(row?.raw_source_row && rowValue(row.raw_source_row, ["Trích yếu"]));
}

function isExcelFormulaOrError(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  if (text.startsWith("=")) return true;
  return ["#name?", "#value!", "#ref!", "#div/0!", "#n/a", "#num!", "#null!"].includes(text.toLowerCase());
}

function usableImportedValue(value) {
  return isExcelFormulaOrError(value) ? "" : value;
}

function computedExecutionRemaining(quantity, deliveredQuantity, importedRemaining) {
  if (cdccHasValue(importedRemaining) && !isExcelFormulaOrError(importedRemaining)) {
    const remaining = toNumber(importedRemaining);
    return remaining >= 0 ? remaining : "";
  }

  if (!cdccHasValue(quantity) || !cdccHasValue(deliveredQuantity)) return "";
  const remaining = toNumber(quantity) - toNumber(deliveredQuantity);
  return remaining >= 0 ? remaining : "";
}

function isNoOrderProgressLabel(value) {
  return /^chua dat \d+ ngay$/.test(normalizeText(value));
}

function isExecutionProgressLabel(value) {
  const normalized = normalizeText(value);
  return EXECUTION_PROGRESS_LABELS.some(label => normalizeText(label) === normalized) || isNoOrderProgressLabel(value);
}

function executionProgressLabel(progressRatio) {
  const ratio = Number(progressRatio);
  if (!Number.isFinite(ratio) || ratio <= 0) return "Rất chậm";
  if (ratio >= 1) return "Rất tốt";
  if (ratio >= 0.8) return "Đạt";
  if (ratio > 0.5) return "Chú ý";
  return "Rất chậm";
}

function normalizeExecutionProgressLabel(value) {
  const normalized = normalizeText(value);
  const noOrderMatch = normalized.match(/^chua dat (\d+) ngay$/);
  if (noOrderMatch) return `Chưa đặt ${noOrderMatch[1]} ngày`;
  if (/^chua dat \d+$/.test(normalized)) return "";

  const labels = Object.fromEntries([
    ...EXECUTION_PROGRESS_LABELS.map(label => [normalizeText(label), label]),
    [normalizeText("nghiêm trọng"), "Rất chậm"]
  ]);
  return labels[normalized] || String(value || "").trim();
}

function executionProgressLabelFromValue(value) {
  const text = String(usableImportedValue(value) || "").trim();
  if (!text) return "";
  if (/^chua dat \d+$/.test(normalizeText(text))) return "";
  const normalizedLabel = normalizeExecutionProgressLabel(text);
  if (isExecutionProgressLabel(normalizedLabel)) return normalizedLabel;
  if (!/\d/.test(text)) return normalizedLabel;

  const number = toNumber(text);
  const ratio = text.includes("%") || number > 1 ? number / 100 : number;
  return executionProgressLabel(ratio);
}

function executionNoOrderElapsedDays(startDate) {
  const elapsedDays = daysSince(startDate);
  return elapsedDays === null ? null : Math.max(0, elapsedDays);
}

function executionNoOrderProgressLabel(startDate) {
  const elapsedDays = executionNoOrderElapsedDays(startDate);
  return elapsedDays === null ? "" : `Chưa đặt ${elapsedDays} ngày`;
}

function executionElapsedRatio(startDate, endDate) {
  const start = localDateFromValue(startDate);
  const end = localDateFromValue(endDate);
  if (!start || !end) return null;

  const totalMs = end - start;
  if (totalMs <= 0) return null;

  const elapsedMs = Math.max(0, Math.min(totalMs, startOfToday() - start));
  return elapsedMs / totalMs;
}

function computedExecutionProgress(quantity, deliveredQuantity, remainingQuantity, startDate = "", endDate = "") {
  if (!cdccHasValue(quantity) || toNumber(quantity) <= 0) return "";
  if (cdccHasValue(remainingQuantity) && toNumber(remainingQuantity) <= 0) return "Rất tốt";

  if (!cdccHasValue(deliveredQuantity) || toNumber(deliveredQuantity) <= 0) {
    return executionNoOrderProgressLabel(startDate) || "Rất chậm";
  }

  const soldRatio = Math.max(0, toNumber(deliveredQuantity) / toNumber(quantity));
  const elapsedRatio = executionElapsedRatio(startDate, endDate);
  if (elapsedRatio === null) return "";
  if (elapsedRatio <= 0) return "Rất tốt";

  return executionProgressLabel(soldRatio / elapsedRatio);
}

function splitExecutionStatusProgress(value) {
  const text = String(usableImportedValue(value) || "").trim();
  const match = text.match(/^(.*?)(?:\s*[-–]\s*)(\d{1,3}(?:[.,]\d+)?%)$/);
  if (!match) return { status: text, progress: "" };
  return {
    status: match[1].trim() || text,
    progress: match[2].replace(",", ".")
  };
}

function executionProgressOnly(value) {
  return splitExecutionStatusProgress(value).progress;
}

function businessExecutionQuantity(row) {
  return cdccHasValue(row?.quantity) ? row.quantity : row?.sltt;
}

function businessExecutionDelivered(row) {
  return cdccHasValue(row?.delivered_quantity) ? row.delivered_quantity : row?.sldb;
}

function businessExecutionRemaining(row) {
  if (cdccHasValue(row?.remaining_quantity) && !isExcelFormulaOrError(row.remaining_quantity)) return row.remaining_quantity;
  if (cdccHasValue(row?.slcl)) return row.slcl;
  if (cdccHasValue(row?.remaining_qty)) return row.remaining_qty;
  return computedExecutionRemaining(businessExecutionQuantity(row), businessExecutionDelivered(row), "");
}

function businessExecutionStartDate(row) {
  return businessEffectiveStartDate(row) ||
    cdccDateFromRow(row, CDCC_START_DATE_FIELDS, ["Ngày ký", "Ngày TT", "Ngày bắt đầu"]) ||
    "";
}

function businessExecutionProgressStartDate(row) {
  return businessExecutionStartDate(row) || row?.imported_at || row?.created_at || row?.updated_at || "";
}

function businessExecutionProgress(row) {
  const deliveredQuantity = businessExecutionDelivered(row);
  if (!cdccHasValue(deliveredQuantity) || toNumber(deliveredQuantity) <= 0) {
    const noOrderProgress = executionNoOrderProgressLabel(businessExecutionProgressStartDate(row));
    if (noOrderProgress) return noOrderProgress;
  }

  const computedProgress = computedExecutionProgress(
    businessExecutionQuantity(row),
    deliveredQuantity,
    businessExecutionRemaining(row),
    businessExecutionStartDate(row),
    cdccSourceEndDate(row)
  );
  if (computedProgress) return computedProgress;

  const importedProgress = usableImportedValue(row?.sales_progress) || executionProgressOnly(row?.status);
  return executionProgressLabelFromValue(importedProgress);
}

function businessExecutionImportedProgressPercent(row) {
  const rawProgress = executionProgressOnly(row?.status) || usableImportedValue(row?.sales_progress);
  const match = String(rawProgress || "").match(/(\d{1,3}(?:[.,]\d+)?%)/);
  return match ? match[1].replace(",", ".") : "";
}

function businessExecutionProgressRatio(row) {
  const quantity = toNumber(businessExecutionQuantity(row));
  if (!Number.isFinite(quantity) || quantity <= 0) return null;

  const deliveredRaw = businessExecutionDelivered(row);
  const delivered = cdccHasValue(deliveredRaw) ? Math.max(0, toNumber(deliveredRaw)) : 0;
  const soldRatio = delivered / quantity;
  const remaining = businessExecutionRemaining(row);
  if (cdccHasValue(remaining) && toNumber(remaining) <= 0) return Math.max(1, soldRatio);

  const elapsedRatio = executionElapsedRatio(businessExecutionStartDate(row), cdccSourceEndDate(row));
  if (elapsedRatio === null) return soldRatio;
  if (elapsedRatio <= 0) return soldRatio > 0 ? 1 : 0;
  return soldRatio / elapsedRatio;
}

function businessExecutionProgressPercentText(row) {
  const ratio = businessExecutionProgressRatio(row);
  if (ratio !== null && Number.isFinite(ratio)) return formatPercent(Math.max(0, ratio));
  return businessExecutionImportedProgressPercent(row);
}

function businessSyncQuantity(row) {
  return cdccHasValue(row?.quantity) ? row.quantity : row?.sltt;
}

function businessSyncDelivered(row) {
  return cdccHasValue(row?.delivered_quantity) ? row.delivered_quantity : row?.sldb;
}

function localDateFromValue(value) {
  const match = dateValue(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
}
function startOfToday() { return localDateFromValue(today); }
function daysSince(value) {
  const start = localDateFromValue(value);
  return start ? Math.round((startOfToday() - start) / 86400000) : null;
}
return source => {
  // Match the quantity normalization performed by Sales before it renders.
  const quantity = toNumber(businessSyncQuantity(source));
  const delivered = toNumber(businessSyncDelivered(source));
  const row = { ...source, quantity, delivered_quantity: delivered,
    remaining_quantity: Math.max(0, quantity - delivered) };
  return { label: businessExecutionProgress(row) || "-",
    percentText: businessExecutionProgressPercentText(row), ratio: businessExecutionProgressRatio(row) };
};
}
function prepareSalesProgress(plan, rowId, today = day()) {
  const read = createReader(today), entries = [];
  for (const tab of ["executing", "npp"]) for (const row of plan[tab] || []) {
    entries.push({ tab, id: rowId(row), sourceUpdatedAt: String(row.updated_at || ""), ...read(row) });
  }
  return { version: 1, day: today, entries };
}
module.exports = { createReader, prepareSalesProgress, day };
