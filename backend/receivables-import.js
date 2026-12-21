"use strict";

const crypto = require("node:crypto");
const fail = (message, statusCode = 422) => { throw Object.assign(new Error(message), { statusCode }); };
const clean = value => String(value ?? "").trim();
const key = value => clean(value).normalize("NFKC").toLocaleLowerCase("vi");
const norm = value => key(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/[^a-z0-9]+/g, " ").trim();
const present = value => clean(value) !== "" && clean(value) !== "0";
const manualFields = ["note", "situation", "hospitalAction", "companyAction", "supplyConclusion"];
const columns = ["Mã khách hàng", "Số chứng từ", "Ngày hóa đơn", "Số hóa đơn", "Diễn giải", "Hạn thanh toán", "Giá trị hóa đơn", "Trả lại/Giảm giá", "CK thanh toán/giảm trừ khác", "Số đã thu", "Số còn phải thu", "Số ngày quá hạn", "Nhân viên bán hàng", "Kênh", "Loại địa bàn"];
// Keep the legacy column positions for mapping, but aging is calculated by the web.
const requiredColumns = columns.filter(label => label !== "Số ngày quá hạn");

function channelType(value) {
  const n = norm(value);
  if (["t", "thau", "kenh thau", "dau thau", "tender"].includes(n)) return "tender";
  if (["dv", "d v", "dich vu", "kenh dich vu", "service"].includes(n)) return "service";
  return "";
}
function hospitalType(value) {
  const n = norm(value);
  if (["bv cong", "bv cong lap", "benh vien cong", "benh vien cong lap", "public"].includes(n)) return "public";
  if (["bv tu", "bv tu nhan", "benh vien tu", "benh vien tu nhan", "private"].includes(n)) return "private";
  if (["phong kham dk tu nhan", "phong kham da khoa tu nhan", "pk dk tu nhan", "pk da khoa tu nhan", "clinic"].includes(n)) return "clinic";
  return "";
}
function classification(invoice, customer = {}) {
  return { channel: present(invoice.channel) ? invoice.channel : customer.channel || "", hospitalType: present(invoice.hospitalType) ? invoice.hospitalType : customer.hospitalType || "" };
}
function reportCutoff(month) {
  // Legacy imports identified the report month, with a cutoff in the following month.
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || "")) return "";
  return new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 1)).toISOString().slice(0, 10);
}
function importCalendar(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit" }).formatToParts(new Date(now));
  const month = `${parts.find(part => part.type === "year").value}-${parts.find(part => part.type === "month").value}`;
  return { month, asOfDate: `${month}-01`, cutoffBasis: "import-month" };
}
function savedImportCutoff(record) {
  return record.cutoffBasis === "import-month" ? record.asOfDate : reportCutoff(record.importMonth || record.month) || record.asOfDate;
}
function overdueDaysAt(invoice, cutoff) {
  if (!(invoice.remaining > 0) || !invoice.dueDate || !cutoff) return 0;
  const days = (Date.parse(`${cutoff}T00:00:00Z`) - Date.parse(`${invoice.dueDate}T00:00:00Z`)) / 86400000;
  return Number.isFinite(days) ? Math.max(0, Math.round(days)) : 0;
}
function nextMonthOverdueDays(invoice, asOfDate) {
  const base = Date.parse(`${asOfDate}T00:00:00Z`);
  const due = Date.parse(`${invoice.dueDate}T00:00:00Z`);
  if (!Number.isFinite(base) || !Number.isFinite(due)) return null;
  const date = new Date(base);
  // Imported reports compare consecutive first-of-month cutoffs, regardless of upload day.
  const nextCutoff = invoice.imported
    ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
    : Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 2, 0);
  return Number(invoice.overdueDays || 0) + Math.max(0, (nextCutoff - Math.max(base, due)) / 86400000);
}
function supplyStatus(invoice, customer = {}, asOfDate = invoice.asOfDate) {
  const source = classification(invoice, customer);
  const channel = channelType(source.channel), kind = hospitalType(source.hospitalType);
  // Fictional thresholds for the standalone sample.
  const thresholds = { tender: { public: 95, private: 75, clinic: 65 }, service: { public: 85, private: 65, clinic: 55 } };
  const missing = [!channel && "kênh", !kind && "loại cơ sở", !invoice.dueDate && "hạn thanh toán"].filter(Boolean);
  if (!(invoice.remaining > 0)) return { ...source, supplyRisk: "", stopSupply: "", requiredCollection: null, policyMissing: [] };
  if (missing.length) return { ...source, supplyRisk: "", stopSupply: "", requiredCollection: null, policyMissing: missing };
  const stopped = invoice.overdueDays > thresholds[channel][kind];
  const projectedDays = nextMonthOverdueDays(invoice, asOfDate);
  const atRisk = !stopped && projectedDays !== null && projectedDays > thresholds[channel][kind];
  return { ...source, supplyRisk: atRisk ? "Nguy cơ" : "", stopSupply: stopped ? "Ngưng cấp" : "", requiredCollection: stopped ? invoice.remaining : null, policyMissing: [] };
}
function integer(value, label, blank = false) {
  if (blank && !clean(value)) return 0;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  let v = clean(value).replace(/[\s\u00a0]/g, "");
  if (/^\d{1,3}(\.\d{3})+$/.test(v)) v = v.replace(/\./g, "");
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) fail(`${label}: cần số nguyên VND không âm.`);
  return Number(v);
}
function isoDate(value, label, optional = false) {
  let v = clean(value);
  if (!v && optional) return "";
  // XLSX dates are sent as ISO. Text dates in this accounting export are M/D/YY, never guessed per row.
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(v);
  if (us) v = `${us[3].length === 2 ? "20" + us[3] : us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v) fail(`${label}: ngày không hợp lệ (file dùng tháng/ngày/năm).`);
  return v;
}
function normalizeImportedInvoiceNumber(value) {
  const number = clean(value);
  // Accounting invoice numbers use at least 8 digits. Numeric spreadsheet cells lose leading zeros.
  // Preserve longer identifiers and alphanumeric/provisional references without guessing their format.
  return /^\d{1,7}$/.test(number) ? number.padStart(8, "0") : number;
}
const identity = (code, invoice) => JSON.stringify([key(code), invoice.invoiceNumber ? `invoice:${key(normalizeImportedInvoiceNumber(invoice.invoiceNumber))}` : `document:${key(invoice.documentNumber)}`, (invoice.invoiceDate || "").slice(0, 4)]);

function parseSnapshot(matrix, now = new Date()) {
  if (!Array.isArray(matrix) || matrix.length > 20000 || matrix.some(row => !Array.isArray(row) || row.length > 100 || row.some(v => !["string", "number"].includes(typeof v) && v != null))) fail("Bảng import không hợp lệ hoặc vượt 20.000 dòng.");
  const header = matrix.findIndex(row => requiredColumns.every(label => row.some(v => norm(v) === norm(label))));
  if (header < 0) {
    const candidate = matrix.reduce((best, row) => {
      const labels = new Set(row.map(norm));
      const matched = requiredColumns.filter(label => labels.has(norm(label)));
      return matched.length > best.length ? matched : best;
    }, []);
    if (!candidate.length) fail("Không tìm thấy hàng tiêu đề của mẫu công nợ theo hóa đơn.");
    fail(`Thiếu cột bắt buộc: ${requiredColumns.filter(label => !candidate.includes(label)).join(", ")}.`);
  }
  const indices = columns.map(label => matrix[header].findIndex(v => norm(v) === norm(label)));
  if (columns.some(label => matrix[header].filter(v => norm(v) === norm(label)).length > 1)) fail("File có tiêu đề cột bị trùng.");
  // Only the trusted server clock determines the import month, never workbook/client metadata.
  const { month, asOfDate, cutoffBasis } = importCalendar(now);
  const invoices = [], customers = new Map(), seen = new Map(), warnings = [];
  let group = null, footer = false, grandTotal = null;
  const verifyTotal = (values, rows, label) => {
    const fields = ["amount", "returns", "deductions", "collected", "remaining"];
    fields.forEach((field, i) => {
      if (!clean(values[i + 6])) return;
      const expected = integer(values[i + 6], label);
      const actual = rows.reduce((sum, row) => sum + BigInt(row[field]), 0n);
      if (actual !== BigInt(expected)) fail(`${label}: tổng ${columns[i + 6]} không khớp các hóa đơn (${actual.toString()} / ${expected}). Kiểm tra file có thiếu dòng không.`);
    });
  };
  const finishGroup = () => {
    if (!group) return;
    if (!group.rows.length) fail(`Dòng ${group.line}: nhóm ${group.name} không có hóa đơn/mã khách hàng. Không thể xác định bệnh viện.`);
    verifyTotal(group.values, group.rows, `Nhóm ${group.name}`);
  };
  for (let i = header + 1; i < matrix.length; i++) {
    const raw = matrix[i];
    const cells = indices.map(index => index < 0 ? "" : (raw[index] ?? ""));
    if (cells.every(v => !clean(v))) continue;
    const first = clean(cells[0]);
    if (/^tên khách hàng\s*:/iu.test(first)) {
      if (footer) fail(`Dòng ${i + 1}: dữ liệu xuất hiện sau tổng cuối file.`);
      finishGroup();
      group = { name: first.replace(/^tên khách hàng\s*:\s*/iu, "").replace(/\s*\(\s*\d+\s*\)\s*$/, "").trim(), values: cells, rows: [], line: i + 1, code: "" };
      if (!group.name) fail(`Dòng ${i + 1}: thiếu tên khách hàng.`);
      continue;
    }
    if (/^(số dòng\s*=|tổng cộng\b|cộng\b|tổng\b)/iu.test(first)) {
      if (footer) fail("Có nhiều dòng tổng cuối file.");
      finishGroup(); group = null; footer = true; grandTotal = cells;
      continue;
    }
    if (footer || !group || !first || (!clean(cells[3]) && !clean(cells[1]))) fail(`Dòng ${i + 1}: không nhận diện được hóa đơn/chứng từ hoặc nhóm khách hàng. Chưa thay đổi dữ liệu.`);
    if (group.code && key(group.code) !== key(first)) fail(`Dòng ${i + 1}: một nhóm bệnh viện có nhiều mã khách hàng.`);
    group.code = first;
    const existing = customers.get(key(first));
    if (existing && key(existing.name) !== key(group.name)) fail(`Mã KH ${first} có nhiều tên trong file.`);
    const kh = existing || { code: first, name: group.name, channel: present(group.values[13]) ? clean(group.values[13]) : "", hospitalType: present(group.values[14]) ? clean(group.values[14]) : "", manager: present(group.values[12]) ? clean(group.values[12]) : "" };
    customers.set(key(first), kh);
    const row = { customerCode: first, documentNumber: clean(cells[1]), invoiceDate: isoDate(cells[2], `Dòng ${i + 1}, ngày hóa đơn`, true), invoiceNumber: normalizeImportedInvoiceNumber(cells[3]), description: clean(cells[4]), dueDate: isoDate(cells[5], `Dòng ${i + 1}, hạn thanh toán`, true),
      salesperson: present(cells[12]) ? clean(cells[12]) : kh.manager, channel: present(cells[13]) ? clean(cells[13]) : "", hospitalType: present(cells[14]) ? clean(cells[14]) : "" };
    ["amount", "returns", "deductions", "collected", "remaining"].forEach((field, k) => { row[field] = integer(cells[k + 6], `Dòng ${i + 1}, ${columns[k + 6]}`, k > 0 && k < 4); });
    if (row.invoiceDate && row.invoiceDate.slice(0, 7) > month) fail(`Dòng ${i + 1}: ngày hóa đơn sau tháng import hiện tại.`);
    if (row.amount - row.returns - row.deductions - row.collected !== row.remaining) fail(`Dòng ${i + 1}: số còn phải thu không khớp giá trị hóa đơn trừ giảm trừ và đã thu.`);
    // The template retains this column, but neither blank nor legacy Excel values are trusted.
    row.overdueDays = overdueDaysAt(row, asOfDate);
    const invoiceKey = identity(first, row);
    if (seen.has(invoiceKey)) fail(`Hóa đơn ${row.invoiceNumber}, mã KH ${first} bị trùng ở dòng ${seen.get(invoiceKey)} và ${i + 1}.`);
    seen.set(invoiceKey, i + 1); row.importKey = invoiceKey;
    if (supplyStatus(row, kh).policyMissing.length) warnings.push({ code: first, invoiceNumber: row.invoiceNumber, missing: supplyStatus(row, kh).policyMissing });
    group.rows.push(row); invoices.push(row);
  }
  finishGroup();
  if (grandTotal) verifyTotal(grandTotal, invoices, "Tổng cuối file");
  if (!invoices.length && !grandTotal) fail("File không có hóa đơn và không có dòng tổng bằng 0 để xác nhận hết công nợ.");
  return { month, asOfDate, cutoffBasis, customers: [...customers.values()], invoices, warnings };
}

function importPlan(data, input, now = new Date()) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("Nội dung import không hợp lệ.");
  const parsed = parseSnapshot(input.matrix, now);
  if (data.latestImport && parsed.asOfDate < savedImportCutoff(data.latestImport)) fail("Mốc import hiện tại cũ hơn bản đang dùng. Kiểm tra thời gian hệ thống trước khi import.", 409);
  const existingCustomers = new Map();
  for (const kh of data.customers) {
    if (existingCustomers.has(key(kh.code))) fail(`Mã KH ${kh.code} bị trùng trong dữ liệu hiện tại. Cần xử lý trước khi import.`, 409);
    existingCustomers.set(key(kh.code), kh);
  }
  const existingInvoices = new Map();
  for (const row of data.invoices) {
    const kh = data.customers.find(c => c.id === row.customerId);
    if (!kh) fail("Có hóa đơn mất liên kết khách hàng. Cần xử lý trước khi import.", 409);
    const id = identity(kh.code, row);
    if (existingInvoices.has(id)) fail(`Hóa đơn ${row.invoiceNumber} đang có nhiều bản trùng mã KH và năm.`, 409);
    existingInvoices.set(id, row);
  }
  const incoming = new Set(parsed.invoices.map(row => row.importKey));
  const claimed = new Set();
  for (const row of parsed.invoices) {
    let previous = existingInvoices.get(row.importKey);
    // A provisional debt line may acquire its invoice number/date in a later export.
    // Only an unambiguous document match may bridge that missing identity; OPN is not unique.
    if (!previous && row.documentNumber && norm(row.documentNumber) !== "opn") {
      const matches = data.invoices.filter(old => key(data.customers.find(c => c.id === old.customerId).code) === key(row.customerCode)
        && key(old.documentNumber) === key(row.documentNumber)
        && ((!old.invoiceNumber || !row.invoiceNumber) || ((!old.invoiceDate || !row.invoiceDate) && key(normalizeImportedInvoiceNumber(old.invoiceNumber)) === key(row.invoiceNumber))));
      if (matches.length > 1) fail(`Chứng từ ${row.documentNumber} có nhiều hóa đơn có thể khớp. Cần kiểm tra trước khi import.`, 409);
      if (matches.length === 1) { previous = matches[0]; existingInvoices.set(row.importKey, previous); }
    }
    if (previous) {
      if (previous.archivedAt) fail(`Hóa đơn ${row.invoiceNumber || row.documentNumber}, mã KH ${row.customerCode} đang ở Lưu trữ. Khôi phục hóa đơn hoặc bỏ dòng này khỏi file trước khi import.`, 409);
      if (claimed.has(previous.id)) fail(`Nhiều dòng import cùng khớp một hóa đơn ${row.invoiceNumber || row.documentNumber}.`, 409);
      claimed.add(previous.id);
    }
  }
  // Only invoices previously seen in an imported snapshot can be inferred settled by omission.
  const absent = data.invoices.filter(row => !row.archivedAt && row.imported && row.importActive !== false && !claimed.has(row.id));
  const warningRows = parsed.invoices.map(row => {
    const source = parsed.customers.find(c => key(c.code) === key(row.customerCode));
    const previous = existingCustomers.get(key(row.customerCode));
    const kh = { ...previous, ...source, channel: source.channel || previous?.channel || "", hospitalType: source.hospitalType || previous?.hospitalType || "" };
    return { code: row.customerCode, invoiceNumber: row.invoiceNumber, missing: supplyStatus(row, kh).policyMissing };
  }).filter(row => row.missing.length);
  const importedCustomers = new Set(data.invoices.filter(row => row.imported && !row.archivedAt).map(row => row.customerId));
  const incomingCustomers = new Set(parsed.customers.map(row => key(row.code)));
  const summary = { month: parsed.month, asOfDate: parsed.asOfDate, cutoffBasis: parsed.cutoffBasis, total: parsed.invoices.length, hospitals: parsed.customers.length,
    added: parsed.invoices.filter(row => !existingInvoices.has(row.importKey)).length,
    updated: parsed.invoices.filter(row => existingInvoices.has(row.importKey)).length,
    settled: absent.length, retainedHospitals: data.customers.filter(row => importedCustomers.has(row.id) && !incomingCustomers.has(key(row.code))).length,
    remaining: parsed.invoices.reduce((sum, row) => sum + BigInt(row.remaining), 0n).toString(),
    missingClassification: warningRows.length, warnings: warningRows.slice(0, 30),
    unmanaged: data.invoices.filter(row => !row.archivedAt && !row.imported && !incoming.has(identity(data.customers.find(c => c.id === row.customerId).code, row))).length };
  return { parsed, summary, absent, existingCustomers, existingInvoices };
}
function assertAdmin(user) { if (user?.role !== "admin") fail("Chỉ Admin được cập nhật Công nợ.", 403); }
function mutation(data, input, user, action) {
  assertAdmin(user);
  if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.mutationId !== "string" || !input.mutationId || input.mutationId.length > 100) fail("Mã lần lưu không hợp lệ.");
  const hash = crypto.createHash("sha256").update(JSON.stringify({ action, input })).digest("hex");
  const event = data.history.find(e => e.mutationId === input.mutationId && e.actor.username === user.username);
  if (event && event.requestHash !== hash) fail("Mã lần lưu đã được sử dụng với nội dung khác.", 409);
  return { hash, event, actor: { username: user.username, displayName: user.displayName || user.username }, now: new Date().toISOString() };
}
function applyImport(data, input, user, baseRevision = data.revision || 0) {
  const m = mutation(data, input, user, "monthly-import");
  if (m.event) return m.event.after;
  if (input.completeFile !== true) fail("Cần xác nhận đây là danh sách công nợ đầy đủ.");
  if (input.revision !== baseRevision) fail("Dữ liệu đã thay đổi sau khi xem trước. Vui lòng chọn lại file và kiểm tra lại.", 409);
  const plan = importPlan(data, input, m.now), { parsed, summary } = plan;
  if (input.previewAsOfDate && input.previewAsOfDate !== parsed.asOfDate) fail("Đã sang tháng mới sau khi xem trước. Vui lòng chọn lại file để kiểm tra mốc công nợ mới.", 409);
  const nextCustomers = data.customers.slice(), nextInvoices = data.invoices.slice(), events = [], importedCustomers = [], importedInvoices = [];
  const audit = (collection, before, after) => events.push({ id: crypto.randomUUID(), mutationId: `${input.mutationId}:${collection}:${after.id}`, action: "import", collection, recordId: after.id, at: m.now, actor: m.actor, before: before || null, after });
  const stamps = before => ({ version: (before?.version || 0) + 1, createdAt: before?.createdAt || m.now, createdBy: before?.createdBy || m.actor, updatedAt: m.now, updatedBy: m.actor });
  const customerIds = new Map();
  for (const source of parsed.customers) {
    const before = plan.existingCustomers.get(key(source.code));
    const after = { ...(before || { region: "", area: "", type: "hospital", note: "" }), ...source,
      channel: source.channel || before?.channel || "", hospitalType: source.hospitalType || before?.hospitalType || "",
      id: before?.id || crypto.randomUUID(), active: true, ...stamps(before) };
    if (before) nextCustomers[nextCustomers.indexOf(before)] = after; else nextCustomers.push(after);
    customerIds.set(key(source.code), after.id); audit("customers", before, after);
    importedCustomers.push(after);
  }
  for (const source of parsed.invoices) {
    const before = plan.existingInvoices.get(source.importKey);
    const after = { ...before, ...source, id: before?.id || crypto.randomUUID(), customerId: customerIds.get(key(source.customerCode)),
      imported: true, importActive: source.remaining > 0, settledByImport: false, importMonth: parsed.month, asOfDate: parsed.asOfDate, cutoffBasis: parsed.cutoffBasis,
      importedCollected: source.collected, importedRemaining: source.remaining,
      series: before?.series || "", openingCollected: before?.openingCollected || 0, openingDate: before?.openingDate || "", note: before?.note || "", ...stamps(before) };
    if (before) nextInvoices[nextInvoices.indexOf(before)] = after; else nextInvoices.push(after);
    audit("invoices", before, after);
    const archived = { ...after, collected: source.collected, remaining: source.remaining };
    importedInvoices.push({ ...archived, ...supplyStatus(archived, importedCustomers.find(row => row.id === after.customerId), parsed.asOfDate) });
  }
  for (const before of plan.absent) {
    const after = { ...before, importActive: false, settledByImport: true, settledInMonth: parsed.month, ...stamps(before) };
    nextInvoices[nextInvoices.indexOf(before)] = after; audit("invoices", before, after);
  }
  const latest = { month: parsed.month, asOfDate: parsed.asOfDate, cutoffBasis: parsed.cutoffBasis, filename: clean(input.filename).slice(0, 300), at: m.now, actor: m.actor, summary };
  const frozenSnapshot = JSON.parse(JSON.stringify({ customers: importedCustomers, invoices: importedInvoices }));
  events.push({ id: crypto.randomUUID(), mutationId: input.mutationId, requestHash: m.hash, action: "monthly-import", collection: "imports", recordId: parsed.month, at: m.now, actor: m.actor, filename: latest.filename, before: data.latestImport || null, after: summary, snapshot: frozenSnapshot });
  // All validation is finished before the first assignment; failed files cannot partially settle invoices.
  data.customers = nextCustomers; data.invoices = nextInvoices; data.history.push(...events); data.latestImport = latest;
  return summary;
}
function updateHospital(data, id, input, user) {
  const m = mutation(data, input, user, `hospital:${id}`);
  if (m.event) return m.event.after;
  const before = data.customers.find(row => row.id === id);
  if (!before) fail("Không tìm thấy bệnh viện.", 404);
  if (input.version !== before.version) fail("Thông tin bệnh viện đã thay đổi. Vui lòng mở lại bản mới trước khi lưu.", 409);
  const fields = {};
  for (const field of [...manualFields, "channel", "hospitalType"]) {
    if (typeof input[field] !== "string" || input[field].length > (manualFields.includes(field) ? 5000 : 150)) fail("Nội dung bệnh viện không hợp lệ.");
    fields[field] = input[field].trim();
  }
  const after = { ...before, ...fields, version: before.version + 1, updatedAt: m.now, updatedBy: m.actor };
  data.customers[data.customers.indexOf(before)] = after;
  data.history.push({ id: crypto.randomUUID(), mutationId: input.mutationId, requestHash: m.hash, action: "hospital-update", collection: "customers", recordId: id, at: m.now, actor: m.actor, before, after });
  return after;
}

module.exports = { parseSnapshot, importPlan, applyImport, updateHospital, supplyStatus, classification, channelType, hospitalType, reportCutoff, importCalendar, savedImportCutoff, overdueDaysAt, normalizeImportedInvoiceNumber, columns, manualFields };
