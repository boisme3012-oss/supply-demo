"use strict";
// Exact normalized region, never a province prefix or a partner/product key.
const regionKey = value => String(value || "").normalize("NFC").trim().toLocaleLowerCase("vi")
  .replace(/[–—−]/g, "-").replace(/\s*-\s*/g, "-").replace(/\s+/g, " ");
const TABS = ["executing", "npp"];
// Do not reactivate pre-pair NPP rules; only an explicit new regional decision is authoritative.
const activeRule = rule => TABS.includes(rule.tab) && (rule.tab !== "npp" || rule.scope === "region-deals-v1");
function assign(row, username, by, at) {
  const next = { ...row };
  delete next.npp_pair_assignment;
  return { ...next, assigned_username: username,
    ...("assignedUsername" in row ? { assignedUsername: username } : {}),
    ...("assigned_to" in row ? { assigned_to: username } : {}),
    assigned_by: username ? by : "", assigned_at: username ? at : "" };
}
function applyRegion(state, tab, before, row) {
  if (!TABS.includes(tab) || (before && regionKey(before.region) === regionKey(row.region))) return row;
  const key = regionKey(row.region);
  const rule = (state.businessRegionAssignments || []).find(item => activeRule(item) && item.tab === tab && item.regionKey === key);
  if (rule) {
    // Deleted / changed-role accounts cannot silently receive new work.
    const recipient = (state.authUsers || []).find(user => user.username === rule.username && ["admin_xddm", "manager_xddm"].includes(user.role));
    return assign(row, recipient ? rule.username : "", rule.by, new Date().toISOString());
  }
  // Moving an existing deal to another region must not carry the old region's owner.
  return before ? assign(row, "", "", "") : row;
}
module.exports = { regionKey, TABS, activeRule, assign, applyRegion };
