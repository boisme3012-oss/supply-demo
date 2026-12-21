"use strict";

const { groupKey, deletionVersionKey } = require("./npp-group-quantity");
const { pickupsFor, pickupTotal } = require("./npp-pickups");
const { serverUpdateTime } = require("./entity-write-guard");
const { assertRow } = require("./sales-access");

const supplierName = row => String(row.unit || row.partner || "").trim();
const supplierFields = name => ({ unit: name, partner: name });

function nppGroupIdentityChanged(before, after) {
  return groupKey(before) !== groupKey(after) ||
    supplierName(before) !== supplierName(after);
}

function supplierRenameDestination(fromKey, row) {
  const toKey = groupKey(row);
  const [product, supplier] = JSON.parse(fromKey);
  const [nextProduct, nextSupplier] = JSON.parse(toKey);
  if (!product || !supplier || !nextSupplier || product !== nextProduct) return null;
  return { key: toKey, name: supplierName(row), product: String(row.product_name || row.product).trim() };
}

function mergePickupLists(records, kind) {
  const lists = records.map(record => pickupsFor(record, kind));
  const reserved = new Set(lists.flatMap(list => list.map(pickup => pickup.id)).filter(Boolean));
  const seen = new Set();
  return lists.flatMap((list, recordIndex) => list.map((pickup, pickupIndex) => {
    let id = pickup.id;
    // Pickup IDs identify entries inside their original pair. Preserve both
    // entries on collisions, including the old undated "legacy" placeholder.
    if (!id || seen.has(id)) {
      const identity = JSON.stringify([records[recordIndex].groupKey, kind, pickupIndex, id || ""]);
      id = `pickup-merge-${deletionVersionKey(identity).slice(0, 32)}`;
      while (reserved.has(id)) id = `pickup-merge-${deletionVersionKey(id).slice(0, 32)}`;
      reserved.add(id);
    }
    seen.add(id);
    const quantity = pickup.deleted_at ? pickup.quantity : Number(pickup.quantity);
    return id === pickup.id && quantity === pickup.quantity ? pickup : { ...pickup, id, quantity };
  }));
}

function groupRecordVersion(state, records, key) {
  return records.reduce((latest, record) => serverUpdateTime(record, Date.parse(latest)),
    serverUpdateTime({ updatedAt: state.updatedAt, updated_at: state.businessNppGroupDeletionVersions?.[deletionVersionKey(key)] }));
}

function renameNppQuantities(state, renames, user) {
  const original = state.businessNppGroupQuantities || [];
  const oldByKey = new Map(original.map(record => [record.groupKey, record]));
  const moved = new Map();
  const destinations = new Map([...renames.values()].map(destination => [destination.key, destination]));
  const untouched = original.filter(record => {
    const target = renames.get(record.groupKey)?.key || record.groupKey;
    if (!destinations.has(target)) return true;
    if (!moved.has(target)) moved.set(target, []);
    moved.get(target).push(record);
    return false;
  });
  const groups = [...moved].map(([key, records]) => {
    // Keep the destination's identifiers and group metadata when merging.
    const destination = records.findIndex(record => record.groupKey === key);
    if (destination > 0) records.unshift(...records.splice(destination, 1));
    const previousDestination = oldByKey.get(key);
    const baselines = previousDestination && !records.includes(previousDestination) ? [...records, previousDestination] : records;
    const metadata = records.reduceRight((merged, source) => ({ ...merged, ...source }), {});
    const target = destinations.get(key);
    const record = {
      ...metadata, groupKey: key, npp: target.name, product: metadata.product || target.product,
      updated_at: groupRecordVersion(state, baselines, key), updated_by: user?.username || records[0].updated_by
    };
    if (records.length === 1) return record;
    const pickups = mergePickupLists(records, "actual");
    const planned_pickups = mergePickupLists(records, "planned");
    return { ...record, pickups, planned_pickups, quantity: pickupTotal(pickups), planned_quantity: pickupTotal(planned_pickups) };
  });
  const versions = { ...state.businessNppGroupDeletionVersions };
  for (const [fromKey, { key }] of renames) {
    if (fromKey !== key) {
      const previous = oldByKey.get(fromKey);
      versions[deletionVersionKey(fromKey)] = groupRecordVersion(state, previous ? [previous] : [], fromKey);
    }
  }
  return { businessNppGroupQuantities: [...untouched, ...groups], businessNppGroupDeletionVersions: versions };
}

function prepareNppGroupRename(state, nextRows, { idOf, user, editedRowId = "", mode = "" } = {}) {
  const currentRows = state.businessPlan.npp;
  const oldById = new Map(currentRows.map(row => [idOf(row), row]));
  const oldEdited = oldById.get(editedRowId);
  const nextEdited = nextRows.find(row => idOf(row) === editedRowId);
  const fromKey = oldEdited ? groupKey(oldEdited) : "";
  const renames = new Map();

  if (mode === "rename-group" && oldEdited && nextEdited) {
    const destination = supplierRenameDestination(fromKey, nextEdited);
    if (!destination) {
      throw Object.assign(new Error("Đổi tên cả nhóm cần giữ nguyên sản phẩm và có tên NPP cũ, tên NPP mới."), { statusCode: 422 });
    }
    renames.set(fromKey, destination);
  } else {
    const nextById = new Map(nextRows.map(row => [idOf(row), row]));
    const destinations = new Map();
    // A new deal still using the old pair makes an automatic rename ambiguous.
    const newKeys = new Set(nextRows.filter(row => !oldById.has(idOf(row))).map(groupKey));
    for (const old of currentRows) {
      const key = groupKey(old);
      if (newKeys.has(key) || (key === fromKey && mode === "move-deal")) continue;
      const next = nextById.get(idOf(old));
      const destination = next && supplierRenameDestination(key, next);
      const prior = destinations.get(key);
      if (!destination || (destinations.has(key) && (
        prior?.key !== destination.key || (key === destination.key && prior.name !== destination.name)
      ))) {
        destinations.set(key, null);
        continue;
      }
      const changed = Boolean(prior?.changed || supplierName(old) !== destination.name);
      destinations.set(key, { ...(prior || destination), changed });
    }
    for (const [key, destination] of destinations) {
      if (destination?.changed) renames.set(key, destination);
    }
  }

  if (!renames.size) return { nextRows, patch: {}, renamedKeys: [] };
  nextRows = nextRows.map(row => {
    const previous = oldById.get(idOf(row));
    const destination = previous && renames.get(groupKey(previous));
    if (!destination) return row;
    if (user) assertRow(user, "npp", previous);
    const fields = supplierFields(destination.name);
    if (row.unit === fields.unit && row.partner === fields.partner) return row;
    return { ...row, ...fields };
  });

  const patch = renameNppQuantities(state, renames, user);
  const archived = state.archive?.sales || [];
  let changedArchive = false;
  const sales = archived.map(entry => {
    if (entry.source_tab !== "npp" || !entry.record) return entry;
    const destination = renames.get(groupKey(entry.record));
    if (!destination) return entry;
    if (user) assertRow(user, "npp", entry.record);
    changedArchive = true;
    return { ...entry, record: { ...entry.record, ...supplierFields(destination.name) } };
  });
  if (changedArchive) patch.archive = { ...state.archive, sales };
  return { nextRows, patch, renamedKeys: [...new Set([...renames.keys(), ...[...renames.values()].map(value => value.key)])] };
}

module.exports = { nppGroupIdentityChanged, prepareNppGroupRename };
