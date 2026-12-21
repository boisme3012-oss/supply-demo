"use strict";
const { createHash } = require("node:crypto");
const { regionKey, TABS, activeRule, assign } = require("./business-region-policy");
const { stampEntityUpdate, serverUpdateTime } = require("./entity-write-guard");
const { assignment } = require("./business-assignment");
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const permitted = user => ["admin", "manager_xddm"].includes(user?.role);
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function view(state, user) {
  if (!permitted(user)) return null;
  const regions = new Map();
  for (const tab of [...TABS, "tenders", "upcoming", "planned"]) for (const row of state.businessPlan?.[tab] || []) {
    const key = regionKey(row.region);
    if (!key) continue;
    if (!regions.has(key)) regions.set(key, { key, label: String(row.region).trim(), executing: 0, npp: 0 });
    if (TABS.includes(tab)) regions.get(key)[tab]++;
  }
  for (const rule of state.businessRegionAssignments || []) if (activeRule(rule) && !regions.has(rule.regionKey)) {
    regions.set(rule.regionKey, { key: rule.regionKey, label: rule.region, executing: 0, npp: 0 });
  }
  return { regions: [...regions.values()].sort((a, b) => a.label.localeCompare(b.label, "vi")),
    rules: (state.businessRegionAssignments || []).filter(activeRule),
    users: (state.authUsers || []).filter(u => ["admin_xddm", "manager_xddm"].includes(u.role))
      .map(u => ({ username: u.username, displayName: u.displayName || u.username })) };
}
function preview(state, payload, user, rowId) {
  if (!permitted(user)) fail("Chỉ Admin và Manager XDDM được phân quyền theo khu vực.", 403);
  if (!Array.isArray(payload.tabs) || !Array.isArray(payload.regions) || payload.regions.some(value => typeof value !== "string")) fail("Danh sách khu vực hoặc tab không hợp lệ.");
  const tabs = [...new Set(payload.tabs)].sort();
  if (tabs.length !== TABS.length || TABS.some(tab => !tabs.includes(tab))) fail("Phân quyền khu vực phải áp dụng đồng thời cho QLĐB và NPP.", 400);
  if (payload.removeRule === true) fail("Không thể bỏ quy tắc tự giao. Hãy chọn người phụ trách mới cho khu vực.", 400);
  const keys = [...new Set((payload.regions || []).map(regionKey))].sort();
  if (!tabs.length || tabs.some(tab => !TABS.includes(tab)) || !keys.length || keys.some(key => !key) || keys.length > 1000 ||
      typeof payload.username !== "string") fail("Chọn khu vực, tab và tài khoản hợp lệ.");
  const prepared = view(state, user);
  if (keys.some(key => !prepared.regions.some(region => region.key === key))) fail("Khu vực đã thay đổi. Hãy tải lại danh sách.", 409);
  const target = prepared.users.find(u => u.username.toLowerCase() === payload.username.trim().toLowerCase());
  if (!target) fail("Tài khoản nhận phải thuộc XDDM.");
  const username = target.username;
  const rows = tabs.flatMap(tab => (state.businessPlan?.[tab] || []).filter(row => keys.includes(regionKey(row.region)))
    .map(row => ({ tab, id: rowId({ ...row, sourceKey: tab }), region: regionKey(row.region), assignment: assignment(row) })))
    .sort((a, b) => `${a.tab}:${a.id}`.localeCompare(`${b.tab}:${b.id}`));
  if (new Set(rows.map(row => `${row.tab}:${row.id}`)).size !== rows.length || rows.some(row => !row.id)) fail("Có mã dòng trùng hoặc thiếu. Chưa thể phân quyền khu vực.", 409);
  const rules = (state.businessRegionAssignments || []).filter(rule => tabs.includes(rule.tab) && keys.includes(rule.regionKey))
    .sort((a, b) => `${a.tab}:${a.regionKey}`.localeCompare(`${b.tab}:${b.regionKey}`));
  const owners = {};
  for (const row of rows) owners[row.assignment.username || "Chưa giao"] = (owners[row.assignment.username || "Chưa giao"] || 0) + 1;
  return { token: hash(["region-only-v2", tabs, keys, username, rows, rules]), tabs, regions: keys, username,
    total: rows.length, changes: rows.filter(row => row.assignment.username !== username).length,
    owners, byTab: Object.fromEntries(tabs.map(tab => [tab, rows.filter(row => row.tab === tab).length])) };
}
function prepare(state, payload, user, rowId) {
  const info = preview(state, payload, user, rowId);
  const matches = rule => info.tabs.includes(rule.tab) && info.regions.includes(rule.regionKey);
  const oldRules = state.businessRegionAssignments || [];
  // A lost-response retry is safe only while both rules AND affected assignments still match.
  const already = info.changes === 0 && info.tabs.every(tab => info.regions.every(key =>
    oldRules.some(rule => activeRule(rule) && rule.tab === tab && rule.regionKey === key && rule.username === info.username)));
  if (payload.token !== info.token && !already) fail("Danh sách hoặc phân quyền đã đổi. Bấm Xem trước lại để kiểm tra rồi áp dụng.", 409);
  if (already) return { changed: false,
    updatedRowsByTab: Object.fromEntries(info.tabs.map(tab => [tab,
      (state.businessPlan?.[tab] || []).filter(row => info.regions.includes(regionKey(row.region)))])),
    regionAssignment: view(state, user), updatedAt: state.updatedAt || "" };
  const at = serverUpdateTime(state), businessPlan = { ...state.businessPlan }, updatedRowsByTab = {};
  let rules = oldRules.filter(rule => !matches(rule));
  {
    const labels = new Map(view(state, user).regions.map(region => [region.key, region.label]));
    for (const tab of info.tabs) for (const key of info.regions) rules.push({ tab, regionKey: key, region: labels.get(key), username: info.username, by: user.username, at, scope: "region-deals-v1" });
    for (const tab of info.tabs) {
      updatedRowsByTab[tab] = [];
      businessPlan[tab] = (businessPlan[tab] || []).map(row => {
        if (!info.regions.includes(regionKey(row.region))) return row;
        if (assignment(row).username === info.username) { updatedRowsByTab[tab].push(row); return row; }
        const next = stampEntityUpdate(row, assign(row, info.username, user.username, at), "businessPlan");
        updatedRowsByTab[tab].push(next);
        return next;
      });
    }
  }
  const patch = { businessRegionAssignments: rules, businessPlan,
    businessPlanUpdatedAt: { ...state.businessPlanUpdatedAt, ...Object.fromEntries(info.tabs.map(tab => [tab, at])) }, updatedAt: at };
  return { changed: true, patch, updatedRowsByTab, regionAssignment: view({ ...state, ...patch }, user), updatedAt: at };
}
function createWriter({ readState, patchState, userFromRequest, rowId, audit }) {
  return async (payload, req, stateId, dbTarget) => {
    let before, mutation;
    const run = state => prepare(state, payload, userFromRequest(req, state), rowId);
    {
      before = await readState(stateId, dbTarget);
      mutation = run(before);
      if (mutation.changed) await patchState(mutation.patch, { preserveNonEmpty: false, stampEntityWrites: false, cdccLifecycleCleanup: false }, stateId, dbTarget);
    }
    const { patch, ...receipt } = mutation;
    return { ...receipt, persisted: true };
  };
}
module.exports = { view, preview, prepare, createWriter };
