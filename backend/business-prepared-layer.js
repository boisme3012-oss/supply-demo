"use strict";

const { view: regionAssignmentView } = require("./business-region-assignment");
const { createHash } = require("node:crypto");
const { prepareSalesProgress } = require("./business-sales-progress");
const { readableQuantities, groupKey: nppGroupKey } = require("./npp-group-quantity");

function writableNppGroups(state, visibleRows, user) {
  const keys = [...new Set((visibleRows || []).map(nppGroupKey))];
  if (["admin", "manager_xddm"].includes(user.role)) return keys;
  if (user.role !== "admin_xddm") return [];
  const allowed = new Set((state.businessPlan?.npp || []).filter(row =>
    require("./sales-access").canWriteRow(user, "npp", row)).map(nppGroupKey));
  return keys.filter(key => allowed.has(key));
}

// A read model for all Business tabs. Never a write-back source: commands
// validate their row versions against the stored data.
function createBusinessPreparedLayer({ readState,
  userFromRequest, readablePlan, summarizePlan, rowId = row => String(row.id || row.row_id || row.key || row.source_id || "") }) {
  const cache = new Map();
  const pending = new Map();
  const day = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
  const revision = (version, user) => createHash("sha256")
    .update(JSON.stringify(["npp-region-upward-v1", 9, version, day(), user.username, user.role])).digest("hex");

  async function read(req, { stateId, dbTarget, ifRevision = "" }) {
    let state, version, meta;

    state = await readState(stateId, dbTarget);
    // File mode also notices direct fixture/file replacements without relying
    // on a caller-supplied timestamp.
    version = createHash("sha256").update(JSON.stringify([
      state.businessPlan, state.businessRegionAssignments, state.businessNppGroupQuantities, state.businessNppGroupDeletionVersions, state.products, state.inventoryPurchase?.purchasePlan, state.authUsers
    ])).digest("hex");
    meta = { authUsers: state.authUsers, updatedAt: state.updatedAt, version };
    const user = userFromRequest(req, meta);
    const initialRevision = revision(meta.version, user);
    if (ifRevision === initialRevision) {
      return { preparedVersion: 1, preparedRevision: initialRevision, notModified: true, updatedAt: meta.updatedAt || "" };
    }
    const key = JSON.stringify([dbTarget, stateId, user.username, user.role, initialRevision]);
    if (cache.has(key)) return cache.get(key);
    if (pending.has(key)) return pending.get(key);
    const work = (async () => {

      // Recheck auth and scope using the exact snapshot that supplied the rows.
      const snapshotUser = userFromRequest(req, state);
      const businessPlan = readablePlan(state.businessPlan, snapshotUser);
      const payload = {
        preparedVersion: 1,
        preparedRevision: revision(version || meta.version, snapshotUser),
        businessPlan,
        regionAssignment: regionAssignmentView(state, snapshotUser),
        // Assignment menus need the live directory on every fresh page load.
        // Project display fields explicitly; never include account credentials.
        assignmentUsers: (Array.isArray(state.authUsers) ? state.authUsers : [])
          .filter(user => user?.username && user.role !== "qldb" && !String(user.username).toLowerCase().startsWith("qldb."))
          .map(user => ({ username: user.username, role: user.role, displayName: user.displayName || user.username })),
        // Shared pickups belong to a whole NPP/product pair. A regional staff
        // member with any assigned deal may update pickups; other deals keep their owners.
        nppWritableGroups: writableNppGroups(state, businessPlan.npp, snapshotUser),
        nppGroupQuantities: readableQuantities(state, businessPlan.npp),
        salesProgress: prepareSalesProgress(businessPlan, rowId, day()),
        businessPlanSummary: summarizePlan(businessPlan),
        products: Array.isArray(state.products) ? state.products : [],
        purchasePlan: state.purchasePlan || state.inventoryPurchase?.purchasePlan || [],
        updatedAt: state.updatedAt || ""
      };
      // Do not publish a snapshot read after a concurrent write under the older
      // revision's cache key. The next reader will use that newer revision.
      if (payload.preparedRevision === initialRevision) {
        cache.set(key, payload);
        while (cache.size > 12) cache.delete(cache.keys().next().value);
      }
      return payload;
    })().finally(() => pending.delete(key));
    pending.set(key, work);
    return work;
  }
  return { read };
}

module.exports = { createBusinessPreparedLayer, writableNppGroups };
