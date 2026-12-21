"use strict";

(function initializeBusinessSummaryPage() {
  const elements = {};
  let payload = null;
  let requestSequence = 0;
  let activeTab = "sales-records";
  let recordsRenderFrame = 0;
  let tabPanelResizeObserver = null;
  const tabPanelHeights = new Map();
  let loadError = "";
  const BUSINESS_SUMMARY_DISPLAY_LAYER_CACHE_PREFIX = "supplyDemoLocal.businessSummary.displayLayer.v5-npp-price";
  const BUSINESS_SUMMARY_DISPLAY_LAYER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  let businessSummaryDisplayLayerWritePromise = Promise.resolve(false);
  const recordFilterFields = {
    product: "productName",
    hospital: "customerName",
    manager: "managerName"
  };
  const recordFilterLabels = {
    product: "sản phẩm",
    hospital: "khách hàng",
    manager: "người quản lí"
  };
  const recordFilterKeys = Object.keys(recordFilterFields);
  const recordFilterSelections = Object.fromEntries(recordFilterKeys.map(key => [key, new Set()]));
  const recordFilterOptionLimit = 160;

  function byId(id) {
    return document.getElementById(id);
  }

  function cleanText(value) {
    return value === null || value === undefined ? "" : String(value).trim();
  }

  function normalizeSearchText(value) {
    return cleanText(value)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLocaleLowerCase("vi")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function formatNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? new Intl.NumberFormat("vi-VN").format(number) : "0";
  }

  function currentVietnamMonth() {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Ho_Chi_Minh",
      year: "numeric",
      month: "2-digit"
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}`;
  }

  function businessSummaryDisplayLayerScope() {
    const user = typeof currentUser === "function" ? (currentUser() || {}) : {};
    const apiBaseUrl = typeof API_BASE_URL === "string" && API_BASE_URL
      ? API_BASE_URL
      : window.location.origin;
    return [
      cleanText(apiBaseUrl || "local").toLowerCase(),
      cleanText(user.username || "anonymous").toLowerCase(),
      cleanText(user.role)
    ].join("|");
  }

  function businessSummaryQuery(options = {}) {
    return {
      month: cleanText(options.month || elements.month?.value || currentVietnamMonth()),
      day: cleanText(options.day ?? elements.day?.value),
      basis: cleanText(options.basis || elements.basis?.value) === "recorded" ? "recorded" : "sold"
    };
  }

  function businessSummaryQueryKey(query = businessSummaryQuery()) {
    return [query.month, query.day || "all", query.basis].join("|");
  }

  function businessSummaryDisplayLayerCacheKey(query = businessSummaryQuery()) {
    return `${BUSINESS_SUMMARY_DISPLAY_LAYER_CACHE_PREFIX}:${businessSummaryDisplayLayerScope()}:${businessSummaryQueryKey(query)}`;
  }

  function prepareBusinessSummaryDisplayPayload(data = {}) {
    if (!data || typeof data !== "object" || data.ok !== true) return null;
    if (!data.sales || typeof data.sales !== "object") return null;
    if (!data.newRows || typeof data.newRows !== "object") return null;
    if (!Array.isArray(data.sales.records) || !Array.isArray(data.sales.monthly)) return null;
    if (!Array.isArray(data.newRows.sales) || !Array.isArray(data.newRows.tenders)) return null;
    try {
      const prepared = JSON.parse(JSON.stringify(data));
      prepared.month = cleanText(prepared.month);
      prepared.day = cleanText(prepared.day);
      prepared.basis = prepared.basis === "recorded" ? "recorded" : "sold";
      return prepared.month ? prepared : null;
    } catch {
      return null;
    }
  }

  function businessSummaryPayloadMatchesQuery(data, query = businessSummaryQuery()) {
    return Boolean(
      data &&
      cleanText(data.month) === query.month &&
      cleanText(data.day) === query.day &&
      (data.basis === "recorded" ? "recorded" : "sold") === query.basis
    );
  }

  function rememberBusinessSummaryDisplayLayer(data = payload) {
    const prepared = prepareBusinessSummaryDisplayPayload(data);
    if (!prepared || typeof setLargeLocalCache !== "function") return Promise.resolve(false);
    const query = businessSummaryQuery(prepared);
    const scope = businessSummaryDisplayLayerScope();
    const cacheKey = businessSummaryDisplayLayerCacheKey(query);
    businessSummaryDisplayLayerWritePromise = businessSummaryDisplayLayerWritePromise
      .catch(() => false)
      .then(() => setLargeLocalCache(cacheKey, {
        version: 1,
        scope,
        query: businessSummaryQueryKey(query),
        cachedAt: Date.now(),
        payload: prepared
      }))
      .catch(error => {
        console.warn("Business summary display layer cache skipped.", error);
        return false;
      });
    return businessSummaryDisplayLayerWritePromise;
  }

  async function restoreBusinessSummaryDisplayLayer() {
    if (typeof getLargeLocalCache !== "function") return false;
    const query = businessSummaryQuery();
    const queryKey = businessSummaryQueryKey(query);
    const scope = businessSummaryDisplayLayerScope();
    try {
      const cached = await getLargeLocalCache(businessSummaryDisplayLayerCacheKey(query));
      if (businessSummaryQueryKey(businessSummaryQuery()) !== queryKey) return false;
      const cachedAt = Number(cached?.cachedAt || 0);
      if (
        cached?.version !== 1 ||
        cached?.scope !== scope ||
        cached?.query !== queryKey ||
        !cachedAt ||
        Date.now() - cachedAt > BUSINESS_SUMMARY_DISPLAY_LAYER_CACHE_TTL_MS
      ) {
        return false;
      }
      const prepared = prepareBusinessSummaryDisplayPayload(cached.payload);
      if (!businessSummaryPayloadMatchesQuery(prepared, query)) return false;
      renderAll(prepared);
      setStatus("Đang đối soát số liệu mới từ server...");
      return true;
    } catch (error) {
      console.warn("Business summary display layer unavailable.", error);
      return false;
    }
  }

  function releaseBusinessSummaryFirstPaint(callback) {
    window.requestAnimationFrame(() => window.setTimeout(callback, 0));
  }

  const vietnamTimestampFormatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });

  function parseDateParts(value) {
    const text = cleanText(value);
    if (!text) return null;
    // Zoned timestamps are instants; date-only and legacy local values stay as entered.
    if (/^\d{4}-\d{2}-\d{2}[T\s].*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
      const timestamp = new Date(text);
      if (Number.isFinite(timestamp.getTime())) {
        return Object.fromEntries(vietnamTimestampFormatter.formatToParts(timestamp)
          .map(part => [part.type, part.value]));
      }
    }
    let match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2}))?/);
    if (match) return { year: match[1], month: match[2], day: match[3], hour: match[4], minute: match[5] };
    match = text.match(/^(\d{1,2})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/);
    if (!match) return null;
    return {
      year: match[3].length === 2 ? `20${match[3]}` : match[3],
      month: String(Number(match[2])).padStart(2, "0"),
      day: String(Number(match[1])).padStart(2, "0"),
      hour: match[4] ? String(Number(match[4])).padStart(2, "0") : "",
      minute: match[5] || ""
    };
  }

  function formatDate(value, includeTime = false) {
    const parts = parseDateParts(value);
    if (!parts) return cleanText(value) || "-";
    const date = `${parts.day}/${parts.month}/${parts.year}`;
    if (!includeTime || !parts.hour) return date;
    return `${date} ${parts.hour}:${parts.minute || "00"}`;
  }

  function monthLabel(value) {
    const match = cleanText(value).match(/^(\d{4})-(\d{2})$/);
    return match ? `Tháng ${match[2]}/${match[1]}` : cleanText(value) || "-";
  }

  function reportPeriodLabel(data = payload) {
    return data?.day ? `Ngày ${formatDate(data.day)}` : monthLabel(data?.month);
  }

  function reportPeriodNoun(data = payload) {
    return data?.day ? "ngày" : "tháng";
  }

  function monthDayBounds(month) {
    const match = cleanText(month).match(/^(\d{4})-(\d{2})$/);
    if (!match) return { min: "", max: "" };
    const year = Number(match[1]);
    const monthNumber = Number(match[2]);
    const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    return {
      min: `${match[1]}-${match[2]}-01`,
      max: `${match[1]}-${match[2]}-${String(lastDay).padStart(2, "0")}`
    };
  }

  function syncDayInputToMonth({ clearOutsideMonth = true } = {}) {
    if (!elements.day || !elements.month) return;
    const month = elements.month.value || currentVietnamMonth();
    const { min, max } = monthDayBounds(month);
    elements.day.min = min;
    elements.day.max = max;
    if (clearOutsideMonth && elements.day.value && !elements.day.value.startsWith(`${month}-`)) {
      elements.day.value = "";
    }
  }

  function cell(text, className = "", emptyText = "-") {
    const td = document.createElement("td");
    if (className) td.className = className;
    td.textContent = cleanText(text) || emptyText;
    return td;
  }

  function emptyRow(body, colspan, message) {
    body.replaceChildren();
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = colspan;
    td.className = "business-summary-empty";
    td.textContent = message;
    tr.appendChild(td);
    body.appendChild(tr);
  }

  function setStatus(message = "", type = "") {
    elements.status.textContent = message;
    elements.status.className = `business-summary-status${message ? " visible" : ""}${type ? ` ${type}` : ""}`;
  }

  function renderTabError(tabName, message) {
    if (tabName === "sales-records") {
      elements.quality.className = "business-summary-quality error";
      elements.quality.textContent = message;
      elements.monthly.replaceChildren();
      emptyRow(elements.recordsBody, 13, "Không thể tải dữ liệu.");
      elements.recordCount.textContent = "0 dòng";
      return;
    }
    if (tabName === "new-sales") {
      elements.newSalesCount.textContent = "0 dòng";
      emptyRow(elements.newSalesBody, 8, "Không thể tải dữ liệu.");
      return;
    }
    elements.newTendersCount.textContent = "0 dòng";
    emptyRow(elements.newTendersBody, 8, "Không thể tải dữ liệu.");
  }

  function renderTabContent(tabName) {
    if (!payload) {
      if (loadError) renderTabError(tabName, loadError);
      return;
    }

    if (tabName === "sales-records") {
      renderQuality(payload);
      renderMonthly(payload);
      renderRecords();
    } else if (tabName === "new-sales") {
      const rows = Array.isArray(payload.newRows?.sales) ? payload.newRows.sales : [];
      elements.newSalesCount.textContent = `${formatNumber(rows.length)} dòng`;
      renderEventRows(rows, elements.newSalesBody, `Không có dòng bán hàng mới trong ${reportPeriodNoun()} này.`);
    } else {
      const rows = Array.isArray(payload.newRows?.tenders) ? payload.newRows.tenders : [];
      elements.newTendersCount.textContent = `${formatNumber(rows.length)} dòng`;
      renderEventRows(rows, elements.newTendersBody, `Không có dòng thầu mới trong ${reportPeriodNoun()} này.`);
    }
  }

  function renderAllTabContent() {
    renderTabContent("sales-records");
    renderTabContent("new-sales");
    renderTabContent("new-tenders");
  }

  function scheduleRecordsRender() {
    if (recordsRenderFrame) cancelAnimationFrame(recordsRenderFrame);
    recordsRenderFrame = requestAnimationFrame(() => {
      recordsRenderFrame = 0;
      if (payload) renderRecords();
    });
  }

  function setTabStageHeight(tabName = activeTab) {
    if (!elements.tabStage) return;
    const panel = elements.tabPanels.find(item => item.dataset.businessSummaryPanel === tabName);
    const height = tabPanelHeights.get(tabName) || panel?.offsetHeight || 0;
    if (!Number.isFinite(height) || height <= 0) return;
    tabPanelHeights.set(tabName, height);
    elements.tabStage.style.height = `${Math.ceil(height)}px`;
  }

  function observeTabPanelHeights() {
    if (!elements.tabStage || typeof ResizeObserver !== "function") return;
    tabPanelResizeObserver?.disconnect();
    tabPanelResizeObserver = new ResizeObserver(entries => {
      entries.forEach(entry => {
        const tabName = entry.target.dataset.businessSummaryPanel;
        const borderBox = Array.isArray(entry.borderBoxSize)
          ? entry.borderBoxSize[0]
          : entry.borderBoxSize;
        const height = borderBox?.blockSize || entry.target.offsetHeight;
        if (tabName && height > 0) tabPanelHeights.set(tabName, height);
      });
      setTabStageHeight();
    });
    elements.tabPanels.forEach(panel => tabPanelResizeObserver.observe(panel));
  }

  function setActiveTab(tabName, { focus = false } = {}) {
    const targetButton = elements.tabButtons.find(button => button.dataset.businessSummaryTab === tabName);
    if (!targetButton) return;
    activeTab = tabName;
    elements.tabButtons.forEach(button => {
      const isActive = button === targetButton;
      button.classList.toggle("active", isActive);
      button.setAttribute("aria-selected", String(isActive));
      button.tabIndex = isActive ? 0 : -1;
    });
    elements.tabPanels.forEach(panel => {
      const isActive = panel.dataset.businessSummaryPanel === tabName;
      panel.classList.toggle("active", isActive);
      panel.setAttribute("aria-hidden", String(!isActive));
    });
    recordFilterKeys.forEach(key => {
      const input = elements.recordFilters?.[key]?.input;
      if (input) input.tabIndex = tabName === "sales-records" ? 0 : -1;
    });
    if (tabName !== "sales-records") closeRecordFilterMenus();
    setTabStageHeight(tabName);
    if (focus) targetButton.focus();
  }

  function handleTabKeydown(event) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = elements.tabButtons.findIndex(button => button.dataset.businessSummaryTab === activeTab);
    let nextIndex = currentIndex;
    if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = elements.tabButtons.length - 1;
    else if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % elements.tabButtons.length;
    else nextIndex = (currentIndex - 1 + elements.tabButtons.length) % elements.tabButtons.length;
    setActiveTab(elements.tabButtons[nextIndex].dataset.businessSummaryTab, { focus: true });
  }

  function renderKpis(data) {
    const periodNoun = reportPeriodNoun(data);
    const periodLabel = data.day ? ` ${formatDate(data.day)}` : "";
    const periodBasis = `Trong ${periodNoun}${periodLabel} theo ${data.basis === "recorded" ? "ngày ghi nhận" : "ngày bán / lấy hàng"}`;
    const cards = [
      ["Doanh thu", formatNumber(data.sales.totalAmount), periodBasis],
      ["Tổng SL bán", formatNumber(data.sales.totalQuantity), periodBasis],
      ["Số đợt ghi nhận", formatNumber(data.sales.recordCount), "NPP giữ lịch sử cũ và các đợt lấy hàng mới"],
      ["Số khách hàng", formatNumber(data.sales.customerCount), `Khách hàng có phát sinh bán trong ${periodNoun}`],
      ["Dòng bán hàng mới", formatNumber(data.newRows.salesCount), `Tạo/chuyển trong ${periodNoun}, kể cả từ thầu`],
      ["Dòng thầu mới", formatNumber(data.newRows.tenderCount), `Dự thầu, Sắp dự thầu và Dự kiến thầu tạo trong ${periodNoun}`]
    ];
    elements.kpis.replaceChildren(...cards.map(([label, value, note]) => {
      const card = document.createElement("article");
      card.className = "business-summary-kpi";
      const labelNode = document.createElement("div");
      labelNode.className = "business-summary-kpi-label";
      labelNode.textContent = label;
      const valueNode = document.createElement("div");
      valueNode.className = "business-summary-kpi-value";
      valueNode.textContent = value;
      const noteNode = document.createElement("div");
      noteNode.className = "business-summary-kpi-note";
      noteNode.textContent = note;
      card.append(labelNode, valueNode, noteNode);
      return card;
    }));
  }

  function renderQuality(data) {
    const reconciliation = data.reconciliation || {};
    const quality = data.quality || {};
    const issues = [];
    if (quality.missingSelectedDateCount) issues.push(`${formatNumber(quality.missingSelectedDateCount)} đợt thiếu ngày đang chọn`);
    if (quality.invalidQuantityCount) issues.push(`${formatNumber(quality.invalidQuantityCount)} đợt có SL không hợp lệ`);
    if (quality.missingWinningPriceCount) issues.push(`${formatNumber(quality.missingWinningPriceCount)} đợt chưa có đơn giá`);
    elements.quality.className = `business-summary-quality ${reconciliation.matches ? "ok" : "error"}`;
    elements.quality.textContent = reconciliation.matches
      ? `Đối soát khớp: ${formatNumber(reconciliation.detailQuantityTotal)}${issues.length ? ` · ${issues.join(" · ")}` : ""}`
      : `Lệch tổng: KPI ${formatNumber(reconciliation.summaryQuantity)} / chi tiết ${formatNumber(reconciliation.detailQuantityTotal)}`;
  }

  function renderMonthly(data) {
    const rows = Array.isArray(data.sales.monthly) ? data.sales.monthly : [];
    if (elements.periodTitle) {
      elements.periodTitle.textContent = data.day ? "Lượng bán trong ngày" : "Lượng bán theo tháng";
    }
    if (elements.periodDescription) {
      elements.periodDescription.textContent = data.day
        ? `Tổng lượng bán và số đợt ghi nhận trong ngày ${formatDate(data.day)}.`
        : "Tổng lượng bán và số đợt ghi nhận trong tháng đang chọn.";
    }
    if (!rows.length) {
      elements.monthly.replaceChildren();
      const empty = document.createElement("div");
      empty.className = "business-summary-empty";
      empty.textContent = `Chưa có đợt ghi nhận bán trong ${reportPeriodNoun(data)} này.`;
      elements.monthly.appendChild(empty);
      return;
    }
    elements.monthly.replaceChildren(...rows.map(row => {
      const wrapper = document.createElement("div");
      wrapper.className = "business-summary-chart-row";
      const date = document.createElement("strong");
      date.textContent = reportPeriodLabel(data);
      const value = document.createElement("div");
      value.className = "business-summary-chart-value";
      value.textContent = formatNumber(row.quantity);
      const count = document.createElement("div");
      count.className = "business-summary-chart-row-count";
      count.textContent = `${formatNumber(row.count)} đợt`;
      wrapper.append(date, value, count);
      return wrapper;
    }));
  }

  function allSalesRecords() {
    return Array.isArray(payload?.sales?.records) ? payload.sales.records : [];
  }

  function recordFilterValue(record, key) {
    return cleanText(record?.[recordFilterFields[key]]);
  }

  function recordFilterOptions(key) {
    const optionsByKey = new Map();
    allSalesRecords().forEach(record => {
      const value = recordFilterValue(record, key);
      const normalized = normalizeSearchText(value);
      if (normalized && !optionsByKey.has(normalized)) optionsByKey.set(normalized, value);
    });
    return [...optionsByKey.values()].sort((left, right) => left.localeCompare(right, "vi", {
      sensitivity: "base",
      numeric: true
    }));
  }

  function selectedNormalizedValues(key) {
    return new Set([...recordFilterSelections[key]].map(normalizeSearchText).filter(Boolean));
  }

  function hasRecordFilterSelections() {
    return recordFilterKeys.some(key => recordFilterSelections[key].size > 0);
  }

  function visibleRecordFilterOptions(key) {
    const input = elements.recordFilters?.[key]?.input;
    const query = normalizeSearchText(input?.value);
    const options = recordFilterOptions(key);
    return query ? options.filter(value => normalizeSearchText(value).includes(query)) : options;
  }

  function closeRecordFilterMenu(key) {
    const ui = elements.recordFilters?.[key];
    if (!ui) return;
    ui.menu.hidden = true;
    ui.input.setAttribute("aria-expanded", "false");
    ui.root.classList.remove("menu-open");
  }

  function closeRecordFilterMenus(exceptKey = "") {
    recordFilterKeys.forEach(key => {
      if (key !== exceptKey) closeRecordFilterMenu(key);
    });
  }

  function renderRecordFilterChips(key) {
    const ui = elements.recordFilters?.[key];
    if (!ui) return;
    const selected = [...recordFilterSelections[key]];
    const fragment = document.createDocumentFragment();
    selected.forEach(value => {
      const chip = document.createElement("span");
      chip.className = "business-summary-filter-chip";
      const label = document.createElement("span");
      label.textContent = value;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.dataset.removeRecordFilter = key;
      remove.dataset.filterValue = value;
      remove.setAttribute("aria-label", `Bỏ ${value}`);
      remove.textContent = "×";
      chip.append(label, remove);
      fragment.appendChild(chip);
    });
    ui.chips.replaceChildren(fragment);
    ui.root.classList.toggle("has-selection", selected.length > 0);
  }

  function renderRecordFilterMenu(key, { open = true } = {}) {
    const ui = elements.recordFilters?.[key];
    if (!ui) return;
    if (!open) {
      closeRecordFilterMenu(key);
      return;
    }

    closeRecordFilterMenus(key);
    const selectedKeys = selectedNormalizedValues(key);
    const options = visibleRecordFilterOptions(key);
    const renderedOptions = options.slice(0, recordFilterOptionLimit);
    const fragment = document.createDocumentFragment();
    const head = document.createElement("div");
    head.className = "business-summary-filter-menu-head";
    const summary = document.createElement("span");
    summary.textContent = selectedKeys.size
      ? `Đã chọn ${formatNumber(selectedKeys.size)} ${recordFilterLabels[key]}`
      : `Chọn nhiều ${recordFilterLabels[key]}`;
    const clear = document.createElement("button");
    clear.type = "button";
    clear.dataset.clearRecordFilter = key;
    clear.disabled = selectedKeys.size === 0;
    clear.textContent = "Bỏ chọn";
    head.append(summary, clear);
    fragment.appendChild(head);

    if (!renderedOptions.length) {
      const empty = document.createElement("div");
      empty.className = "business-summary-filter-empty";
      empty.textContent = `Không có ${recordFilterLabels[key]} phù hợp.`;
      fragment.appendChild(empty);
    } else {
      renderedOptions.forEach(value => {
        const normalized = normalizeSearchText(value);
        const option = document.createElement("label");
        option.className = "business-summary-filter-option";
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", String(selectedKeys.has(normalized)));
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = selectedKeys.has(normalized);
        checkbox.dataset.recordFilterOption = key;
        checkbox.value = value;
        const label = document.createElement("span");
        label.textContent = value;
        option.append(checkbox, label);
        fragment.appendChild(option);
      });
      if (options.length > renderedOptions.length) {
        const overflow = document.createElement("div");
        overflow.className = "business-summary-filter-empty";
        overflow.textContent = `Còn ${formatNumber(options.length - renderedOptions.length)} lựa chọn; hãy gõ thêm để thu hẹp.`;
        fragment.appendChild(overflow);
      }
    }
    ui.menu.replaceChildren(fragment);
    ui.menu.hidden = false;
    ui.input.setAttribute("aria-expanded", "true");
    ui.root.classList.add("menu-open");
  }

  function renderRecordFilterControls({ keepOpenKey = "" } = {}) {
    recordFilterKeys.forEach(key => {
      renderRecordFilterChips(key);
      if (key === keepOpenKey) renderRecordFilterMenu(key, { open: true });
    });
    if (elements.clearFilters) elements.clearFilters.disabled = !hasRecordFilterSelections();
  }

  function setRecordFilterSelection(key, value, selected) {
    if (!recordFilterSelections[key]) return;
    const ui = elements.recordFilters?.[key];
    const keepOpen = Boolean(ui && !ui.menu.hidden);
    const normalized = normalizeSearchText(value);
    if (!normalized) return;
    [...recordFilterSelections[key]].forEach(existing => {
      if (normalizeSearchText(existing) === normalized) recordFilterSelections[key].delete(existing);
    });
    if (selected) recordFilterSelections[key].add(cleanText(value));
    const input = ui?.input;
    if (input) input.value = "";
    renderRecordFilterControls({ keepOpenKey: keepOpen ? key : "" });
    scheduleRecordsRender();
  }

  function clearRecordFilter(key, { keepOpen = false } = {}) {
    if (!recordFilterSelections[key]) return;
    recordFilterSelections[key].clear();
    const input = elements.recordFilters?.[key]?.input;
    if (input) input.value = "";
    if (!keepOpen) closeRecordFilterMenu(key);
    renderRecordFilterControls({ keepOpenKey: keepOpen ? key : "" });
    scheduleRecordsRender();
  }

  function clearAllRecordFilters() {
    recordFilterKeys.forEach(key => {
      recordFilterSelections[key].clear();
      const input = elements.recordFilters?.[key]?.input;
      if (input) input.value = "";
    });
    closeRecordFilterMenus();
    renderRecordFilterControls();
    scheduleRecordsRender();
  }

  function reconcileRecordFilterSelections() {
    recordFilterKeys.forEach(key => {
      const options = new Map(recordFilterOptions(key).map(value => [normalizeSearchText(value), value]));
      const nextValues = [...recordFilterSelections[key]]
        .map(value => options.get(normalizeSearchText(value)))
        .filter(Boolean);
      recordFilterSelections[key] = new Set(nextValues);
    });
  }

  function filteredRecords() {
    const selectedByKey = Object.fromEntries(
      recordFilterKeys.map(key => [key, selectedNormalizedValues(key)])
    );
    return allSalesRecords().filter(record => recordFilterKeys.every(key => {
      const selected = selectedByKey[key];
      return !selected.size || selected.has(normalizeSearchText(recordFilterValue(record, key)));
    }));
  }

  function renderRecords() {
    const records = filteredRecords();
    const totalQuantity = records.reduce((sum, record) => sum + (Number(record.quantity) || 0), 0);
    const totalAmount = records.reduce((sum, record) => sum + (Number(record.amount) || 0), 0);
    elements.recordCount.textContent = `${formatNumber(records.length)} dòng · SL ${formatNumber(totalQuantity)} · Doanh thu ${formatNumber(totalAmount)}`;
    if (!records.length) {
      const message = payload && hasRecordFilterSelections()
        ? "Không có đợt ghi nhận phù hợp với ba bộ lọc."
        : payload
          ? `Chưa có đợt ghi nhận trong ${reportPeriodNoun()} này.`
          : "Chưa tải dữ liệu.";
      emptyRow(elements.recordsBody, 13, message);
      return;
    }
    const fragment = document.createDocumentFragment();
    records.forEach(record => {
      const tr = document.createElement("tr");
      tr.append(
        cell(formatDate(record.soldDate)),
        cell(formatDate(record.recordedAt, true)),
        cell(record.tabLabel),
        cell(record.customerName),
        cell(record.productName),
        cell(formatNumber(record.quantity), "number-cell"),
        cell(record.unitPrice === null || record.unitPrice === undefined ? "-" : formatNumber(record.unitPrice), "number-cell", "-"),
        cell(record.amount === null || record.amount === undefined ? "-" : formatNumber(record.amount), "number-cell", "-"),
        cell(record.recordedBy),
        cell(record.managerName),
        cell(record.stockBatchNumber),
        cell(record.stockWarehouse),
        cell(record.note)
      );
      fragment.appendChild(tr);
    });
    elements.recordsBody.replaceChildren(fragment);
  }

  function renderEventRows(rows, body, emptyMessage) {
    if (!rows.length) {
      emptyRow(body, 8, emptyMessage);
      return;
    }
    const fragment = document.createDocumentFragment();
    rows.forEach(row => {
      const tr = document.createElement("tr");
      const eventCell = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = `business-summary-badge${row.movedFromTab ? " moved" : ""}`;
      badge.textContent = row.eventType || "Thêm mới";
      eventCell.appendChild(badge);
      tr.append(
        cell(formatDate(row.eventAt, true)),
        eventCell,
        cell(row.tabLabel),
        cell(row.customerName),
        cell(row.productName),
        cell(row.region),
        cell(row.managerName),
        cell(row.status)
      );
      fragment.appendChild(tr);
    });
    body.replaceChildren(fragment);
  }

  function renderAll(data) {
    payload = data;
    loadError = "";
    if (recordsRenderFrame) {
      cancelAnimationFrame(recordsRenderFrame);
      recordsRenderFrame = 0;
    }
    closeRecordFilterMenus();
    renderKpis(data);
    reconcileRecordFilterSelections();
    renderRecordFilterControls();
    renderAllTabContent();
    requestAnimationFrame(() => setTabStageHeight());
  }

  async function loadSummary() {
    const sequence = ++requestSequence;
    const query = businessSummaryQuery();
    const { month, day, basis } = query;
    const hasPreparedDisplay = businessSummaryPayloadMatchesQuery(payload, query);
    elements.refresh.disabled = true;
    setStatus(hasPreparedDisplay ? "Đang đối soát số liệu mới từ server..." : "Đang tải số liệu từ server...");
    try {
      const params = new URLSearchParams({ month, basis });
      if (day) params.set("day", day);
      const endpoint = `/api/business-summary?${params.toString()}`;
      const response = await fetchWithTimeout(apiUrl(endpoint), { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || "Không tải được số liệu tổng hợp.");
      if (sequence !== requestSequence) return;
      const prepared = prepareBusinessSummaryDisplayPayload(data);
      if (!businessSummaryPayloadMatchesQuery(prepared, query)) {
        throw new Error("Server trả về dữ liệu không đúng kỳ đang chọn.");
      }
      renderAll(prepared);
      void rememberBusinessSummaryDisplayLayer(prepared);
      setStatus("");
    } catch (error) {
      if (sequence !== requestSequence) return;
      loadError = error?.message || "Không tải được số liệu tổng hợp.";
      if (hasPreparedDisplay) {
        setStatus(`${loadError} Dữ liệu chuẩn bị vẫn được giữ để hiển thị.`, "error");
      } else {
        payload = null;
        if (recordsRenderFrame) {
          cancelAnimationFrame(recordsRenderFrame);
          recordsRenderFrame = 0;
        }
        setStatus(loadError, "error");
        renderAllTabContent();
      }
    } finally {
      if (sequence === requestSequence) elements.refresh.disabled = false;
    }
  }

  function bindElements() {
    Object.assign(elements, {
      month: byId("summaryMonthInput"),
      day: byId("summaryDayInput"),
      basis: byId("summaryBasisSelect"),
      refresh: byId("summaryRefreshBtn"),
      status: byId("businessSummaryStatus"),
      kpis: byId("businessSummaryKpis"),
      quality: byId("businessSummaryQuality"),
      monthly: byId("businessSummaryMonthlyChart"),
      periodTitle: byId("businessSummaryPeriodTitle"),
      periodDescription: byId("businessSummaryPeriodDescription"),
      clearFilters: byId("businessSummaryClearFilters"),
      recordCount: byId("businessSummaryRecordCount"),
      recordsBody: byId("businessSummaryRecordsBody"),
      newSalesCount: byId("businessSummaryNewSalesCount"),
      newTendersCount: byId("businessSummaryNewTendersCount"),
      newSalesBody: byId("businessSummaryNewSalesBody"),
      newTendersBody: byId("businessSummaryNewTendersBody"),
      tabButtons: Array.from(document.querySelectorAll("[data-business-summary-tab]")),
      tabPanels: Array.from(document.querySelectorAll("[data-business-summary-panel]")),
      tabStage: document.querySelector(".business-summary-tab-stage"),
      recordFilters: Object.fromEntries(recordFilterKeys.map(key => {
        const root = document.querySelector(`[data-record-filter="${key}"]`);
        return [key, {
          root,
          input: root?.querySelector("input[type='search']") || null,
          menu: root?.querySelector(`[data-filter-menu="${key}"]`) || null,
          chips: root?.querySelector(`[data-filter-chips="${key}"]`) || null
        }];
      }))
    });
  }

  function bindRecordFilterInteractions() {
    recordFilterKeys.forEach(key => {
      const ui = elements.recordFilters[key];
      if (!ui?.input || !ui.menu || !ui.chips) return;
      ui.input.addEventListener("input", () => renderRecordFilterMenu(key, { open: true }));
      ui.input.addEventListener("focus", () => renderRecordFilterMenu(key, { open: true }));
      ui.input.addEventListener("click", () => renderRecordFilterMenu(key, { open: true }));
      ui.input.addEventListener("keydown", event => {
        if (event.key === "Escape") {
          closeRecordFilterMenu(key);
          return;
        }
        if (event.key !== "Enter") return;
        const [firstOption] = visibleRecordFilterOptions(key);
        if (!firstOption) return;
        event.preventDefault();
        const isSelected = selectedNormalizedValues(key).has(normalizeSearchText(firstOption));
        setRecordFilterSelection(key, firstOption, !isSelected);
      });
      ui.menu.addEventListener("change", event => {
        const checkbox = event.target.closest(`[data-record-filter-option="${key}"]`);
        if (!checkbox) return;
        setRecordFilterSelection(key, checkbox.value, checkbox.checked);
      });
      ui.menu.addEventListener("click", event => {
        const clearButton = event.target.closest(`[data-clear-record-filter="${key}"]`);
        if (!clearButton) return;
        clearRecordFilter(key, { keepOpen: true });
        ui.input.focus();
      });
      ui.chips.addEventListener("click", event => {
        const removeButton = event.target.closest(`[data-remove-record-filter="${key}"]`);
        if (!removeButton) return;
        setRecordFilterSelection(key, removeButton.dataset.filterValue || "", false);
        ui.input.focus();
      });
      ui.root.addEventListener("click", event => {
        if (event.target.closest("button, input, label")) return;
        ui.input.focus();
        renderRecordFilterMenu(key, { open: true });
      });
    });
    elements.clearFilters?.addEventListener("click", clearAllRecordFilters);
    document.addEventListener("click", event => {
      const clickedInsideFilter = event.composedPath().some(node => node?.dataset?.recordFilter);
      if (clickedInsideFilter) return;
      closeRecordFilterMenus();
    });
  }

  async function start() {
    bindElements();
    if (!elements.month || !elements.recordsBody) return;
    elements.month.value = currentVietnamMonth();
    syncDayInputToMonth();
    elements.refresh.addEventListener("click", loadSummary);
    elements.month.addEventListener("change", () => {
      syncDayInputToMonth();
      loadSummary();
    });
    elements.day?.addEventListener("change", () => {
      if (elements.day.value) elements.month.value = elements.day.value.slice(0, 7);
      syncDayInputToMonth({ clearOutsideMonth: false });
      loadSummary();
    });
    elements.basis.addEventListener("change", loadSummary);
    bindRecordFilterInteractions();
    renderRecordFilterControls();
    elements.tabButtons.forEach(button => {
      button.addEventListener("click", () => setActiveTab(button.dataset.businessSummaryTab));
      button.addEventListener("keydown", handleTabKeydown);
    });
    observeTabPanelHeights();
    setActiveTab(activeTab);
    window.SUPPLYDEMO_PREPARED_DISPLAY_HANDOFF = () => rememberBusinessSummaryDisplayLayer(payload);
    const restored = await restoreBusinessSummaryDisplayLayer();
    if (!restored) setStatus("Đang tải số liệu từ server...");
    releaseBusinessSummaryFirstPaint(() => {
      void loadSummary();
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
