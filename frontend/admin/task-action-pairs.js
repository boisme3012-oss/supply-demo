(() => {
"use strict";
// Copied from the XDDM paired editor/list in script.js. Shared style.css supplies
// the original layout and tick colors. This adapter never loads XDDM data.
let actor = null;
const currentUser = () => actor;
const isAdminUser = (user = actor) => user?.role === "admin";
const isManagerXddmUser = (user = actor) => ["manager", "manager_xddm"].includes(user?.role);
const isAdminXddmUser = (user = actor) => ["admin_bhcdcc", "admin_xddm"].includes(user?.role);
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const xddmPlannedActionId = () => crypto.randomUUID();
function autoResizeLongTextArea(field) { resizeXddmPlannedActionEditorRow(field?.closest("[data-xddm-planned-action-row]")); }
function setupLongTextAreas(root) {
  const rows = root.matches?.("[data-xddm-planned-action-row]") ? [root] : root.querySelectorAll("[data-xddm-planned-action-row]");
  rows.forEach(row => {
    resizeXddmPlannedActionEditorRow(row);
    row.querySelectorAll("textarea").forEach(field => { field.maxLength = 5000; });
  });
}
function xddmNormalizePlannedAction(action = {}, index = 0) {
  const safeAction = typeof action === "string" ? { text: action } : action;
  if (!safeAction || typeof safeAction !== "object" || Array.isArray(safeAction)) return null;
  const text = String(safeAction.text || safeAction.action || safeAction.label || "").trim();
  if (!text) return null;
  return {
    permissions: safeAction.permissions,
    id: String(safeAction.id || "").trim() || xddmPlannedActionId(text, index),
    text,
    result: String(
      safeAction.result ??
      safeAction.actionResult ??
      safeAction.action_result ??
      safeAction.outcome ??
      ""
    ).trim(),
    completed: safeAction.completed === true || safeAction.done === true,
    completedAt: String(safeAction.completedAt || safeAction.completed_at || "").trim(),
    completionApprovalRequired: safeAction.completionApprovalRequired === true ||
      safeAction.completion_approval_required === true,
    completionApproved: safeAction.completionApproved === true ||
      safeAction.completion_approved === true,
    completionApprovedAt: String(
      safeAction.completionApprovedAt || safeAction.completion_approved_at || ""
    ).trim(),
    completionApprovedBy: String(
      safeAction.completionApprovedBy || safeAction.completion_approved_by || ""
    ).trim(),
    createdBy: String(safeAction.createdBy || safeAction.created_by || "").trim(),
    createdByRole: String(safeAction.createdByRole || safeAction.created_by_role || "").trim(),
    createdByDisplayName: String(
      safeAction.createdByDisplayName || safeAction.created_by_display_name || ""
    ).trim(),
    createdAt: String(safeAction.createdAt || safeAction.created_at || "").trim(),
    resultCreatedBy: String(safeAction.resultCreatedBy || safeAction.result_created_by || "").trim(),
    resultCreatedByRole: String(safeAction.resultCreatedByRole || safeAction.result_created_by_role || "").trim(),
    resultCreatedByDisplayName: String(safeAction.resultCreatedByDisplayName || safeAction.result_created_by_display_name || "").trim(),
    resultCreatedAt: String(safeAction.resultCreatedAt || safeAction.result_created_at || "").trim()
  };
}

function xddmPlannedActionOwnerUsername(action = {}) {
  const normalizedAction = xddmNormalizePlannedAction(action);
  return String(normalizedAction?.createdBy || "").trim().toLowerCase();
}

function xddmCanMutatePlannedAction(action = {}, user = currentUser()) {
  if (action.permissions) return action.permissions.canEditAction === true;
  if (isAdminUser(user) || isManagerXddmUser(user)) return true;
  if (!isAdminXddmUser(user)) return false;
  const ownerUsername = xddmPlannedActionOwnerUsername(action);
  const actorUsername = String(user?.username || "").trim().toLowerCase();
  return Boolean(ownerUsername && actorUsername && ownerUsername === actorUsername);
}

function xddmCanEditActionResult(action = {}, user = currentUser()) {
  if (action.permissions) return action.permissions.canEditResult === true;
  if (isAdminUser(user) || isManagerXddmUser(user)) return true;
  if (!isAdminXddmUser(user)) return false;
  const normalized = xddmNormalizePlannedAction(action);
  if (!normalized) return false;
  const resultOwner = normalized.resultCreatedBy.toLowerCase();
  if (resultOwner) {
    return normalized.resultCreatedByRole === user.role &&
      resultOwner === String(user?.username || "").trim().toLowerCase();
  }
  if (normalized.result) return false;
  return xddmCanMutatePlannedAction(normalized, user) || normalized.createdByRole === (user.role === "admin_xddm" ? "manager_xddm" : "manager");
}

function xddmCanDeletePlannedAction(action = {}, user = currentUser()) {
  // Xóa là quyền ở tầng hành động: người tạo hành động được xóa cả cặp,
  // bất kể ai đã nhập kết quả đi kèm.
  return xddmCanMutatePlannedAction(action, user);
}

function xddmPlannedActionLines(value = "") {
  return String(value || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
}

function xddmCatalogPlannedActions(catalog = {}) {
  const structuredSource = Array.isArray(catalog.plannedActions)
    ? catalog.plannedActions
    : Array.isArray(catalog.planned_actions)
      ? catalog.planned_actions
      : [];
  const structuredActions = structuredSource
    .map(xddmNormalizePlannedAction)
    .filter(Boolean);
  if (structuredActions.length) return structuredActions;
  return xddmPlannedActionLines(catalog.plannedAction || catalog.planned_action || "")
    .map((text, index) => xddmNormalizePlannedAction({ text }, index))
    .filter(Boolean);
}

function xddmPlannedActionEditorRowHtml(action = {}) {
  const normalizedAction = xddmNormalizePlannedAction(action);
  const text = normalizedAction?.text || "";
  const result = normalizedAction?.result || "";
  const canMutate = !normalizedAction?.id || xddmCanMutatePlannedAction(normalizedAction);
  const canEditResult = !normalizedAction?.id || xddmCanEditActionResult(normalizedAction);
  const canDelete = !normalizedAction?.id || xddmCanDeletePlannedAction(normalizedAction);
  const readOnlyTitle = "Chỉ được xem nội dung hành động do tài khoản khác tạo";
  return `
    <div
      class="xddm-planned-action-editor-row${canMutate ? "" : " is-readonly"}"
      data-xddm-planned-action-row
      data-xddm-action-read-only="${canMutate ? "false" : "true"}"
      data-xddm-action-id="${escapeHtml(normalizedAction?.id || "")}"
      data-xddm-action-original-text="${escapeHtml(text)}"
      data-xddm-action-original-result="${escapeHtml(result)}"
      data-xddm-action-completed="${normalizedAction?.completed ? "true" : "false"}"
      data-xddm-action-completed-at="${escapeHtml(normalizedAction?.completedAt || "")}"
      data-xddm-action-completion-approval-required="${normalizedAction?.completionApprovalRequired ? "true" : "false"}"
      data-xddm-action-completion-approved="${normalizedAction?.completionApproved ? "true" : "false"}"
      data-xddm-action-completion-approved-at="${escapeHtml(normalizedAction?.completionApprovedAt || "")}"
      data-xddm-action-completion-approved-by="${escapeHtml(normalizedAction?.completionApprovedBy || "")}"
      data-xddm-action-created-by="${escapeHtml(normalizedAction?.createdBy || "")}"
      data-xddm-action-created-by-display-name="${escapeHtml(normalizedAction?.createdByDisplayName || "")}"
      data-xddm-action-created-at="${escapeHtml(normalizedAction?.createdAt || "")}"
    >
      <textarea
        class="long-text-input xddm-action-input"
        rows="1"
        data-xddm-planned-action-text
        aria-label="Hành động"
        placeholder="Nhập hành động nhân viên sẽ thực hiện..."
        ${canMutate ? "" : `readonly aria-readonly="true" title="${readOnlyTitle}"`}
      >${escapeHtml(text)}</textarea>
      <textarea
        class="long-text-input xddm-action-result-input"
        rows="1"
        data-xddm-planned-action-result
        aria-label="Kết quả hành động"
        placeholder="Nhập kết quả khi có..."
        ${canEditResult ? "" : 'readonly aria-readonly="true" title="Chỉ Manager hoặc người tạo kết quả được sửa"'}
      >${escapeHtml(result)}</textarea>
      <button
        class="row-btn danger xddm-planned-action-editor-remove"
        type="button"
        data-xddm-remove-planned-action
        aria-label="Xóa cặp hành động và kết quả"
        title="${canDelete ? "Xóa hành động và kết quả đi kèm" : "Không có quyền xóa hành động của tài khoản khác"}"
        ${canDelete ? "" : "disabled"}
      >×</button>
    </div>
  `;
}

function xddmPlannedActionEditorHtml(catalog = {}, options = {}) {
  const actions = xddmCatalogPlannedActions(catalog);
  const rows = actions.length ? actions : [{}];
  const editorId = String(options.id || "").trim();
  return `
    <div class="xddm-planned-action-field${options.className ? ` ${escapeHtml(options.className)}` : ""}">
      <div class="xddm-planned-action-editor-head" aria-hidden="true">
        <span>${escapeHtml(options.label || "Hành động")}</span>
        <span>Kết quả</span>
      </div>
      <div class="xddm-planned-action-editor"${editorId ? ` id="${escapeHtml(editorId)}"` : ""} data-xddm-planned-action-editor>
        <div class="xddm-planned-action-editor-list" data-xddm-planned-action-editor-list>
          ${rows.map(xddmPlannedActionEditorRowHtml).join("")}
        </div>
        <button
          class="row-btn xddm-planned-action-editor-add"
          type="button"
          data-xddm-add-planned-action${options.readOnly ? " disabled hidden" : ""}
          aria-label="Thêm hành động"
          title="Thêm hành động"
        >+</button>
      </div>
    </div>
  `;
}

function xddmPlannedActionsFromEditor(root) {
  const editor = root?.matches?.("[data-xddm-planned-action-editor]")
    ? root
    : root?.querySelector?.("[data-xddm-planned-action-editor]");
  if (!editor) return [];
  const uniqueSeed = Date.now().toString(36);
  return [...editor.querySelectorAll("[data-xddm-planned-action-row]")]
    .map((row, index) => {
      const text = String(row.querySelector("[data-xddm-planned-action-text]")?.value || "").trim();
      const result = String(row.querySelector("[data-xddm-planned-action-result]")?.value || "").trim();
      if (!text) return null;
      const originalText = String(row.dataset.xddmActionOriginalText || "").trim();
      const actionId = String(row.dataset.xddmActionId || "").trim();
      const textUnchanged = Boolean(actionId) && text === originalText;
      return {
        id: actionId || xddmPlannedActionId(text, index, `${uniqueSeed}-${index + 1}`),
        text,
        result,
        completed: textUnchanged && row.dataset.xddmActionCompleted === "true",
        completedAt: textUnchanged ? String(row.dataset.xddmActionCompletedAt || "").trim() : "",
        completionApprovalRequired: textUnchanged &&
          row.dataset.xddmActionCompletionApprovalRequired === "true",
        completionApproved: textUnchanged &&
          row.dataset.xddmActionCompletionApproved === "true",
        completionApprovedAt: textUnchanged
          ? String(row.dataset.xddmActionCompletionApprovedAt || "").trim()
          : "",
        completionApprovedBy: textUnchanged
          ? String(row.dataset.xddmActionCompletionApprovedBy || "").trim()
          : "",
        createdBy: String(row.dataset.xddmActionCreatedBy || "").trim(),
        createdByDisplayName: String(
          row.dataset.xddmActionCreatedByDisplayName || ""
        ).trim(),
        createdAt: String(row.dataset.xddmActionCreatedAt || "").trim()
      };
    })
    .filter(Boolean);
}

function handleXddmPlannedActionEditorClick(event) {
  const addButton = event.target?.closest?.("[data-xddm-add-planned-action]");
  if (addButton) {
    const editor = addButton.closest("[data-xddm-planned-action-editor]");
    const list = editor?.querySelector?.("[data-xddm-planned-action-editor-list]");
    if (!list) return false;
    event.preventDefault();
    list.insertAdjacentHTML("beforeend", xddmPlannedActionEditorRowHtml());
    const newRow = list.lastElementChild;
    setupLongTextAreas(newRow);
    newRow?.querySelector?.("[data-xddm-planned-action-text]")?.focus();
    return true;
  }
  const removeButton = event.target?.closest?.("[data-xddm-remove-planned-action]");
  if (!removeButton) return false;
  const row = removeButton.closest("[data-xddm-planned-action-row]");
  const list = row?.closest?.("[data-xddm-planned-action-editor-list]");
  if (!row || !list) return false;
  event.preventDefault();
  if (removeButton.disabled || row.dataset.xddmActionReadOnly === "true") return true;
  const rows = list.querySelectorAll("[data-xddm-planned-action-row]");
  if (rows.length === 1) {
    const textarea = row.querySelector("[data-xddm-planned-action-text]");
    const resultTextarea = row.querySelector("[data-xddm-planned-action-result]");
    if (textarea) {
      textarea.value = "";
      autoResizeLongTextArea(textarea);
      textarea.focus();
    }
    if (resultTextarea) {
      resultTextarea.value = "";
      autoResizeLongTextArea(resultTextarea);
    }
    row.dataset.xddmActionId = "";
    row.dataset.xddmActionOriginalText = "";
    row.dataset.xddmActionOriginalResult = "";
    row.dataset.xddmActionCompleted = "false";
    row.dataset.xddmActionCompletedAt = "";
    row.dataset.xddmActionCompletionApprovalRequired = "false";
    row.dataset.xddmActionCompletionApproved = "false";
    row.dataset.xddmActionCompletionApprovedAt = "";
    row.dataset.xddmActionCompletionApprovedBy = "";
    row.dataset.xddmActionCreatedBy = "";
    row.dataset.xddmActionCreatedByDisplayName = "";
    row.dataset.xddmActionCreatedAt = "";
    return true;
  }
  row.remove();
  return true;
}

function resizeXddmPlannedActionEditorRow(row) {
  if (!row) return false;
  const textareas = [...row.querySelectorAll(
    "textarea[data-xddm-planned-action-text], textarea[data-xddm-planned-action-result]"
  )];
  if (!textareas.length) return false;
  const maxHeight = 240;
  textareas.forEach(field => {
    field.style.height = "auto";
    field.style.overflowY = "hidden";
  });
  const naturalHeights = textareas.map(field => field.scrollHeight);
  const nextHeight = Math.min(Math.max(42, ...naturalHeights), maxHeight);
  textareas.forEach((field, index) => {
    field.style.height = `${nextHeight}px`;
    field.style.overflowY = naturalHeights[index] > maxHeight ? "auto" : "hidden";
  });
  return true;
}

function formatXddmNotificationTime(value = "") {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    year: "numeric"
  });
}

function xddmPlannedActionCreatorLabel(action = {}) {
  const normalizedAction = xddmNormalizePlannedAction(action);
  const username = String(normalizedAction?.createdBy || "").trim();
  const displayName = String(normalizedAction?.createdByDisplayName || "").trim();
  return displayName || username || "Chưa xác định";
}

function xddmPlannedActionCreatedAtLabel(action = {}) {
  const createdAt = xddmNormalizePlannedAction(action)?.createdAt || "";
  return formatXddmNotificationTime(createdAt) || "Chưa có thời gian tạo";
}

function xddmPlannedActionListHtml(actionsOrCatalog = [], context = {}) {
  const actions = Array.isArray(actionsOrCatalog)
    ? actionsOrCatalog.map(xddmNormalizePlannedAction).filter(Boolean)
    : xddmCatalogPlannedActions(actionsOrCatalog);
  if (!actions.length) return '<span class="muted">Chưa cập nhật</span>';
  const workId = String(context.workId || "").trim();
  const canMutate = Boolean(workId);
  const directCompletion = context.directCompletion === true;
  const canApprove = directCompletion || isManagerXddmUser() || isAdminUser();
  return `
    <div class="xddm-planned-action-list xddm-planned-action-pair-list">
      ${actions.map(action => {
        const creatorLabel = xddmPlannedActionCreatorLabel(action);
        const createdAtLabel = xddmPlannedActionCreatedAtLabel(action);
        const resultText = String(action.result || "").trim();
        const resultCreatorLabel = resultText
          ? action.resultCreatedByDisplayName || action.resultCreatedBy || "Chưa xác định"
          : "Chưa cập nhật";
        const resultCreatedAtLabel = formatXddmNotificationTime(action.resultCreatedAt) || "Chưa có thời gian tạo";
        const canMutateAction = canMutate && xddmCanMutatePlannedAction(action);
        const canDeleteAction = canMutate && xddmCanDeletePlannedAction(action);
        const readOnlyTitle = "Chỉ được xem: hành động này do tài khoản khác tạo";
        const awaitingApproval = action.completed &&
          action.completionApprovalRequired &&
          !action.completionApproved;
        const approved = action.completed && !awaitingApproval;
        const canComplete = canMutate && (action.permissions
          ? action.permissions.canComplete === true : canMutateAction && !approved && (!awaitingApproval || canApprove));
        const accessBadge = canMutateAction ? "" : xddmCanEditActionResult(action)
          ? "Được cập nhật kết quả" : canComplete ? "Được đánh dấu hoàn thành" : "Chỉ xem";
        const completionTitle = directCompletion && canComplete ? "Đánh dấu hoàn thành"
          : !canMutateAction && !canComplete
          ? readOnlyTitle
          : approved
          ? "Hành động đã được duyệt hoàn thành"
          : awaitingApproval
            ? canApprove
              ? "Duyệt hoàn thành hành động"
              : "Đang chờ Manager duyệt"
            : canApprove
              ? "Xác nhận hoàn thành hành động"
              : "Đánh dấu đã thực hiện và gửi Manager duyệt";
        return `
        <div class="xddm-planned-action-pair-item">
          <div class="xddm-planned-action-item${awaitingApproval ? " is-awaiting-approval" : approved ? " is-approved" : ""}${canMutateAction ? "" : " is-readonly"}">
            <div class="xddm-planned-action-text">${escapeHtml(action.text)}${accessBadge ? `<span class="xddm-action-readonly-badge">${accessBadge}</span>` : ""}</div>
            <button
              class="xddm-planned-action-check"
              type="button"
              data-xddm-action-operation="complete"

              data-task-work-id="${escapeHtml(workId)}"

              data-xddm-action-id="${escapeHtml(action.id)}"
              aria-label="${escapeHtml(completionTitle)}"
              aria-pressed="${action.completed ? "true" : "false"}"
              title="${escapeHtml(completionTitle)}"
              ${!canComplete ? "disabled" : ""}${directCompletion && !approved && !canComplete ? " hidden" : ""}
            ><span aria-hidden="true">✓</span></button>
            <div class="xddm-planned-action-controls"${directCompletion && !canDeleteAction ? " hidden" : ""}>
              <button
                class="row-btn danger"
                type="button"
                data-xddm-action-operation="delete"

                data-task-work-id="${escapeHtml(workId)}"

                data-xddm-action-id="${escapeHtml(action.id)}"
                title="${
                  !canDeleteAction
                    ? "Không có quyền xóa hành động của tài khoản khác"
                    : action.completed && action.completionApprovalRequired && !action.completionApproved
                    ? "Chờ Manager duyệt hoàn thành trước khi xóa"
                    : "Xóa hành động"
                }"
                ${
                  !canDeleteAction ||
                  (action.completed && action.completionApprovalRequired && !action.completionApproved)
                    ? "disabled"
                    : ""
                }
              >Xóa</button>
            </div>
          </div>
          <div class="xddm-planned-action-creator">
            <span class="xddm-planned-action-creator-name">${escapeHtml(creatorLabel)}</span>
            <time class="xddm-planned-action-created-at" datetime="${escapeHtml(action.createdAt || "")}">${escapeHtml(createdAtLabel)}</time>
          </div>
          <div class="xddm-planned-action-result${resultText ? "" : " is-empty"}">${
            resultText ? escapeHtml(resultText) : '<span class="muted">Chưa cập nhật</span>'
          }</div>
          <div class="xddm-planned-action-creator xddm-planned-action-result-creator${resultText ? "" : " is-empty"}">
            <span class="xddm-planned-action-creator-name">${escapeHtml(resultCreatorLabel)}</span>
            ${resultText ? `<time class="xddm-planned-action-created-at" datetime="${escapeHtml(action.resultCreatedAt || "")}">${escapeHtml(resultCreatedAtLabel)}</time>` : ""}
          </div>
        </div>
      `;
      }).join("")}
    </div>
  `;
}
globalThis.SUPPLYDEMO_TASK_PAIRS = Object.freeze({
  setUser(user) { actor = user; },
  list(draft) { return xddmPlannedActionListHtml(draft.actions, { workId: draft.id, directCompletion: Boolean(draft.participants) }); },
  editor(draft) { return xddmPlannedActionEditorHtml({ plannedActions: draft.actions }, { readOnly: draft.permissions?.canAddAction === false }); },
  resize: setupLongTextAreas,
  input(event) { autoResizeLongTextArea(event.target); },
  click: handleXddmPlannedActionEditorClick,
  collect(root) {
    // Stable IDs are retained for retries after an uncertain network response.
    root.querySelectorAll("[data-xddm-planned-action-row]").forEach(row => {
      if (!row.dataset.xddmActionId && row.querySelector("textarea").value.trim()) row.dataset.xddmActionId = crypto.randomUUID();
    });
    return xddmPlannedActionsFromEditor(root).map(({ id, text, result }) => ({ id, text, result }));
  }
});
})();
