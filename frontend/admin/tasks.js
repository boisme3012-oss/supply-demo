(() => {
  "use strict";
  const handoff = globalThis.SUPPLYDEMO_TASK_HANDOFF;
  const pairs = globalThis.SUPPLYDEMO_TASK_PAIRS;
  const prepared = globalThis.SUPPLYDEMO_TASK_PREPARED;
  let renderLimit = 100, listFingerprint = "";
  const rowAttempts = new Map();
  const listedDrafts = new Map();
  let sessionUser;
  const $ = id => document.getElementById(id);
  const form = $("taskForm");
  const resultForm = $("taskResultForm");
  const params = new URLSearchParams(location.search);
  let editorOpen = params.has("draft") || params.has("handoff") || params.get("create") === "1";
  let resultOpen = params.has("result"), resultReady = false, resultVersion = 0, resultAttempt = null;
  const resultId = params.get("result") || "";
  let draftId = params.get("draft") || params.get("handoff") || crypto.randomUUID();
  let handoffId = params.get("handoff") || "";
  let sourceHandoffId = handoffId;
  let version = 0, saving = false, ready = false, dirty = false, attempt = null;
  let loadedContext = null, savedEditorState = "", editorEditable = true;
  let justSavedId = "";
  let taskOwner = "", canAssign = true, hasParticipantSelection = false, participantAccounts = [];
  const participants = { performers: new Set(), viewers: new Set() };
  const editable = ["expectedResult", "assigneeName", "dueDate", "priority", "note"];
  function selectedParticipants() {
    return { performers: [...participants.performers].sort(), viewers: [...participants.viewers].sort() };
  }
  function renderParticipantOptions() {
    if (!canAssign) return;
    const debt = $("taskContextLabel").value === "Công nợ";
    for (const picker of $("taskParticipants").querySelectorAll("[data-task-participants]")) {
      const key = picker.dataset.taskParticipants;
      const chosen = participants[key];
      const query = picker.querySelector("[data-participant-search]").value.trim().toLocaleLowerCase("vi");
      const accounts = participantAccounts.filter(account =>
        (!debt || account.role === "admin") && (key !== "performers" || account.role !== "viewer"));
      const known = new Set(accounts.map(account => account.username));
      for (const username of chosen) {
        if (!known.has(username)) accounts.push({ username, displayName: username, unavailable: true });
      }
      accounts.sort((a, b) => Number(chosen.has(b.username)) - Number(chosen.has(a.username)) ||
        a.displayName.localeCompare(b.displayName, "vi") || a.username.localeCompare(b.username));
      const options = picker.querySelector("[data-participant-options]");
      const focused = options.contains(document.activeElement) ? document.activeElement.value : null;
      options.replaceChildren();
      for (const account of accounts) {
        const { username, displayName, unavailable } = account;
        if (!`${displayName} ${username}`.toLocaleLowerCase("vi").includes(query)) continue;
        const creatorCanAlreadyView = key === "viewers" && username === taskOwner;
        const label = document.createElement("label");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox"; checkbox.value = username; checkbox.checked = chosen.has(username);
        checkbox.disabled = creatorCanAlreadyView;
        const name = document.createElement("span");
        name.textContent = displayName;
        if (displayName !== username || unavailable || creatorCanAlreadyView) {
          const handle = document.createElement("small");
          handle.textContent = creatorCanAlreadyView ? `${username} · Người tạo, đã có quyền xem`
            : unavailable ? "Tài khoản không còn khả dụng" : username;
          name.append(" ", handle);
        }
        label.append(checkbox, name);
        options.append(label);
        if (username === focused) checkbox.focus({ preventScroll: true });
      }
      if (!options.childElementCount) options.textContent = "Không tìm thấy tài khoản phù hợp.";
      picker.querySelector("[data-participant-count]").textContent = `${chosen.size} đã chọn`;
    }
  }
  const participantText = selection => selection
    ? `Người thực hiện: ${selection.performers.join(", ") || "Chưa chọn"} · Người xem: ${selection.viewers.join(", ") || "Chưa chọn"}` : "";
  function taskSourceAssignmentLabel(username, referenceOnly) {
    if (referenceOnly) return `Phân quyền dòng nguồn: ${username || "Chưa phân quyền"} (tham khảo)`;
    return username ? `Phân quyền: ${username}` : "Dòng nguồn chưa có tài khoản được phân quyền";
  }
  function showSourceAssignment(sourceRef, username) {
    const label = $("taskSourceAssignment");
    label.hidden = !sourceRef;
    label.textContent = sourceRef ? taskSourceAssignmentLabel(username, true) : "";
  }
  function editorState() {
    const root = resultOpen ? $("taskPairEditor") : $("taskCreatePairs");
    const actions = Array.from(root.querySelectorAll("[data-xddm-planned-action-row]"), row => ({
      id: row.dataset.xddmActionId || "",
      text: row.querySelector("[data-xddm-planned-action-text]").value,
      result: row.querySelector("[data-xddm-planned-action-result]").value
    })).filter(action => action.id || action.text || action.result);
    return JSON.stringify(resultOpen ? { actions } : {
      contextLabel: $("taskContextLabel").value, objectName: $("taskObjectName").value,
      ...Object.fromEntries(editable.map(name => [name, form.elements[name].value])), participants: selectedParticipants(), actions
    });
  }
  function hasUnsavedChanges() { return dirty && editorState() !== savedEditorState; }
  function setSidebarCollapsed(collapsed) {
    document.body.classList.toggle("sidebar-collapsed", collapsed);
    const button = $("taskSidebarToggle");
    const label = collapsed ? "Mở thanh điều hướng" : "Ẩn thanh điều hướng";
    button.setAttribute("aria-pressed", String(collapsed));
    button.setAttribute("aria-label", label);
    button.title = label; button.textContent = collapsed ? ">" : "<";
    try { localStorage.setItem("supplyDemoLocal.sidebarCollapsed.v1", String(collapsed)); } catch {}
  }
  async function logoutTask() {
    if (saving) {
      $(resultOpen ? "taskResultStatus" : editorOpen ? "taskFormStatus" : "taskListStatus").textContent = "Đang lưu. Vui lòng chờ lưu xong rồi đăng xuất.";
      return;
    }
    if (hasUnsavedChanges() && !await confirmTask("Bạn có nội dung chưa lưu. Đăng xuất sẽ bỏ những thay đổi này.", {
      title: "Đăng xuất khi chưa lưu?", accept: "Bỏ thay đổi và đăng xuất", cancel: "Ở lại"
    })) return;
    if (saving) return;
    dirty = false; ready = false; resultReady = false;
    ["supplyDemoLocal.authSession.v1", "supplyDemoLocal.authSessionToken.v1", "supplyDemoLocal.authSessionExpiresAt.v1"].forEach(key => {
      localStorage.removeItem(key);
    });
    const next = `${location.pathname}${location.search}${location.hash || ""}`;
    location.replace(`login.html?next=${encodeURIComponent(next)}`);
  }
  function confirmTask(message, { title = "Xác nhận thao tác", accept = "Xác nhận", cancel = "Hủy" } = {}) {
    const dialog = $("taskConfirmDialog");
    if (dialog.open) return Promise.resolve(false);
    $("taskConfirmTitle").textContent = title;
    $("taskConfirmMessage").textContent = message;
    const acceptButton = $("taskConfirmAccept"), cancelButton = $("taskConfirmCancel");
    acceptButton.textContent = accept; cancelButton.textContent = cancel;
    return new Promise(resolve => {
      const acceptClick = () => dialog.close("accept");
      const cancelClick = () => dialog.close("cancel");
      const escape = event => { event.preventDefault(); cancelClick(); };
      dialog.addEventListener("close", () => {
        acceptButton.removeEventListener("click", acceptClick);
        cancelButton.removeEventListener("click", cancelClick);
        dialog.removeEventListener("cancel", escape);
        resolve(dialog.returnValue === "accept");
      }, { once: true });
      acceptButton.addEventListener("click", acceptClick);
      cancelButton.addEventListener("click", cancelClick);
      dialog.addEventListener("cancel", escape);
      dialog.returnValue = "";
      dialog.showModal(); cancelButton.focus();
    });
  }
  function status(message, error = false) { $("taskFormStatus").textContent = message; $("taskFormStatus").classList.toggle("task-error", error); }
  function resultStatus(message, error = false) { $("taskResultStatus").textContent = message; $("taskResultStatus").classList.toggle("task-error", error); }
  function showView(editing, results = false) {
    editorOpen = editing;
    resultOpen = results;
    $("taskListView").hidden = editing || results;
    $("taskEditorView").hidden = !editing;
    $("taskResultView").hidden = !results;
    $("taskCreateLink").hidden = editing || results || !handoff.canUse("Công việc chung");
    $("taskBackLink").hidden = !editing && !results;
    const sourceUrl = globalThis.SUPPLYDEMO_TASK_RETURN?.target(sourceHandoffId);
    $("taskBackLink").href = sourceUrl || "tasks.html";
    $("taskBackLink").textContent = sourceUrl ? "← Quay lại dữ liệu nguồn" : "← Danh sách công việc";
  }
  function accessFailure(error) {
    $("taskApp").hidden = true; $("taskAccessStatus").hidden = false;
    $("taskAccessStatus").textContent = error.message;
    if (error.status === 401) {
      const a = document.createElement("a"); a.href = `login.html?next=${encodeURIComponent(location.pathname + location.search)}`;
      // The existing login page redirects cached users before validating their
      // token. Clear only auth keys when explicitly choosing to sign in again.
      a.addEventListener("click", () => {
        ["supplyDemoLocal.authSession.v1", "supplyDemoLocal.authSessionToken.v1", "supplyDemoLocal.authSessionExpiresAt.v1"]
          .forEach(key => localStorage.removeItem(key));
      });
      a.textContent = " Đăng nhập lại"; $("taskAccessStatus").append(a);
    }
    ready = false; resultReady = false;
  }
  function renderContext(context, copied) {
    $("taskContextLabel").value = context.contextLabel;
    $("taskObjectName").value = context.objectName;
    $("taskContextLabel").disabled = copied;
    $("taskObjectName").readOnly = copied;
    $("taskContextHint").textContent = copied
      ? "Tên đã được sao chép tại thời điểm mở việc và được giữ nguyên trong công việc."
      : params.get("create") === "1" ? "Nhập tên công việc cần xử lý."
      : "Chọn nhóm và nhập tên đối tượng cần xử lý.";
  }
  function loadDraft(draft) {
    editorEditable = draft.permissions?.canEditAction !== false;
    canAssign = draft.permissions?.canAssignParticipants === true;
    taskOwner = draft.owner;
    hasParticipantSelection = Boolean(draft.participants);
    for (const key of Object.keys(participants)) participants[key] = new Set(draft.participants?.[key] || []);
    draftId = draft.id; version = draft.version; handoffId = draft.handoffId; sourceHandoffId = draft.handoffId;
    loadedContext = draft.context;
    $("taskEditorReceipt").dataset.taskReceipt = draft.id;
    $("taskEditorReceipt").dataset.taskName = draft.context.objectName;
    globalThis.SUPPLYDEMO_TASK_INBOX?.renderReceipts();
    editable.forEach(name => { form.elements[name].value = draft[name]; });
    $("taskCreatePairs").innerHTML = pairs.editor(draft);
    renderContext(draft.context, Boolean(handoffId));
    showSourceAssignment(draft.sourceRef, draft.assignedUsername);
    $("taskFormTitle").textContent = editorEditable ? "Chỉnh sửa công việc" : "Chi tiết công việc";
  }
  function loadResult(draft) {
    sourceHandoffId = draft.handoffId;
    resultVersion = draft.version;
    $("taskResultReceipt").dataset.taskReceipt = draft.id;
    $("taskResultReceipt").dataset.taskName = draft.context.objectName;
    globalThis.SUPPLYDEMO_TASK_INBOX?.renderReceipts();
    const assignment = draft.sourceRef && (draft.participants || draft.assignedUsername)
      ? taskSourceAssignmentLabel(draft.assignedUsername, Boolean(draft.participants)) : "";
    $("taskResultContext").textContent = [draft.context.contextLabel, draft.context.objectName, assignment].filter(Boolean).join(" · ");
    $("taskResultExpected").textContent = draft.expectedResult || "Chưa nhập kết quả cần đạt";
    $("taskResultParticipants").hidden = !draft.participants;
    $("taskResultParticipantNames").textContent = participantText(draft.participants);
    $("taskPairEditor").innerHTML = pairs.editor(draft);
    resultReady = draft.permissions?.canAddAction === true || draft.actions.some(action => action.permissions?.canEditResult);
    $("taskResultTitle").textContent = resultReady ? "Cập nhật kết quả" : "Chi tiết công việc";
    $("taskResultFields").disabled = !resultReady;
    $("taskResultSave").disabled = !resultReady;
    $("taskResultSave").hidden = !resultReady;
    requestAnimationFrame(() => pairs.resize($("taskPairEditor")));
  }
  async function returnToList(draft, message) {
    prepared.commit(draft);
    dirty = false; justSavedId = draft.id;
    history.replaceState(null, "", "tasks.html");
    showView(false);
    renderList();
    $("taskListStatus").textContent = message;
    $("taskListTitle").focus();
    await prepared.flush();
  }
  function renderList() {
    const state = prepared.get();
    if (!state.snapshot) return;
    const drafts = state.snapshot.drafts;
    const fingerprint = JSON.stringify([drafts.map(row => [row.id, row.version, row.assignedUsername, row.permissions?.canArchive]), state.verified, saving, renderLimit, justSavedId]);
    if (listFingerprint === fingerprint) return;
    listFingerprint = fingerprint;
    $("taskDraftList").replaceChildren();
    listedDrafts.clear();
    $("taskDraftCount").textContent = `${drafts.length} công việc trong phạm vi truy cập`;
    if (!drafts.length) {
      const row = document.createElement("tr");
      const empty = document.createElement("td"); empty.className = "task-empty"; empty.colSpan = 3;
      empty.textContent = "Chưa có công việc trong phạm vi truy cập của bạn.";
      row.append(empty); $("taskDraftList").append(row);
    }
    const fragment = document.createDocumentFragment();
    for (const draft of drafts.slice(0, renderLimit)) {
      listedDrafts.set(draft.id, draft);
      const row = document.createElement("tr"); row.className = "task-draft-row";
      if (draft.id === justSavedId) row.setAttribute("data-just-saved", "");
      const name = document.createElement("td");
      const a = document.createElement("a"); a.className = "task-name-link"; a.href = `tasks.html?${draft.permissions?.canEditAction === false ? "result" : "draft"}=${encodeURIComponent(draft.id)}`;
      a.textContent = draft.context.objectName;
      const context = document.createElement("span"); context.className = "task-draft-context";
      context.textContent = draft.context.contextLabel;
      const pending = draft.actions.filter(action => action.completed && action.completionApprovalRequired && !action.completionApproved).length;
      const approved = draft.actions.filter(action => action.completed && (!action.completionApprovalRequired || action.completionApproved)).length;
      const badge = document.createElement("span");
      badge.className = pending ? "badge red" : approved && approved === draft.actions.length ? "badge green" : "badge yellow";
      badge.textContent = pending ? `${pending} hành động chờ duyệt` : approved && approved === draft.actions.length ? "Đã hoàn thành" : "Đang thực hiện";
      name.append(a, context, badge);
      if (draft.sourceRef) {
        const assigned = document.createElement("small"); assigned.className = "task-result-updated";
        assigned.textContent = taskSourceAssignmentLabel(draft.assignedUsername, Boolean(draft.participants));
        name.append(assigned);
      }
      if (draft.participants) {
        const people = document.createElement("small"); people.className = "task-result-updated";
        people.textContent = participantText(draft.participants);
        name.append(people);
      }
      if (draft.expectedResult) {
        const expected = document.createElement("small"); expected.className = "task-result-updated";
        expected.textContent = `Cần đạt: ${draft.expectedResult}`; name.append(expected);
      }
      const action = document.createElement("td"); action.className = "task-pairs-cell";
      action.innerHTML = pairs.list(draft);
      if (!state.verified || saving) action.querySelectorAll("button").forEach(button => { button.disabled = true; });
      const controls = document.createElement("td");
      const actions = document.createElement("div"); actions.className = "task-row-actions";
      const edit = document.createElement("a"); edit.className = "row-btn"; edit.href = a.href; edit.textContent = "Mở";
      edit.setAttribute("aria-label", `Mở công việc: ${draft.context.objectName}`);
      const update = document.createElement("a"); update.className = "row-btn task-result-link";
      update.href = `tasks.html?result=${encodeURIComponent(draft.id)}`;
      update.textContent = "Cập nhật KQ";
      update.hidden = (!draft.participants && ["admin_bhcdcc", "admin_xddm"].includes(sessionUser.role))
        || !draft.actions.some(action => action.permissions?.canEditResult || action.permissions?.canEditAction);
      update.setAttribute("aria-label", `Cập nhật kết quả: ${draft.context.objectName}`);
      actions.append(edit, update);
      const receipt = document.createElement("div"); receipt.className = "task-receipt-slot";
      receipt.dataset.taskReceipt = draft.id; receipt.dataset.taskName = draft.context.objectName;
      actions.append(receipt);
      if (draft.permissions?.canArchive === true) {
        const archive = document.createElement("button"); archive.type = "button"; archive.className = "row-btn danger";
        archive.textContent = "Xóa"; archive.dataset.taskArchiveId = draft.id;
        archive.setAttribute("aria-label", `Đưa vào Lưu trữ: ${draft.context.objectName}`);
        archive.disabled = !state.verified || saving; actions.append(archive);
      }
      controls.append(actions); row.append(name, action, controls);
      row.addEventListener("click", event => {
        if (event.target.closest("a, button") || window.getSelection()?.toString()) return;
        location.assign(a.href);
      });
      fragment.append(row);
    }
    $("taskDraftList").append(fragment);
    globalThis.SUPPLYDEMO_TASK_INBOX?.renderReceipts();
    $("taskLoadMore").hidden = drafts.length <= renderLimit;
    $("taskLoadMore").textContent = `Hiển thị thêm (${Math.min(renderLimit, drafts.length)}/${drafts.length})`;
  }
  async function refreshList() {
    $("taskReload").disabled = true;
    $("taskListStatus").textContent = "Đang kiểm tra cập nhật…";
    try {
      await prepared.refresh();
      renderList();
      $("taskListStatus").textContent = "";
      return true;
    } catch (error) {
      if ([401, 403].includes(error.status)) accessFailure(error);
      else $("taskListStatus").textContent = error.message;
      return false;
    } finally { $("taskReload").disabled = saving; }
  }
  function configureSession(snapshot) {
    const { user, contexts } = snapshot;
    sessionUser = user; pairs.setUser(user);
    $("taskUserName").textContent = user.displayName || user.username;
    $("taskUserRole").textContent = ({ admin: "Admin", manager: "Manager", admin_bhcdcc: "Admin BHCDCC", manager_xddm: "Manager XDDM", admin_xddm: "Admin XDDM" })[user.role] || user.role;
    let collapsed = false;
    try { collapsed = localStorage.getItem("supplyDemoLocal.sidebarCollapsed.v1") === "true"; } catch {}
    setSidebarCollapsed(collapsed);
    window.SUPPLYDEMO_SIDEBAR?.setUser(user);
    const availableContexts = params.get("create") === "1" ? ["Công việc chung"] : contexts;
    $("taskContextLabel").replaceChildren(...availableContexts.map(value => {
      const option = document.createElement("option"); option.value = value; option.textContent = value; return option;
    }));
  }
  async function initialize() {
    try {
      const cached = (await prepared.hydrate()).snapshot;
      if (cached && !editorOpen && !resultOpen) {
        configureSession(cached); showView(false); renderList();
        $("taskApp").hidden = false; $("taskAccessStatus").hidden = true;
        $("taskListStatus").textContent = "Đang kiểm tra cập nhật…";
      }
      let state = await prepared.refresh();
      if (!state.verified) state = await prepared.refresh();
      if (!state.snapshot || !state.verified) throw new Error("Chưa xác nhận được danh sách công việc.");
      configureSession(state.snapshot);
      if ((params.has("handoff") && !handoff.canUse()) || (params.get("create") === "1" && !handoff.canUse("Công việc chung"))) {
        throw Object.assign(new Error("Tài khoản này không có quyền tạo công việc tại đây."), { status: 403 });
      }
      taskOwner = sessionUser.username;
      $("taskCreatePairs").innerHTML = pairs.editor({ actions: [] });
      const findDraft = id => {
        const draft = state.snapshot.drafts.find(row => row.id === id);
        if (!draft) throw Object.assign(new Error("Không tìm thấy công việc trong phạm vi của bạn."), { status: 404 });
        return draft;
      };
      if (["draft", "handoff", "result", "create"].filter(key => params.has(key)).length > 1) throw new Error("Đường dẫn chứa nhiều thao tác khác nhau. Hãy mở lại từ danh sách.");
      if (resultOpen) {
        loadResult(findDraft(resultId));
      } else if (params.has("draft")) {
        loadDraft(findDraft(draftId));
      } else if (params.has("handoff")) {
        // Reopening the same handoff resumes its saved draft, including after
        // the temporary handoff expires. Two tabs cannot create two drafts.
        const saved = state.snapshot.drafts.find(row => row.id === draftId);
        if (saved) loadDraft(saved);
        else {
          const { handoff: copy } = await handoff.request(`/api/task-handoffs/${encodeURIComponent(handoffId)}`);
          loadedContext = copy.snapshot;
          renderContext(copy.snapshot, true);
          showSourceAssignment(copy.sourceRef, copy.assignedUsername);
        }
      } else renderContext({ contextLabel: "Công việc chung", objectName: "" }, false);
      if (editorOpen && canAssign) {
        ({ accounts: participantAccounts } = await handoff.request("/api/task-drafts/participants"));
        renderParticipantOptions();
        $("taskParticipants").hidden = false;
      }
      savedEditorState = editorState();
      ready = true; $("taskFields").disabled = !editorEditable; $("taskSave").disabled = !editorEditable; $("taskSave").hidden = !editorEditable;
      showView(editorOpen, resultOpen);
      $("taskApp").hidden = false; $("taskAccessStatus").hidden = true;
      if (editorOpen) pairs.resize($("taskCreatePairs"));
      if (!editorOpen && !resultOpen) { renderList(); $("taskListStatus").textContent = ""; }
    } catch (error) {
      if (prepared.get().snapshot && !editorOpen && !resultOpen && ![401, 403].includes(error.status)) {
        renderList(); $("taskListStatus").textContent = error.message;
      } else accessFailure(error);
    }
  }
  form.addEventListener("input", event => { dirty = true; pairs.input(event); });
  form.addEventListener("click", event => { if (pairs.click(event)) dirty = true; });
  form.addEventListener("change", () => { dirty = true; });
  $("taskParticipants").addEventListener("input", event => {
    if (event.target.matches("[data-participant-search]")) renderParticipantOptions();
  });
  $("taskParticipants").addEventListener("change", event => {
    const checkbox = event.target;
    if (checkbox.type !== "checkbox") return;
    const key = checkbox.closest("[data-task-participants]").dataset.taskParticipants;
    if (checkbox.checked) {
      participants[key].add(checkbox.value);
      participants[key === "performers" ? "viewers" : "performers"].delete(checkbox.value);
    } else participants[key].delete(checkbox.value);
    renderParticipantOptions();
  });
  $("taskContextLabel").addEventListener("change", renderParticipantOptions);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!ready || !editorOpen || !editorEditable || saving || !form.reportValidity()) return;
    const actions = pairs.collect($("taskCreatePairs"));
    if (!version && !actions.length) {
      status("Nhập ít nhất một hành động để tạo công việc.", true);
      $("taskCreatePairs").querySelector("[data-xddm-planned-action-text]")?.focus();
      return;
    }
    const values = Object.fromEntries(editable.map(name => [name, form.elements[name].value]));
    const payload = { id: draftId, version, handoffId, actions, ...values };
    if (canAssign && (!version || hasParticipantSelection || participants.performers.size || participants.viewers.size)) {
      if (!participants.performers.size) {
        status("Chọn ít nhất một người thực hiện.", true);
        $("taskParticipants").querySelector("[data-participant-search]").focus();
        return;
      }
      payload.participants = selectedParticipants();
    }
    if (!handoffId) Object.assign(payload, { contextLabel: $("taskContextLabel").value, objectName: $("taskObjectName").value });
    const fingerprint = JSON.stringify(payload);
    if (!attempt || attempt.fingerprint !== fingerprint) attempt = { fingerprint, mutationId: crypto.randomUUID() };
    prepared.beginWrite();
    saving = true; $("taskFields").disabled = true; $("taskSave").disabled = true;
    status("Đang lưu công việc…");
    try {
      const { draft } = await handoff.request("/api/task-drafts", { method: "POST", body: JSON.stringify({ ...payload, mutationId: attempt.mutationId }) });
      await returnToList(draft, "Đã lưu công việc. Dòng vừa lưu được đánh dấu trong bảng.");
      version = draft.version; loadedContext = draft.context; attempt = null;
    } catch (error) {
      if ([401, 403].includes(error.status)) accessFailure(error);
      else status(error.message, true);
    } finally {
      saving = false; $("taskFields").disabled = !ready || !editorOpen || !editorEditable; $("taskSave").disabled = !ready || !editorOpen || !editorEditable;
      if (ready && loadedContext && handoffId) renderContext(loadedContext, true);
      if (!editorOpen && !resultOpen) renderList();
    }
  });
  resultForm.addEventListener("input", event => { dirty = true; pairs.input(event); });
  resultForm.addEventListener("click", event => { if (pairs.click(event)) dirty = true; });
  resultForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (!ready || !resultOpen || !resultReady || saving || !resultForm.reportValidity()) return;
    const payload = { version: resultVersion, actions: pairs.collect($("taskPairEditor")) };
    const fingerprint = JSON.stringify(payload);
    if (!resultAttempt || resultAttempt.fingerprint !== fingerprint) resultAttempt = { fingerprint, mutationId: crypto.randomUUID() };
    prepared.beginWrite();
    saving = true; $("taskResultFields").disabled = true; $("taskResultSave").disabled = true;
    resultStatus("Đang lưu kết quả…");
    try {
      const { draft } = await handoff.request(`/api/task-drafts/${encodeURIComponent(resultId)}/actions`, {
        method: "POST", body: JSON.stringify({ ...payload, mutationId: resultAttempt.mutationId })
      });
      await returnToList(draft, "Đã cập nhật kết quả. Dòng vừa lưu được đánh dấu trong bảng.");
      resultVersion = draft.version; resultAttempt = null;
    } catch (error) {
      if (error.status === 401) accessFailure(error);
      else resultStatus(error.message, true);
    } finally {
      saving = false;
      $("taskResultFields").disabled = !ready || !resultReady || !resultOpen;
      $("taskResultSave").disabled = !ready || !resultReady || !resultOpen;
      if (!editorOpen && !resultOpen) renderList();
    }
  });
  async function archiveTask(button) {
    if (button.disabled || saving || !prepared.get().verified) return;
    const draft = listedDrafts.get(button.dataset.taskArchiveId);
    if (draft?.permissions?.canArchive !== true || !["admin", "manager", "manager_xddm"].includes(sessionUser.role)) return;
    if (!await confirmTask(`Đưa công việc “${draft.context.objectName}” vào Lưu trữ? Toàn bộ hành động, kết quả và trạng thái duyệt được giữ lại để khôi phục.`, {
      title: "Đưa công việc vào Lưu trữ?", accept: "Đưa vào Lưu trữ"
    })) return;
    if (saving || !prepared.get().verified) return;
    const key = JSON.stringify([draft.id, "archive", draft.version]);
    const mutationId = rowAttempts.get(key) || crypto.randomUUID(); rowAttempts.set(key, mutationId);
    prepared.beginWrite(); saving = true; renderList(); $("taskReload").disabled = true;
    try {
      const receipt = await handoff.request(`/api/task-drafts/${encodeURIComponent(draft.id)}/archive`, {
        method: "POST", body: JSON.stringify({ version: draft.version, mutationId })
      });
      prepared.applySnapshot(receipt.snapshot); rowAttempts.delete(key);
      $("taskListStatus").textContent = "Đã đưa công việc vào Lưu trữ. Có thể khôi phục tại Lưu trữ → Giao việc KD.";
      await prepared.flush();
    } catch (error) {
      if (error.status === 401) accessFailure(error); else $("taskListStatus").textContent = error.message;
    } finally { saving = false; $("taskReload").disabled = false; renderList(); }
  }
  $("taskDraftList").addEventListener("click", async event => {
    const archive = event.target.closest("[data-task-archive-id]");
    if (archive) { await archiveTask(archive); return; }
    const button = event.target.closest("[data-xddm-action-operation]");
    if (!button || button.disabled || saving || !prepared.get().verified) return;
    const draft = listedDrafts.get(button.dataset.taskWorkId);
    const action = draft?.actions.find(item => item.id === button.dataset.xddmActionId);
    if (!action) return;
    const operation = button.dataset.xddmActionOperation;
    const pending = action.completed && action.completionApprovalRequired && !action.completionApproved;
    const canApprove = Boolean(draft.participants) || ["admin", "manager", "manager_xddm"].includes(sessionUser.role);
    const message = operation === "delete" ? `Xóa hành động “${action.text}” khỏi công việc?`
      : pending && canApprove ? `Duyệt hoàn thành hành động “${action.text}”?`
      : canApprove ? `Xác nhận hoàn thành hành động “${action.text}”?`
      : `Xác nhận đã thực hiện “${action.text}” và gửi Manager duyệt?`;
    if (!await confirmTask(message, { accept: operation === "delete" ? "Xóa hành động" : "Xác nhận" })) return;
    // Reuse the mutation ID after an uncertain response, just like form saves.
    const attemptKey = JSON.stringify([draft.id, action.id, operation, draft.version]);
    const mutationId = rowAttempts.get(attemptKey) || crypto.randomUUID();
    rowAttempts.set(attemptKey, mutationId);
    prepared.beginWrite();
    button.dataset.taskMutationId = mutationId;
    saving = true; button.disabled = true; button.classList.add("is-saving"); button.setAttribute("aria-busy", "true");
    $("taskReload").disabled = true;
    try {
      const { draft: saved } = await handoff.request(`/api/task-drafts/${encodeURIComponent(draft.id)}/actions/${encodeURIComponent(action.id)}/${operation}`, {
        method: "POST", body: JSON.stringify({ version: draft.version, mutationId })
      });
      justSavedId = saved.id;
      prepared.commit(saved);
      renderList();
      rowAttempts.delete(attemptKey);
      $("taskListStatus").textContent = operation === "delete" ? "Đã xóa hành động và kết quả đi kèm."
        : draft.participants ? "Đã đánh dấu hoàn thành hành động."
        : canApprove ? "Đã duyệt hoàn thành hành động." : "Đã xác nhận thực hiện. Đang chờ Manager duyệt.";
      await prepared.flush();
    } catch (error) {
      if (error.status === 401) accessFailure(error);
      else $("taskListStatus").textContent = error.message;
      button.disabled = false;
    } finally {
      saving = false; button.classList.remove("is-saving"); button.removeAttribute("aria-busy"); $("taskReload").disabled = false; renderList();
    }
  });
  $("taskReload").addEventListener("click", refreshList);
  $("taskLoadMore").addEventListener("click", () => { renderLimit += 100; renderList(); });
  prepared.subscribe(state => {
    if ([401, 403].includes(state.error?.status)) { accessFailure(state.error); return; }
    if (ready && state.verified && state.snapshot && (resultOpen || (editorOpen && version))) {
      const id = resultOpen ? resultId : draftId;
      if (!state.snapshot.drafts.some(row => row.id === id)) {
        accessFailure({ message: "Công việc đã bị xóa hoặc bạn không còn được phân quyền xem. Hãy quay lại danh sách.", status: 404 });
        return;
      }
    }
    if (state.snapshot && sessionUser && !editorOpen && !resultOpen && !saving) {
      pairs.setUser(state.snapshot.user); renderList();
      $("taskListStatus").textContent = state.error?.message || (state.verified ? "" : "Đang kiểm tra cập nhật…");
    }
  });
  $("taskSidebarToggle").addEventListener("click", () => setSidebarCollapsed(!document.body.classList.contains("sidebar-collapsed")));
  $("taskLogout").addEventListener("click", logoutTask);
  $("taskApp").addEventListener("click", async event => {
    const link = event.target.closest?.("a[href]");
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.target || link.hasAttribute("download")) return;
    if (!saving && !hasUnsavedChanges()) return;
    event.preventDefault();
    if (saving) {
      const target = resultOpen ? "taskResultStatus" : editorOpen ? "taskFormStatus" : "taskListStatus";
      $(target).textContent = "Đang lưu. Vui lòng chờ lưu xong rồi chuyển trang.";
      return;
    }
    if (!await confirmTask("Bạn có nội dung chưa lưu. Rời trang sẽ bỏ những thay đổi này.", {
      title: "Rời trang khi chưa lưu?", accept: "Bỏ thay đổi và rời trang", cancel: "Ở lại"
    })) return;
    dirty = false;
    location.assign(link.href);
  });
  window.addEventListener("beforeunload", event => { if (saving || hasUnsavedChanges()) { event.preventDefault(); event.returnValue = ""; } });
  window.addEventListener("storage", event => {
    if (["supplyDemoLocal.authSession.v1", "supplyDemoLocal.authSessionToken.v1"].includes(event.key)) accessFailure({ message: "Phiên đăng nhập đã thay đổi. Vui lòng tải lại trang.", status: 401 });
  });
  void initialize();
})();
