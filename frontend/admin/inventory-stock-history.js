/* global loadAuthSessionToken, currentUser, backendEnabled, inventoryStockHistorySnapshot, prepareInventoryStockHistoryCopy */
(() => {
  "use strict";
  const pageSize = 50;
  let dialog, payload, rowId = "", request = 0, limit = pageSize, opener, openedScope = "";
  const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  const quantity = value => Number(value).toLocaleString("vi-VN", { maximumFractionDigits: 6 });
  const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value || "") ? value.split("-").reverse().join("/") : "Chưa ghi nhận";
  const recordedDate = value => {
    if (!value) return "Chưa ghi nhận";
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return date(value);
    const timestamp = new Date(value);
    return Number.isFinite(timestamp.getTime())
      ? new Intl.DateTimeFormat("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", year: "numeric" }).format(timestamp)
      : "Chưa ghi nhận";
  };
  const scope = () => `${loadAuthSessionToken()}:${currentUser()?.username || ""}:${currentUser()?.role || ""}`;
  const field = name => dialog.querySelector(`[data-history-${name}]`);

  function ensureDialog() {
    if (dialog) return;
    dialog = document.createElement("dialog");
    dialog.id = "inventoryStockHistory";
    dialog.setAttribute("aria-labelledby", "inventoryStockHistoryTitle");
    dialog.innerHTML = `<header class="stock-history-head"><div>
      <h2 id="inventoryStockHistoryTitle">Lịch sử trừ tồn kho</h2>
      <p data-history-lot></p></div><button type="button" class="row-btn" data-history-close>Đóng</button></header>
      <div class="stock-history-body"><div class="stock-history-summary" data-history-summary></div>
      <p class="section-subtitle">Các đợt còn hiệu lực gắn với lô này: ghi bán QLĐB/Đại lý và hàng lấy NPP. Không gồm bán trong deal NPP, hàng lấy dự kiến hoặc đợt đã hoàn kho.</p>
      <p class="stock-history-status" role="status" aria-live="polite" data-history-status></p>
      <div class="stock-history-table" tabindex="0" aria-label="Bảng lịch sử trừ tồn kho" data-history-table></div>
      <button type="button" class="row-btn" data-history-more hidden>Xem thêm</button></div>
      <footer class="stock-history-footer"><span class="section-subtitle" data-history-count></span>
      <button type="button" class="row-btn" data-history-refresh>Tải lại</button></footer>`;
    document.body.append(dialog);
    field("close").addEventListener("click", () => dialog.close());
    field("refresh").addEventListener("click", () => void load(true));
    field("more").addEventListener("click", () => { limit += pageSize; renderRows(); });
    dialog.addEventListener("close", () => {
      request += 1; payload = null; rowId = "";
      field("table").innerHTML = "";
      opener?.focus();
    });
    window.addEventListener("storage", () => { if (dialog.open && openedScope !== scope()) dialog.close(); });
    window.addEventListener("inventory-stock-history-updated", renderSnapshot);
  }

  function renderRows() {
    const shown = payload.rows.slice(0, limit);
    field("table").innerHTML = `<table><thead><tr><th>Ngày bán / lấy</th><th title="Ngày ghi nhận đợt bán/lấy hàng trên hệ thống">Ngày nhập liệu</th><th>Kênh</th><th>Hình thức</th>
      <th>Địa bàn / Đối tác</th><th>Sản phẩm</th><th class="number">SL trừ</th><th>ĐVT</th><th>Người ghi nhận</th></tr></thead>
      <tbody>${shown.map(row => `<tr><td>${date(row.date)}</td><td>${recordedDate(row.recordedAt)}</td><td>${escape(row.channel)}</td><td>${escape(row.kind)}</td>
        <td>${escape(row.destination || "Chưa ghi nhận")}${row.region ? `<div class="subtext">${escape(row.region)}</div>` : ""}</td>
        <td>${escape(row.product)}</td><td class="number">${quantity(row.quantity)}</td><td>${escape(row.unit)}</td>
        <td>${escape(row.recordedBy || "Chưa ghi nhận")}</td></tr>`).join("")}</tbody></table>`;
    field("more").hidden = shown.length >= payload.rows.length;
    field("count").textContent = `Hiển thị ${quantity(shown.length)} / ${quantity(payload.count)} đợt${payload.scoped ? " · Theo phạm vi tài khoản" : ""}`;
  }

  function clearRows() {
    payload = null;
    field("table").innerHTML = ""; field("summary").textContent = ""; field("count").textContent = "";
    field("lot").textContent = ""; field("more").hidden = true;
  }

  function renderSnapshot() {
    if (!dialog?.open) return;
    if (openedScope !== scope()) { dialog.close(); return; }
    const snapshot = inventoryStockHistorySnapshot();
    field("refresh").disabled = snapshot.pending;
    field("status").classList.remove("error");
    if (!snapshot.ready) {
      clearRows();
      const error = !backendEnabled() ? "Cần kết nối máy chủ để xem lịch sử trừ tồn kho." : snapshot.error;
      if (error) field("status").classList.add("error");
      field("status").textContent = error || "Đang chuẩn bị lịch sử tồn kho...";
      return;
    }
    const data = Object.prototype.hasOwnProperty.call(snapshot.byId, rowId) ? snapshot.byId[rowId] : null;
    if (!data || data.error || data.rowId !== rowId || !data.stock || !Array.isArray(data.rows)) {
      clearRows(); field("status").classList.add("error");
      field("status").textContent = data?.error || "Lô tồn kho không còn trong danh sách. Hãy tải lại kho.";
      return;
    }
    if (payload !== data) {
      limit = pageSize;
      payload = data;
      const stock = data.stock;
      field("lot").textContent = [stock.product, stock.warehouse, `Lô ${stock.batch || "chưa ghi nhận"}`, `HSD ${date(stock.expiryDate)}`].join(" · ");
      field("summary").innerHTML = `<div><span>Tồn hiện tại</span><strong>${quantity(stock.quantity)} ${escape(stock.unit)}</strong></div>
        <div><span>SL trừ trong lịch sử${data.scoped ? " được xem" : ""}</span><strong>${quantity(data.totalQuantity)} ${escape(stock.unit)}</strong></div>
        <div><span>Số đợt</span><strong>${quantity(data.count)}</strong></div>`;
      field("status").textContent = data.rows.length ? "" : "Chưa có đợt trừ tồn kho gắn với lô này trong phạm vi được xem.";
      renderRows();
    }
  }

  async function load(force = false) {
    const sequence = ++request;
    renderSnapshot();
    if (!backendEnabled() || (!force && inventoryStockHistorySnapshot().ready)) return;
    const pending = prepareInventoryStockHistoryCopy({ force });
    renderSnapshot();
    await pending;
    if (sequence === request) renderSnapshot();
  }

  document.addEventListener("click", event => {
    const button = event.target.closest?.("[data-stock-history]");
    if (!button) return;
    ensureDialog(); opener = button; rowId = button.dataset.stockHistory; openedScope = scope();
    field("lot").textContent = "";
    if (!dialog.open) dialog.showModal();
    void load();
  });
})();
