"use strict";

const CDCC_ACTIVITY_MODULES = new Set([
  "cdccConfigs", "cdccForecasts", "cdccForecastMeta", "cdccSalesHistory", "cdccAssignments", "cdccYears"
]);

const text = value => ["string", "number"].includes(typeof value) ? String(value).trim() : "";
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const month = value => /^\d{4}-(0[1-9]|1[0-2])$/.test(text(value)) ? text(value) : "";
const records = value => Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
// Identity enrichment must never make a successfully saved business change fail.
const loadRecords = loader => {
  try { return records(loader?.()); } catch { return []; }
};

function parseCdccActivityKey(value = "") {
  let key = text(value);
  try { key = decodeURIComponent(key); } catch {}
  const parts = key.split("::");
  if (parts[0] === "cdccBalanceStatus") {
    return { productKey: parts.slice(2).join("::"), periodStart: month(parts[1]) };
  }
  if (parts[0] === "cdccProductNote") return { productKey: parts.slice(1).join("::") };
  const owner = parts.at(-1) === "admin" ? "admin" : "qldb";
  const fields = owner === "admin" ? parts.slice(0, -1) : parts;
  const rolling = fields[1] === "product-rolling";
  const forecastMonth = month(fields.at(-1));
  if (forecastMonth && fields.length === (rolling ? 4 : 5)) {
    return {
      productKey: fields[0], rowId: fields[rolling ? 2 : 3], month: forecastMonth, owner,
      ...(rolling ? {} : { periodStart: month(fields[1]), periodEnd: month(fields[2]) })
    };
  }
  return {
    productKey: fields[0] || "",
    ...(fields.length === 3 ? { periodStart: month(fields[1]), periodEnd: month(fields[2]) } : {})
  };
}

function activityEntryIdentity(entry = {}) {
  return `${entry.collection || "rows"}::${entry.id || ""}`;
}

function cdccActivityRowDetails(row = {}) {
  const first = (...keys) => keys.map(key => row[key]).find(value =>
    ["string", "number"].includes(typeof value) && String(value).trim() !== "");
  // Keep recorded values only; do not recalculate historical quantities or progress using today's data.
  return Object.fromEntries(Object.entries({
    region: first("khu_vuc", "region"),
    startDate: first("ngay_tt", "sign_date", "transaction_date", "start_date"),
    endDate: first("ngay_ket_thuc", "end_date", "valid_until"),
    manager: first("qldb", "staff_name", "manager"),
    targetQuantity: first("sltt", "quantity", "target_quantity"),
    deliveredQuantity: first("sldb", "delivered_quantity"),
    remainingQuantity: first("slcl", "remaining_quantity"),
    progress: first("sales_progress", "progress"),
    sourceType: first("source_type", "sourceKey")
  }).filter(([, value]) => value !== undefined));
}

// Lazily resolve identities only for the changed entries, never for the log list.
function createCdccActivityContextResolver({ getProducts, getRows, configs = {}, assignments = {} } = {}) {
  let products;
  let rows;
  const getProductList = () => products ||= loadRecords(getProducts);
  const resolveProduct = key => {
    if (!key) return null;
    const list = getProductList();
    const exact = list.filter(item => [item.productKey, item.productId, item.productCode].includes(key));
    if (exact.length) return exact.length === 1 ? exact[0] : null;
    const matches = list.filter(item => Array.isArray(item.aliases) && item.aliases.includes(key));
    return matches.length === 1 ? matches[0] : null;
  };
  const sameProduct = (key, product) => Boolean(product && resolveProduct(key) === product);

  return (moduleName, entry = {}, resolution = "snapshot") => {
    if (!CDCC_ACTIVITY_MODULES.has(moduleName)) return null;
    if (moduleName === "cdccYears") return { scope: "global", resolution };
    const value = object(entry.value);
    const parsed = parseCdccActivityKey(entry.id || value.__auditKey);
    const productKey = text(value.productKey || value.product_key || value.product_id || parsed.productKey);
    const product = resolveProduct(productKey);
    const assignment = object(object(assignments)[productKey]);
    const context = {
      ...parsed,
      productKey,
      productName: text(value.productName || value.product_name || product?.productName || assignment.productName),
      productCode: text(value.productCode || value.product_code || product?.productCode),
      resolution
    };
    if (parsed.rowId === "__product_total__") {
      context.rowLabel = "Tổng dự đoán sản phẩm";
    } else if (parsed.rowId) {
      const configuredRows = Object.entries(object(configs)).flatMap(([key, rawConfig]) => {
        const config = object(rawConfig);
        const configProductKey = text(config.product_key || config.productKey || config.product_id || key.split("::")[0]);
        if (configProductKey !== productKey && !sameProduct(configProductKey, product)) return [];
        const configPeriod = parseCdccActivityKey(key);
        if (["periodStart", "periodEnd"].some((field, index) => {
          const period = text(config[index ? "period_end" : "period_start"] || configPeriod[field]);
          return parsed[field] && period && parsed[field] !== period;
        })) return [];
        return [...records(config.rows), ...records(config.proposal_rows)]
          .filter(row => text(row.cdcc_row_id || row.id) === parsed.rowId);
      });
      if (!configuredRows.length) rows ||= loadRecords(getRows);
      const sourceRows = configuredRows.length ? [] : rows.filter(row => Array.isArray(row.rowIds) && row.rowIds.includes(parsed.rowId) &&
        (row.productKey === productKey || sameProduct(row.productKey || row.productName, product)));
      const candidates = configuredRows.length ? configuredRows : sourceRows;
      const labels = candidates.map(row => ({
        rowLabel: text(row.rowLabel || row.customer_name || row.customerName || row.customer || row.dia_ban || row.name),
        hospitalName: text(row.hospital_name || row.hospitalName),
        sourceSheet: text(row.source_sheet || row.sourceSheet),
        sourceRow: text(row.source_row || row.sourceRow)
      }));
      const unique = [...new Map(labels.map(label => [JSON.stringify(label), label])).values()];
      if (unique.length === 1) Object.assign(context, unique[0]);
      const details = [...new Map(candidates.map(row => {
        const detail = cdccActivityRowDetails(row);
        return [JSON.stringify(detail), detail];
      })).values()];
      if (details.length === 1) context.rowDetails = details[0];
    }
    return Object.fromEntries(Object.entries(context).filter(([, item]) => item !== ""));
  };
}

function cdccActivityContextsForLog(log = {}, resolveContext) {
  if (!CDCC_ACTIVITY_MODULES.has(log.moduleName)) return {};
  const contexts = {};
  const snapshots = new Set();
  for (const data of [log.beforeData, log.afterData]) {
    for (const key of ["added", "updated", "removed"]) {
      for (const entry of Array.isArray(data?.[key]) ? data[key] : []) {
        const identity = activityEntryIdentity(entry);
        const stored = Object.keys(object(entry.context)).length > 0;
        if (!stored && snapshots.has(identity)) continue;
        let context = stored ? entry.context
          : resolveContext(log.moduleName, entry, "current");
        if (stored && log.moduleName === "cdccForecasts" && context.productKey && context.rowId && !context.rowDetails) {
          const current = resolveContext(log.moduleName, entry, "current");
          if (current?.productKey === context.productKey && current.rowId === context.rowId && current.rowDetails) {
            context = { ...context, rowDetails: current.rowDetails, rowDetailsResolution: "current" };
          }
        }
        if (context) contexts[identity] = context;
        if (stored) snapshots.add(identity);
      }
    }
  }
  return contexts;
}

const CDCC_OPERATION_LABELS = {
  balance: "Bấm nút Cân đối",
  balance_update: "Cập nhật kết quả cân đối",
  forecast: "Điều chỉnh CDCC",
  status: "Đổi trạng thái sản phẩm",
  status_save: "Lưu lại trạng thái sản phẩm",
  note: "Sửa ghi chú sản phẩm",
  config: "Điều chỉnh các dòng CDCC",
  sales_history: "Cập nhật lịch sử bán hàng CDCC",
  assign: "Phân quyền sản phẩm",
  unassign: "Bỏ phân quyền sản phẩm",
  years: "Cập nhật năm CDCC",
  metadata: "Cập nhật ghi chú / trạng thái CDCC",
  source_sync: "Đồng bộ CDCC theo dữ liệu nguồn"
};

function cdccOperation(codes, basis) {
  const unique = [...new Set(codes)].filter(code => Object.hasOwn(CDCC_OPERATION_LABELS, code));
  return unique.length ? { codes: unique, label: unique.map(code => CDCC_OPERATION_LABELS[code]).join("; "), basis } : null;
}

// Use server routes and actual changed fields, never a client-supplied action label.
// A legacy value difference identifies what changed, not necessarily which button was clicked.
function cdccActivityOperation(log = {}) {
  if (!CDCC_ACTIVITY_MODULES.has(log.moduleName) && log.moduleName !== "cdcc") return null;
  if (["error", "login", "view"].includes(log.actionGroup) ||
      ["sync_anomaly", "system_error"].includes(log.action) || Number(log.statusCode || 0) >= 400) return null;
  const stored = object(log.operation || log.afterData?.operation);
  if (Array.isArray(stored.codes) && ["request", "changes"].includes(stored.basis)) {
    const operation = cdccOperation(stored.codes, stored.basis);
    if (operation) return operation;
  }
  const pathName = text(log.requestPath).split("?")[0];
  const method = text(log.requestMethod).toUpperCase();
  if (method && !["POST", "PUT", "PATCH", "DELETE"].includes(method)) return null;
  const before = object(log.beforeData);
  const after = object(log.afterData);
  const entries = [...records(before.removed), ...records(before.updated), ...records(after.added), ...records(after.updated)];
  const fields = new Set(entries.flatMap(entry => [
    ...(Array.isArray(entry.changedFields) ? entry.changedFields : []), ...Object.keys(object(entry.value))
  ]));
  const request = object(after.request);
  if (pathName && !pathName.startsWith("/api/cdcc")) return cdccOperation(["source_sync"], "request");
  if (pathName === "/api/cdcc/balance-status" && log.moduleName === "cdccForecastMeta") {
    return cdccOperation(["balance"], "request");
  }
  // Saving a balance can also clean up obsolete forecast/config records. Do not call those manual edits.
  if (pathName === "/api/cdcc/balance-status") return cdccOperation(["source_sync"], "request");
  if (pathName === "/api/cdcc/product-meta" && log.moduleName === "cdccForecastMeta") {
    if (request.changeType === "note") return cdccOperation(["note"], "request");
    if (request.changeType === "status") {
      return cdccOperation([fields.has("manualStatus") || fields.has("manualStatusLabel") ? "status" : "status_save"], "request");
    }
  }
  if (log.moduleName === "cdccAssignments" || ["cdcc_row_assigned", "cdcc_row_unassigned"].includes(log.action)) {
    const unassigned = ["unassign", "cdcc_row_unassigned"].includes(log.action) ||
      (pathName === "/api/cdcc/assignment" && Object.hasOwn(request, "assignedUsername") && !text(request.assignedUsername));
    return cdccOperation([unassigned ? "unassign" : "assign"], pathName === "/api/cdcc/assignment" ? "request" : "changes");
  }
  if (log.moduleName === "cdccForecasts") return cdccOperation(["forecast"], "changes");
  // The server supplies this evidence from the same successful state write, not
  // from a client action label or a nearby log's timestamp. Keep config-only
  // edits distinct, and leave old config logs without this evidence unchanged.
  if (log.moduleName === "cdccConfigs" && pathName === "/api/cdcc" && log.forecastSaved === true) {
    return cdccOperation(["forecast"], "request");
  }
  if (log.moduleName === "cdccConfigs") return cdccOperation(["config"], "changes");
  if (log.moduleName === "cdccSalesHistory") return cdccOperation(["sales_history"], "changes");
  if (log.moduleName === "cdccYears") return cdccOperation(["years"], "changes");
  if (log.moduleName === "cdccForecastMeta") {
    const codes = [];
    if (fields.has("manualStatus") || fields.has("manualStatusLabel")) codes.push("status");
    else if (fields.has("manualStatusUpdatedAt") || fields.has("manualStatusUpdatedBy")) codes.push("status_save");
    if (fields.has("note")) codes.push("note");
    if (entries.some(entry => text(entry.id || entry.value?.__auditKey).startsWith("cdccBalanceStatus::"))) codes.push("balance_update");
    return cdccOperation(codes.length ? codes : ["metadata"], "changes");
  }
  return null;
}

module.exports = { CDCC_ACTIVITY_MODULES, parseCdccActivityKey, createCdccActivityContextResolver, cdccActivityContextsForLog, cdccActivityOperation };
