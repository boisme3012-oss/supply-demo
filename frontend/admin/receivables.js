(() => {
  "use strict";
  const sessionKey = "supplyDemoLocal.authSession.v1";
  const tokenKey = "supplyDemoLocal.authSessionToken.v1";
  const expiresKey = "supplyDemoLocal.authSessionExpiresAt.v1";
  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  const currency = value => new Intl.NumberFormat("vi-VN").format(typeof value === "string" && /^-?\d+$/.test(value) ? BigInt(value) : value || 0);
  const displayDate = value => value ? String(value).slice(0, 10).split("-").reverse().join("/") : "Chưa xác định";
  const displayTime = value => value ? new Date(value).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" }) : "";
  const labels = { note: "Ghi chú", customerId: "Khách hàng", customerName: "Tên KH", documentNumber: "Số chứng từ", invoiceNumber: "Số hóa đơn", series: "Ký hiệu hóa đơn", invoiceDate: "Ngày hóa đơn", dueDate: "Hạn thanh toán", description: "Diễn giải", amount: "Giá trị hóa đơn", returns: "Trả lại/Giảm giá", deductions: "CK thanh toán/giảm trừ khác", openingCollected: "Đã thu trước khi theo dõi", openingDate: "Ngày chốt số đã thu ban đầu", salesperson: "Người quản lí", invoiceId: "Hóa đơn", period: "Kỳ kế toán", paymentDate: "Ngày thu thực tế", reference: "Chứng từ / nguồn kế toán", voided: "Đã hủy khoản thu", changeReason: "Lý do điều chỉnh" };
  Object.assign(labels, { channel: "Kênh", hospitalType: "Loại cơ sở", situation: "TÌNH TRẠNG", hospitalAction: "Hướng xử lý phía Bệnh viện", companyAction: "Hướng xử lý phía Công ty", supplyConclusion: "KẾT LUẬN VỀ CUNG ỨNG HÀNG" });
  const hospitalFields = ["note", "situation", "hospitalAction", "companyAction", "supplyConclusion"];
  const channelTypes = { tender: "Thầu", service: "Dịch vụ", dealer: "Đại lí" };
  const aging = { settled: "Đã tất toán", overdue: "Quá hạn", due: "Đến hạn hôm nay", not_due: "Chưa đến hạn", unknown: "Chưa xác định hạn" };
  const payment = { settled: "Đã tất toán", partial: "Thu một phần", unpaid: "Chưa thu" };
  const tabPresentation = {
    invoices: ["Danh mục hóa đơn", "Theo dõi giá trị hóa đơn, số tiền đã thu và số dư còn phải thu."],
    debtHistory: ["Lịch sử công nợ", "Bản lưu theo tháng import."]
  };
  const tabKeys = new Set(Object.keys(tabPresentation));
  const moneyFields = ["amount", "returns", "deductions", "openingCollected"];
  const blankData = () => ({ customers: [], invoices: [], payments: [] });
  const blankAppliedFilters = () => ({ search: "", type: "", customer: "", status: "", region: "", creditTerm: "" });
  const selectedRows = { invoices: new Set() };
  let data = blankData(), tab = "invoices", page = 1, editing = null, saving = false, deletingRows = false, pendingAttempt = null, loading = false;
  let appliedFilters = blankAppliedFilters();
  let hasRenderableData = false, displayLayerState = "empty", requestSerial = 0, lastAppliedRequest = 0;
  let filterRenderTimer = null;
  let accessLocked = false;
  let debtHistory = null;
  let session;
  try { session = JSON.parse(localStorage.getItem(sessionKey) || "null"); } catch {}
  const sessionExpiresAt = Date.parse(localStorage.getItem(expiresKey) || "");
  function lock(message, login = false) {
    accessLocked = true; lastAppliedRequest = ++requestSerial;
    $("receivablesApp").hidden = true;
    $("accessStatus").hidden = false;
    $("accessStatus").textContent = message;
    $("editDialog").close(); $("historyDialog").close();
    data = blankData();
    debtHistory?.clear();
    $("tableBody").replaceChildren(); $("formFields").replaceChildren(); $("historyContent").replaceChildren();
    if (login) location.replace(`login.html?next=${encodeURIComponent(location.pathname + location.search)}`);
  }
  if (!session?.username || !localStorage.getItem(tokenKey) || (Number.isFinite(sessionExpiresAt) && sessionExpiresAt <= Date.now())) { lock("Vui lòng đăng nhập.", true); return; }
  if (session.role !== "admin") { lock("Chỉ tài khoản Admin được truy cập Công nợ."); return; }
  debtHistory = window.SUPPLYDEMO_RECEIVABLES_HISTORY.create({ $, api, esc, currency, displayDate, displayTime });

  async function api(pathname = "", options = {}) {
    const isWrite = options.method && options.method !== "GET" && pathname !== "/imports/preview";
    const response = await fetch(`${window.SUPPLYDEMO_API_BASE_URL || ""}/api/receivables${pathname}`, {
      ...options, cache: "no-store", headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem(tokenKey) || ""}` }
    });
    const payload = await response.json();
    if (response.status === 401 || response.status === 403) lock(payload.error || "Không có quyền truy cập.", response.status === 401);
    if (!response.ok) throw Object.assign(new Error(payload.error || "Không thể lưu dữ liệu."), { status: response.status });
    if (isWrite && !accessLocked) {
      // A read started before this commit must never restore the previous ledger.
      lastAppliedRequest = ++requestSerial;
      if (validData(payload.snapshot)) {
        applyData(payload.snapshot, "fresh");
        await rememberData(data);
        payload.synchronized = true;
      } else {
        // Compatibility while the frontend and API are being deployed separately.
        try { await load(); payload.synchronized = true; }
        catch { displayLayerState = "stale"; payload.synchronized = false; }
      }
    }
    return payload;
  }
  async function rememberData(result) {
    try { await window.SUPPLYDEMO_RECEIVABLES_PREPARED_LAYER?.write?.(result); }
    catch { /* A local cache failure does not undo a server commit. */ }
  }
  const normalizeChannel = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  function customerChannelTypes(value) {
    const normalized = normalizeChannel(value);
    const types = [];
    if (["t", "thau"].includes(normalized) || /(^| )t( |$)/.test(normalized)) types.push("tender");
    if (["dv", "d v", "dich vu"].includes(normalized) || /(^| )d ?v( |$)/.test(normalized)) types.push("service");
    if (["dai li", "dai ly", "dl"].includes(normalized)) types.push("dealer");
    return types;
  }
  function creditTermMonths(invoiceDate, dueDate) {
    if (!invoiceDate || !dueDate) return null;
    const start = Date.parse(`${invoiceDate}T00:00:00Z`);
    const end = Date.parse(`${dueDate}T00:00:00Z`);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
    return Math.round((end - start) / 86400000 / 30);
  }
  function status(message = "", error = false, form = false) {
    const node = $(form ? "formStatus" : tab === "debtHistory" ? "debtHistoryPageStatus" : "pageStatus"); node.textContent = message; node.classList.toggle("error", error);
  }
  function validData(value) {
    return value && typeof value === "object" &&
      ["customers", "invoices", "payments"].every(key => Array.isArray(value[key]));
  }
  function revealApp() {
    $("accessStatus").hidden = true;
    $("receivablesApp").hidden = false;
  }
  function customer(id) { return data.customers.find(row => row.id === id); }
  function selectedRowId(row) { return row.id; }
  function activeSelection() { return selectedRows.invoices; }
  function pruneActiveSelection() {
    const selection = activeSelection();
    const validIds = new Set((data[tab] || []).filter(row => !row.imported || row.importActive !== false).map(row => selectedRowId(row)).filter(Boolean));
    [...selection].forEach(id => { if (!validIds.has(id)) selection.delete(id); });
    return selection;
  }
  function selectCell(id) {
    return `<td class="select-cell"><input type="checkbox" class="debt-row-checkbox" data-row-id="${esc(id)}" aria-label="Chọn dòng" ${activeSelection().has(id) ? "checked" : ""} /></td>`;
  }
  const options = (items, selected) => items.map(([value, name]) => `<option value="${esc(value)}"${String(selected) === String(value) ? " selected" : ""}>${esc(name)}</option>`).join("");
  const filterChoices = new Map();
  const normalizeChoice = value => String(value || "").trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/đ/g, "d");
  function filterValue(id) {
    const raw = $(id).value.trim();
    if (!raw) return "";
    const normalized = normalizeChoice(raw);
    const match = (filterChoices.get(id) || []).find(([value, label]) => normalizeChoice(label) === normalized || normalizeChoice(value) === normalized);
    return match ? String(match[0]) : "__unmatched__";
  }
  function setFilterValue(id, value = "") {
    const input = $(id);
    if (!String(value)) {
      input.value = "";
      input.dataset.value = "";
      return;
    }
    const match = (filterChoices.get(id) || []).find(([itemValue]) => String(itemValue) === String(value));
    input.value = match ? String(match[1]) : "";
    input.dataset.value = match ? String(match[0]) : "";
  }
  function setFilterChoices(id, items, preserve = true) {
    const input = $(id);
    const previousText = input.value;
    const previousValue = filterValue(id);
    filterChoices.set(id, items.map(([value, label]) => [String(value), String(label)]));
    if (preserve && previousValue !== "__unmatched__" && filterChoices.get(id).some(([value]) => value === previousValue)) {
      setFilterValue(id, previousValue);
    } else if (preserve && previousText) {
      input.value = previousText;
      input.dataset.value = "";
    } else {
      setFilterValue(id, "");
    }
    renderComboboxMenu(id);
  }
  function closeComboboxes(exceptId = "") {
    document.querySelectorAll(".debt-combobox").forEach(host => {
      if (host.dataset.comboboxId === exceptId) return;
      host.classList.remove("open");
      host.querySelector("input")?.setAttribute("aria-expanded", "false");
    });
  }
  function renderComboboxMenu(id, showAll = false) {
    const input = $(id), host = input.closest(".debt-combobox"), menu = host?.querySelector(".debt-combobox-menu");
    if (!menu) return;
    const query = showAll ? "" : normalizeChoice(input.value);
    const visible = (filterChoices.get(id) || []).filter(([, label]) => !query || normalizeChoice(label).includes(query));
    menu.innerHTML = visible.length
      ? visible.map(([value, label]) => `<button type="button" role="option" data-filter-value="${esc(value)}"${filterValue(id) === value ? ' aria-selected="true"' : ""}>${esc(label)}</button>`).join("")
      : '<span class="debt-combobox-empty">Không có lựa chọn phù hợp</span>';
  }
  function openCombobox(id, showAll = false) {
    closeComboboxes(id);
    const input = $(id), host = input.closest(".debt-combobox");
    renderComboboxMenu(id, showAll);
    host?.classList.add("open");
    input.setAttribute("aria-expanded", "true");
  }
  function setupFilterComboboxes() {
    document.querySelectorAll(".debt-filter-input").forEach(input => {
      const host = document.createElement("div");
      host.className = "debt-combobox";
      host.dataset.comboboxId = input.id;
      input.parentNode.insertBefore(host, input);
      host.appendChild(input);
      input.setAttribute("role", "combobox");
      input.setAttribute("aria-autocomplete", "list");
      input.setAttribute("aria-expanded", "false");
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "debt-combobox-toggle";
      toggle.setAttribute("aria-label", `Mở danh sách ${input.closest("label")?.firstChild?.textContent?.trim() || "bộ lọc"}`);
      toggle.textContent = "⌄";
      const menu = document.createElement("div");
      menu.className = "debt-combobox-menu";
      menu.id = `${input.id}Menu`;
      menu.setAttribute("role", "listbox");
      input.setAttribute("aria-controls", menu.id);
      host.append(toggle, menu);
      input.addEventListener("focus", () => openCombobox(input.id, true));
      input.addEventListener("click", () => openCombobox(input.id, true));
      input.addEventListener("input", () => {
        input.dataset.value = "";
        openCombobox(input.id);
      });
      input.addEventListener("keydown", event => {
        if (event.key === "Escape") { closeComboboxes(); input.blur(); }
        if (event.key === "ArrowDown") {
          event.preventDefault(); openCombobox(input.id);
          host.querySelector(".debt-combobox-menu button")?.focus();
        }
      });
      toggle.addEventListener("click", () => host.classList.contains("open") ? closeComboboxes() : openCombobox(input.id, true));
      menu.addEventListener("click", event => {
        const choice = event.target.closest("button[data-filter-value]");
        if (!choice) return;
        setFilterValue(input.id, choice.dataset.filterValue);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        closeComboboxes();
      });
    });
    document.addEventListener("pointerdown", event => {
      if (!event.target.closest(".debt-combobox")) closeComboboxes();
    });
  }
  function distinctChoices(values) {
    return [...new Set(values.map(value => String(value || "").trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, "vi"))
      .map(value => [value, value]);
  }
  function relevantCustomers(rows) {
    const source = rows.map(row => customer(row.customerId)).filter(Boolean);
    return [...new Map(source.map(row => [row.id, row])).values()];
  }
  function statusChoices(rows) {
    const choices = [];
    const add = (value, label) => {
      if (value && !choices.some(([existing]) => existing === value)) choices.push([value, label]);
    };
    rows.forEach(row => {
      add(row.agingStatus, aging[row.agingStatus] || row.agingStatus);
      add(row.paymentStatus, payment[row.paymentStatus] || row.paymentStatus);
      if (row.stopSupply) add("stopped", "Ngưng cấp");
      if (row.supplyRisk) add("at_risk", "Nguy cơ");
      if (row.policyMissing?.length) add("policy_missing", "Chưa đủ dữ liệu tính ngưng cấp");
    });
    return [["", "Tất cả"], ...choices];
  }
  function refreshFilterSuggestions() {
    const rows = tableRows();
    const rowsFor = field => rows.filter(row => rowMatchesFilters(row, appliedFilters, { excludeField: field }));
    const searchRows = rowsFor("search");
    const searchValues = [];
    const addSearch = value => { if (value !== undefined && value !== null && String(value).trim()) searchValues.push(value); };
    searchRows.forEach(row => {
      searchValuesForRow(row).forEach(addSearch);
    });
    setFilterChoices("searchInput", distinctChoices(searchValues), true);
    const channelKeys = [...new Set(rowsFor("type").flatMap(row => customerChannelTypes(row.channel || customer(row.customerId)?.channel)))];
    setFilterChoices("typeFilter", [["", "Tất cả"], ...channelKeys.map(value => [value, channelTypes[value] || value])], true);
    const customerChoices = relevantCustomers(rowsFor("customer"));
    setFilterChoices("customerFilter", [["", "Tất cả"], ...customerChoices.slice().sort((a, b) => a.name.localeCompare(b.name, "vi")).map(row => [row.id, `${row.code} — ${row.name}`])], true);
    setFilterChoices("statusFilter", statusChoices(rowsFor("status")), true);
    const regionCustomers = relevantCustomers(rowsFor("region"));
    setFilterChoices("regionFilter", [["", "Tất cả"], ...distinctChoices(regionCustomers.map(row => row.region))], true);
    const terms = [...new Set(rowsFor("creditTerm").map(row => creditTermMonths(row.invoiceDate, row.dueDate)).filter(value => value !== null))].sort((a, b) => a - b);
    setFilterChoices("creditTermFilter", [["", "Tất cả"], ...terms.map(value => [String(value), `${value} tháng`])], true);
  }
  function readFilterDraft() {
    const selectedSearch = filterValue("searchInput");
    return {
      search: selectedSearch && selectedSearch !== "__unmatched__" ? selectedSearch : $("searchInput").value.trim(),
      type: filterValue("typeFilter"),
      customer: filterValue("customerFilter"),
      status: filterValue("statusFilter"),
      region: filterValue("regionFilter"),
      creditTerm: filterValue("creditTermFilter")
    };
  }
  function invoiceCustomerField(selectedId = "") {
    const selected = customer(selectedId);
    const value = selected ? `${selected.code} — ${selected.name}` : "";
    const choices = data.customers.filter(row => row.active || row.id === selectedId);
    return `<label class="wide" for="field-customerName">Tên KH *<input name="customerName" id="field-customerName" type="text" value="${esc(value)}" list="invoiceCustomerOptions" placeholder="Nhập tên hoặc chọn khách hàng đã có" autocomplete="off" maxlength="300" required /><datalist id="invoiceCustomerOptions">${choices.map(row => `<option value="${esc(`${row.code} — ${row.name}`)}">${esc(row.name)}</option>`).join("")}</datalist></label>`;
  }
  function resolveInvoiceCustomer(entry) {
    const normalized = normalizeChoice(entry);
    if (!normalized) return { customer: null, ambiguous: false };
    const byLabel = data.customers.filter(row => normalizeChoice(`${row.code} — ${row.name}`) === normalized);
    if (byLabel.length === 1) return { customer: byLabel[0], ambiguous: false };
    const byName = data.customers.filter(row => normalizeChoice(row.name) === normalized);
    return { customer: byName.length === 1 ? byName[0] : null, ambiguous: byName.length > 1 };
  }
  function searchValuesForRow(row) {
    const kh = customer(row.customerId);
    return [kh?.code, kh?.name, kh?.channel, kh?.region, kh?.area, kh?.note,
      row.invoiceNumber, row.documentNumber, row.salesperson, row.description, row.channel, row.hospitalType, row.note, ...hospitalFields.map(field => kh?.[field])];
  }
  function rowMatchesFilters(row, filters = appliedFilters, { excludeField = "" } = {}) {
    const search = excludeField === "search" ? "" : filters.search.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/đ/g, "d");
    const typeFilter = excludeField === "type" ? "" : filters.type;
    const regionFilter = excludeField === "region" ? "" : filters.region;
    const customerFilter = excludeField === "customer" ? "" : filters.customer;
    const creditTermFilter = excludeField === "creditTerm" ? "" : filters.creditTerm;
    const state = excludeField === "status" ? "" : filters.status;
    const kh = customer(row.customerId);
    const haystack = searchValuesForRow(row).join(" ").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/đ/g, "d");
    return (!search || haystack.includes(search)) && (!typeFilter || customerChannelTypes(row.channel || kh?.channel).includes(typeFilter))
      && (!regionFilter || kh?.region === regionFilter)
      && (!customerFilter || row.customerId === customerFilter)
      && (!creditTermFilter || creditTermMonths(row.invoiceDate, row.dueDate) === Number(creditTermFilter))
      && (!state || row.agingStatus === state || row.paymentStatus === state || (state === "stopped" && row.stopSupply) || (state === "at_risk" && row.supplyRisk) || (state === "policy_missing" && row.policyMissing?.length));
  }
  function tableRows() {
    const invoices = data.invoices.filter(row => !row.imported || row.importActive !== false);
    const represented = new Set(invoices.map(row => row.customerId));
    // Keep hospitals settled by a later import, not unrelated legacy customer references.
    // Explicit invoice deletion removes this provenance; omission from a file retains it.
    const importedCustomers = new Set(data.invoices.filter(row => row.imported).map(row => row.customerId));
    return [...invoices, ...data.customers.filter(kh => importedCustomers.has(kh.id) && !represented.has(kh.id)).map(kh => ({
      id: "hospital:" + kh.id, customerId: kh.id, hospitalOnly: true, remaining: 0,
      channel: kh.channel, hospitalType: kh.hospitalType, paymentStatus: "settled", agingStatus: "settled", updatedAt: kh.updatedAt || ""
    }))];
  }
  function filteredRows() {
    return tableRows().filter(row => rowMatchesFilters(row)).sort((a, b) =>
      (customer(a.customerId)?.name || "").localeCompare(customer(b.customerId)?.name || "", "vi")
      || a.customerId.localeCompare(b.customerId)
      || (a.invoiceDate || "").localeCompare(b.invoiceDate || "")
      || (a.invoiceNumber || "").localeCompare(b.invoiceNumber || ""));
  }
  function receivablesTaskObjectName(kh, invoice = null) {
    const clean = value => String(value ?? "").replace(/\s+/g, " ").trim();
    const name = clean(kh?.name);
    if (!name) return "";
    if (!invoice) return `${name} · Công nợ tổng`;
    const number = clean(invoice.invoiceNumber), documentNumber = clean(invoice.documentNumber);
    return [name, number ? `HĐ số: ${number}` : documentNumber ? `Chứng từ: ${documentNumber}` : "Hóa đơn chưa có số"].join(" · ");
  }
  function render() {
    if (tab === "debtHistory") { debtHistory.render(data.importHistory); return; }
    const rows = filteredRows();
    const selection = pruneActiveSelection();
    const pages = Math.max(1, Math.ceil(rows.length / 50)); page = Math.min(page, pages);
    const [sectionTitle, sectionSubtitle] = tabPresentation[tab];
    $("debtSectionTitle").textContent = sectionTitle;
    $("debtSectionSubtitle").textContent = sectionSubtitle;
    const heads = ["Mã khách hàng", "Người quản lí", "Số chứng từ", "Ngày hóa đơn", "Số hóa đơn", "Diễn giải", "Hạn thanh toán", "Giá trị hóa đơn", "Trả lại/Giảm giá", "CK thanh toán/giảm trừ khác", "Số đã thu", "Số còn phải thu", "Số ngày quá hạn", "Kênh", "Loại địa bàn", "Nguy cơ", "Ngưng cấp", "Số tiền cần thu để được giao hàng", "Ghi chú", "TÌNH TRẠNG", "Hướng xử lý phía Bệnh viện", "Hướng xử lý phía Công ty", "KẾT LUẬN VỀ CUNG ỨNG HÀNG", "Thao tác"];
    const columnCount = heads.length + 1;
    const wideColumns = new Set(["CK thanh toán/giảm trừ khác", "Số tiền cần thu để được giao hàng", "Ghi chú", "TÌNH TRẠNG", "Hướng xử lý phía Bệnh viện", "Hướng xử lý phía Công ty", "KẾT LUẬN VỀ CUNG ỨNG HÀNG"]);
    const widths = [42, ...heads.map(label => label === "Diễn giải" ? 320 : label === "Thao tác" ? 200 : wideColumns.has(label) ? 240 : 160)];
    $("tableColumns").innerHTML = widths.map(width => `<col style="width:${width}px" />`).join("");
    $("invoiceTable").style.setProperty("--debt-table-width", `${widths.reduce((sum, width) => sum + width, 0)}px`);
    $("tableHead").innerHTML = `<tr><th class="select-cell"><input type="checkbox" id="selectAllRows" aria-label="Chọn tất cả dòng đang hiển thị" /></th>${heads.map((label, index) => `<th${(index >= 7 && index <= 12) || index === 17 ? ' class="debt-number"' : ""}>${label}</th>`).join("")}</tr>`;
    const visibleRows = rows.slice((page - 1) * 50, page * 50);
    // Span only the invoices rendered on this page, plus their hospital heading.
    const visibleInvoiceCounts = new Map();
    visibleRows.forEach(row => {
      if (!row.hospitalOnly) visibleInvoiceCounts.set(row.customerId, (visibleInvoiceCounts.get(row.customerId) || 0) + 1);
    });
    let lastCustomer = null;
    $("tableBody").innerHTML = visibleRows.map(row => {
      const kh = customer(row.customerId);
      let header = "";
      if (lastCustomer !== row.customerId) {
        lastCustomer = row.customerId;
        const groupRows = rows.filter(i => i.customerId === row.customerId && !i.hospitalOnly);
        const hospitalRowSpan = 1 + (visibleInvoiceCounts.get(row.customerId) || 0);
        const moneyTotals = ["amount", "returns", "deductions", "collected", "remaining"].map(field => groupRows.reduce((sum, i) => sum + BigInt(i[field] || 0), 0n));
        header = `<tr class="debt-hospital-row" data-hospital-id="${esc(row.customerId)}"><td colspan="${heads.indexOf("Giá trị hóa đơn") + 1}"><strong>${esc(kh?.name || "Khách hàng không tồn tại")}</strong><small>${esc(kh?.code)} · ${groupRows.length} hóa đơn${groupRows.length ? "" : " · Không còn công nợ hóa đơn"}</small></td>
          ${moneyTotals.map(value => `<td class="debt-number">${currency(value)}</td>`).join("")}
          <td></td><td>${esc(kh?.channel)}</td><td>${esc(kh?.hospitalType)}</td><td></td><td></td><td></td>
          ${hospitalFields.map(field => `<td class="debt-hospital-note" rowspan="${hospitalRowSpan}">${esc(kh?.[field])}</td>`).join("")}
          <td><div class="debt-actions"><button class="row-btn" data-hospital-edit="${esc(row.customerId)}">Thông tin bệnh viện</button><button class="row-btn" data-hospital-history="${esc(row.customerId)}">Lịch sử hóa đơn</button>${globalThis.SUPPLYDEMO_TASK_HANDOFF?.buttonHtml("Công nợ", receivablesTaskObjectName(kh)) || ""}</div></td></tr>`;
      }
      if (row.hospitalOnly) return header;
      const buttons = row.imported ? '<span class="debt-muted">Từ Excel</span>' : `<div class="debt-actions"><button class="row-btn" data-edit="${esc(row.id)}">Điều chỉnh</button><button class="row-btn" data-receipt="${esc(row.id)}">Ghi nhận thu</button></div>`;
      const policyText = row.policyMissing?.length ? `<small>Chưa đủ: ${esc(row.policyMissing.join(", "))}</small>` : "";
      return header + `<tr data-debt-row-id="${esc(row.id)}">${selectCell(row.id)}<td>${esc(kh?.code || "Khách hàng không tồn tại")}</td><td>${esc(row.salesperson)}</td><td>${esc(row.documentNumber)}</td><td>${displayDate(row.invoiceDate)}</td><td>${esc(row.invoiceNumber)}</td><td class="debt-description">${esc(row.description)}</td><td>${displayDate(row.dueDate)}</td>
        ${[row.amount, row.returns, row.deductions, row.collected, row.remaining].map(value => `<td class="debt-number">${currency(value)}</td>`).join("")}
        <td class="debt-number">${row.overdueDays || 0}</td><td>${esc(row.channel || kh?.channel)}</td><td>${esc(row.hospitalType || kh?.hospitalType)}</td>
        <td>${esc(row.supplyRisk)}</td><td>${esc(row.stopSupply)}${policyText}</td><td class="debt-number">${row.requiredCollection == null ? "" : currency(row.requiredCollection)}</td>
        <td>${buttons}${globalThis.SUPPLYDEMO_TASK_HANDOFF?.buttonHtml("Công nợ", receivablesTaskObjectName(kh, row)) || ""}</td></tr>`;
    }).join("") || `<tr class="debt-empty-row"><td class="empty-cell" colspan="${columnCount}"><strong>Chưa có hóa đơn phù hợp</strong><span>Import file Excel hoặc thay đổi bộ lọc.</span></td></tr>`;
    const invoiceRows = rows.filter(row => !row.hospitalOnly);
    $("tableSummary").textContent = `${new Set(rows.map(row => row.customerId)).size} khách hàng · ${invoiceRows.length} hóa đơn · Còn phải thu ${currency(invoiceRows.reduce((sum, row) => sum + BigInt(row.remaining), 0n))} VND`;
    if (selection.size) $("tableSummary").textContent += ` · ${selection.size} đang chọn`;
    const visibleIds = visibleRows.filter(row => !row.hospitalOnly).map(row => selectedRowId(row)).filter(Boolean);
    const selectedVisibleCount = visibleIds.filter(id => selection.has(id)).length;
    const selectAll = $("selectAllRows");
    selectAll.checked = Boolean(visibleIds.length && selectedVisibleCount === visibleIds.length);
    selectAll.indeterminate = Boolean(selectedVisibleCount && selectedVisibleCount < visibleIds.length);
    $("deleteSelectedRowsBtn").disabled = deletingRows || selection.size === 0;
    $("tableHead").closest(".debt-table-scroll").setAttribute("aria-label", "Bảng công nợ; cuộn ngang để xem các cột còn lại");
    renderFreshness();
    $("pageInfo").textContent = `Trang ${page}/${pages}`; $("prevBtn").disabled = page <= 1; $("nextBtn").disabled = page >= pages;
  }
  function renderFreshness() {
    const preparedNotice = displayLayerState === "prepared"
      ? "Dữ liệu đã nạp sẵn · "
      : displayLayerState === "stale" ? "Dữ liệu gần nhất trên thiết bị; chưa đối chiếu được với máy chủ · " : "";
    $("dataFreshness").textContent = `${preparedNotice}${data.latestImport ? `Mốc tính quá hạn ${displayDate(data.latestImport.asOfDate)} · ${data.latestImport.filename} · ${displayTime(data.latestImport.at)}. Số tiền theo file; số ngày quá hạn tính tại mốc đã lưu của lần import.` : "Chưa import báo cáo tháng. Số dư hóa đơn nhập tay là số lũy kế hiện tại."}`;
  }
  function setVisibleRowsSelected(checked) {
    const selection = activeSelection();
    document.querySelectorAll("#tableBody .debt-row-checkbox").forEach(checkbox => {
      const id = checkbox.dataset.rowId;
      if (checked) selection.add(id); else selection.delete(id);
    });
    render();
  }
  function setRowSelected(id, checked) {
    if (!id) return;
    if (checked) activeSelection().add(id); else activeSelection().delete(id);
    render();
  }
  async function deleteSelectedRows() {
    if (tab !== "invoices") return;
    const selection = pruneActiveSelection();
    if (!selection.size || deletingRows) return;
    const selectedTab = tab;
    const rowLabel = "hóa đơn";
    const cascadeNote = " Toàn bộ khoản thu được giữ cùng hóa đơn và sẽ trở lại khi khôi phục ở Lưu trữ → Công nợ.";
    if (!window.confirm(`Đưa ${selection.size} ${rowLabel} đang chọn vào Lưu trữ?${cascadeNote}`)) return;
    deletingRows = true;
    $("deleteSelectedRowsBtn").disabled = true;
    status(`Đang lưu trữ ${selection.size} ${rowLabel}…`);
    try {
      const result = await api("/delete-rows", { method: "POST", body: JSON.stringify({ tab: selectedTab, ids: [...selection], versions: Object.fromEntries(data.invoices.filter(row => selection.has(row.id)).map(row => [row.id, row.version])), mutationId: crypto.randomUUID() }) });
      const deletedCount = result.summary.total;
      selection.clear();
      render();
      if (result.synchronized) {
        status(`Đã đưa ${deletedCount} ${rowLabel} vào Lưu trữ.`);
      } else {
        status(`Đã đưa ${deletedCount} ${rowLabel} vào Lưu trữ nhưng chưa tải lại được danh sách. Bấm Làm mới để xem.`, true);
      }
    } catch (error) {
      status(error.message, true);
    } finally {
      deletingRows = false;
      $("deleteSelectedRowsBtn").disabled = activeSelection().size === 0;
    }
  }
  function tabFromLocation() {
    const requested = new URLSearchParams(location.search).get("tab") || "invoices";
    return tabKeys.has(requested) ? requested : "invoices";
  }
  function syncTabUrl(next, historyMode) {
    const url = new URL(location.href);
    url.searchParams.set("tab", next);
    history[`${historyMode}State`]({ ...(history.state || {}), receivablesTab: next }, "", url);
  }
  function switchTab(next, { historyMode = "" } = {}) {
    if (!tabKeys.has(next)) next = "invoices";
    clearTimeout(filterRenderTimer); filterRenderTimer = null;
    tab = next; page = 1; appliedFilters = blankAppliedFilters(); closeComboboxes();
    ["searchInput", "typeFilter", "statusFilter", "customerFilter", "regionFilter", "creditTermFilter"].forEach(id => setFilterValue(id, ""));
    document.querySelector(".debt-table-scroll").scrollLeft = 0;
    document.querySelectorAll("[data-tab]").forEach(button => {
      const active = button.dataset.tab === tab;
      button.setAttribute("aria-selected", String(active));
      button.classList.toggle("active", active);
    });
    $("debtPanel").hidden = tab !== "invoices";
    $("debtHistoryPanel").hidden = tab !== "debtHistory";
    if (tab !== "debtHistory") debtHistory.deactivate();
    $("addBtn").textContent = "Thêm hóa đơn";
    $("searchInput").placeholder = "Khách hàng, số hóa đơn, số chứng từ…";
    if (historyMode) syncTabUrl(tab, historyMode);
    refreshFilterSuggestions();
    status(); render();
  }
  function applyData(result, source = "fresh") {
    if (accessLocked) return false;
    if (!validData(result)) throw new Error("Dữ liệu Công nợ không đúng định dạng.");
    if (hasRenderableData && (Number(result.revision) || 0) < (Number(data.revision) || 0)) return false;
    data = result;
    displayLayerState = source;
    hasRenderableData = true;
    for (const key of Object.keys(selectedRows)) {
      const validIds = new Set(data[key].filter(row => !row.imported || row.importActive !== false).map(row => selectedRowId(row)));
      for (const id of selectedRows[key]) if (!validIds.has(id)) selectedRows[key].delete(id);
    }
    refreshFilterSuggestions();
    render();
    revealApp();
    return true;
  }
  async function load({ requestPromise = null, background = false } = {}) {
    const requestId = ++requestSerial;
    if (!background) {
      loading = true; $("reloadBtn").disabled = true;
    }
    try {
      let result = requestPromise ? await requestPromise : null;
      if (!validData(result)) result = await api();
      if (requestId === requestSerial && requestId >= lastAppliedRequest) {
        lastAppliedRequest = requestId;
        if (applyData(result, "fresh")) await rememberData(result);
        if (background) status();
      }
      return result;
    } catch (error) {
      if (requestId !== requestSerial) return null;
      if (background && hasRenderableData) {
        displayLayerState = "stale";
        status("Đang hiển thị dữ liệu gần nhất; chưa thể đối chiếu với máy chủ. Bấm Làm mới để thử lại.", true);
        render();
        return null;
      }
      throw error;
    } finally {
      if (!background) {
        loading = false; $("reloadBtn").disabled = false;
      }
    }
  }
  async function revalidatePrepared() {
    const layer = window.SUPPLYDEMO_RECEIVABLES_PREPARED_LAYER;
    if (accessLocked || loading || !hasRenderableData || !layer?.revalidate) return;
    const requestId = ++requestSerial;
    try {
      const result = await layer.revalidate();
      if (requestId !== requestSerial || accessLocked) return;
      if (!validData(result)) throw new Error("Chưa kiểm tra được phiên bản Công nợ.");
      lastAppliedRequest = requestId;
      if ((Number(result.revision) || 0) < (Number(data.revision) || 0)) return;
      if (result.revision !== data.revision || result.today !== data.today) applyData(result, "fresh");
      else { displayLayerState = "fresh"; renderFreshness(); }
    } catch (error) {
      if (requestId !== requestSerial || accessLocked) return;
      if (error.status === 401 || error.status === 403) { lock(error.message, error.status === 401); return; }
      displayLayerState = "stale"; renderFreshness();
    }
  }
  async function initializeData() {
    const layer = window.SUPPLYDEMO_RECEIVABLES_PREPARED_LAYER;
    try {
      if (!layer?.ensure) { await load(); return; }
      const requestId = ++requestSerial;
      const prepared = await layer.read().catch(() => null);
      if (requestId !== requestSerial || accessLocked) return;
      if (validData(prepared)) {
        applyData(prepared, "prepared");
        // Upgrade an older cached payload once, not every time the user switches tabs.
        if (!Array.isArray(prepared.importHistory)) { await load(); return; }
        void revalidatePrepared();
        return;
      }
      // Consume the preloader's single request instead of starting the API flow again.
      const result = await (window.SUPPLYDEMO_RECEIVABLES_PREFETCH_PROMISE || layer.ensure());
      if (requestId !== requestSerial || accessLocked) return;
      if (!validData(result)) throw new Error("Chưa nạp được dữ liệu.");
      if (!Array.isArray(result.importHistory)) { await load(); return; }
      lastAppliedRequest = requestId;
      applyData(result, "fresh");
    } catch (error) {
      if (!accessLocked) $("accessStatus").textContent = `Không thể mở Công nợ: ${error.message}. Vui lòng tải lại trang.`;
    }
  }
  async function renderCurrentFilters() {
    appliedFilters = readFilterDraft();
    page = 1;
    refreshFilterSuggestions();
    render();
  }
  function scheduleReceivablesRender(delay = 90) {
    clearTimeout(filterRenderTimer);
    filterRenderTimer = setTimeout(() => {
      filterRenderTimer = null;
      void renderCurrentFilters();
    }, delay);
  }
  function field(name, value = "", type = "text", required = false, extra = "") {
    const wide = [...hospitalFields, "description", "customerId", "customerName", "changeReason"].includes(name);
    const attrs = `name="${name}" id="field-${name}" aria-label="${esc(labels[name])}${required ? " *" : ""}${moneyFields.includes(name) ? " (VND)" : ""}" ${required ? "required" : ""}`;
    let control;
    if (type === "textarea") control = `<textarea ${attrs} rows="3" maxlength="5000">${esc(value)}</textarea>`;
    else if (type === "select") control = `<select ${attrs}>${extra}</select>`;
    else control = `<input ${attrs} type="${type}" value="${esc(value)}" ${type === "number" ? 'min="0" step="1" max="9007199254740991"' : type === "text" ? 'maxlength="300"' : ""} ${extra} />`;
    return `<label class="${wide ? "wide" : ""}" for="field-${name}">${labels[name]}${required ? " *" : ""}${moneyFields.includes(name) ? " (VND)" : ""}${control}</label>`;
  }
  function openEdit(id = "") {
    const row = data[tab].find(item => item.id === id) || {};
    if (row.imported) { openHospital(row.customerId); return; }
    editing = { collection: tab, id, version: row.version };
    pendingAttempt = null; $("conflictActions").hidden = true;
    $("editTitle").textContent = `${id ? "Điều chỉnh" : "Thêm"} hóa đơn công nợ`;
    const isNewInvoice = !id;
    $("formFields").innerHTML = invoiceCustomerField(row.customerId || filterValue("customerFilter"))
      + `<p class="wide debt-muted">${isNewInvoice ? "Gõ tên KH mới hoặc bấm vào ô để chọn khách hàng trong danh sách. Tên mới sẽ được tạo trong nhóm Đại lí khi hóa đơn lưu thành công." : "Bấm vào ô để chọn khách hàng trong danh sách."}</p>`
      + field("invoiceNumber", row.invoiceNumber, "text", true) + field("series", row.series) + field("documentNumber", row.documentNumber)
      + field("invoiceDate", row.invoiceDate, "date", true) + field("dueDate", row.dueDate, "date") + field("salesperson", row.salesperson)
      + moneyFields.slice(0, 3).map(key => field(key, row[key] || "", "number", key === "amount")).join("")
      + `<input type="hidden" name="openingCollected" value="${esc(row.openingCollected || 0)}" /><input type="hidden" name="openingDate" value="${esc(row.openingDate || "")}" />`
      + field("description", row.description, "textarea") + field("note", row.note, "textarea");
    $("balancePreview").hidden = false; preview(); status("", false, true);
    $("editDialog").showModal();
  }
  function preview() {
    if (editing?.collection !== "invoices") return;
    const values = Object.fromEntries(new FormData($("editForm")));
    const extraCollected = data.payments.filter(p => p.invoiceId === editing.id && !p.voided).reduce((sum,p) => sum + p.amount, 0);
    const remaining = Number(values.amount || 0) - Number(values.returns || 0) - Number(values.deductions || 0) - Number(values.openingCollected || 0) - extraCollected;
    $("balancePreview").textContent = `Còn phải thu sau khi lưu: ${currency(remaining)} VND`;
  }
  function setSaving(value, keepFieldsLocked = false) {
    saving = value;
    $("saveBtn").disabled = value;
    $("saveBtn").textContent = value ? "Đang lưu…" : pendingAttempt ? "Thử lưu lại" : "Lưu";
    $("formFields").querySelectorAll("input,select,textarea").forEach(node => { node.disabled = value || keepFieldsLocked; });
    $("closeEditBtn").disabled = value; $("cancelEditBtn").disabled = value;
  }
  async function save(event) {
    event.preventDefault(); if (saving) return;
    const attempt = pendingAttempt || { ...Object.fromEntries(new FormData($("editForm"))), version: editing.version, mutationId: crypto.randomUUID() };
    if (!pendingAttempt && editing.collection === "payments") { attempt.invoiceVersion = editing.invoiceVersion; attempt.voided = attempt.voided === "true"; }
    if (!pendingAttempt && editing.collection === "invoices") {
      const customerEntry = String(attempt.customerName || "").trim();
      const resolved = resolveInvoiceCustomer(customerEntry);
      if (!customerEntry) {
        pendingAttempt = null;
        status("Vui lòng nhập Tên KH hoặc chọn trong danh sách.", true, true);
        return;
      }
      if (resolved.ambiguous) {
        pendingAttempt = null;
        status("Có nhiều khách hàng trùng tên. Hãy chọn đúng dòng có Mã KH trong danh sách.", true, true);
        return;
      }
      if (editing.id && !resolved.customer) {
        pendingAttempt = null;
        status("Khi điều chỉnh hóa đơn, vui lòng chọn khách hàng đã có trong danh sách.", true, true);
        return;
      }
      attempt.customerId = resolved.customer?.id || "";
      attempt.customerName = resolved.customer?.name || customerEntry;
    }
    pendingAttempt = attempt; setSaving(true); status("", false, true);
    let saved = false;
    try {
      const createsDealer = editing.collection === "invoices" && !editing.id && !attempt.customerId;
      const requestPath = createsDealer ? "/invoices/with-customer" : `/${editing.collection}${editing.id ? `/${editing.id}` : ""}`;
      let requestBody = attempt;
      if (createsDealer) {
        const { customerName, mutationId, version, ...invoice } = attempt;
        requestBody = { customerName, invoice, mutationId };
      }
      const result = await api(requestPath, { method: editing.id ? "PATCH" : "POST", body: JSON.stringify(requestBody) });
      saved = true; pendingAttempt = null; $("editDialog").close();
      if (result.synchronized) status("Đã lưu thành công.");
      else status("Đã lưu thành công nhưng chưa tải lại được danh sách. Bấm Làm mới để xem.", true);
    } catch (error) {
      if (error.status && error.status < 500) pendingAttempt = null;
      $("conflictActions").hidden = error.status !== 409;
      status(pendingAttempt ? "Chưa xác định được kết quả lưu. Nội dung được giữ nguyên; bấm Thử lưu lại để kiểm tra và tránh tạo trùng." : error.message, true, true);
    } finally { setSaving(false, !saved && Boolean(pendingAttempt)); }
  }
  function valueLabel(key, value) {
    if (value === undefined || value === null || value === "") return "—";
    if (moneyFields.includes(key)) return `${currency(value)} VND`;
    if (key === "customerId") { const kh = customer(value); return kh ? `${kh.code} — ${kh.name}` : value; }
    if (key === "invoiceId") return data.invoices.find(i => i.id === value)?.invoiceNumber || value;
    if (typeof value === "boolean") return value ? "Có" : "Không";
    return String(value);
  }
  function recordDetails(before, after) {
    const visibleKeys = Object.keys(labels);
    return `<dl>${visibleKeys.filter(key => key in after && (!before || before[key] !== after[key])).map(key => `<dt>${labels[key]}</dt><dd>${before ? `${esc(valueLabel(key, before[key]))} → ` : ""}${esc(valueLabel(key, after[key]))}</dd>`).join("")}</dl>`;
  }
  async function compare() {
    try {
      await load(); const latest = (editing.collection === "hospitals" ? data.customers : data[editing.collection]).find(row => row.id === editing.id) || (editing.collection === "payments" ? data.invoices.find(i => i.id === editing.invoiceId) : null);
      $("historyTitle").textContent = "Bản mới nhất đã lưu";
      $("historyContent").innerHTML = latest ? recordDetails(null, latest, editing.collection) : "Không tìm thấy bản ghi. Nội dung đang nhập vẫn được giữ nguyên.";
      $("historyDialog").showModal();
    } catch (error) { status(error.message, true, true); }
  }
  function beginEditor(collection, row = {}) {
    $("historyDialog").close();
    editing = { collection, id: row.id || "", version: row.version };
    pendingAttempt = null; $("conflictActions").hidden = true; $("balancePreview").hidden = true;
    status("", false, true); $("saveBtn").textContent = "Lưu";
  }
  function openPayment(invoiceId, paymentId = "") {
    const invoice = data.invoices.find(i => i.id === invoiceId);
    if (!invoice || invoice.imported) return;
    const row = data.payments.find(p => p.id === paymentId) || {};
    beginEditor("payments", row); editing.invoiceVersion = invoice.version; editing.invoiceId = invoiceId;
    $("editTitle").textContent = row.id ? "Điều chỉnh khoản thu" : "Ghi nhận tiền đã thu";
    $("formFields").innerHTML = `<p class="wide">${esc(customer(invoice.customerId)?.name)} · Hóa đơn ${esc(invoice.invoiceNumber)} · Còn phải thu: <strong>${currency(invoice.remaining)} VND</strong></p>`
      + field("invoiceId", "", "select", true, options([[invoiceId, invoice.invoiceNumber]], invoiceId))
      + field("period", row.period || data.today.slice(0, 7), "month", true, `max="${data.today.slice(0,7)}"`)
      + field("paymentDate", row.paymentDate, "date", false, `max="${data.today}"`)
      + '<p class="wide debt-muted">Nhập tiền thu thêm của hóa đơn theo Excel kế toán, không nhập số đã thu lũy kế. Nếu chỉ biết tháng, để trống ngày thu thực tế. Một khoản trả cho nhiều hóa đơn phải chia đúng số tiền vào từng hóa đơn.</p>'
      + field("amount", row.amount || "", "number", true).replaceAll("Giá trị hóa đơn", "Số tiền thu thêm")
      + field("reference", row.reference, "text", true)
      + (row.id ? field("voided", "", "select", true, options([["false", "Có hiệu lực"], ["true", "Hủy khoản ghi nhận sai"]], row.voided)) + field("changeReason", "", "textarea", true) : "")
      + field("note", row.note, "textarea");
    $("editDialog").showModal();
  }
  function openHospital(id) {
    const row = customer(id); if (!row) return;
    beginEditor("hospitals", row);
    $("editTitle").textContent = `Thông tin bệnh viện — ${row.name}`;
    $("formFields").innerHTML = field("channel", "", "select", false, options([["", "Chưa xác định"], ["Thầu", "Thầu"], ["Dịch vụ", "Dịch vụ"], ...(!["", "Thầu", "Dịch vụ"].includes(row.channel || "") ? [[row.channel, row.channel]] : [])], row.channel || ""))
      + field("hospitalType", "", "select", false, options([["", "Chưa xác định"], ["BV công", "BV công lập"], ["BV tư", "BV tư"], ["Phòng khám ĐK tư nhân", "Phòng khám ĐK tư nhân"], ...(!["", "BV công", "BV tư", "Phòng khám ĐK tư nhân"].includes(row.hospitalType || "") ? [[row.hospitalType, row.hospitalType]] : [])], row.hospitalType || ""))
      + hospitalFields.map(name => field(name, row[name], "textarea")).join("");
    $("editDialog").showModal();
  }
  function hospitalHistory(id) {
    const kh = customer(id); if (!kh) return;
    const invoices = data.invoices.filter(row => row.customerId === id);
    $("historyTitle").textContent = `Lịch sử hóa đơn — ${kh.name}`;
    $("historyContent").innerHTML = `<div class="table-scroll"><table class="debt-table"><thead><tr>${["Số hóa đơn", "Số chứng từ", "Ngày hóa đơn", "Hạn thanh toán", "Giá trị hóa đơn", "Đã thu theo ghi nhận gần nhất", "Còn phải thu", "Trạng thái"].map((v, index) => `<th${index >= 4 && index <= 6 ? ' class="debt-number"' : ""}>${v}</th>`).join("")}</tr></thead><tbody>${invoices.map(row => `<tr><td>${esc(row.invoiceNumber)}</td><td>${esc(row.documentNumber)}</td><td>${displayDate(row.invoiceDate)}</td><td>${displayDate(row.dueDate)}</td><td class="debt-number">${currency(row.amount)}</td><td class="debt-number">${currency(row.collected)}</td><td class="debt-number">${currency(row.remaining)}</td><td>${row.settledByImport ? `Đã thanh toán (không còn trong file tháng ${esc(row.settledInMonth)})` : esc(payment[row.paymentStatus])}</td></tr>`).join("") || '<tr><td colspan="8">Chưa có hóa đơn</td></tr>'}</tbody></table></div>`;
    $("historyDialog").showModal();
  }
  function setup() {
    debtHistory.setup();
    setupFilterComboboxes();
    setFilterChoices("searchInput", [], false);
    setFilterChoices("typeFilter", [["", "Tất cả"], ...Object.entries(channelTypes)], false);
    setFilterChoices("customerFilter", [["", "Tất cả"]], false);
    setFilterChoices("regionFilter", [["", "Tất cả"]], false);
    setFilterChoices("creditTermFilter", [["", "Tất cả"], ["3", "3 tháng"], ["6", "6 tháng"], ["9", "9 tháng"]], false);
    document.querySelectorAll("[data-tab]").forEach(button => button.addEventListener("click", () => switchTab(button.dataset.tab, { historyMode: "push" })));
    document.querySelectorAll(".nav-item[data-page-url]").forEach(button => button.addEventListener("click", () => { location.href = button.dataset.pageUrl; }));
    ["searchInput", "typeFilter", "statusFilter", "customerFilter", "regionFilter", "creditTermFilter"].forEach(id => $(id).addEventListener("input", () => scheduleReceivablesRender()));
    $("addBtn").addEventListener("click", () => openEdit());
    $("reloadBtn").addEventListener("click", () => load().then(() => status("Đã cập nhật danh sách.")).catch(error => status(error.message, true)));
    $("deleteSelectedRowsBtn").addEventListener("click", deleteSelectedRows);
    $("prevBtn").addEventListener("click", () => { page--; render(); }); $("nextBtn").addEventListener("click", () => { page++; render(); });
    $("tableHead").addEventListener("change", event => { if (event.target.id === "selectAllRows") setVisibleRowsSelected(event.target.checked); });
    $("tableBody").addEventListener("change", event => {
      const checkbox = event.target.closest(".debt-row-checkbox");
      if (checkbox) setRowSelected(checkbox.dataset.rowId, checkbox.checked);
    });
    $("tableBody").addEventListener("click", event => {
      const button = event.target.closest("button"); if (!button) return;
      if (button.dataset.receipt) openPayment(button.dataset.receipt);
      if (button.dataset.edit) openEdit(button.dataset.edit);
      if (button.dataset.hospitalEdit) openHospital(button.dataset.hospitalEdit);
      if (button.dataset.hospitalHistory) hospitalHistory(button.dataset.hospitalHistory);
    });
    $("editForm").addEventListener("submit", save); $("editForm").addEventListener("input", preview);
    ["closeEditBtn", "cancelEditBtn"].forEach(id => $(id).addEventListener("click", () => { if (!saving) $("editDialog").close(); }));
    $("editDialog").addEventListener("cancel", event => { if (saving) event.preventDefault(); });
    $("closeHistoryBtn").addEventListener("click", () => $("historyDialog").close()); $("compareBtn").addEventListener("click", compare);
    const chip = document.createElement("div"); chip.className = "auth-chip";
    chip.innerHTML = `<div><strong>${esc(session.displayName || session.username)}</strong><span>Admin</span></div><button class="row-btn" id="debtLogoutBtn">Đăng xuất</button>`;
    document.body.appendChild(chip); $("debtLogoutBtn").addEventListener("click", () => { [sessionKey, tokenKey, expiresKey].forEach(key => localStorage.removeItem(key)); lock("Đã đăng xuất.", true); });
    const toggle = document.createElement("button"); toggle.className = "sidebar-toggle"; toggle.type = "button"; toggle.setAttribute("aria-label", "Ẩn/hiện thanh điều hướng"); toggle.textContent = "‹";
    document.body.appendChild(toggle); toggle.addEventListener("click", () => document.body.classList.toggle("sidebar-collapsed"));
    window.addEventListener("storage", event => { if ([sessionKey, tokenKey].includes(event.key)) lock("Phiên đăng nhập đã thay đổi. Vui lòng tải lại trang."); });
    window.addEventListener("popstate", () => switchTab(tabFromLocation()));
    window.addEventListener("focus", () => { void revalidatePrepared(); });
    switchTab(tabFromLocation(), { historyMode: "replace" });
  }
  setup();
  globalThis.SUPPLYDEMO_TASK_SOURCE_VIEW = { capture: () => ({ kind: "receivables", page, filters: { ...appliedFilters } }) };
  const returnView = globalThis.SUPPLYDEMO_TASK_RETURN?.pending()?.view;
  if (returnView?.kind === "receivables") {
    for (const key of Object.keys(appliedFilters)) if (typeof returnView.filters?.[key] === "string") appliedFilters[key] = returnView.filters[key];
    page = Math.min(50000, Math.max(1, Number(returnView.page) || 1));
    for (const [id, key] of [["searchInput", "search"], ["typeFilter", "type"], ["statusFilter", "status"], ["customerFilter", "customer"], ["regionFilter", "region"], ["creditTermFilter", "creditTerm"]]) setFilterValue(id, appliedFilters[key]);
  }
  void initializeData();
})();
