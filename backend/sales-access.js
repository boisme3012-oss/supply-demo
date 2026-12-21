"use strict";
const { isDeepStrictEqual } = require("node:util");

const SALES_TABS = new Set(["executing", "npp", "dealers"]);
const assignedName = row => String(row?.assigned_username || row?.assignedUsername || row?.assigned_to || "").trim().toLowerCase();
function canReadRow(user, tab, row) {
  if (user?.role !== "admin_xddm" || !SALES_TABS.has(tab)) return true;
  const username = String(user.username || "").trim().toLowerCase();
  return Boolean(username && assignedName(row) === username);
}
function readablePlan(plan = {}, user) {
  if (user?.role !== "admin_xddm") return plan;
  return Object.fromEntries(Object.entries(plan).map(([tab, rows]) => [tab,
    SALES_TABS.has(tab) && Array.isArray(rows) ? rows.filter(row => canReadRow(user, tab, row)) : rows
  ]));
}
function canWriteTab(user, tab) {
  if (!SALES_TABS.has(tab)) return false;
  return (tab === "dealers" ? ["admin", "manager", "admin_bhcdcc"] : ["admin", "manager_xddm", "admin_xddm"]).includes(user?.role);
}
function canAssignTab(user, tab) {
  return SALES_TABS.has(tab) && (user?.role === "admin" || user?.role === (tab === "dealers" ? "manager" : "manager_xddm"));
}
function canWriteRow(user, tab, row) {
  if (!canWriteTab(user, tab)) return false;
  return canAssignTab(user, tab) || Boolean(assignedName(row) && assignedName(row) === String(user?.username || "").trim().toLowerCase());
}
function denied() {
  throw Object.assign(new Error("Bạn chỉ được thao tác Bán hàng trong tab và các dòng được phân quyền cho mình."), { statusCode: 403, code: "SALES_SCOPE_FORBIDDEN" });
}
function assertTab(user, tab) {
  if (SALES_TABS.has(tab) && !canWriteTab(user, tab)) denied();
}
function assertRow(user, tab, row) {
  if (SALES_TABS.has(tab) && !canWriteRow(user, tab, row)) denied();
}
// Check the persisted row, never the assignment supplied in a client edit.
function assertRowChange(user, tab, before, after) {
  if (!SALES_TABS.has(tab)) return;
  assertTab(user, tab);
  if (before) assertRow(user, tab, before);
  // Only the transfer command may issue a retry receipt. Ordinary edits must
  // not forge or change who performed a transfer into another assignee's pair.
  if (after && !isDeepStrictEqual(before?.stage_move_receipt ?? null, after.stage_move_receipt ?? null)) denied();
  if (tab === "npp" && after && !isDeepStrictEqual(before?.npp_pair_assignment ?? null, after.npp_pair_assignment ?? null)) denied();
  if (!canAssignTab(user, tab)) {
    const ownName = String(user?.username || "").trim().toLowerCase();
    if (before && after && assignedName(before) !== assignedName(after)) denied();
    if (!before && assignedName(after) && assignedName(after) !== ownName) denied();
  }
  // Reassignment has its own optimistic, atomic command; generic edits may not
  // bypass it, including when the actor is a manager.
  if (before && after && ["assigned_username", "assignedUsername", "assigned_to", "assigned_at", "assigned_by"]
    .some(key => String(before[key] || "") !== String(after[key] || ""))) denied();
}
function assertRowsChange(user, tab, before = [], after = [], id = row => row.id) {
  if (!SALES_TABS.has(tab)) return;
  const previous = new Map(before.map(row => [id(row), row]));
  const next = new Map(after.map(row => [id(row), row]));
  for (const key of new Set([...previous.keys(), ...next.keys()])) {
    const a = previous.get(key), b = next.get(key);
    if (!isDeepStrictEqual(a, b)) assertRowChange(user, tab, a, b);
  }
}
module.exports = { SALES_TABS, canReadRow, readablePlan, canWriteTab, canAssignTab, canWriteRow, assertTab, assertRow, assertRowChange, assertRowsChange };
