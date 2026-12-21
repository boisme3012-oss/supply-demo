(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const sessionKey = "supplyDemoLocal.authSession.v1", tokenKey = "supplyDemoLocal.authSessionToken.v1", expiresKey = "supplyDemoLocal.authSessionExpiresAt.v1";
  const api = String(window.SUPPLYDEMO_API_BASE_URL || location.origin).replace(/\/+$/, "");
  let snapshot = null, busy = false, confirmation = null, passwordTarget = null;
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  function status(message, error = false) { $("accountStatus").textContent = message; $("accountStatus").classList.toggle("accounts-error", error); }
  function setBusy(value) {
    busy = value;
    document.querySelectorAll(".accounts-dialog button, #accountRows button, #accountReload, #accountCreate, #accountLogout").forEach(b => b.disabled = value);
    $("accountCreate").disabled = value || !snapshot;
  }
  function clearPasswordForm() {
    $("accountPasswordForm").reset();
    for (const name of ["password", "passwordConfirm"]) $("accountPasswordForm").elements[name].type = "password";
    passwordTarget = null;
  }
  function closeDialog(id) {
    if (id === "accountPasswordDialog") clearPasswordForm();
    $(id).close();
  }
  function accessFailure(error) {
    if (![401,403].includes(error.status)) return;
    snapshot = null; $("accountContent").hidden = true; $("accountRows").replaceChildren(); $("accountCreate").disabled = true;
    $("accountCreateForm").reset(); clearPasswordForm(); document.querySelectorAll("dialog[open]").forEach(d => d.close());
    $("accountLogin").hidden = error.status !== 401;
  }
  async function request(body) {
    const token = localStorage.getItem(tokenKey) || "";
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`${api}/api/accounts`, { method: body ? "POST" : "GET", cache:"no-store", signal:controller.signal,
        headers:{"Content-Type":"application/json", Authorization:`Bearer ${token}`},
        ...(body ? {body:JSON.stringify(body)} : {}) });
      const data = await response.json();
      if ((localStorage.getItem(tokenKey) || "") !== token) throw Object.assign(new Error("Phiên đăng nhập đã thay đổi. Vui lòng tải lại trang."),{status:401});
      if (!response.ok) throw Object.assign(new Error(data.error || "Không xử lý được tài khoản."), {status:response.status});
      return data;
    } catch (error) {
      // A revoked token may still look unexpired to the shared login page.
      // Remove only the rejected session, never a newer login from another tab.
      if (error.status === 401 && (localStorage.getItem(tokenKey) || "") === token) {
        [sessionKey,tokenKey,expiresKey].forEach(key => localStorage.removeItem(key));
        window.SUPPLYDEMO_SIDEBAR?.setUser(null);
      }
      accessFailure(error);
      if (error.name === "AbortError" || error instanceof TypeError) throw new Error("Chưa xác nhận được kết quả. Hãy tải lại danh sách trước khi thử tiếp.");
      throw error;
    } finally { clearTimeout(timer); }
  }
  function render() {
    if (!snapshot) return;
    $("accountContent").hidden = false; $("accountLogin").hidden = true; $("accountActor").textContent = snapshot.currentUsername;
    const query = $("accountSearch").value.toLocaleLowerCase("vi").trim(), filter = $("accountFilter").value;
    const rows = snapshot.accounts.filter(u => `${u.username} ${u.displayName}`.toLocaleLowerCase("vi").includes(query)
      && (!filter || u.active === (filter === "active"))).sort((a,b) => a.username.localeCompare(b.username));
    $("accountCount").textContent = `${rows.length} / ${snapshot.accounts.length} tài khoản`;
    $("accountRows").innerHTML = rows.map(u => `<tr data-account="${esc(u.username)}"><td><strong>${esc(u.username)}</strong>${u.username === snapshot.currentUsername ? '<small> · Bạn</small>' : ''}</td><td>${esc(u.displayName)}</td><td>${esc(snapshot.roles[u.role] || u.role)}</td><td><span class="accounts-pill${u.active ? '' : ' disabled'}">${u.active ? 'Đang hoạt động' : 'Đã vô hiệu hóa'}</span></td><td><div class="accounts-actions"><button class="btn" type="button" data-action="change_password" data-username="${esc(u.username)}">Đổi mật khẩu</button>${u.username === snapshot.currentUsername ? '<span class="accounts-hint">Tài khoản đang dùng</span>' : `<button class="btn" type="button" data-action="${u.active ? 'disable' : 'enable'}" data-username="${esc(u.username)}">${u.active ? 'Vô hiệu hóa' : 'Kích hoạt lại'}</button><button class="btn accounts-delete" type="button" data-action="delete" data-username="${esc(u.username)}">Xóa</button>`}</div></td></tr>`).join("") || '<tr><td colspan="5">Không có tài khoản phù hợp.</td></tr>';
    const selectedRole = $("accountRole").value || "viewer";
    $("accountRole").replaceChildren(...Object.entries(snapshot.roles).map(([value,label]) => new Option(label,value)));
    $("accountRole").value = selectedRole;
    setBusy(busy);
  }
  async function load() {
    if (busy) return;
    setBusy(true); status("Đang tải tài khoản…");
    try { snapshot = await request(); render(); status(""); }
    catch (error) { status(error.message,true); }
    finally { setBusy(false); }
  }
  async function save(body, errorId, dialogId) {
    if (busy || !snapshot) return;
    $(errorId).textContent = ""; setBusy(true);
    try {
      const result = await request({...body,expectedRevision:snapshot.revision});
      if (result.requireRelogin) {
        [sessionKey,tokenKey,expiresKey].forEach(key => localStorage.removeItem(key));
        accessFailure({status:401}); window.SUPPLYDEMO_SIDEBAR?.setUser(null);
        $("accountActor").textContent = "Chưa đăng nhập";
        status("Đã đổi mật khẩu của bạn. Vui lòng đăng nhập lại bằng mật khẩu mới.");
        return;
      }
      snapshot = result; render(); closeDialog(dialogId);
      $("accountCreateForm").reset(); $("accountCreateForm").elements.password.type = "password";
      status({change_password:"Đã đổi mật khẩu và thu hồi các phiên cũ. Người dùng cần đăng nhập lại.",create:"Đã tạo tài khoản.",disable:"Đã vô hiệu hóa tài khoản và thu hồi phiên đăng nhập.",enable:"Đã kích hoạt lại. Người dùng cần đăng nhập lại.",delete:"Đã xóa tài khoản. Dữ liệu nghiệp vụ và lịch sử được giữ nguyên."}[body.action]);
    } catch (error) {
      $(errorId).textContent = error.message;
      status(error.message,true);
      if (error.status === 409) {
        try { snapshot = await request(); render(); } catch (refreshError) { status(refreshError.message,true); }
      }
    } finally { setBusy(false); }
  }
  $("accountCreate").addEventListener("click", () => {
    if (busy || !snapshot) return;
    $("accountCreateForm").reset(); $("accountRole").value = "viewer"; $("accountCreateForm").elements.password.type = "password";
    $("accountCreateError").textContent = ""; $("accountCreateDialog").showModal();
  });
  $("accountCreateForm").addEventListener("submit", e => { e.preventDefault(); const values = Object.fromEntries(new FormData(e.target)); save({...values,action:"create"},"accountCreateError","accountCreateDialog"); });
  $("accountShowPassword").addEventListener("change", e => $("accountCreateForm").elements.password.type = e.target.checked ? "text" : "password");
  $("accountRows").addEventListener("click", e => {
    const button = e.target.closest("[data-action]"); if (!button || busy) return;
    if (button.dataset.action === "change_password") {
      clearPasswordForm(); passwordTarget = button.dataset.username;
      const target = snapshot?.accounts.find(u => u.username === passwordTarget);
      if (!target) return;
      $("accountPasswordTitle").textContent = `Đổi mật khẩu · ${passwordTarget}`;
      $("accountPasswordHint").textContent = target.username === snapshot.currentUsername
        ? "Bạn đang đổi mật khẩu của chính mình. Sau khi lưu thành công, hãy đăng nhập lại bằng mật khẩu mới."
        : target.active ? "Admin có thể đặt mật khẩu mới mà không cần mật khẩu cũ. Vai trò và phân công được giữ nguyên."
          : "Tài khoản này đang bị vô hiệu hóa và vẫn giữ trạng thái đó sau khi đổi mật khẩu.";
      $("accountPasswordError").textContent = ""; $("accountPasswordDialog").showModal(); return;
    }
    confirmation = {action:button.dataset.action,username:button.dataset.username};
    const {action,username} = confirmation;
    $("accountConfirmTitle").textContent = `${{disable:"Vô hiệu hóa",enable:"Kích hoạt lại",delete:"Xóa"}[action]} ${username}?`;
    $("accountConfirmText").textContent = {disable:"Tài khoản sẽ không thể đăng nhập. Các phiên cũ mất hiệu lực ngay; dữ liệu và phân công vẫn được giữ.",enable:"Tài khoản có thể đăng nhập lại bằng mật khẩu hiện có và giữ nguyên phân công trước đó.",delete:"Xóa tài khoản vĩnh viễn, thu hồi các phiên đăng nhập. Dữ liệu nghiệp vụ, phân công và lịch sử được giữ lại. Tên đăng nhập này sẽ không được dùng lại để tránh nhận nhầm phạm vi cũ."}[action];
    $("accountDeleteLabel").hidden = action !== "delete"; $("accountDeleteName").value = "";
    $("accountConfirmError").textContent = ""; $("accountConfirmDialog").showModal();
  });
  $("accountConfirmForm").addEventListener("submit", e => {
    e.preventDefault(); if (!confirmation) return;
    if (confirmation.action === "delete" && $("accountDeleteName").value !== confirmation.username) { $("accountConfirmError").textContent = "Tên xác nhận chưa khớp."; return; }
    save(confirmation,"accountConfirmError","accountConfirmDialog");
  });
  $("accountPasswordForm").addEventListener("submit", e => {
    e.preventDefault(); if (busy || !passwordTarget) return;
    const values = Object.fromEntries(new FormData(e.target));
    if (values.password !== values.passwordConfirm) { $("accountPasswordError").textContent = "Mật khẩu nhập lại chưa khớp."; return; }
    save({...values,action:"change_password",username:passwordTarget},"accountPasswordError","accountPasswordDialog");
  });
  $("accountPasswordVisible").addEventListener("change", e => {
    for (const name of ["password", "passwordConfirm"]) $("accountPasswordForm").elements[name].type = e.target.checked ? "text" : "password";
  });
  $("accountPasswordDialog").addEventListener("close", clearPasswordForm);
  document.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => { if (!busy) closeDialog(b.dataset.close); }));
  document.querySelectorAll("dialog").forEach(d => d.addEventListener("cancel", e => { if (busy) e.preventDefault(); else if (d.id === "accountPasswordDialog") clearPasswordForm(); }));
  $("accountCreateDialog").addEventListener("close", () => { $("accountCreateForm").reset(); $("accountCreateForm").elements.password.type = "password"; });
  $("accountSearch").addEventListener("input", render); $("accountFilter").addEventListener("change", render);
  $("accountReload").addEventListener("click", load);
  $("accountLogout").addEventListener("click", () => { if (busy) return; [sessionKey,tokenKey,expiresKey].forEach(k => localStorage.removeItem(k)); location.replace("login.html?next=%2Fadmin%2Faccounts.html"); });
  $("accountSidebarToggle").addEventListener("click", e => { const collapsed = document.body.classList.toggle("sidebar-collapsed"); e.currentTarget.setAttribute("aria-pressed",String(collapsed)); e.currentTarget.textContent = collapsed ? "›" : "‹"; e.currentTarget.setAttribute("aria-label",collapsed ? "Mở thanh điều hướng" : "Ẩn thanh điều hướng"); });
  window.addEventListener("storage", e => { if ([null,sessionKey,tokenKey].includes(e.key)) { accessFailure({status:401}); status("Phiên đăng nhập đã thay đổi. Vui lòng tải lại trang.",true); } });
  document.querySelector(".nav-item.active")?.scrollIntoView({block:"nearest"});
  load();
})();
