(() => {
  "use strict";
  const layer = window.SUPPLYDEMO_RECEIVABLES_PREPARED_LAYER, $ = id => document.getElementById(id);
  const SESSION = "supplyDemoLocal.authSession.v1", TOKEN = "supplyDemoLocal.authSessionToken.v1";
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const currency = value => new Intl.NumberFormat("vi-VN").format(Number(value) || 0) + " đ";
  const date = value => value ? window.displayDateValue(value) : "—";
  const time = value => window.archiveTimestampLabel(value);
  const actor = value => value?.displayName || value?.username || "—";
  function isAdmin() { try { return JSON.parse(localStorage.getItem(SESSION) || "{}").role === "admin" && Boolean(localStorage.getItem(TOKEN)); } catch { return false; } }
  let state = { rows: [], revision: "initial", verified: false, ready: false, busy: false }, ledgerRevision = -1, pending, generation = 0;
  const attempts = new Map(), render = () => window.renderArchiveSurface?.();
  const notice = value => { $("archiveReceivablesStatus").textContent = value; };
  window.SUPPLYDEMO_RECEIVABLES_ARCHIVE = Object.freeze({ get: () => isAdmin() ? { ...state, verified: state.verified && !state.busy } : { ...state, rows: [], verified: false } });
  function receive(payload, verified) {
    if (!isAdmin() || !Array.isArray(payload?.archivedInvoices) || payload.revision < ledgerRevision) return false;
    ledgerRevision = payload.revision;
    state = { ...state, rows: payload.archivedInvoices, revision: `${payload.revision}:${payload.today}`, ready: true, verified };
    if ($("archiveReceivablesDetail").open) $("archiveReceivablesDetail").close();
    render(); return true;
  }
  async function refresh() {
    if (!isAdmin() || state.busy) return;
    if (pending) return pending;
    const started = generation;
    $("archiveReceivablesReload").disabled = true;
    pending = (async () => {
      try {
        const fresh = await layer.revalidate();
        if (started !== generation) return;
        if (!receive(fresh, true)) throw new Error("Chưa tải được Công nợ mới. Bấm Tải lại để thử lại.");
        notice("");
      } catch (error) {
        if (started !== generation) return;
        state.verified = false; render(); notice(error.message);
      } finally { $("archiveReceivablesReload").disabled = state.busy; pending = null; }
    })();
    return pending;
  }
  function details(row) {
    const fields = [["Khách hàng", row.customer?.name], ["Mã KH", row.customer?.code], ["Số hóa đơn", row.invoiceNumber],
      ["Số chứng từ", row.documentNumber], ["Ký hiệu", row.series], ["Ngày hóa đơn", date(row.invoiceDate)], ["Hạn thanh toán", date(row.dueDate)],
      ["Diễn giải", row.description], ["Giá trị hóa đơn", currency(row.amount)], ["Trả lại / Giảm giá", currency(row.returns)],
      ["CK thanh toán / Giảm trừ", currency(row.deductions)], ["Đã thu", currency(row.collected)], ["Còn phải thu", currency(row.remaining)],
      ["Đã thu ban đầu", currency(row.openingCollected)], ["Ngày chốt ban đầu", date(row.openingDate)],
      ["Nguồn", row.imported ? `Excel · kỳ ${row.importMonth} · mốc ${date(row.asOfDate)}` : "Nhập trên web"],
      ["Nhân viên bán hàng", row.salesperson], ["Ghi chú hóa đơn", row.note], ["Ghi chú khách hàng", row.customer?.note],
      ["Ngày tạo", time(row.createdAt)], ["Người tạo", actor(row.createdBy)], ["Ngày lưu trữ", time(row.archivedAt)], ["Người lưu", actor(row.archivedBy)]];
    const line = (label, value) => `<p><strong>${esc(label)}:</strong> <span style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(value || "—")}</span></p>`;
    $("archiveReceivablesDetailContent").innerHTML = fields.map(([label, value]) => line(label, value)).join("")
      + `<h3>Khoản thu đi kèm (${row.payments.length})</h3>` + row.payments.map(payment => `<section class="card section-card">${[
        ["Kỳ thu", payment.period], ["Ngày thu", date(payment.paymentDate)], ["Số tiền", currency(payment.amount)],
        ["Chứng từ đối chiếu", payment.reference], ["Trạng thái", payment.voided ? "Đã hủy" : "Đã ghi nhận"],
        ["Ghi chú", payment.note], ["Lý do điều chỉnh", payment.changeReason], ["Người tạo", actor(payment.createdBy)],
        ["Ngày tạo", time(payment.createdAt)], ["Người cập nhật", actor(payment.updatedBy)], ["Cập nhật", time(payment.updatedAt)]
      ].map(([label, value]) => line(label, value)).join("")}</section>`).join("");
    $("archiveReceivablesDetail").showModal();
  }
  $("archiveReceivablesDetailClose").addEventListener("click", () => $("archiveReceivablesDetail").close());
  $("archiveReceivablesLayer").addEventListener("click", async event => {
    if (!isAdmin()) return;
    const view = event.target.closest("[data-debt-archive-view]");
    if (view) { const row = state.rows.find(row => row.id === view.dataset.debtArchiveView); if (row) details(row); return; }
    const button = event.target.closest("[data-debt-archive-operation]");
    if (!button || button.disabled || state.busy || !state.verified) return;
    const row = state.rows.find(row => row.id === button.dataset.debtId), operation = button.dataset.debtArchiveOperation;
    if (!row || !["restore", "permanent-delete"].includes(operation)) return;
    if (!window.confirm(operation === "restore"
      ? `Khôi phục hóa đơn ${row.invoiceNumber || row.documentNumber} cùng ${row.payments.length} khoản thu về Công nợ?`
      : `Xóa vĩnh viễn hóa đơn ${row.invoiceNumber || row.documentNumber} và ${row.payments.length} khoản thu đi kèm? Không thể khôi phục. Nhật ký và bản đối chiếu Excel đã lưu vẫn được giữ.`)) return;
    const key = JSON.stringify([row.id, row.version, operation]), mutationId = attempts.get(key) || crypto.randomUUID();
    attempts.set(key, mutationId); generation++; state.busy = true; render(); $("archiveReceivablesReload").disabled = true;
    const token = localStorage.getItem(TOKEN);
    try {
      const response = await fetch(`${window.SUPPLYDEMO_API_BASE_URL || ""}/api/receivables/archive/${operation}`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ tab: "invoices", ids: [row.id], versions: { [row.id]: row.version }, mutationId })
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Chưa xử lý được hóa đơn.");
      if (!isAdmin() || token !== localStorage.getItem(TOKEN)) return;
      await layer.write(payload.snapshot);
      // A newer response may already have updated the shared prepared layer.
      if (!receive(await layer.read(), true)) receive(payload.snapshot, true);
      attempts.delete(key);
      notice(operation === "restore" ? "Đã khôi phục hóa đơn và các khoản thu về Công nợ." : "Đã xóa vĩnh viễn hóa đơn khỏi Lưu trữ.");
    } catch (error) { state.verified = false; notice(error.message); }
    finally { state.busy = false; $("archiveReceivablesReload").disabled = false; render(); }
  });
  $("archiveReceivablesReload").addEventListener("click", refresh);
  window.addEventListener("focus", refresh);
  window.addEventListener("storage", event => {
    if ([SESSION, TOKEN].includes(event.key)) {
      generation++; ledgerRevision = -1; state = { rows: [], revision: String(generation), verified: false, ready: false, busy: false };
      if ($("archiveReceivablesDetail").open) $("archiveReceivablesDetail").close();
      render(); void refresh();
    }
  });
  void (async () => { if (!isAdmin()) return; receive(await layer.ensure(), false); await refresh(); })();
})();
