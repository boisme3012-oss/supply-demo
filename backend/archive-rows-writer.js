"use strict";
const { committedMutationData } = require("./entity-write-guard");

function createArchiveRowsWriter({ readState, patchState,
  prepare }) {
  function preparePatch(kind, payload, state) {
    const { prepared, user } = prepare(kind, payload, state);
    const patch = kind === "businessPlan"
      ? { businessPlan: prepared.businessPlan, businessPlanUpdatedAt: {
          ...state.businessPlanUpdatedAt, [prepared.tab]: prepared.updatedAt },
          archive: prepared.archive, salesApprovals: prepared.salesApprovals }
      : { inventoryPurchase: prepared.inventoryPurchase, archive: prepared.archive };
    return { prepared, user, patch };
  }
  return async function write(kind, payload, stateId, dbTarget) {
    const before = await readState(stateId, dbTarget);
    const { prepared, user, patch } = preparePatch(kind, payload, before);
    const state = await patchState(patch, { preserveNonEmpty: false, requireFresh: true,
      baseUpdatedAt: before.updatedAt || "" }, stateId, dbTarget);
    return { ...committedMutationData(prepared, state), user, updatedAt: state.updatedAt };
  };
}
module.exports = { createArchiveRowsWriter };
