"use strict";

const monthly = require("./receivables-import");
const clone = value => JSON.parse(JSON.stringify(value));
const fail = (message, statusCode) => { throw Object.assign(new Error(message), { statusCode }); };
const batches = data => (data.history || []).filter(event => event.action === "monthly-import" && event.collection === "imports");

function metadata(event, next, latest) {
  const source = event.after;
  // Old audit events did not store filenames; the next import retained that metadata in `before`.
  const prior = next?.before || latest;
  return { id: event.id, month: source.month, asOfDate: monthly.savedImportCutoff(source), at: event.at,
    filename: event.filename ?? (prior?.at === event.at ? prior.filename : "") ?? "",
    actor: event.actor?.displayName || event.actor?.username || "",
    total: source.total, hospitals: source.hospitals, remaining: source.remaining };
}

function listImports(data) {
  const events = batches(data);
  return events.map((event, i) => metadata(event, events[i + 1], data.latestImport)).reverse();
}

function importDetail(data, id) {
  const events = batches(data), index = events.findIndex(event => event.id === id);
  if (index < 0) fail("Không tìm thấy bản lưu công nợ.", 404);
  const event = events[index], info = metadata(event, events[index + 1], data.latestImport);
  if (event.snapshot) return { ...info, ...clone(event.snapshot) };

  // Reconstruct legacy imports strictly from their own audit batch, never from today's ledger.
  const changes = (data.history || []).filter(row => row.action === "import" && row.at === event.at
    && row.actor?.username === event.actor?.username
    && row.mutationId === `${event.mutationId}:${row.collection}:${row.recordId}`);
  const customers = changes.filter(row => row.collection === "customers").map(row => row.after);
  const customerById = new Map(customers.map(row => [row.id, row]));
  const invoices = changes.filter(row => row.collection === "invoices" && !row.after.settledByImport).map(({ after: row }) => {
    const summary = { ...row, invoiceNumber: monthly.normalizeImportedInvoiceNumber(row.invoiceNumber),
      remaining: row.importedRemaining, collected: row.importedCollected, asOfDate: info.asOfDate };
    summary.overdueDays = monthly.overdueDaysAt(summary, info.asOfDate);
    return { ...summary, ...monthly.supplyStatus(summary, customerById.get(row.customerId), info.asOfDate) };
  });
  const total = invoices.reduce((sum, row) => sum + BigInt(row.remaining), 0n).toString();
  if (invoices.length !== info.total || customers.length !== info.hospitals || total !== String(info.remaining)
    || invoices.some(row => !customerById.has(row.customerId))) {
    fail("Lịch sử lần import này không đủ dữ liệu để dựng lại bảng. Không sử dụng dữ liệu hiện tại thay thế.", 409);
  }
  return { ...info, ...clone({ customers, invoices }), reconstructed: true };
}

module.exports = { listImports, importDetail };
