"use strict";

const { fromRow } = require("./task-action-pairs");
const LABELS = {
  task_created: "Tạo công việc", task_updated: "Sửa công việc",
  task_actions_updated: "Sửa hành động", task_result_updated: "Cập nhật kết quả",
  task_completion_requested: "Báo hoàn thành", task_completion_approved: "Duyệt hoàn thành",
  task_action_deleted: "Xóa hành động", task_archived: "Lưu trữ công việc",
  task_restored: "Khôi phục công việc", task_permanently_deleted: "Xóa vĩnh viễn công việc"
};

// Explicit business fields only: never retain tokens, mutation hashes or
// calculated permissions. Full old/new text belongs to the historical record.
function records(row) {
  if (!row) return [];
  return [{ id: row.id, collection: "taskWork", label: row.context.objectName, value: {
    taskName: row.context.objectName, taskGroup: row.context.contextLabel,
    expectedResult: row.expectedResult, assigneeName: row.assigneeName,
    ...(row.participants ? { taskPerformers: row.participants.performers.join(", "), taskViewers: row.participants.viewers.join(", ") } : {}),
    dueDate: row.dueDate, taskPriority: row.priority === "high" ? "Cao" : "Bình thường", note: row.note
  } }, ...fromRow(row).map((action, index) => ({ id: action.id, collection: "taskActions", label: `Hành động ${index + 1}`, value: {
    taskAction: action.text, taskResult: action.result,
    taskCompletion: action.completionApproved ? "Đã duyệt hoàn thành" : action.completed ? "Chờ duyệt hoàn thành" : "Chưa hoàn thành"
  } }))];
}

function change(before, after, user, meta = {}) {
  const previous = new Map(records(before).map(row => [`${row.collection}:${row.id}`, row]));
  const current = new Map(records(after).map(row => [`${row.collection}:${row.id}`, row]));
  const beforeData = { removed: [], updated: [] }, afterData = { added: [], updated: [], taskContext: { ...after.context }, primaryModule: "tasks" };
  for (const [key, row] of current) {
    const old = previous.get(key);
    if (!old) { afterData.added.push(row); continue; }
    const changedFields = Object.keys(row.value).filter(field => JSON.stringify(row.value[field]) !== JSON.stringify(old.value[field]));
    if (!changedFields.length) continue;
    beforeData.updated.push({ ...old, changedFields, value: Object.fromEntries(changedFields.map(field => [field, old.value[field]])) });
    afterData.updated.push({ ...row, changedFields, value: Object.fromEntries(changedFields.map(field => [field, row.value[field]])) });
  }
  for (const [key, row] of previous) if (!current.has(key)) beforeData.removed.push(row);
  if (!afterData.added.length && !afterData.updated.length && !beforeData.removed.length) return null;
  const fields = afterData.updated.flatMap(row => row.changedFields);
  let action = "task_updated";
  if (!before) action = "task_created";
  else if (afterData.updated.some(row => row.value.taskCompletion === "Đã duyệt hoàn thành")) action = "task_completion_approved";
  else if (afterData.updated.some(row => row.value.taskCompletion === "Chờ duyệt hoàn thành")) action = "task_completion_requested";
  else if (beforeData.removed.length && !afterData.added.length && !afterData.updated.length) action = "task_action_deleted";
  else if (!afterData.added.length && !beforeData.removed.length && fields.every(field => field === "taskResult")) action = "task_result_updated";
  else if (![...afterData.added, ...afterData.updated, ...beforeData.removed].some(row => row.collection === "taskWork")) action = "task_actions_updated";
  return {
    actor_username: user.username, action, action_group: !before ? "create" : action === "task_action_deleted" ? "delete" : "update",
    module_name: "tasks", module_group: "tasks", entity_type: "task_work", entity_id: after.id,
    summary: `Giao việc KD: ${LABELS[action]} · ${after.context.objectName}`,
    request_method: meta.method || "", request_path: meta.path || "", status_code: meta.statusCode || 200,
    ip_address: meta.ipAddress || "", user_agent: meta.userAgent || "",
    created_at: after.updatedAt, before_data: beforeData, after_data: afterData
  };
}

function lifecycle(before, after, user, operation, at, meta = {}) {
  const action = ({ archive: "task_archived", restore: "task_restored", "permanent-delete": "task_permanently_deleted" })[operation];
  const event = change(null, before, user, meta);
  const status = row => row?.archivedAt ? "Đã lưu trữ" : "Đang sử dụng";
  const record = row => ({ id: before.id, collection: "taskWork", label: before.context.objectName,
    changedFields: ["taskStatus"], value: { taskStatus: status(row) } });
  return { ...event, action, action_group: operation === "archive" ? "archive" : operation === "restore" ? "update" : "delete",
    summary: `Giao việc KD: ${LABELS[action]} · ${before.context.objectName}`, created_at: at,
    before_data: after ? { updated: [record(before)] } : { removed: records(before) },
    after_data: { ...(after ? { updated: [record(after)] } : {}), taskContext: { ...before.context }, primaryModule: "tasks" } };
}

function append(data, event) {
  if (!event) return;
  data.activityLogs ||= [];
  data.activitySequence = (data.activitySequence || 0) + 1;
  data.activityLogs.push({ ...event, id: String(data.activitySequence) });
}

function filePayload(rows, params, project) {
  const view = params.get("view"), snapshot = view === "snapshot", delta = view === "delta", compact = snapshot || delta;
  const afterId = params.get("afterId") || "0";
  const bounded = (key, fallback, max) => { const n = Number(params.get(key) || fallback); return Number.isFinite(n) ? Math.min(max, Math.max(1, Math.floor(n))) : fallback; };
  if (delta) {
    const limit = bounded("limit", 1000, 2000);
    const incoming = rows.filter(row => BigInt(row.id) > BigInt(afterId)).sort((a, b) => Number(a.id) - Number(b.id)).slice(0, limit);
    return { ok: true, snapshot: false, delta: true, detailsIncluded: false, afterId,
      nextAfterId: incoming.at(-1)?.id || afterId, hasMore: incoming.length === limit,
      logs: incoming.map(row => project(row, { includeDetails: false })) };
  }
  const group = params.get("actionGroup"), from = params.get("from"), to = params.get("to");
  const fail = message => { throw Object.assign(new Error(message), { statusCode: 400 }); };
  if (group && !["create", "update", "archive", "delete", "view", "login", "error"].includes(group)) fail("Nhóm tác vụ không hợp lệ.");
  for (const date of [from, to]) if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail("Ngày không hợp lệ.");
  const day = value => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
  const search = (params.get("search") || "").trim().toLocaleLowerCase("vi");
  const filtered = rows.filter(row =>
    (!params.get("actor") || row.actor_username === params.get("actor")) &&
    (!params.get("action") || row.action === params.get("action")) && (!group || row.action_group === group) &&
    (!params.get("module") || row.module_group === params.get("module")) &&
    (!from || day(row.created_at) >= from) && (!to || day(row.created_at) <= to) &&
    (!search || [row.actor_username, row.summary, row.action, row.entity_id].join(" ").toLocaleLowerCase("vi").includes(search))
  ).sort((a, b) => b.created_at.localeCompare(a.created_at) || Number(b.id) - Number(a.id));
  const offsetNumber = Number(params.get("offset") || 0), offset = Number.isFinite(offsetNumber) ? Math.max(0, Math.floor(offsetNumber)) : 0;
  const limit = bounded("limit", 50, 200);
  const unique = key => [...new Set(rows.map(row => row[key]).filter(Boolean))].sort();
  return { ok: true, logs: (snapshot ? filtered : filtered.slice(offset, offset + limit)).map(row => project(row, { includeDetails: !compact })),
    total: filtered.length, limit: snapshot ? filtered.length : limit, offset: snapshot ? 0 : offset,
    snapshot, delta: false, detailsIncluded: !compact, hasMore: false,
    summary: { total: filtered.length, today: filtered.filter(row => day(row.created_at) === day(Date.now())).length,
      actors: new Set(filtered.map(row => row.actor_username)).size, destructive: filtered.filter(row => row.action_group === "delete").length },
    facets: { actors: unique("actor_username"), actions: unique("action"), modules: unique("module_group"), years: [...new Set(rows.map(row => Number(day(row.created_at).slice(0, 4))))].sort((a,b) => b-a) }
  };
}

module.exports = { change, lifecycle, append, filePayload, LABELS };
