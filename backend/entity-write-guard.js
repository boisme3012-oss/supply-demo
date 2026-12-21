"use strict";
const { applyRegion } = require("./business-region-policy");
const { isDeepStrictEqual } = require("node:util");

// A last line of defence for legacy whole-table/module writers. Compare the
// SAME entity, never a product name or the app-wide last-updated timestamp.
// This does not infer business correctness or repair historical data.
const UPDATE_FIELDS = ["updated_at", "updatedAt", "manualStatusUpdatedAt"];
const ROW_MODULES = {
  businessPlan: ["executing", "npp", "dealers", "tenders", "upcoming", "planned"],
  inventoryPurchase: ["stock", "purchasePlan"],
  xddmDemo: ["hospitals", "centralTenders", "masterHospitals", "customProducts"]
};
const MAP_MODULES = new Set(["cdccConfigs", "cdccForecastMeta", "cdccAssignments"]);
const rowId = row => String(row?.id || row?.row_id || row?.rowId || row?.key || row?.source_id || "").trim();
const object = value => value && typeof value === "object" && !Array.isArray(value);
const timestamp = value => typeof value === "string" && value.trim() ? Date.parse(value) : NaN;
const businessValue = row => Object.fromEntries(Object.entries(row)
  .filter(([key]) => ![...UPDATE_FIELDS, "__field_lookup"].includes(key)));

// Only persisted server values influence the clock. Never let a future date
// supplied by a browser push the next update into the future.
function serverUpdateTime(before = {}, now = Date.now()) {
  const previous = UPDATE_FIELDS.map(key => timestamp(before[key])).filter(Number.isFinite);
  return new Date(Math.max(now, ...previous.map(value => value + 1))).toISOString();
}

function stampEntityUpdate(before = {}, after = {}, moduleName = "") {
  const updatedAt = serverUpdateTime(before);
  const fields = ["updated_at", "updatedAt"].filter(key => key in before || key in after);
  if (!fields.length) fields.push(["businessPlan", "inventoryPurchase", "products", "cdccConfigs"].includes(moduleName)
    ? "updated_at" : "updatedAt");
  const result = { ...after, ...Object.fromEntries(fields.map(key => [key, updatedAt])) };
  // Updating a note must not change the time of an earlier status decision.
  if ("manualStatusUpdatedAt" in before || "manualStatusUpdatedAt" in after) {
    const statusChanged = ["manualStatus", "manualStatusLabel", "manualStatusUpdatedBy"]
      .some(key => !isDeepStrictEqual(before[key], after[key]));
    if (statusChanged) result.manualStatusUpdatedAt = updatedAt;
    else if ("manualStatusUpdatedAt" in before) result.manualStatusUpdatedAt = before.manualStatusUpdatedAt;
    else delete result.manualStatusUpdatedAt;
  }
  return result;
}

function guardEntityWrites(previousState = {}, patch = {}, stamp = false) {
  const result = { ...patch };
  function compareEntity(before, after, moduleName, collection, id, peers = []) {
    if (!object(after)) return after;
    const exists = object(before);
    before = object(before) ? before : {};
    for (const field of UPDATE_FIELDS) {
      const currentTime = timestamp(before[field]);
      if (!Number.isFinite(currentTime)) continue;
      const incomingTime = timestamp(after[field]);
      if (Number.isFinite(incomingTime) && incomingTime >= currentTime) continue;
      const error = new Error(
        `Không thể lưu bản dữ liệu cũ của dòng ${id}. Dữ liệu trên server đã có mốc cập nhật mới hơn. ` +
        "Hãy giữ lại nội dung đang nhập, tải lại trang và đối chiếu trước khi lưu lại."
      );
      Object.assign(error, {
        statusCode: 409,
        code: "ENTITY_TIMESTAMP_CONFLICT",
        moduleName,
        collection,
        rowId: id,
        timestampField: field,
        currentEntityUpdatedAt: before[field],
        incomingEntityUpdatedAt: after[field] ?? null
      });
      throw error;
    }
    // Catalog IDs are scoped to their parent hospital. Do not compare two
    // hospitals' catalogs simply because their catalog IDs happen to match.
    if (moduleName === "xddmDemo" && Array.isArray(after.catalogs)) {
      after = { ...after, catalogs: compareRows(before.catalogs, after.catalogs, moduleName, `${collection}/${id}/catalogs`) };
    }
    // Inserts/restores/imports and regional moves inherit only the destination region.
    // Shared NPP pickups never assign ownership back to their child deals.
    if (stamp && moduleName === "businessPlan" && collection === "npp" && exists) {
      after = { ...after };
      if (before.npp_pair_assignment) after.npp_pair_assignment = before.npp_pair_assignment;
      else delete after.npp_pair_assignment;
    }
    const regional = moduleName !== "businessPlan" ? after
      : applyRegion(previousState, collection, exists ? before : null, after);
    if (regional !== after) after = stampEntityUpdate(before, regional, moduleName);
    if (!stamp) return after;
    // These rows are saved as part of the already-validated parent/catalog.
    // Do not recurse into historical completedCycles or import snapshots.
    if (moduleName === "xddmDemo") {
      after = { ...after };
      for (const key of ["buildRows", "partnerRows", "expectedRows", "capabilityRows"]) {
        if (!Array.isArray(after[key])) continue;
        const previous = new Map((Array.isArray(before[key]) ? before[key] : []).map(row => [rowId(row), row]));
        after[key] = after[key].map(row => {
          if (!rowId(row)) return row;
          const old = previous.get(rowId(row));
          return old && isDeepStrictEqual(businessValue(old), businessValue(row))
            ? old : stampEntityUpdate(old || {}, row, moduleName);
        });
      }
    }
    // Unchanged rows retain their exact server value/version. Never give a
    // stale client a newer version merely because it resubmits a whole table.
    if (exists && isDeepStrictEqual(businessValue(before), businessValue(after))) return before;
    return stampEntityUpdate(before, after, moduleName);
  }

  function compareRows(beforeRows, afterRows, moduleName, collection) {
    const beforeById = new Map((Array.isArray(beforeRows) ? beforeRows : [])
      .filter(row => rowId(row)).map(row => [rowId(row), row]));
    const peers = new Map(beforeById);
    return (Array.isArray(afterRows) ? afterRows : []).map(after => {
      const id = rowId(after);
      const next = id ? compareEntity(beforeById.get(id), after, moduleName, collection, id, peers.values()) : after;
      if (id) peers.set(id, next);
      return next;
    });
  }

  for (const [moduleName, after] of Object.entries(patch)) {
    const before = previousState[moduleName];
    if (ROW_MODULES[moduleName]) {
      result[moduleName] = { ...after };
      for (const collection of ROW_MODULES[moduleName]) {
        if (Array.isArray(after?.[collection])) result[moduleName][collection] = compareRows(before?.[collection], after[collection], moduleName, collection);
      }
    } else if (moduleName === "products" || moduleName === "notes") {
      result[moduleName] = compareRows(before, after, moduleName, "rows");
    } else if (MAP_MODULES.has(moduleName) && object(after)) {
      result[moduleName] = {};
      for (const [key, value] of Object.entries(after)) {
        result[moduleName][key] = compareEntity(before?.[key], value, moduleName, "entries", key);
      }
    }
  }
  return result;
}

function assertNoEntityTimestampRegression(previousState, patch) {
  guardEntityWrites(previousState, patch);
}

function prepareEntityWrite(previousState, patch, stamp = true) {
  return guardEntityWrites(previousState, patch, stamp);
}

function entityTimeReceipt(state = {}, submitted = {}) {
  const times = row => Object.fromEntries(UPDATE_FIELDS
    .filter(key => typeof row?.[key] === "string").map(key => [key, row[key]]));
  const receipt = {};
  if (Array.isArray(submitted.products)) {
    const ids = new Set(submitted.products.map(rowId));
    receipt.products = Object.fromEntries((state.products || [])
      .filter(row => ids.has(rowId(row))).map(row => [rowId(row), times(row)]));
  }
  for (const moduleName of ["cdccConfigs", "cdccForecastMeta"]) {
    if (!object(submitted[moduleName])) continue;
    receipt[moduleName] = Object.fromEntries(Object.keys(submitted[moduleName])
      .filter(key => object(state[moduleName]?.[key]))
      .map(key => [key, times(state[moduleName][key])]));
  }
  return receipt;
}

// Return committed rows/versions, not pre-write drafts, after archive/restore.
function committedMutationData(prepared = {}, state = {}) {
  const result = { ...prepared };
  for (const key of ["businessPlan", "inventoryPurchase", "notes"]) {
    if (key in prepared && key in state) result[key] = state[key];
  }
  if (prepared.restoredNote) {
    result.restoredNote = state.notes?.find(note => note.id === prepared.restoredNote.id) || prepared.restoredNote;
  }
  return result;
}

module.exports = { assertNoEntityTimestampRegression, prepareEntityWrite, serverUpdateTime, stampEntityUpdate, entityTimeReceipt, committedMutationData };
