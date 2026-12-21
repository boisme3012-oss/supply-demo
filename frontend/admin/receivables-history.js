(() => {
  "use strict";
  // This view only consumes frozen imports; it never reads the current invoice catalogue.
  window.SUPPLYDEMO_RECEIVABLES_HISTORY = { create({ $, api, esc, currency, displayDate, displayTime }) {
    let imports = [], selected = "", detail = null, page = 1, epoch = 0, active = false;
    const cache = new Map(), pending = new Map();
    const monthLabel = month => `Công nợ tháng ${String(month).slice(5, 7)}/${String(month).slice(0, 4)}`;
    const notes = ["note", "situation", "hospitalAction", "companyAction", "supplyConclusion"];
    const heads = ["Mã khách hàng", "Người quản lí", "Số chứng từ", "Ngày hóa đơn", "Số hóa đơn", "Diễn giải", "Hạn thanh toán", "Giá trị hóa đơn", "Trả lại/Giảm giá", "CK thanh toán/giảm trừ khác", "Số đã thu", "Số còn phải thu", "Số ngày quá hạn", "Kênh", "Loại địa bàn", "Nguy cơ", "Ngưng cấp", "Số tiền cần thu để được giao hàng", "Ghi chú", "TÌNH TRẠNG", "Hướng xử lý phía Bệnh viện", "Hướng xử lý phía Công ty", "KẾT LUẬN VỀ CUNG ỨNG HÀNG"];
    const money = values => values.map(value => `<td class="debt-number">${currency(value)}</td>`).join("");
    function groups() {
      const byMonth = new Map();
      for (const item of imports) {
        if (!byMonth.has(item.month)) byMonth.set(item.month, []);
        byMonth.get(item.month).push(item);
      }
      return [...byMonth].sort(([a], [b]) => b.localeCompare(a));
    }
    function versions() {
      const current = imports.find(item => item.id === selected);
      $("debtHistoryTitle").textContent = current ? monthLabel(current.month) : "Chi tiết công nợ";
      $("debtHistoryVersion").innerHTML = imports.filter(item => item.month === current?.month).map(item =>
        `<option value="${esc(item.id)}"${item.id === selected ? " selected" : ""}>${esc(displayTime(item.at))} · ${esc(item.filename || "File import")}</option>`).join("");
      $("debtHistoryVersion").value = selected;
    }
    function renderList() {
      const rows = groups();
      $("debtHistorySummary").textContent = `${rows.length} tháng · ${imports.length} lần import`;
      $("debtHistoryListBody").innerHTML = rows.map(([month, items]) => {
        const latest = items[0];
        return `<tr><td><strong>${esc(monthLabel(month))}</strong></td><td>${esc(displayTime(latest.at))}</td><td>${esc(latest.filename || "—")}</td><td>${items.length}</td><td>${latest.hospitals}</td><td>${latest.total}</td>${money([latest.remaining])}<td><button class="row-btn" data-import-detail="${esc(latest.id)}">Chi tiết</button></td></tr>`;
      }).join("") || '<tr class="debt-empty-row"><td class="empty-cell" colspan="8"><strong>Chưa có lịch sử công nợ</strong><span>Các lần import thành công sẽ xuất hiện tại đây.</span></td></tr>';
    }
    function renderDetail() {
      if (!detail) return;
      const customers = new Map(detail.customers.map(row => [row.id, row]));
      // Preserve the customer and invoice order from the imported file.
      const byCustomer = new Map(detail.customers.map(row => [row.id, []]));
      for (const row of detail.invoices) byCustomer.get(row.customerId)?.push(row);
      const rows = [...byCustomer.values()].flat();
      const pages = Math.max(1, Math.ceil(rows.length / 50));
      page = Math.min(page, pages);
      const widths = heads.map((_, i) => i === 5 ? 320 : i === 9 || i >= 17 ? 240 : 160);
      $("debtHistoryColumns").innerHTML = widths.map(width => `<col style="width:${width}px" />`).join("");
      $("debtHistoryTable").style.setProperty("--debt-table-width", `${widths.reduce((sum, width) => sum + width, 0)}px`);
      $("debtHistoryHead").innerHTML = `<tr>${heads.map((label, index) => `<th${(index >= 7 && index <= 12) || index === 17 ? ' class="debt-number"' : ""}>${label}</th>`).join("")}</tr>`;
      let lastCustomer = null;
      $("debtHistoryBody").innerHTML = rows.slice((page - 1) * 50, page * 50).map(row => {
        const kh = customers.get(row.customerId);
        let header = "";
        if (lastCustomer !== row.customerId) {
          lastCustomer = row.customerId;
          const group = byCustomer.get(row.customerId);
          header = `<tr class="debt-hospital-row"><td colspan="7"><strong>${esc(kh.name)}</strong><small>${esc(kh.code)} · ${group.length} hóa đơn</small></td>`
            + money(["amount", "returns", "deductions", "collected", "remaining"].map(key => group.reduce((sum, invoice) => sum + BigInt(invoice[key] || 0), 0n)))
            + `<td></td><td>${esc(kh.channel)}</td><td>${esc(kh.hospitalType)}</td><td></td><td></td><td></td>`
            + notes.map(key => `<td class="debt-hospital-note">${esc(kh[key])}</td>`).join("") + "</tr>";
        }
        return header + `<tr><td>${esc(kh.code)}</td><td>${esc(row.salesperson)}</td><td>${esc(row.documentNumber)}</td><td>${esc(displayDate(row.invoiceDate))}</td><td>${esc(row.invoiceNumber)}</td><td class="debt-description">${esc(row.description)}</td><td>${esc(displayDate(row.dueDate))}</td>`
          + money([row.amount, row.returns, row.deductions, row.collected, row.remaining])
          + `<td class="debt-number">${esc(row.overdueDays || 0)}</td><td>${esc(row.channel || kh.channel)}</td><td>${esc(row.hospitalType || kh.hospitalType)}</td><td>${esc(row.supplyRisk)}</td><td>${esc(row.stopSupply)}${row.policyMissing?.length ? `<small>Chưa đủ: ${esc(row.policyMissing.join(", "))}</small>` : ""}</td><td class="debt-number">${row.requiredCollection == null ? "" : currency(row.requiredCollection)}</td>`
          + notes.map(() => "<td></td>").join("") + "</tr>";
      }).join("") || `<tr class="debt-empty-row"><td class="empty-cell" colspan="${heads.length}"><strong>File import không có hóa đơn còn nợ</strong></td></tr>`;
      $("debtHistoryMeta").textContent = `${detail.filename || "File import"} · ${displayTime(detail.at)}${detail.actor ? ` · ${detail.actor}` : ""} · Mốc tính quá hạn ${displayDate(detail.asOfDate)} · ${detail.hospitals} khách hàng · ${detail.total} hóa đơn · Còn phải thu ${currency(detail.remaining)} VND`;
      $("debtHistoryPage").textContent = `Trang ${page}/${pages}`;
      $("debtHistoryPrev").disabled = page <= 1;
      $("debtHistoryNext").disabled = page >= pages;
      $("debtHistoryResults").hidden = false;
    }
    async function open(id) {
      if (!imports.some(item => item.id === id)) return;
      selected = id; detail = null; page = 1;
      const generation = epoch;
      $("debtHistoryList").hidden = true;
      $("debtHistoryDetail").hidden = false;
      $("debtHistoryResults").hidden = true;
      $("debtHistoryRetry").hidden = true;
      $("debtHistoryStatus").textContent = "Đang tải bản lưu…";
      versions();
      try {
        if (!cache.has(id)) {
          if (!pending.has(id)) {
            const promise = api(`/imports/history/${encodeURIComponent(id)}`).then(result => {
              if (generation === epoch) {
                cache.set(id, result.detail);
                if (cache.size > 8) cache.delete(cache.keys().next().value);
              }
              return result.detail;
            }).finally(() => { if (pending.get(id) === promise) pending.delete(id); });
            pending.set(id, promise);
          }
          const result = await pending.get(id);
          if (generation !== epoch || selected !== id) return;
          detail = result;
        } else detail = cache.get(id);
        if (generation !== epoch || selected !== id || !active) return;
        $("debtHistoryStatus").textContent = "";
        renderDetail();
      } catch (error) {
        if (generation !== epoch || selected !== id || !active) return;
        $("debtHistoryStatus").textContent = error.message;
        $("debtHistoryRetry").hidden = false;
      }
    }
    function back() {
      selected = ""; detail = null;
      $("debtHistoryList").hidden = false;
      $("debtHistoryDetail").hidden = true;
      renderList();
    }
    function render(items) {
      active = true; imports = items || [];
      renderList();
      if (selected && !imports.some(item => item.id === selected)) back();
      else if (selected) {
        versions();
        if (detail) { $("debtHistoryStatus").textContent = ""; renderDetail(); }
        else void open(selected);
      }
    }
    function clear() {
      epoch++; selected = ""; detail = null; imports = []; active = false;
      cache.clear(); pending.clear();
      for (const id of ["debtHistoryListBody", "debtHistoryBody", "debtHistoryMeta", "debtHistoryStatus", "debtHistoryVersion"]) $(id).replaceChildren();
      $("debtHistoryResults").hidden = true;
      $("debtHistoryDetail").hidden = true;
    }
    function setup() {
      $("debtHistoryListBody").addEventListener("click", event => {
        const button = event.target.closest("[data-import-detail]");
        if (button) void open(button.dataset.importDetail);
      });
      $("debtHistoryVersion").addEventListener("change", event => { void open(event.target.value); });
      $("debtHistoryBack").addEventListener("click", back);
      $("debtHistoryRetry").addEventListener("click", () => { void open(selected); });
      for (const [id, delta] of [["debtHistoryPrev", -1], ["debtHistoryNext", 1]]) $(id).addEventListener("click", () => { page += delta; renderDetail(); $("debtHistoryScroll").scrollTop = 0; });
    }
    return { render, open, back, setup, clear, deactivate() { active = false; } };
  } };
})();
