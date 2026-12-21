"use strict";

const { createHash } = require("node:crypto");
const { prepareStockHistories } = require("./inventory-stock-history");

// A read model for both Inventory tabs. Never a write-back source: commands
// validate their row versions against the stored data.
function createInventoryPreparedLayer({ readState,
  userFromRequest, readablePlan, normalizeInventory }) {
  const cache = new Map();
  const pending = new Map();
  const day = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
  const revision = (version, user) => createHash("sha256")
    .update(JSON.stringify(["inventory", 2, version, day(), user.username, user.role])).digest("hex");

  async function read(req, { stateId, dbTarget, ifRevision = "" }) {
    let state, version, meta;

    state = await readState(stateId, dbTarget);
    // File mode also notices direct fixture/file replacements without relying
    // on a caller-supplied timestamp.
    version = createHash("sha256").update(JSON.stringify([
      state.inventoryPurchase, state.products, state.businessPlan, state.authUsers,
      state.archive?.sales, state.businessNppGroupQuantities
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
      const sourceProducts = Object.entries(businessPlan).flatMap(([tabName, rows]) => {
        const names = new Set(rows.map(row => String(row.product_name || "").replace(/\s+/g, " ").trim())
          .filter(name => name && !/^\(?\d{1,3}\)?$/.test(name)));
        return [...names].map(name => ({ name, tabName }));
      });
      const payload = {
        preparedVersion: 1,
        preparedRevision: revision(version || meta.version, snapshotUser),
        inventoryPurchase: normalizeInventory(state.inventoryPurchase),
        // Index all lots in one pass through effective deductions, once per
        // account/revision. Opening a popup never rebuilds the sales joins.
        stockHistory: prepareStockHistories(state, snapshotUser),
        sourceProducts,
        products: Array.isArray(state.products) ? state.products : [],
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

module.exports = { createInventoryPreparedLayer };
