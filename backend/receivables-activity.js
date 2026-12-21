"use strict";

// Business values only: the operational history also contains request hashes and
// import snapshots which must never be exposed as generic activity fields.
const FIELDS = {
  invoiceNumber: "debtInvoice", documentNumber: "debtDocument", series: "debtSeries", invoiceDate: "debtInvoiceDate",
  dueDate: "debtDueDate", description: "debtDescription", amount: "debtAmount", returns: "debtReturns",
  deductions: "debtDeductions", openingCollected: "debtOpeningCollected", openingDate: "debtOpeningDate",
  importedCollected: "debtImportedCollected", importedRemaining: "debtImportedRemaining", importActive: "debtImportActive",
  salesperson: "debtSalesperson", note: "debtNote", period: "debtPeriod", paymentDate: "debtPaymentDate",
  reference: "debtReference", voided: "debtVoided", changeReason: "debtChangeReason",
  code: "debtCustomerCode", name: "debtCustomer", channel: "debtChannel", hospitalType: "debtHospitalType",
  manager: "debtManager", region: "debtRegion", area: "debtArea", taxCode: "debtTaxCode"
};
for (const field of require("./receivables-import").manualFields) FIELDS[field] ||= `debt_${field}`;
const LABELS = { archive: "Lưu trữ hóa đơn", restore: "Khôi phục hóa đơn", "permanent-delete": "Xóa vĩnh viễn hóa đơn",
  "monthly-import": "Nhập Excel", "hospital-update": "Sửa thông tin bệnh viện" };

function event(data, events, meta = {}) {
  if (!events.length) return null;
  const usable = events.filter(row => ["invoices", "payments", "customers"].includes(row.collection) && row.recordId);
  const operation = events.find(row => LABELS[row.action])?.action;
  const label = LABELS[operation] || (usable.some(row => row.collection === "payments") ? "Ghi nhận / sửa khoản thu" : usable.some(row => row.before) ? "Sửa hóa đơn" : "Tạo hóa đơn");
  const beforeData = { removed: [], updated: [] }, afterData = { added: [], updated: [], primaryModule: "receivables" };
  const names = new Set(), invoices = new Set();
  function record(row, entry) {
    if (!row) return null;
    const invoice = entry.collection === "invoices" ? row : data.invoices.find(item => item.id === row.invoiceId)
      || usable.find(item => item.collection === "invoices" && item.recordId === row.invoiceId)?.before;
    const customer = entry.collection === "customers" ? row : row.archivedCustomer || data.customers.find(item => item.id === row.customerId);
    if (customer?.name) names.add(customer.name);
    if (invoice?.invoiceNumber) invoices.add(invoice.invoiceNumber);
    const value = {};
    for (const [key, name] of Object.entries(FIELDS)) if (row[key] !== undefined) value[name] = row[key];
    if (entry.collection === "payments") { value.debtPaymentAmount = value.debtAmount; delete value.debtAmount; }
    if (entry.collection === "invoices") value.debtStatus = row.archivedAt ? "Đã lưu trữ" : "Đang sử dụng";
    // Always retain the relationship labels, including historical deleted receipts.
    value.debtCustomer = customer?.name || "";
    if (invoice?.invoiceNumber) value.debtInvoice = invoice.invoiceNumber;
    return { id: row.id, collection: `debt_${entry.collection}`, label: entry.collection === "customers" ? customer?.name : `${invoice?.invoiceNumber || invoice?.documentNumber || "Hóa đơn"} · ${customer?.name || ""}`, value };
  }
  for (const entry of usable) {
    const before = record(entry.before, entry), after = record(entry.after, entry);
    if (!before) afterData.added.push(after);
    else if (!after) beforeData.removed.push(before);
    else {
      const fields = [...new Set([...Object.keys(before.value), ...Object.keys(after.value)])].filter(key => JSON.stringify(before.value[key]) !== JSON.stringify(after.value[key]));
      if (!fields.length) continue;
      beforeData.updated.push({ ...before, changedFields: fields, value: Object.fromEntries(fields.map(key => [key, before.value[key] ?? ""])) });
      afterData.updated.push({ ...after, changedFields: fields, value: Object.fromEntries(fields.map(key => [key, after.value[key] ?? ""])) });
    }
  }
  const imported = events.find(row => row.action === "monthly-import");
  if (imported) afterData.added.push({ id: imported.id, collection: "debt_imports", label: imported.filename || "Nhập Excel", value: {
    debtFilename: imported.filename, debtImportMonth: imported.after.month, debtImportTotal: imported.after.total,
    debtImportRemaining: imported.after.remaining, debtImportSettled: imported.after.settled
  } });
  if (!beforeData.removed.length && !beforeData.updated.length && !afterData.added.length) return null;
  // Small labels support the prepared table without transferring full invoice changes.
  afterData.receivablesContext = { customerName: [...names].slice(0, 3).join("; "), invoiceNumber: [...invoices].slice(0, 3).join("; "), total: invoices.size };
  const last = events.at(-1);
  return { actor_username: last.actor.username, action: `receivables_${operation || (usable.some(row => row.collection === "payments") ? "payment_" : "") + (usable.some(row => row.before) ? "updated" : "created")}`,
    action_group: operation === "archive" ? "archive" : operation === "permanent-delete" ? "delete" : operation === "restore" || imported || beforeData.updated.length ? "update" : "create",
    module_name: "receivables", module_group: "receivables", entity_type: "receivables_ledger", entity_id: usable[0]?.recordId || imported?.id || "",
    summary: `Công nợ: ${label} · ${afterData.receivablesContext.customerName || imported?.filename || ""}`,
    request_method: meta.method || "", request_path: meta.path || "", status_code: meta.statusCode || 200,
    ip_address: meta.ipAddress || "", user_agent: meta.userAgent || "", created_at: last.at, before_data: beforeData, after_data: afterData };
}
module.exports = { event, FIELDS };
