"use strict";

// Work records remain independent. An injected, read-only resolver checks
// current source assignment; no task operation writes business data.
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const pairs = require("./task-action-pairs");
const activity = require("./task-activity");
const sourceAccess = require("./task-source-access");
const notifications = require("./task-notifications");
const { serverUpdateTime } = require("./entity-write-guard");
const domain = require("./task-domain-access");
const { canPermanentlyDeleteArchive, assertArchivePermanentDeleter } = require("./archive-permissions");
const ROLES = sourceAccess.READER_ROLES;
const ACCOUNT_ROLES = require("./account-management").ROLES;
const loginName = value => String(value || "").trim().toLowerCase();
const CONTEXTS = Object.freeze(["Công việc chung", "Quản lí địa bàn", "NPP", "Đại lý", "Dự thầu",
  "Sắp dự thầu", "Sản phẩm", "Tồn kho", "BP Mua hàng", "CDCC", "CDCC chi tiết", "Công nợ"]);
const HANDOFF_TTL = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(message, statusCode = 422) { throw Object.assign(new Error(message), { statusCode }); }
function assertUser(user, writing = false) {
  if (!user?.username || user.active === false || !(writing ? ROLES.has(user.role) : Object.hasOwn(ACCOUNT_ROLES, user.role))) fail("Bạn không có quyền sử dụng bản nháp Giao việc KD.", 403);
}
function participantDirectory(users) {
  return users.filter(user => user.active !== false && Object.hasOwn(ACCOUNT_ROLES, user.role))
    .map(({ username, displayName, role }) => ({ username, displayName: displayName || username, role }));
}
function taskParticipants(input, existing, accounts, owner, context) {
  fields(input, ["performers", "viewers"]);
  const eligible = new Map(participantDirectory(accounts).map(user => [loginName(user.username), user]));
  function selection(key) {
    const value = input[key];
    if (!Array.isArray(value) || value.some(name => typeof name !== "string" || !loginName(name))) fail("Danh sách người tham gia không hợp lệ.");
    const names = [...new Set(value.map(loginName))];
    for (const name of names) {
      if (existing?.context.contextLabel === context.contextLabel && existing.participants?.[key].includes(name)) continue;
      const selected = eligible.get(name);
      if (!selected || (key === "performers" && selected.role === "viewer") ||
          (context.contextLabel === "Công nợ" && selected.role !== "admin")) {
        fail("Tài khoản được chọn không còn phù hợp. Hãy tải lại danh sách người tham gia.", 422);
      }
    }
    return names;
  }
  const performers = selection("performers"), viewers = selection("viewers");
  if (!performers.length) fail("Chọn ít nhất một người thực hiện.");
  if (viewers.includes(loginName(owner))) fail("Người tạo đã có quyền quản lý công việc.");
  if (performers.some(name => viewers.includes(name))) fail("Mỗi tài khoản chỉ được chọn ở một danh sách.");
  return { performers, viewers };
}
function fields(input, allowed) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("Nội dung không hợp lệ.");
  if (Object.keys(input).some(key => !allowed.includes(key))) fail("Nội dung chứa trường ngoài phạm vi cho phép.");
}
function string(value, label, max, required = false) {
  if (typeof value !== "string") fail(`${label} phải là văn bản.`);
  const result = value.trim();
  if ((required && !result) || result.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(result)) fail(`${label} không hợp lệ.`);
  return result;
}
function identifier(value) {
  if (typeof value !== "string" || !UUID.test(value)) fail("Mã bản nháp không hợp lệ.");
  return value;
}
function actionInputs(value) {
  if (!Array.isArray(value) || value.length > 100) fail("Danh sách hành động không hợp lệ (tối đa 100).");
  const actions = value.map(action => {
    fields(action, ["id", "text", "result"]);
    return { id: identifier(action.id), text: string(action.text, "Hành động", 5000, true), result: string(action.result, "Kết quả", 5000) };
  });
  if (new Set(actions.map(action => action.id)).size !== actions.length) fail("Mã hành động bị trùng.");
  return actions;
}
function textCopy(contextLabel, objectName, user) {
  if (!CONTEXTS.includes(contextLabel)) fail("Nhóm công việc không hợp lệ.");
  if (contextLabel === "Công nợ" && user.role !== "admin") fail("Chỉ Admin được tạo ngữ cảnh Công nợ.", 403);
  return { contextLabel, objectName: string(objectName, "Tên đối tượng", 500, true) };
}
function owned(rows, id, user) {
  const row = rows.find(item => item.id === id && item.owner === user.username);
  if (!row) fail("Không tìm thấy bản nháp của bạn.", 404);
  return row;
}
const supervisor = user => ["admin", "manager", "manager_xddm"].includes(user?.role);
async function unavailableSource() { fail("Chưa kiểm tra được phân quyền dòng nguồn.", 503); }
async function resolveAccess(rows, user, resolveSource) {
  const linkedRows = rows.filter(row => row.sourceRef && (row.participants
    ? canRead(row, user)
    : ROLES.has(user.role) && domain.canViewDomain(row, user) &&
      (row.context.contextLabel !== "Công nợ" || user.role === "admin")));
  // The request resolver shares its source reads. Start the independent CDCC
  // and sales/tender reads together instead of waiting for whichever row comes first.
  return new Map(await Promise.all(linkedRows.map(async row =>
    [row.id, await resolveSource(row.sourceRef, row.context.contextLabel, user)])));
}
function participantRole(row, user) {
  const name = loginName(user?.username);
  if (row.participants?.viewers.includes(name)) return "viewer";
  if (row.participants?.performers.includes(name) && user.role !== "viewer") return "performer";
  return "";
}
function managesParticipants(row, user) {
  return user.role === "admin" || (row.owner === user.username && ROLES.has(user.role));
}
function canRead(row, user, access = new Map()) {
  if (row.context?.contextLabel === "Công nợ" && user.role !== "admin") return false;
  if (row.participants) return user.role === "admin" || row.owner === user.username ||
    row.participants.performers.includes(loginName(user.username)) || row.participants.viewers.includes(loginName(user.username));
  if (!ROLES.has(user.role) || !domain.canViewDomain(row, user)) return false;
  return supervisor(user) || row.owner === user.username || access.get(row.id)?.isAssigned === true;
}
function canEditAction(row, user, access) {
  if (row.participants) return canRead(row, user, access) && participantRole(row, user) !== "viewer" && managesParticipants(row, user);
  return domain.canWrite(row, user) && canRead(row, user, access) && (supervisor(user) || row.owner === user.username);
}
function actionActor(row, user, access) {
  if (!canRead(row, user, access)) return { role: "viewer" };
  if (!row.participants) return domain.canWrite(row, user) ? user : { role: "viewer" };
  if (canEditAction(row, user, access)) return { ...user, taskDirectCompletion: true };
  if (participantRole(row, user) === "performer") return { ...user, taskPerformer: true };
  return { role: "viewer" };
}
function canEditResult(row, user, access) {
  const first = pairs.fromRow(row)[0];
  return Boolean(first && pairs.canResult(first, actionActor(row, user, access)));
}
function canManageLifecycle(row, user, access) {
  return supervisor(user) && (row.participants ? canEditAction(row, user, access)
    : domain.canWrite(row, user) && canRead(row, user, access));
}
function visible(rows, id, user, access) {
  const row = rows.find(item => item.id === id && !item.archivedAt);
  if (!row || !canRead(row, user, access)) fail("Không tìm thấy công việc trong phạm vi của bạn.", 404);
  return row;
}
function publicDraft(row, user, access = new Map(), deletionRevision = 0) {
  const { lastMutation, resultLastMutation, actionsLastMutation, lifecycleMutation, ...result } = row;
  return structuredClone({ ...result, deletionRevision, ...(row.sourceRef ? { assignedUsername: access.get(row.id)?.assignedUsername || "" } : {}), actualResult: row.actualResult || "",
    actions: pairs.publicActions(row, actionActor(row, user, access)),
    permissions: { canAddAction: !row.archivedAt && (row.participants ? canEditAction(row, user, access) : domain.canWrite(row, user) && canRead(row, user, access)),
      canEditAction: !row.archivedAt && canEditAction(row, user, access), canEditResult: !row.archivedAt && canEditResult(row, user, access),
      canAssignParticipants: !row.archivedAt && managesParticipants(row, user) && canEditAction(row, user, access),
      canArchive: !row.archivedAt && canManageLifecycle(row, user, access),
      canRestore: Boolean(row.archivedAt) && canManageLifecycle(row, user, access),
      canDelete: Boolean(row.archivedAt) && canPermanentlyDeleteArchive(user) && canManageLifecycle(row, user, access) } });
}

function createStore({ dataDir, now = () => Date.now(), auditMeta = () => ({}) }) {
  const queues = new Map();
  function nextTime(row) {
    const keys = ["createdAt", "updatedAt", "resultCreatedAt", "resultUpdatedAt", "completedAt", "completionApprovedAt"];
    const times = [row, ...(row?.actions || [])].flatMap(item => keys.map(key => Date.parse(item?.[key]))).filter(Number.isFinite);
    return serverUpdateTime(times.length ? { updatedAt: new Date(Math.max(...times)).toISOString() } : {}, now());
  }
  const empty = () => ({ schemaVersion: 1, handoffs: [], drafts: [] });
  function validate(data) {
    if (data?.schemaVersion !== 1 || !Array.isArray(data.handoffs) || !Array.isArray(data.drafts)) fail("Kho công việc không đúng định dạng.", 500);
    data.deletedDrafts ??= [];
    data.deletionRevision ??= 0;
    if (!Array.isArray(data.deletedDrafts) || !Number.isSafeInteger(data.deletionRevision) || data.deletionRevision < 0) fail("Kho công việc không đúng định dạng.", 500);
    return data;
  }
  const filename = stateId => path.join(dataDir, `task-drafts-${crypto.createHash("sha256").update(stateId).digest("hex")}.json`);
  async function read(stateId, { displayOnly = false } = {}) {

    try {
      return validate(JSON.parse(await fs.readFile(filename(stateId), "utf8")));
    } catch (error) {
      if (error.code === "ENOENT") return empty();
      throw error;
    }
  }
  async function write(stateId, change) {

    const file = filename(stateId);
    const pending = (queues.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
      const data = await read(stateId);
      const result = await change(data, event => activity.append(data, event));
      await fs.mkdir(dataDir, { recursive: true });
      const temp = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
        await fs.rename(temp, file);
      } finally { await fs.unlink(temp).catch(() => {}); }
      return result;
    });
    queues.set(file, pending);
    try { return await pending; }
    finally { if (queues.get(file) === pending) queues.delete(file); }
  }
  function assertNotDeleted(data, id, handoffId = "") {
    if ((data.deletedDrafts || []).some(row => row.id === id || (handoffId && row.handoffId === handoffId) || row.handoffId === id)) fail("Công việc đã bị xóa vĩnh viễn.", 410);
  }
  function liveHandoff(data, id, user) {
    assertNotDeleted(data, id);
    const item = owned(data.handoffs, identifier(id), user);
    if (Date.parse(item.expiresAt) <= now()) fail("Bản chuyển tên đã hết hạn. Hãy mở lại Giao việc từ màn nguồn.", 410);
    return item;
  }
  return {
    async notifications(stateId, user, resolveSource = unavailableSource) {
      assertUser(user, true);
      const data = await read(stateId);
      const access = await resolveAccess(data.drafts.filter(row => !row.archivedAt), user, resolveSource);
      return notifications.list(data, user, access);
    },
    async acceptNotifications(stateId, input, user, resolveSource = unavailableSource) {
      assertUser(user, true);
      fields(input, ["ids"]);
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 100
        || input.ids.some(id => typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id))) fail("Danh sách thông báo không hợp lệ.");
      return write(stateId, async data => {
        const access = await resolveAccess(data.drafts.filter(row => !row.archivedAt), user, resolveSource);
        return notifications.accept(data, user, access, [...new Set(input.ids)], new Date(now()).toISOString());
      });
    },
    async activityLogs(stateId) { return structuredClone((await read(stateId)).activityLogs || []); },
    async createHandoff(stateId, input, user, resolveSource = unavailableSource) {
      assertUser(user, true);
      fields(input, ["id", "contextLabel", "objectName", "sourceRef"]);
      const id = identifier(input.id);
      const snapshot = textCopy(input.contextLabel, input.objectName, user);
      const sourceRef = input.sourceRef === undefined ? null : sourceAccess.reference(input.sourceRef, input.contextLabel);
      domain.assertWrite({ context: snapshot, sourceRef }, user);
      if (sourceRef) await resolveSource(sourceRef, snapshot.contextLabel, user, true);
      return write(stateId, data => {
        assertNotDeleted(data, id);
        const existing = data.handoffs.find(row => row.id === id);
        if (existing) {
          const item = liveHandoff(data, id, user);
          if (JSON.stringify(item.snapshot) !== JSON.stringify(snapshot) || JSON.stringify(item.sourceRef || null) !== JSON.stringify(sourceRef)) fail("Mã chuyển tên đã được dùng với nội dung khác.", 409);
          return structuredClone(item);
        }
        data.handoffs = data.handoffs.filter(row => Date.parse(row.expiresAt) > now());
        const item = { id, owner: user.username, snapshot, ...(sourceRef ? { sourceRef } : {}),
          createdAt: new Date(now()).toISOString(), expiresAt: new Date(now() + HANDOFF_TTL).toISOString() };
        data.handoffs.push(item);
        return structuredClone(item);
      });
    },
    async getHandoff(stateId, id, user, resolveSource = unavailableSource) {
      assertUser(user, true);
      const handoff = structuredClone(liveHandoff(await read(stateId), id, user));
      if (handoff.sourceRef) {
        const source = await resolveSource(handoff.sourceRef, handoff.snapshot.contextLabel, user);
        handoff.assignedUsername = source.assignedUsername;
      }
      return handoff;
    },
    async list(stateId, user, resolveSource = unavailableSource) {
      assertUser(user);
      const { drafts: allDrafts, deletionRevision = 0 } = await read(stateId);
      const drafts = allDrafts.filter(row => !row.archivedAt);
      const access = await resolveAccess(drafts, user, resolveSource);
      return drafts.filter(row => canRead(row, user, access))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(row => publicDraft(row, user, access, deletionRevision));
    },
    async prepared(stateId, user, ifRevision = "", resolveSource = unavailableSource) {
      assertUser(user);
      const { drafts, deletionRevision = 0 } = await read(stateId, { displayOnly: true });
      const access = await resolveAccess(drafts, user, resolveSource);
      const rows = drafts.filter(row => canRead(row, user, access))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      const identity = { username: user.username, role: user.role, displayName: user.displayName || user.username };
      const revision = crypto.createHash("sha256").update(JSON.stringify(["tasks-archive-v1", deletionRevision, identity, rows.map(row => [row.id, row.version, access.get(row.id)?.assignedUsername || ""])])).digest("hex");
      const meta = { preparedVersion: 1, revision, deletionRevision, sequence: rows.reduce((sum, row) => sum + row.version, 0), user: identity,
        contexts: CONTEXTS.filter(label => label !== "Công nợ" || user.role === "admin") };
      return ifRevision === revision ? { ...meta, unchanged: true } : { ...meta,
        drafts: rows.filter(row => !row.archivedAt).map(row => publicDraft(row, user, access, deletionRevision)),
        archivedDrafts: rows.filter(row => row.archivedAt).map(row => publicDraft(row, user, access, deletionRevision)) };
    },
    async lifecycle(stateId, rawId, input, user, operation) {
      assertUser(user, true);
      if (operation === "permanent-delete") assertArchivePermanentDeleter(user);
      if (!supervisor(user)) fail("Chỉ Manager hoặc Admin được lưu trữ hoặc khôi phục công việc.", 403);
      if (!["archive", "restore", "permanent-delete"].includes(operation)) fail("Thao tác không hợp lệ.");
      const id = identifier(rawId);
      fields(input, ["version", "mutationId"]);
      const mutationId = identifier(input.mutationId);
      if (!Number.isSafeInteger(input.version) || input.version < 1) fail("Phiên bản công việc không hợp lệ.");
      return write(stateId, async (data, recordActivity) => {
        const deleted = (data.deletedDrafts || []).find(row => row.id === id);
        if (deleted) {
          if (operation !== "permanent-delete" || deleted.actor !== user.username || deleted.mutationId !== mutationId || deleted.version !== input.version) fail("Công việc đã bị xóa vĩnh viễn.", 410);
          return { id, deleted: true, deletionRevision: deleted.deletionRevision };
        }
        const row = data.drafts.find(item => item.id === id);
        if (!row || !canRead(row, user)) fail("Không tìm thấy công việc trong phạm vi của bạn.", 404);
        if (!canManageLifecycle(row, user)) fail("Bạn không có quyền thay đổi lưu trữ công việc này.", 403);
        const prior = row.lifecycleMutation;
        if (prior?.id === mutationId) {
          if (prior.actor !== user.username || prior.operation !== operation || prior.version !== input.version) fail("Lần cập nhật đã được dùng với nội dung khác.", 409);
          return { id, archived: Boolean(row.archivedAt), version: row.version };
        }
        if (input.version !== row.version) fail("Công việc đã thay đổi ở cửa sổ khác. Hãy tải lại và kiểm tra trước khi thao tác.", 409);
        if (operation === "archive" ? Boolean(row.archivedAt) : !row.archivedAt) fail(operation === "archive" ? "Công việc đã nằm trong Lưu trữ." : "Chỉ thao tác với công việc đang nằm trong Lưu trữ.", 409);
        const at = nextTime(row);
        if (operation === "permanent-delete") {
          await recordActivity(activity.lifecycle(row, null, user, operation, at, auditMeta()));
          data.deletionRevision = (data.deletionRevision || 0) + 1;
          // Only replay guards remain in the workspace, not the deleted content.
          (data.deletedDrafts ||= []).push({ id, handoffId: row.handoffId || "", version: row.version,
            mutationId, actor: user.username, deletionRevision: data.deletionRevision });
          notifications.removeTask(data, id);
          data.drafts = data.drafts.filter(item => item.id !== id);
          data.handoffs = data.handoffs.filter(item => item.id !== row.handoffId && item.id !== id);
          return { id, deleted: true, deletionRevision: data.deletionRevision };
        }
        const next = { ...row, version: row.version + 1, updatedAt: at,
          lifecycleMutation: { id: mutationId, actor: user.username, operation, version: input.version } };
        if (operation === "archive") { next.archivedAt = at; next.archivedBy = user.username; }
        else { delete next.archivedAt; delete next.archivedBy; }
        data.drafts[data.drafts.indexOf(row)] = next;
        await recordActivity(activity.lifecycle(row, next, user, operation, at, auditMeta()));
        return { id, archived: Boolean(next.archivedAt), version: next.version };
      });
    },
    async get(stateId, id, user, resolveSource = unavailableSource) {
      assertUser(user);
      identifier(id);
      const data = await read(stateId), drafts = data.drafts.filter(row => row.id === id);
      const access = await resolveAccess(drafts, user, resolveSource);
      return publicDraft(visible(drafts, id, user, access), user, access, data.deletionRevision);
    },
    async save(stateId, input, user, resolveSource = unavailableSource, accounts = []) {
      assertUser(user, true);
      fields(input, ["id", "version", "mutationId", "handoffId", "contextLabel", "objectName",
        "action", "actions", "expectedResult", "assigneeName", "dueDate", "priority", "note", "participants"]);
      const id = identifier(input.id), mutationId = identifier(input.mutationId);
      if (input.handoffId !== undefined && typeof input.handoffId !== "string") fail("Mã chuyển tên không hợp lệ.");
      if (!Number.isSafeInteger(input.version) || input.version < 0) fail("Phiên bản bản nháp không hợp lệ.");
      const hasActions = Object.hasOwn(input, "actions");
      if (hasActions && Object.hasOwn(input, "action")) fail("Chỉ gửi một định dạng danh sách hành động.");
      const submittedActions = hasActions ? actionInputs(input.actions) : null;
      const action = hasActions ? "" : string(input.action, "Hành động", 5000, true);
      const expectedResult = string(input.expectedResult, "Kết quả cần đạt", 5000);
      const assigneeName = string(input.assigneeName, "Người phụ trách dự kiến", 200);
      const note = string(input.note, "Ghi chú", 5000);
      const dueDate = string(input.dueDate, "Thời hạn", 10);
      if (dueDate && (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || !Number.isFinite(Date.parse(dueDate)) || new Date(dueDate).toISOString().slice(0, 10) !== dueDate)) fail("Thời hạn không hợp lệ.");
      if (!["normal", "high"].includes(input.priority)) fail("Mức ưu tiên không hợp lệ.");
      const hash = crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
      return write(stateId, async (data, recordActivity) => {
        assertNotDeleted(data, id, input.handoffId);
        const existing = data.drafts.find(row => row.id === id);
        const access = await resolveAccess(existing ? [existing] : [], user, resolveSource);
        if (existing) {
          visible(data.drafts, id, user, access);
          if (!canEditAction(existing, user, access)) fail("Bạn không có quyền sửa hành động này.", 403);
          if (existing.lastMutation?.id === mutationId) {
            if ((existing.lastMutation.actor && existing.lastMutation.actor !== user.username) || existing.lastMutation.hash !== hash) fail("Lần lưu đã được dùng với nội dung khác.", 409);
            return publicDraft(existing, user, access, data.deletionRevision);
          }
        }
        if (input.version !== (existing?.version || 0)) fail("Bản nháp đã thay đổi ở cửa sổ khác. Nội dung đang nhập được giữ lại; hãy mở bản đã lưu để đối chiếu.", 409);
        let context, sourceRef = existing?.sourceRef;
        const handoffId = input.handoffId || "";
        if (existing?.handoffId) {
          if (handoffId !== existing.handoffId || input.contextLabel !== undefined || input.objectName !== undefined) fail("Ngữ cảnh đã sao chép được giữ nguyên.");
          context = existing.context;
        } else if (handoffId) {
          if (existing || input.contextLabel !== undefined || input.objectName !== undefined) fail("Ngữ cảnh chuyển tên không hợp lệ.");
          if (data.drafts.some(row => row.handoffId === handoffId)) fail("Bản chuyển tên này đã có bản nháp. Hãy mở lại bản đã lưu.", 409);
          const handoff = liveHandoff(data, handoffId, user);
          context = handoff.snapshot;
          sourceRef = handoff.sourceRef;
          if (sourceRef) access.set(id, await resolveSource(sourceRef, context.contextLabel, user, true));
        } else {
          context = textCopy(input.contextLabel, input.objectName, user);
        }
        domain.assertWrite({ context, sourceRef }, user);
        const owner = existing?.owner || user.username;
        let participants = existing?.participants;
        if (Object.hasOwn(input, "participants")) {
          if (existing && !managesParticipants(existing, user)) fail("Chỉ người tạo hoặc Admin được chọn người tham gia.", 403);
          participants = taskParticipants(input.participants, existing, accounts, owner, context);
        } else if (participants && context.contextLabel !== existing.context.contextLabel) {
          participants = taskParticipants(participants, existing, accounts, owner, context);
        }
        if (!existing && submittedActions?.length === 0) fail("Nhập ít nhất một hành động để tạo công việc.");
        const at = nextTime(existing);
        let row = { ...existing, id, owner, ...(participants ? { participants } : {}), version: (existing?.version || 0) + 1,
          createdByRole: existing ? existing.createdByRole || "" : user.role,
          createdByDisplayName: existing ? existing.createdByDisplayName || existing.owner : user.displayName || user.username,
          handoffId, context: { ...context }, ...(sourceRef ? { sourceRef: { ...sourceRef } } : {}), action, expectedResult, assigneeName,
          dueDate, priority: input.priority, note, status: "draft",
          createdAt: existing?.createdAt || at, updatedAt: at, lastMutation: { id: mutationId, hash, actor: user.username } };
        const previousActions = existing ? pairs.fromRow(existing) : [];
        const inputs = submittedActions || previousActions.map(({ id, text, result }) => ({ id, text, result }));
        if (!hasActions) {
          // Compatibility for older single-action forms: preserve every other pair.
          if (inputs.length) inputs[0].text = action;
          else inputs.push({ id: crypto.randomUUID(), text: action, result: "" });
        }
        row = pairs.withActions(row, pairs.edit(previousActions, inputs, user, at));
        if (existing) data.drafts[data.drafts.indexOf(existing)] = row;
        else data.drafts.push(row);
        notifications.record(data, existing, row, user, at);
        await recordActivity(activity.change(existing, row, user, auditMeta()));
        return publicDraft(row, user, access, data.deletionRevision);
      });
    },
    async mutateActions(stateId, rawId, input, user, operation = "edit", rawActionId = "", resolveSource = unavailableSource) {
      assertUser(user);
      if (user.role === "viewer") fail("Tài khoản chỉ có quyền xem công việc.", 403);
      const id = identifier(rawId);
      if (!["edit", "complete", "delete"].includes(operation)) fail("Thao tác không hợp lệ.");
      fields(input, operation === "edit" ? ["version", "mutationId", "actions"] : ["version", "mutationId"]);
      const mutationId = identifier(input.mutationId);
      const actionId = operation === "edit" ? "" : identifier(rawActionId);
      if (!Number.isSafeInteger(input.version) || input.version < 1) fail("Phiên bản công việc không hợp lệ.");
      const actions = operation === "edit" ? actionInputs(input.actions) : null;
      const hash = crypto.createHash("sha256").update(JSON.stringify({ input, operation, actionId })).digest("hex");
      return write(stateId, async (data, recordActivity) => {
        const access = await resolveAccess(data.drafts.filter(row => row.id === id), user, resolveSource);
        const row = visible(data.drafts, id, user, access);
        const actor = actionActor(row, user, access);
        if (actor.role === "viewer" || (actor.taskPerformer && operation === "delete")) fail("Bạn không có quyền thao tác này trên công việc.", 403);
        if (row.actionsLastMutation?.id === mutationId) {
          if (row.actionsLastMutation.hash !== hash || row.actionsLastMutation.actor !== user.username) fail("Lần cập nhật đã được dùng với nội dung khác.", 409);
          return publicDraft(row, user, access, data.deletionRevision);
        }
        if (input.version !== row.version) fail("Công việc đã thay đổi ở cửa sổ khác. Nội dung đang nhập được giữ lại; hãy tải lại để đối chiếu.", 409);
        const previous = pairs.fromRow(row), at = nextTime(row);
        let nextActions;
        if (operation === "edit") nextActions = pairs.edit(previous, actions, actor, at);
        else {
          const action = previous.find(item => item.id === actionId);
          if (!action) fail("Không tìm thấy hành động.", 404);
          nextActions = operation === "complete"
            ? previous.map(item => item.id === actionId ? pairs.complete(item, actor, at) : item)
            : pairs.edit(previous, previous.filter(item => item.id !== actionId).map(({ id, text, result }) => ({ id, text, result })), actor, at);
        }
        const next = pairs.withActions({ ...row, version: row.version + 1, updatedAt: at,
          actionsLastMutation: { id: mutationId, hash, actor: user.username } }, nextActions);
        data.drafts[data.drafts.indexOf(row)] = next;
        notifications.record(data, row, next, user, at);
        await recordActivity(activity.change(row, next, user, auditMeta()));
        return publicDraft(next, user, access, data.deletionRevision);
      });
    },
    async updateResult(stateId, rawId, input, user, resolveSource = unavailableSource) {
      assertUser(user);
      if (user.role === "viewer") fail("Tài khoản chỉ có quyền xem công việc.", 403);
      const id = identifier(rawId);
      fields(input, ["version", "mutationId", "actualResult"]);
      const mutationId = identifier(input.mutationId);
      if (!Number.isSafeInteger(input.version) || input.version < 1) fail("Phiên bản công việc không hợp lệ.");
      const actualResult = string(input.actualResult, "Kết quả thực hiện", 5000);
      const hash = crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
      return write(stateId, async (data, recordActivity) => {
        const access = await resolveAccess(data.drafts.filter(row => row.id === id), user, resolveSource);
        const row = visible(data.drafts, id, user, access);
        if (!canEditResult(row, user, access)) fail("Chỉ người đã nhập kết quả hoặc Admin/Manager được sửa kết quả này.", 403);
        if (row.resultLastMutation?.id === mutationId) {
          if (row.resultLastMutation.hash !== hash || row.resultLastMutation.actor !== user.username) fail("Lần cập nhật đã được dùng với nội dung khác.", 409);
          return publicDraft(row, user, access, data.deletionRevision);
        }
        if (input.version !== row.version) fail("Công việc đã thay đổi ở cửa sổ khác. Nội dung đang nhập được giữ lại; hãy mở lại công việc để đối chiếu.", 409);
        const at = nextTime(row);
        const previousActions = pairs.fromRow(row);
        const inputs = previousActions.map(({ id, text, result }, index) => ({ id, text, result: index === 0 ? actualResult : result }));
        const next = pairs.withActions({ ...row, version: row.version + 1, updatedAt: at,
          resultLastMutation: { id: mutationId, hash, actor: user.username } }, pairs.edit(previousActions, inputs, actionActor(row, user, access), at));
        data.drafts[data.drafts.indexOf(row)] = next;
        await recordActivity(activity.change(row, next, user, auditMeta()));
        return publicDraft(next, user, access, data.deletionRevision);
      });
    }
  };
}

module.exports = { createStore, assertUser, participantDirectory, CONTEXTS };
