"use strict";
const sales = require("./sales-access");
const { readableQuantities } = require("./npp-group-quantity");

// Apply the same scope to legacy snapshots and mutation receipts as to GETs.
// Keep partial-tab envelopes partial, and never mutate the persisted snapshot.
function scopePayload(payload, user) {
  if (user?.role !== "admin_xddm" || !payload || typeof payload !== "object") return payload;
  const result = { ...payload };
  if (payload.businessPlan) result.businessPlan = sales.readablePlan(payload.businessPlan, user);
  if (Array.isArray(payload.archive?.sales)) {
    result.archive = { ...payload.archive, sales: payload.archive.sales.filter(entry =>
      sales.SALES_TABS.has(entry.source_tab) && sales.canReadRow(user, entry.source_tab, entry.record)) };
  }
  if (Array.isArray(payload.businessNppGroupQuantities)) {
    const rows = [...(result.businessPlan?.npp || []), ...(result.archive?.sales || [])
      .filter(entry => entry.source_tab === "npp").map(entry => entry.record)];
    result.businessNppGroupQuantities = readableQuantities(payload, rows);
  }
  // Optimistic-conflict responses must not disclose a guessed foreign row ID.
  const tab = payload.tab || payload.businessPlanTab;
  if (sales.SALES_TABS.has(tab)) {
    if (payload.currentRow && !sales.canReadRow(user, tab, payload.currentRow)) result.currentRow = null;
    if (Array.isArray(payload.currentRows)) result.currentRows = payload.currentRows.filter(row => sales.canReadRow(user, tab, row));
  }
  return result;
}

module.exports = { scopePayload };
