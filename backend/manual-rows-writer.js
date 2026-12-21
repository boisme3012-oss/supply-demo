"use strict";
const { isDeepStrictEqual } = require("node:util");
const { prepareEntityWrite, serverUpdateTime } = require("./entity-write-guard");

// Manual creation appends only the submitted rows to the local snapshot.
// A retry uses the same row IDs and cannot create a second copy.
function createManualRowsWriter({ readState, patchState, prepare, audit }) {
  return async function write(moduleName, payload, stateId, dbTarget) {
    if (!["businessPlan", "inventoryPurchase"].includes(moduleName)) throw new Error("Unsupported manual row module");
    function mutation(before) {
      const { tab, rows } = prepare(moduleName, payload, before);
      const current = before[moduleName]?.[tab] || [];
      const ids = new Set();
      const comparable = row => Object.fromEntries(Object.entries(row).filter(([key]) => !["updated_at", "updatedAt", "__field_lookup"].includes(key)));
      const additions = [];
      for (const row of rows) {
        if (!row.id || ids.has(row.id)) throw Object.assign(new Error("Mã dòng bị thiếu hoặc trùng."), { statusCode: 400 });
        ids.add(row.id);
        const existing = current.find(item => item.id === row.id);
        if (existing && !isDeepStrictEqual(comparable(existing), comparable(row))) {
          throw Object.assign(new Error("Dòng này đã được lưu với nội dung khác. Vui lòng kiểm tra dữ liệu mới nhất."), {
            statusCode: 409, code: "MANUAL_CREATE_CONFLICT", rowId: row.id, currentRow: existing, tab
          });
        }
        if (!existing) additions.push(row);
      }
      if (!additions.length) return { tab, ids, patch: {} };
      const patch = prepareEntityWrite(before, { [moduleName]: { ...before[moduleName], [tab]: [...additions, ...current] } });
      patch.updatedAt = serverUpdateTime(before);
      if (moduleName === "businessPlan") patch.businessPlanUpdatedAt = { ...before.businessPlanUpdatedAt, [tab]: patch.updatedAt };
      return { tab, ids, patch };
    }
    let before, after, result;
    {
      before = await readState(stateId, dbTarget);
      result = mutation(before);
      after = Object.keys(result.patch).length ? await patchState(result.patch,
        { preserveNonEmpty: false, stampEntityWrites: false }, stateId, dbTarget) : before;
    }
    return { persisted: true, tab: result.tab, updatedRows: after[moduleName][result.tab].filter(row => result.ids.has(row.id)),
      updatedAt: after.updatedAt, changed: Object.keys(result.patch).length > 0 };
  };
}
module.exports = { createManualRowsWriter };
