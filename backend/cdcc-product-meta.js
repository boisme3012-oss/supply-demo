"use strict";

function createCdccProductMetaWriter({ readState, patchState, prepare, receipt, audit }) {
  return async function write(payload, req, stateId, dbTarget) {
    const measure = req.cdccMetaTiming?.measure || (async (_stage, work) => work());
    const before = await measure("read", () => readState(stateId, dbTarget));
    const mutation = await measure("prepare", () => prepare(before, payload, req));
    const after = mutation.changed ? await measure("update", () => patchState(mutation.patch,
      { preserveNonEmpty: false, stampEntityWrites: false, cdccLifecycleCleanup: false }, stateId, dbTarget)) : before;
    return measure("snapshot", () => receipt(after, mutation));
  };
}

module.exports = { createCdccProductMetaWriter };
