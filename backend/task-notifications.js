"use strict";

const crypto = require("node:crypto");
const pairs = require("./task-action-pairs");
const username = value => String(value || "").trim().toLowerCase();

// Events are committed with the task. Retried saves never create a second event.
// Use the task's participant selection when present, and source access for legacy tasks.
function record(data, previous, next, actor, at) {
  if (!next.sourceRef && !next.participants) return;
  const oldIds = new Set(previous ? pairs.fromRow(previous).map(action => action.id) : []);
  const actions = pairs.fromRow(next);
  const added = actions.filter(action => !oldIds.has(action.id));
  const newPerformers = (next.participants?.performers || []).filter(name => !previous?.participants?.performers.includes(name));
  function append(items, recipients) {
    if (!items.length || (recipients && !recipients.length)) return;
    (data.taskNotificationEvents ||= []).push({ id: crypto.randomUUID(), taskId: next.id,
      kind: previous ? "actions_added" : "task_created", actionIds: items.map(action => action.id),
      ...(recipients ? { recipients } : {}), actor: actor.username,
      actorName: actor.displayName || actor.username, createdAt: at });
  }
  if (previous && newPerformers.length) append(actions, newPerformers);
  append(added, next.participants && (previous ? next.participants.performers.filter(name => !newPerformers.includes(name)) : next.participants.performers));
}

function list(data, user, access) {
  if (!["admin_bhcdcc", "admin_xddm"].includes(user.role)) return { notifications: [], unreadCount: 0 };
  const recipient = username(user.username);
  const tasks = new Map(data.drafts.filter(row => !row.archivedAt && (row.participants
    ? row.participants.performers.includes(recipient)
    : row.sourceRef && access.get(row.id)?.isAssigned === true && require("./task-domain-access").canWrite(row, user))).map(row => [row.id, row]));
  const receipts = new Map((data.taskNotificationAcceptances || []).filter(row => row.recipient === recipient)
    .map(row => [row.id, row.acceptedAt]));
  const notifications = [];
  for (const event of data.taskNotificationEvents || []) {
    const task = tasks.get(event.taskId);
    if (!task || (task.participants && !event.recipients?.includes(recipient)) || username(event.actor) === recipient) continue;
    const actions = pairs.fromRow(task).filter(action => event.actionIds.includes(action.id));
    if (!actions.length) continue;
    const id = crypto.createHash("sha256").update(JSON.stringify([event.id, recipient])).digest("hex");
    notifications.push({ id, taskId: task.id, kind: event.kind,
      objectName: task.context.objectName, contextLabel: task.context.contextLabel,
      actionText: actions[0].text, actionCount: actions.length,
      actorName: event.actorName, createdAt: event.createdAt, acceptedAt: receipts.get(id) || "" });
  }
  notifications.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  return { notifications, unreadCount: new Set(notifications.filter(row => !row.acceptedAt).map(row => row.taskId)).size };
}

function accept(data, user, access, ids, at) {
  const current = list(data, user, access);
  const available = new Set(current.notifications.map(row => row.id));
  if (ids.some(id => !available.has(id))) throw Object.assign(new Error("Thông báo không còn trong phạm vi truy cập của bạn."), { statusCode: 404 });
  const recipient = username(user.username);
  const receipts = data.taskNotificationAcceptances ||= [];
  for (const id of ids) {
    if (!receipts.some(row => row.id === id && row.recipient === recipient)) {
      const notice = current.notifications.find(row => row.id === id);
      receipts.push({ id, taskId: notice.taskId, recipient, acceptedAt: at });
    }
  }
  return list(data, user, access);
}

function removeTask(data, taskId) {
  if (data.taskNotificationEvents) data.taskNotificationEvents = data.taskNotificationEvents.filter(row => row.taskId !== taskId);
  if (data.taskNotificationReads) data.taskNotificationReads = data.taskNotificationReads.filter(row => row.taskId !== taskId);
  if (data.taskNotificationAcceptances) data.taskNotificationAcceptances = data.taskNotificationAcceptances.filter(row => row.taskId !== taskId);
}

module.exports = { record, list, accept, removeTask };
