"use strict";

function text(value) {
  return String(value ?? "").trim();
}

function number(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(String(value ?? "").replace(/\./g, "").replace(",", ".").replace(/[^\d.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function saleRecordId(record = {}) {
  return text(record.id || record.record_id || record.sale_record_id);
}

function dealDeliveredQuantity(deal = {}) {
  return number(deal.delivered_quantity ?? deal.sldb ?? deal.sold_quantity ?? deal.sold_qty);
}

function stockAvailableQuantity(stockLot = {}) {
  return number(stockLot.quantity ?? stockLot.stock_quantity);
}

function defaultBusinessRowId(row = {}) {
  return text(row.id || row.row_id || row.key || row.source_id);
}

function findRemovedAiApprovalSaleRecords(currentRows = [], nextRows = [], options = {}) {
  const rowId = typeof options.rowId === "function" ? options.rowId : defaultBusinessRowId;
  const nextByRowId = new Map((Array.isArray(nextRows) ? nextRows : [])
    .map(row => [text(rowId(row)), row])
    .filter(([id]) => id));
  const removed = [];

  (Array.isArray(currentRows) ? currentRows : []).forEach(currentRow => {
    const protectedRecords = (Array.isArray(currentRow?.sales_records) ? currentRow.sales_records : [])
      .filter(record =>
        text(record?.source) === "ai_approval" &&
        text(record?.approval_request_id)
      );
    if (!protectedRecords.length) return;
    const currentRowId = text(rowId(currentRow));
    const nextRow = nextByRowId.get(currentRowId);
    const nextRecordIds = new Set((Array.isArray(nextRow?.sales_records) ? nextRow.sales_records : [])
      .map(saleRecordId)
      .filter(Boolean));

    protectedRecords.forEach(record => {
      const recordId = saleRecordId(record);
      if (!nextRow || !recordId || !nextRecordIds.has(recordId)) {
        removed.push({
          approvalId: text(record.approval_request_id),
          recordId,
          rowId: currentRowId
        });
      }
    });
  });

  return removed;
}

function inspectSalesApprovalConsistency({ approval = {}, deal = null, stockLot = null } = {}) {
  const approvalStatus = text(approval.status);
  const appliedSaleRecordId = text(approval.applied?.saleRecordId);
  const records = Array.isArray(deal?.sales_records) ? deal.sales_records : [];
  const recordExists = Boolean(
    appliedSaleRecordId && records.some(record => saleRecordId(record) === appliedSaleRecordId)
  );

  if (approvalStatus === "rolled_back") {
    return {
      status: recordExists ? "rolled_back_record_present" : "consistent",
      consistent: !recordExists,
      canReconcile: false,
      saleRecordId: appliedSaleRecordId,
      recordExists
    };
  }

  if (approvalStatus !== "approved") {
    return {
      status: "not_applicable",
      consistent: true,
      canReconcile: false,
      saleRecordId: appliedSaleRecordId,
      recordExists
    };
  }

  if (!deal) {
    return {
      status: "missing_deal",
      consistent: false,
      canReconcile: false,
      saleRecordId: appliedSaleRecordId,
      recordExists: false
    };
  }

  if (recordExists) {
    return {
      status: "consistent",
      consistent: true,
      canReconcile: false,
      saleRecordId: appliedSaleRecordId,
      recordExists: true
    };
  }

  const stockRowId = text(approval.proposed?.stockRowId || approval.applied?.beforeStock?.rowId);
  const requiresStock = Boolean(stockRowId);
  const hasBeforeDeal = Boolean(
    approval.applied?.beforeDeal &&
    Object.prototype.hasOwnProperty.call(approval.applied.beforeDeal, "deliveredQuantity")
  );
  const hasBeforeStock = !requiresStock || Boolean(
    approval.applied?.beforeStock &&
    Object.prototype.hasOwnProperty.call(approval.applied.beforeStock, "availableQuantity")
  );
  if (!appliedSaleRecordId || !hasBeforeDeal || !hasBeforeStock) {
    return {
      status: "insufficient_evidence",
      consistent: false,
      canReconcile: false,
      saleRecordId: appliedSaleRecordId,
      recordExists: false,
      stockRowId
    };
  }

  const beforeDelivered = number(approval.applied.beforeDeal.deliveredQuantity);
  const currentDelivered = dealDeliveredQuantity(deal);
  const beforeStockQuantity = number(approval.applied?.beforeStock?.availableQuantity);
  const currentStockQuantity = stockLot ? stockAvailableQuantity(stockLot) : null;
  const dealRestored = currentDelivered === beforeDelivered;
  const stockRestored = !requiresStock || (
    Boolean(stockLot) && currentStockQuantity === beforeStockQuantity
  );
  const canReconcile = dealRestored && stockRestored;

  return {
    status: canReconcile ? "missing_record_restored" : "missing_record_conflict",
    consistent: false,
    canReconcile,
    saleRecordId: appliedSaleRecordId,
    recordExists: false,
    dealRestored,
    stockRestored,
    currentDelivered,
    expectedDelivered: beforeDelivered,
    currentStockQuantity,
    expectedStockQuantity: requiresStock ? beforeStockQuantity : null,
    stockRowId
  };
}

module.exports = {
  findRemovedAiApprovalSaleRecords,
  inspectSalesApprovalConsistency
};
