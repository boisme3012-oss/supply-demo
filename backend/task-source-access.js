"use strict";

// A source reference grants visibility only. Task writes never update the deal.
const CONTEXTS = Object.freeze({ executing: "Quản lí địa bàn", npp: "NPP", "npp-group": "NPP", dealers: "Đại lý", tenders: "Dự thầu", upcoming: "Sắp dự thầu", planned: "Dự kiến thầu" });
const { groupKey: nppGroupKey } = require("./npp-group-quantity");
const salesAccess = require("./sales-access");
const READER_ROLES = new Set(["admin", "manager", "admin_bhcdcc", "manager_xddm", "admin_xddm"]);
const username = value => String(value || "").trim().toLowerCase();
function fail(message, statusCode = 422) { throw Object.assign(new Error(message), { statusCode }); }
function reference(value, contextLabel) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !["tab", "rowId"].includes(key))
    || typeof value.tab !== "string" || !(value.tab === "cdcc"
      ? ["CDCC", "CDCC chi tiết"].includes(contextLabel)
      : Object.hasOwn(CONTEXTS, value.tab) && CONTEXTS[value.tab] === contextLabel)
    || typeof value.rowId !== "string" || !value.rowId.trim() || value.rowId.length > 1000
    || /[\u0000-\u001f]/.test(value.rowId)) fail("Liên kết dòng nguồn không hợp lệ.");
  return { tab: value.tab, rowId: value.rowId.trim() };
}
function createResolver({ readBusinessPlan, readCdccRows = async () => [], rowId }) {
  // One read per request, and no business read at all for legacy/direct tasks.
  let pending, pendingCdcc;
  return async (source, contextLabel, user, creating = false) => {
    const ref = reference(source, contextLabel);
    if (ref.tab === "cdcc") {
      if (!pendingCdcc) pendingCdcc = Promise.resolve().then(readCdccRows).then(rows => {
        const index = new Map();
        for (const row of rows) index.set(row.key, index.has(row.key) ? null : row);
        return index;
      });
      const row = (await pendingCdcc).get(ref.rowId);
      if (creating && !row) fail("Dòng CDCC đã thay đổi hoặc không còn tồn tại. Hãy mở lại từ màn nguồn.", 409);
      const assignedUsername = username(row?.assignedUsername);
      return { assignedUsername, isAssigned: Boolean(assignedUsername && READER_ROLES.has(user?.role) && assignedUsername === username(user?.username)) };
    }
    if (!pending) pending = Promise.resolve().then(readBusinessPlan).then(plan => {
      const index = new Map();
      const upcomingTransfers = new Map();
      for (const tab of Object.keys(CONTEXTS)) {
        for (const row of plan?.[tab] || []) {
          const id = rowId({ ...row, sourceKey: tab });
          const key = JSON.stringify([tab, id]);
          // Ambiguous legacy identifiers must never grant another account access.
          index.set(key, index.has(key) ? null : row);
          // Follow lineage only while the source remains in the tender module.
          // Moving into sales still ends access to the old tender tasks.
          if (["tenders", "upcoming", "planned"].includes(tab)) {
            const refs = [...(Array.isArray(row.tender_source_refs) ? row.tender_source_refs : []),
              { tab: row.moved_from_tab, rowId: row.moved_from_id }];
            const previousKeys = new Set(refs.filter(ref => ["tenders", "upcoming", "planned"].includes(ref.tab) && ref.rowId)
              .map(ref => JSON.stringify([ref.tab, String(ref.rowId).trim()])));
            for (const previousKey of previousKeys) {
              upcomingTransfers.set(previousKey, upcomingTransfers.has(previousKey) ? null : { key, row });
            }
          }
        }
      }
      const nppGroups = new Map();
      for (const row of plan?.npp || []) {
        const key = nppGroupKey(row);
        if (!nppGroups.has(key)) nppGroups.set(key, []);
        nppGroups.get(key).push(row);
      }
      return { index, upcomingTransfers, nppGroups };
    });
    const { index, upcomingTransfers, nppGroups } = await pending;
    if (ref.tab === "npp-group") {
      const rows = nppGroups.get(ref.rowId) || [];
      if (creating && !rows.length) fail("Cặp NPP – Sản phẩm không còn tồn tại. Hãy mở lại từ màn nguồn.", 409);
      const names = new Set(rows.map(row => username(row.assigned_username || row.assignedUsername || row.assigned_to)));
      const assignedUsername = names.size === 1 ? [...names][0] : "";
      const isAssigned = Boolean(READER_ROLES.has(user?.role) && rows.some(row =>
        salesAccess.canWriteRow(user, "npp", row)));
      if (creating) {
        salesAccess.assertTab(user, "npp");
        salesAccess.assertRow(user, "npp", rows.find(row => salesAccess.canWriteRow(user, "npp", row)) || rows[0]);
      }
      return { assignedUsername, isAssigned };
    }
    const key = JSON.stringify([ref.tab, ref.rowId]);
    let row = index.get(key);
    if (!creating && ["tenders", "upcoming", "planned"].includes(ref.tab) && !index.has(key)) {
      const transfer = upcomingTransfers.get(key);
      if (transfer && index.get(transfer.key) === transfer.row) row = transfer.row;
    }
    if (creating && !row) fail("Dòng nguồn đã thay đổi hoặc không còn tồn tại. Hãy mở lại từ màn nguồn.", 409);
    if (creating && ["executing", "npp"].includes(ref.tab)) salesAccess.assertRow(user, ref.tab, row);
    const assignedUsername = username(row?.assigned_username || row?.assignedUsername || row?.assigned_to);
    return { assignedUsername, isAssigned: Boolean(assignedUsername && READER_ROLES.has(user?.role) && assignedUsername === username(user?.username)) };
  };
}
module.exports = { reference, createResolver, READER_ROLES };
