/* Opens/searches the prepared copy. Only a missing copy triggers recovery. */
(() => {
  "use strict";
  const labels = { executing: "QLĐB", npp: "NPP" };
  const available = () => Object.hasOwn(labels, businessPlanState.activeTab) &&
    (businessPlanState.activeTab !== "npp" || (businessPlanState.nppOverviewTab === "deals" && !businessPlanState.nppGroupKey));
  const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  let dialog, prepared, preview, busy = false, loading = false, actor = "", operation = 0;
  const allowed = () => ["admin", "manager_xddm"].includes(currentUser()?.role);
  const copy = () => businessPreparedLayer.regionAssignment;
  const selected = () => ({ tabs: ["executing", "npp"],
    regions: [...dialog.querySelectorAll('[name="region-key"]:checked')].map(el => el.value),
    username: dialog.querySelector("#region-owner").value });
  function invalidate() {
    preview = null;
    dialog.querySelector("#region-apply").disabled = true;
    dialog.querySelector("#region-preview-result").textContent = "";
  }
  function refresh() {
    let button = document.getElementById("businessRegionAssignmentBtn");
    if (!button) {
      const toolbar = document.getElementById("businessSummary")?.parentElement;
      if (!toolbar) return;
      button = document.createElement("button");
      button.id = "businessRegionAssignmentBtn"; button.className = "row-btn"; button.type = "button";
      button.textContent = "Phân quyền khu vực"; button.onclick = open;
      toolbar.append(button);
    }
    button.hidden = !allowed() || !available();
    button.disabled = !businessPreparedLayer.ready || loading;
    button.textContent = loading ? "Đang tải phân quyền…" : "Phân quyền khu vực";
    button.title = businessPreparedRegionAssignmentReady() ? "" : "Tải lại dữ liệu phân quyền khu vực";
    if (dialog?.open && (!allowed() || currentUser()?.username !== actor)) { operation++; dialog.close(); }
  }
  async function open() {
    if (!allowed() || loading || !available()) return;
    if (businessPreparedHasDrafts() || hasPendingBusinessAssignments()) {
      setBusinessRegionNotice("Hãy lưu xong các điều chỉnh đang nhập trước khi phân quyền khu vực."); return;
    }
    if (dialog?.open) return;
    if (!businessPreparedRegionAssignmentReady()) {
      const username = currentUser().username, token = loadAuthSessionToken();
      loading = true; refresh();
      try {
        await refreshBusinessPreparedLayer();
      } finally {
        loading = false; refresh();
      }
      if (!allowed() || currentUser()?.username !== username || loadAuthSessionToken() !== token ||
          !available()) return;
      if (businessPreparedHasDrafts() || hasPendingBusinessAssignments()) {
        setBusinessRegionNotice("Hãy lưu xong các điều chỉnh đang nhập trước khi phân quyền khu vực."); return;
      }
      if (!businessPreparedRegionAssignmentReady()) {
        setBusinessRegionNotice(businessPreparedLayer.error || "Chưa tải được dữ liệu phân quyền khu vực. Bấm Phân quyền khu vực để thử lại."); return;
      }
    }
    prepared = structuredClone(copy()); actor = currentUser().username; preview = null; operation++;
    if (!dialog) {
      dialog = document.createElement("dialog"); dialog.className = "business-region-dialog"; document.body.append(dialog);
      dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
    }
    dialog.innerHTML = `<form method="dialog"><header><h2>Phân quyền theo khu vực</h2><button type="submit" class="row-btn" aria-label="Đóng phân quyền khu vực">×</button></header>
      <p>Giao tất cả dòng QLĐB và deal NPP hiện có trong khu vực đã chọn và tự giao dòng mới về cùng tài khoản. Các dòng đang giao người khác cũng được chuyển theo lựa chọn này.</p>
      <div class="region-tabs">Áp dụng cho QLĐB và Tổng các deal NPP</div>
      <label>Tìm khu vực<input id="region-search" type="search" placeholder="Nhập tên khu vực..."></label>
      <div class="region-options">${prepared.regions.map(region => {
        const rules = prepared.rules.filter(rule => Object.hasOwn(labels, rule.tab) && rule.regionKey === region.key);
        return `<label class="region-option"><input type="checkbox" name="region-key" value="${escape(region.key)}"><span><b>${escape(region.label)}</b><small>QLĐB: ${region.executing} dòng · NPP: ${region.npp} deal</small><small>${rules.length ? rules.map(rule => `${labels[rule.tab]} → ${escape(prepared.users.find(user => user.username === rule.username)?.displayName || rule.username)}`).join(" · ") : "Chưa có quy tắc tự giao"}</small></span></label>`;
      }).join("") || "Chưa có khu vực. Điền khu vực cho dòng trước khi phân quyền."}</div>
      <label>Tài khoản phụ trách<select id="region-owner"><option value="">Chọn tài khoản XDDM</option>${prepared.users.map(user => `<option value="${escape(user.username)}">${escape(user.displayName)} (${escape(user.username)})</option>`).join("")}</select></label>
      <p class="subtext">Có deal NPP được giao thì được cập nhật đợt lấy hàng chung của cặp NPP – sản phẩm đó. Không cấp quyền sửa hoặc ghi bán deal ở khu vực khác.</p>
      <div id="region-preview-result" role="status" aria-live="polite"></div>
      <footer><button type="submit" class="row-btn">Hủy</button><button type="button" id="region-preview" class="row-btn">Xem trước</button><button type="button" id="region-apply" class="row-btn primary" disabled>Áp dụng</button></footer></form>`;
    dialog.onchange = invalidate;
    dialog.querySelector("#region-search").oninput = event => {
      const query = event.target.value.trim().toLocaleLowerCase("vi");
      for (const option of dialog.querySelectorAll(".region-option")) option.hidden = !option.textContent.toLocaleLowerCase("vi").includes(query);
    };
    dialog.querySelector("#region-preview").onclick = () => command(false);
    dialog.querySelector("#region-apply").onclick = () => command(true);
    dialog.showModal();
  }
  function setBusinessRegionNotice(message) {
    const element = document.getElementById("businessMutationResult");
    if (element) { element.className = "import-result"; element.textContent = message; }
  }
  async function command(apply) {
    if (busy || !allowed() || (apply && !preview)) return;
    if (businessPreparedHasDrafts() || hasPendingBusinessAssignments()) {
      invalidate(); dialog.querySelector("#region-preview-result").textContent = "Có điều chỉnh chưa lưu. Lưu xong rồi xem trước lại."; return;
    }
    busy = true;
    const generation = operation, body = selected(), mutationId = apply ? createBackendOwnMutationId("business-region-assignment") : "";
    const before = Object.fromEntries(body.tabs.map(tab => [tab, new Map((businessPlanState.records[tab] || []).map(row => [businessRowId(row), deepClone(row)]))]));
    for (const element of dialog.querySelectorAll("button,input,select")) element.disabled = true;
    try {
      const response = await fetchWithTimeout(apiUrl(`/api/business-plan/region-assignment${apply ? "" : "/preview"}`), {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, ...(apply ? { token: preview.token, clientMutationId: mutationId } : {}) })
      });
      const data = await response.json();
      if (generation !== operation || currentUser()?.username !== actor) return;
      if (!response.ok) throw new Error(data.error || "Chưa lưu được phân quyền khu vực.");
      if (!apply) {
        preview = data;
        dialog.querySelector("#region-preview-result").textContent = `${data.total} dòng trong khu vực đã chọn (${Object.entries(data.byTab).map(([tab, n]) => `${labels[tab]}: ${n}`).join(", ")}). ${data.changes} dòng sẽ đổi người phụ trách. Dòng mới sẽ tự được giao. Hiện tại: ${Object.entries(data.owners).map(([owner, n]) => `${owner}: ${n}`).join("; ") || "Chưa có dòng"}.`;
      } else {
        if (!data.persisted || data.clientMutationId !== mutationId) throw new Error("Chưa nhận được xác nhận lưu. Hãy xem trước lại.");
        businessPreparedLayer.regionAssignment = data.regionAssignment;
        for (const [tab, rows] of Object.entries(data.updatedRowsByTab || {})) {
          for (const row of rows) applyBusinessAssignmentReceipt(tab, businessRowId(row), sanitizeBusinessRow(row, tab), before[tab]?.get(businessRowId(row)), businessPreparedHasDrafts(), true);
          publishBusinessAssignmentReceipt(tab);
        }
        rememberBackendUpdatedAt(data);
        businessPreparedLayer.revision = "";
        void persistBusinessPreparedLayer();
        dialog.close(); renderBusinessModule();
        setBusinessRegionNotice("Đã lưu phân quyền khu vực cho dòng hiện có và dòng mới.");
      }
    } catch (error) {
      invalidate(); dialog.querySelector("#region-preview-result").textContent = error.message;
    } finally {
      busy = false;
      for (const element of dialog.querySelectorAll("button,input,select")) element.disabled = false;
      dialog.querySelector("#region-apply").disabled = !preview;
    }
  }
  window.businessRegionAssignmentUI = { refresh, open };
  refresh();
})();
