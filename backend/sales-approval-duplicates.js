"use strict";

const ACTIVE_SIMILARITY_STATUSES = new Set(["pending_review", "approved"]);
const ACTIVE_TECHNICAL_DUPLICATE_STATUSES = new Set(["pending_review", "approved"]);

function text(value) {
  return String(value ?? "").trim();
}

function number(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(String(value ?? "").replace(/[,.](?=\d{3}(?:\D|$))/g, "").replace(",", "."));
  return Number.isFinite(parsed) ? parsed : 0;
}

function sourceEventIdFromPayload(payload = {}) {
  const explicit = text(payload.source?.eventId || payload.sourceEventId);
  if (explicit) return explicit;
  const conversationId = text(payload.source?.conversationId || payload.conversationId);
  const messageId = text(payload.source?.messageId || payload.messageId);
  if (!messageId) return "";
  return `telegram:${conversationId || "unknown-chat"}:${messageId}`;
}

function sourceBatchIdFromPayload(payload = {}) {
  const explicit = text(payload.source?.batchId || payload.sourceBatchId);
  if (explicit) return explicit;
  const conversationId = text(payload.source?.conversationId || payload.conversationId);
  const messageId = text(payload.source?.messageId || payload.messageId);
  if (messageId) return `telegram:${conversationId || "unknown-chat"}:${messageId}`;
  return sourceEventIdFromPayload(payload).replace(/:item:[a-f0-9]{16}$/i, "");
}

function findTechnicalDuplicate(approvals = [], payload = {}) {
  const idempotencyKey = text(payload.idempotencyKey || payload.requestId);
  const sourceEventId = sourceEventIdFromPayload(payload);
  const approval = [...(Array.isArray(approvals) ? approvals : [])]
    .reverse()
    .find(item => {
      if (!ACTIVE_TECHNICAL_DUPLICATE_STATUSES.has(text(item?.status))) {
        return false;
      }
      if (sourceEventId && text(item?.source?.eventId) === sourceEventId) return true;
      return Boolean(idempotencyKey && text(item?.idempotencyKey) === idempotencyKey);
    }) || null;
  return {
    approval,
    idempotencyKey,
    sourceEventId
  };
}

function isSimilarSalesApproval(item = {}, validation = {}) {
  return ACTIVE_SIMILARITY_STATUSES.has(text(item.status)) &&
    text(item.target?.tab) === text(validation.tab) &&
    text(item.target?.rowId) === text(validation.rowId) &&
    text(item.proposed?.soldDate) === text(validation.soldDate) &&
    number(item.proposed?.quantity) === number(validation.quantity) &&
    text(item.proposed?.stockRowId) === text(validation.stockRowId);
}

function findSimilarSalesApprovals(approvals = [], validation = {}) {
  return (Array.isArray(approvals) ? approvals : [])
    .filter(item => isSimilarSalesApproval(item, validation))
    .map(item => ({
      approvalId: text(item.id),
      status: text(item.status),
      createdAt: text(item.createdAt),
      approvedAt: text(item.approvedAt),
      saleRecordId: text(item.applied?.saleRecordId),
      soldDate: text(item.proposed?.soldDate),
      quantity: number(item.proposed?.quantity),
      stockRowId: text(item.proposed?.stockRowId)
    }));
}

module.exports = {
  findSimilarSalesApprovals,
  findTechnicalDuplicate,
  isSimilarSalesApproval,
  sourceBatchIdFromPayload,
  sourceEventIdFromPayload
};
