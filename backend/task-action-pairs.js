"use strict";
// XDDM action/result rules, applied only to independent task records.
// Sales QLĐB/NPP tasks use XDDM roles; other task domains retain BHCDCC.
// The task store enforces the domain before these action ownership rules.
// Source assignment grants visibility, never ownership of a manager action.
const elevated = user => !user?.taskPerformer && ["admin", "manager", "manager_xddm"].includes(user?.role);
const username = value => String(value || "").trim().toLowerCase();
const pending = action => action.completed === true && action.completionApprovalRequired === true && action.completionApproved !== true;
function fail(message, statusCode = 403) { throw Object.assign(new Error(message), { statusCode }); }
function canMutate(action, user) {
  if (user?.taskPerformer) return false;
  return elevated(user) || (["admin_bhcdcc", "admin_xddm"].includes(user?.role) && Boolean(username(action.createdBy)) && username(action.createdBy) === username(user.username));
}
function canResult(action, user) {
  if (user?.taskPerformer) return action.resultCreatedBy
    ? username(action.resultCreatedBy) === username(user.username) : !action.result;
  if (elevated(user)) return true;
  if (!["admin_bhcdcc", "admin_xddm"].includes(user?.role)) return false;
  if (action.resultCreatedBy) return action.resultCreatedByRole === user.role && username(action.resultCreatedBy) === username(user.username);
  if (action.result) return false;
  return canMutate(action, user) || action.createdByRole === (user.role === "admin_xddm" ? "manager_xddm" : "manager");
}
const canApprove = user => elevated(user) || user?.taskDirectCompletion || user?.taskPerformer;
const canComplete = (action, user) => (canMutate(action, user) || user?.taskPerformer === true)
  && (!action.completed || (pending(action) && Boolean(canApprove(user))));
const resetCompletion = () => ({ completed: false, completedAt: "", completionApprovalRequired: false, completionApproved: false, completionApprovedAt: "", completionApprovedBy: "" });
function fromRow(row) {
  if (Array.isArray(row.actions)) return structuredClone(row.actions);
  if (!row.action) return [];
  return [{ id: row.id, text: row.action, result: row.actualResult || "", ...resetCompletion(),
    createdBy: row.owner || "", createdByRole: row.createdByRole || "", createdByDisplayName: row.createdByDisplayName || row.owner || "", createdAt: row.createdAt || "",
    resultCreatedBy: row.resultCreatedBy || "", resultCreatedByRole: row.resultCreatedByRole || "", resultCreatedByDisplayName: row.resultCreatedByDisplayName || "", resultCreatedAt: row.resultCreatedAt || "",
    resultUpdatedBy: row.resultUpdatedBy || "", resultUpdatedByDisplayName: row.resultUpdatedByDisplayName || "", resultUpdatedAt: row.resultUpdatedAt || "" }];
}
function publicActions(row, user) {
  return fromRow(row).map(action => ({ ...action, permissions: {
    canEditAction: canMutate(action, user), canEditResult: canResult(action, user),
    canDelete: canMutate(action, user) && !pending(action),
    canComplete: canComplete(action, user)
  } }));
}
function edit(previous, inputs, actor, at) {
  if (actor.taskPerformer && (inputs.length !== previous.length || inputs.some((item, index) => item.id !== previous[index].id))) {
    fail("Người thực hiện chỉ được cập nhật kết quả của các hành động đã giao.");
  }
  const byId = new Map(previous.map(action => [action.id, action]));
  const nextIds = new Set(inputs.map(action => action.id));
  previous.filter(action => !nextIds.has(action.id)).forEach(action => {
    if (!canMutate(action, actor)) fail("Bạn không có quyền xóa hành động của tài khoản khác.");
    if (pending(action)) fail("Hành động đang chờ Manager duyệt hoàn thành trước khi xóa.", 409);
  });
  return inputs.map(input => {
    const old = byId.get(input.id);
    if (old && old.text !== input.text) {
      if (!canMutate(old, actor)) fail("Bạn không có quyền sửa hành động của tài khoản khác.");
      if (pending(old)) fail("Hành động đang chờ Manager duyệt hoàn thành.", 409);
    }
    if (old && old.result !== input.result && !canResult(old, actor)) fail("Chỉ người đã nhập kết quả hoặc Admin/Manager được sửa kết quả này.");
    const preserveResultCreator = Boolean(old?.resultCreatedBy || old?.result);
    const resultChanged = !old || old.result !== input.result;
    return { ...old, id: input.id, text: input.text, result: input.result,
      ...(!old || old.text !== input.text ? resetCompletion() : {}),
      createdBy: old ? old.createdBy : actor.username,
      createdByRole: old ? old.createdByRole : actor.role,
      createdByDisplayName: old ? old.createdByDisplayName : actor.displayName || actor.username,
      createdAt: old ? old.createdAt : at,
      resultCreatedBy: preserveResultCreator ? old.resultCreatedBy || "" : input.result ? actor.username : "",
      resultCreatedByRole: preserveResultCreator ? old.resultCreatedByRole || "" : input.result ? actor.role : "",
      resultCreatedByDisplayName: preserveResultCreator ? old.resultCreatedByDisplayName || "" : input.result ? actor.displayName || actor.username : "",
      resultCreatedAt: preserveResultCreator ? old.resultCreatedAt || "" : input.result ? at : "",
      ...(resultChanged ? { resultUpdatedAt: at, resultUpdatedBy: actor.username, resultUpdatedByDisplayName: actor.displayName || actor.username } : {})
    };
  });
}
function complete(action, actor, at) {
  if (!canMutate(action, actor) && !actor.taskPerformer) fail("Bạn không có quyền xác nhận hành động của tài khoản khác.");
  if (!canComplete(action, actor)) fail("Hành động đã được xác nhận hoàn thành hoặc đang chờ Manager duyệt.", 409);
  const approved = Boolean(canApprove(actor));
  return { ...action, completed: true, completedAt: action.completedAt || at,
    completionApprovalRequired: true, completionApproved: approved,
    completionApprovedAt: approved ? at : "", completionApprovedBy: approved ? actor.username : "" };
}
function withActions(row, actions) {
  const first = actions[0];
  // Flat fields remain compatible with old demo clients. An explicit empty
  // array is authoritative, so a deleted action can never reappear on read.
  return { ...row, actions, action: first?.text || "", actualResult: first?.result || "",
    resultCreatedBy: first?.resultCreatedBy || "", resultCreatedByRole: first?.resultCreatedByRole || "",
    resultCreatedByDisplayName: first?.resultCreatedByDisplayName || "", resultCreatedAt: first?.resultCreatedAt || "",
    resultUpdatedBy: first?.resultUpdatedBy || "", resultUpdatedByDisplayName: first?.resultUpdatedByDisplayName || "", resultUpdatedAt: first?.resultUpdatedAt || "" };
}
module.exports = { elevated, pending, canMutate, canResult, fromRow, publicActions, edit, complete, withActions };
