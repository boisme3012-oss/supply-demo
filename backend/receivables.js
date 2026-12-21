"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const monthly = require("./receivables-import");
const activity = require("./receivables-activity");
const audit = require("./task-activity");

function fail(message, statusCode = 422) {
  throw Object.assign(new Error(message), { statusCode });
}
function assertAdmin(user) {
  if (!user || user.role !== "admin") fail("Chỉ tài khoản Admin được truy cập Công nợ.", 403);
}
function text(value, label, required = false, max = 300) {
  if (value != null && typeof value !== "string") fail(`${label} không hợp lệ.`);
  const result = (value || "").trim();
  if (required && !result) fail(`Vui lòng nhập ${label.toLowerCase()}.`);
  if (result.length > max) fail(`${label} không được vượt quá ${max} ký tự.`);
  return result;
}
function date(value, label, required = false) {
  const result = text(value, label, required, 10);
  if (result && (!/^\d{4}-\d{2}-\d{2}$/.test(result) || !Number.isFinite(Date.parse(result)) || new Date(result).toISOString().slice(0, 10) !== result)) fail(`${label} không hợp lệ.`);
  return result;
}
function money(value, label) {
  if (value === undefined || value === "") return 0;
  if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) fail(`${label} phải là số nguyên VND không âm.`);
  return Number(value);
}
function invoiceFields(input, data, previous) {
  const customerId = text(input.customerId, "Khách hàng", true, 100);
  const customer = data.customers.find(row => row.id === customerId);
  if (!customer) fail("Khách hàng không tồn tại.");
  if (!customer.active && previous?.customerId !== customerId) fail("Khách hàng đã ngừng sử dụng. Vui lòng chọn khách hàng đang hoạt động.");
  const invoiceDate = date(input.invoiceDate, "Ngày hóa đơn", true);
  const dueDate = date(input.dueDate, "Hạn thanh toán");
  if (dueDate && dueDate < invoiceDate) fail("Hạn thanh toán không được trước ngày hóa đơn.");
  const result = {
    customerId, documentNumber: text(input.documentNumber, "Số chứng từ", false, 100),
    invoiceNumber: text(input.invoiceNumber, "Số hóa đơn", true, 100), series: text(input.series, "Ký hiệu hóa đơn", false, 80),
    invoiceDate, dueDate, description: text(input.description, "Diễn giải", false, 5000),
    amount: money(input.amount, "Giá trị hóa đơn"), returns: money(input.returns, "Trả lại/Giảm giá"),
    deductions: money(input.deductions, "CK thanh toán/giảm trừ khác"),
    openingCollected: money(input.openingCollected, "Đã thu trước khi theo dõi"),
    openingDate: date(input.openingDate, "Ngày chốt số đã thu ban đầu"),
    salesperson: text(input.salesperson, "Nhân viên bán hàng", false, 120), note: text(input.note, "Ghi chú", false, 5000)
  };
  if (!result.amount) fail("Giá trị hóa đơn phải lớn hơn 0.");
  if (result.returns > result.amount || result.deductions > result.amount - result.returns || result.openingCollected > result.amount - result.returns - result.deductions) fail("Tổng giảm trừ và đã thu không được vượt giá trị hóa đơn. Khoản thu thừa cần được xử lý riêng.");
  if (result.openingCollected && (!result.openingDate || result.openingDate < invoiceDate)) fail("Nhập ngày chốt số đã thu ban đầu, từ ngày hóa đơn trở đi.");
  return result;
}
function emptyData() { return { customers: [], invoices: [], payments: [], history: [] }; }
function todayVN() { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
function invoiceSummary(row, today = todayVN(), payments = []) {
  if (row.imported) {
    const remaining = row.importActive === false ? 0 : row.importedRemaining;
    const collected = row.importedCollected;
    const asOfDate = monthly.savedImportCutoff(row);
    const overdueDays = monthly.overdueDaysAt({ ...row, remaining }, asOfDate);
    return { ...row, invoiceNumber: monthly.normalizeImportedInvoiceNumber(row.invoiceNumber), asOfDate, remaining, collected, overdueDays,
      paymentStatus: remaining === 0 ? "settled" : collected > 0 ? "partial" : "unpaid",
      agingStatus: remaining === 0 ? "settled" : !row.dueDate ? "unknown" : overdueDays > 0 ? "overdue" : row.dueDate === asOfDate ? "due" : "not_due" };
  }
  const collected = row.openingCollected + payments.filter(p => p.invoiceId === row.id && !p.voided).reduce((sum, p) => sum + p.amount, 0);
  const remaining = row.amount - row.returns - row.deductions - collected;
  const overdueDays = remaining > 0 && row.dueDate && row.dueDate < today ? Math.round((Date.parse(today) - Date.parse(row.dueDate)) / 86400000) : 0;
  return { ...row, remaining, collected, overdueDays,
    paymentStatus: remaining === 0 ? "settled" : collected > 0 ? "partial" : "unpaid",
    agingStatus: remaining === 0 ? "settled" : !row.dueDate ? "unknown" : overdueDays > 0 ? "overdue" : row.dueDate === today ? "due" : "not_due" };
}
function validateData(data) {
  if (!data || ![data.customers, data.invoices, data.history].every(Array.isArray)) fail("Dữ liệu Công nợ không hợp lệ, vui lòng kiểm tra bản lưu.", 500);
  for (const key of ["payments"]) {
    if (data[key] === undefined) data[key] = [];
    if (!Array.isArray(data[key])) fail("Dữ liệu Công nợ không hợp lệ.", 500);
  }
  return data;
}
function mutate(data, collection, id, input, user) {
  assertAdmin(user);
  validateData(data);
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("Nội dung không hợp lệ.");
  if (!["invoices", "payments"].includes(collection)) fail("Không tìm thấy danh mục.", 404);
  const mutationId = text(input.mutationId, "Mã lần lưu", true, 100);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify({ collection, id, input })).digest("hex");
  const applied = data.history.find(event => event.mutationId === mutationId && event.actor.username === user.username);
  if (applied) {
    if (applied.requestHash !== requestHash) fail("Lần lưu này đã được sử dụng với nội dung khác. Vui lòng tải lại dữ liệu để đối chiếu.", 409);
    return applied.after;
  }
  const rows = data[collection];
  const previous = id ? rows.find(row => row.id === id) : null;
  if (id && !previous) fail("Không tìm thấy bản ghi.", 404);
  if (collection === "invoices" && previous?.archivedAt) fail("Hóa đơn đang lưu trữ. Hãy khôi phục trước khi sửa.", 409);
  if (collection === "invoices" && previous?.imported) fail("Hóa đơn import được cập nhật bằng file Excel mới, không ghi đè số liệu kế toán trên web.");
  if (previous && input.version !== previous.version) fail("Bản ghi đã được cập nhật. Nội dung đang nhập được giữ lại; hãy đối chiếu bản mới trước khi lưu.", 409);
  const fields = collection === "invoices" ? invoiceFields(input, data, previous)
    : paymentFields(input, data, previous);
  if (collection === "invoices" && previous) {
    if (fields.customerId !== previous.customerId && data.payments.some(p => p.invoiceId === id)) fail("Hóa đơn đã có khoản thu, không được chuyển khách hàng.");
    const paid = data.payments.filter(p => p.invoiceId === id && !p.voided);
    if (paid.some(p => p.period < fields.invoiceDate.slice(0, 7) || (p.paymentDate && p.paymentDate < fields.invoiceDate))) fail("Ngày hóa đơn không được sau khoản thu đã ghi nhận.");
    if (data.payments.some(p => p.invoiceId === id) && (fields.openingCollected !== previous.openingCollected || fields.openingDate !== previous.openingDate)) fail("Hóa đơn đã có lịch sử thu tiền. Không được thay số đã thu ban đầu; hãy điều chỉnh khoản thu tương ứng.");
    if (invoiceSummary({ ...fields, id }, todayVN(), paid).remaining < 0) fail("Giá trị sau giảm trừ nhỏ hơn tổng tiền đã thu.");
  }
  const key = value => String(value).normalize("NFKC").toLocaleLowerCase("vi");
  if (collection === "invoices" && rows.some(row => row.id !== id &&
    row.customerId === fields.customerId && key(row.series) === key(fields.series) &&
    key(row.invoiceNumber) === key(fields.invoiceNumber) && row.invoiceDate.slice(0, 4) === fields.invoiceDate.slice(0, 4))) fail("Hóa đơn đã tồn tại cho khách hàng, ký hiệu và năm này.", 409);
  const now = new Date().toISOString();
  const actor = { username: user.username, displayName: user.displayName || user.username };
  const row = { ...fields, id: id || crypto.randomUUID(), version: (previous?.version || 0) + 1,
    createdAt: previous?.createdAt || now, createdBy: previous?.createdBy || actor, updatedAt: now, updatedBy: actor };
  if (collection === "payments") {
    // A receipt changes the invoice revision too, so stale invoice/receipt forms cannot overwrite its balance.
    const index = data.invoices.findIndex(invoice => invoice.id === fields.invoiceId);
    data.invoices[index] = { ...data.invoices[index], version: data.invoices[index].version + 1, updatedAt: now, updatedBy: actor };
  }
  if (previous) rows[rows.indexOf(previous)] = row;
  else rows.push(row);
  data.history.push({ id: crypto.randomUUID(), mutationId, requestHash, collection, recordId: row.id, at: now, actor, before: previous, after: row });
  return row;
}

// Archive flags retain the invoice and its receipts together in the isolated ledger.
// Only the active snapshot excludes them; no financial value is rewritten.
function archiveRows(data, input, user, operation = "archive") {
  assertAdmin(user); validateData(data);
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("Nội dung không hợp lệ.");
  if (input.tab !== "invoices") fail("Không tìm thấy tab Công nợ.", 404);
  if (!["archive", "restore", "permanent-delete"].includes(operation)) fail("Thao tác không hợp lệ.", 404);
  if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 2000) fail("Chọn từ 1 đến 2.000 hóa đơn.");
  const ids = [...new Set(input.ids.map(value => text(value, "Mã dòng", true, 100)))];
  const mutationId = text(input.mutationId, "Mã lần lưu", true, 100);
  const requestHash = crypto.createHash("sha256").update(JSON.stringify({ operation, input })).digest("hex");
  const applied = data.history.find(event => event.mutationId === mutationId && event.actor.username === user.username);
  if (applied) {
    if (applied.requestHash !== requestHash) fail("Mã lần lưu đã được dùng với nội dung khác.", 409);
    return applied.after;
  }
  const selected = ids.map(id => data.invoices.find(row => row.id === id));
  // Validate the entire batch before changing any row, including concurrent receipts.
  for (const row of selected) {
    if (!row) fail("Hóa đơn không còn tồn tại. Hãy tải lại dữ liệu.", 409);
    if (input.versions?.[row.id] !== row.version) fail("Hóa đơn hoặc khoản thu đã thay đổi. Hãy tải lại để đối chiếu số dư.", 409);
    if (operation === "archive" ? Boolean(row.archivedAt) : !row.archivedAt) fail(operation === "archive" ? "Hóa đơn đã ở trong Lưu trữ." : "Chỉ xử lý hóa đơn đang ở trong Lưu trữ.", 409);
  }
  const now = new Date().toISOString(), actor = { username: user.username, displayName: user.displayName || user.username };
  const selectedIds = new Set(ids), linkedPayments = data.payments.filter(row => selectedIds.has(row.invoiceId));
  for (const before of selected) {
    let after = null;
    if (operation !== "permanent-delete") {
      after = { ...before, version: before.version + 1, updatedAt: now, updatedBy: actor };
      if (operation === "archive") {
        after.archivedAt = now; after.archivedBy = actor;
        after.archivedCustomer = { ...data.customers.find(row => row.id === before.customerId) };
      } else { delete after.archivedAt; delete after.archivedBy; delete after.archivedCustomer; }
      data.invoices[data.invoices.indexOf(before)] = after;
    }
    data.history.push({ id: crypto.randomUUID(), mutationId: `${mutationId}:${before.id}`, requestHash,
      action: operation, collection: "invoices", recordId: before.id, at: now, actor, before, after });
  }
  if (operation === "permanent-delete") {
    data.invoices = data.invoices.filter(row => !selectedIds.has(row.id));
    data.payments = data.payments.filter(row => !selectedIds.has(row.invoiceId));
    for (const before of linkedPayments) data.history.push({ id: crypto.randomUUID(), mutationId: `${mutationId}:payment:${before.id}`, requestHash,
      action: operation, collection: "payments", recordId: before.id, at: now, actor, before, after: null });
  }
  const summary = { tab: "invoices", collection: "invoices", total: selected.length, ids, operation, linkedPayments: linkedPayments.length };
  data.history.push({ id: crypto.randomUUID(), mutationId, requestHash, action: `${operation}-batch`, collection: "invoices",
    recordId: "", at: now, actor, before: { ids }, after: summary });
  return summary;
}
function deleteRows(data, input, user) { return archiveRows(data, input, user, "archive"); }

function createInvoiceForNewDealer(data, input, user) {
  assertAdmin(user);
  validateData(data);
  if (!input || typeof input !== "object" || Array.isArray(input) || !input.invoice || typeof input.invoice !== "object" || Array.isArray(input.invoice)) fail("Nội dung hóa đơn không hợp lệ.");
  const batchMutationId = text(input.mutationId, "Mã lần lưu", true, 80);
  const customerName = text(input.customerName, "Tên khách hàng mới", true, 300);
  const customerMutationId = `${batchMutationId}:customer`;
  const invoiceMutationId = `${batchMutationId}:invoice`;
  const appliedCustomer = data.history.find(event => event.mutationId === customerMutationId && event.actor.username === user.username);
  let dealer = appliedCustomer?.after;
  if (dealer && (dealer.name !== customerName || dealer.type !== "dealer")) fail("Lần lưu này đã được sử dụng với khách hàng khác. Vui lòng tải lại để đối chiếu.", 409);
  const nameKey = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLocaleLowerCase("vi").replace(/\s+/g, " ").trim();
  if (!dealer && data.customers.some(row => nameKey(row.name) === nameKey(customerName))) fail("Tên khách hàng đã tồn tại. Hãy chọn khách hàng đó trong danh sách thay vì tạo mới.", 409);
  if (!dealer) {
    let sequence = Math.max(0, ...data.customers.map(row => /^DL-(\d{6})$/i.exec(row.code)?.[1]).filter(Boolean).map(Number)) + 1;
    let code = `DL-${String(sequence).padStart(6, "0")}`;
    while (data.customers.some(row => row.code.toLocaleLowerCase("vi") === code.toLocaleLowerCase("vi"))) {
      sequence += 1;
      code = `DL-${String(sequence).padStart(6, "0")}`;
    }
    const temporaryCustomerId = "__new_dealer__";
    invoiceFields({ ...input.invoice, customerId: temporaryCustomerId }, { ...data, customers: [...data.customers, { id: temporaryCustomerId, active: true }] });
    // Customer identity belongs to invoices; it has no standalone CRUD tab.
    const now = new Date().toISOString();
    const actor = { username: user.username, displayName: user.displayName || user.username };
    dealer = {
      id: crypto.randomUUID(), code, name: customerName, type: "dealer", channel: "Đại lí",
      region: "", area: "", manager: "", taxCode: "", note: "", active: true, version: 1,
      createdAt: now, updatedAt: now, createdBy: actor, updatedBy: actor
    };
    data.customers.push(dealer);
    data.history.push({
      id: crypto.randomUUID(), mutationId: customerMutationId, collection: "customers",
      recordId: dealer.id, at: now, actor, before: null, after: dealer
    });
  }
  const invoice = mutate(data, "invoices", "", { ...input.invoice, customerId: dealer.id, mutationId: invoiceMutationId }, user);
  return { customer: dealer, invoice };
}

function periodValue(value) {
  const period = text(value, "Kỳ kế toán", true, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || period > todayVN().slice(0, 7)) fail("Kỳ kế toán không hợp lệ hoặc ở tương lai.");
  return period;
}
function paymentFields(input, data, previous) {
  const invoiceId = text(input.invoiceId, "Hóa đơn", true, 100);
  const invoice = data.invoices.find(row => row.id === invoiceId);
  if (!invoice) fail("Không tìm thấy hóa đơn.");
  if (invoice.archivedAt) fail("Hóa đơn đang lưu trữ. Hãy khôi phục trước khi ghi nhận hoặc sửa khoản thu.", 409);
  if (invoice.imported) fail("Số đã thu của hóa đơn import được cập nhật từ Excel, không ghi nhận trùng trên web.");
  if (previous && previous.invoiceId !== invoiceId) fail("Không được chuyển khoản thu sang hóa đơn khác. Hãy hủy khoản sai và ghi nhận lại.");
  if (input.invoiceVersion !== invoice.version) fail("Hóa đơn đã thay đổi. Hãy đối chiếu lại số dư trước khi ghi nhận thu.", 409);
  const period = periodValue(input.period);
  const paymentDate = date(input.paymentDate, "Ngày thu thực tế");
  if (period < invoice.invoiceDate.slice(0, 7) || (invoice.openingCollected && period < invoice.openingDate.slice(0, 7))) fail("Kỳ thu không được trước hóa đơn hoặc mốc số dư ban đầu.");
  if (paymentDate && (paymentDate.slice(0, 7) !== period || paymentDate < invoice.invoiceDate || paymentDate > todayVN() || (invoice.openingCollected && paymentDate <= invoice.openingDate))) fail("Ngày thu phải thuộc kỳ kế toán, từ ngày hóa đơn và sau mốc số đã thu ban đầu, không ở tương lai.");
  const amount = money(input.amount, "Số tiền thu thêm");
  if (!amount) fail("Số tiền thu thêm phải lớn hơn 0.");
  const reference = text(input.reference, "Chứng từ / dòng đối chiếu kế toán", true, 200);
  const voided = input.voided === true;
  if (previous && !text(input.changeReason, "Lý do điều chỉnh", true, 2000)) fail("Nhập lý do điều chỉnh.");
  const sameReference = value => value.trim().normalize("NFKC").toLocaleLowerCase("vi");
  if (!voided && data.payments.some(p => p.id !== previous?.id && !p.voided && p.invoiceId === invoiceId && p.period === period && sameReference(p.reference) === sameReference(reference))) fail("Khoản thu có cùng hóa đơn, kỳ và chứng từ tham chiếu đã tồn tại.", 409);
  const remaining = invoiceSummary(invoice, todayVN(), data.payments.filter(p => p.id !== previous?.id)).remaining;
  if (!voided && amount > remaining) fail("Số tiền thu thêm vượt số còn phải thu của hóa đơn.");
  return { invoiceId, customerId: invoice.customerId, period, paymentDate, amount, reference, voided,
    note: text(input.note, "Ghi chú", false, 5000), changeReason: text(input.changeReason, "Lý do điều chỉnh", Boolean(previous), 2000) };
}
function snapshot(source, today = todayVN()) {
  const data = validateData(source);
  const invoices = data.invoices.filter(invoice => !invoice.archivedAt).map(invoice => {
    const summary = invoiceSummary(invoice, today, data.payments);
    return { ...summary, ...monthly.supplyStatus(summary, data.customers.find(row => row.id === invoice.customerId), invoice.imported ? summary.asOfDate : today) };
  });
  // Keep legacy identity/history records in storage without exposing removed tab aggregates.
  const latestImport = data.latestImport ? { ...data.latestImport, asOfDate: monthly.savedImportCutoff(data.latestImport) } : null;
  const archivedInvoices = data.invoices.filter(row => row.archivedAt).map(row => ({
    ...invoiceSummary(row, row.archivedAt.slice(0, 10), data.payments),
    customer: row.archivedCustomer || data.customers.find(customer => customer.id === row.customerId),
    payments: data.payments.filter(payment => payment.invoiceId === row.id)
  }));
  const activeIds = new Set(invoices.map(row => row.id));
  return { customers: data.customers, invoices, archivedInvoices, payments: data.payments.filter(row => activeIds.has(row.invoiceId)), today, revision: data.revision || 0, latestImport,
    importHistory: require("./receivables-history").listImports(data) };
}

// This ledger is isolated from app_state so public snapshots and generic state writes cannot expose or overwrite it.
function createStore({ dataDir, auditMeta = () => ({}) }) {
  const queues = new Map();
  const fileRevisions = new Map();
  function filename(stateId, target) {
    return path.join(dataDir, `receivables-${crypto.createHash("sha256").update(JSON.stringify([target, stateId])).digest("hex")}.json`);
  }
  async function readFile(stateId, target) {
    try { return validateData(JSON.parse(await fs.readFile(filename(stateId, target), "utf8"))); }
    catch (error) { if (error.code === "ENOENT") return emptyData(); throw error; }
  }
  async function metadata(stateId, target) {
    let revision = 0;
    {
      const key = filename(stateId, target);
      try {
        const info = await fs.stat(key);
        const stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
        let cached = fileRevisions.get(key);
        if (cached?.stamp !== stamp) {
          cached = { stamp, revision: Number((await readFile(stateId, target)).revision) || 0 };
          fileRevisions.set(key, cached);
        }
        revision = cached.revision;
      } catch (error) { if (error.code !== "ENOENT") throw error; fileRevisions.delete(key); }
    }
    // Manual invoices age daily even when no ledger write changes the revision.
    return { revision, today: todayVN() };
  }
  async function access(stateId, target, change) {

    if (!change) return readFile(stateId, target);
    const key = filename(stateId, target);
    const pending = (queues.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
      const data = await readFile(stateId, target);
      const historyStart = data.history.length;
      data.revision = (data.revision || 0) + 1;
      const result = change(data);
      audit.append(data, activity.event(data, data.history.slice(historyStart), auditMeta()));
      const temp = `${key}.${crypto.randomUUID()}.tmp`;
      try { await fs.writeFile(temp, JSON.stringify(data), { mode: 0o600 }); await fs.rename(temp, key); }
      finally { await fs.unlink(temp).catch(() => {}); }
      return result;
    });
    queues.set(key, pending);
    try { return await pending; } finally { if (queues.get(key) === pending) queues.delete(key); }
  }
  return { read: (stateId, target) => access(stateId, target), metadata, write: (stateId, target, change) => access(stateId, target, change) };
}
module.exports = { createStore, mutate, deleteRows, archiveRows, createInvoiceForNewDealer, assertAdmin, invoiceSummary, snapshot, ...monthly };
