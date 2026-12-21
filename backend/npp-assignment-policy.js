"use strict";

// Shared pickup identity only. Ownership belongs to regional deals, not this pair.
function groupKey(row = {}) {
  const name = value => String(value || "").normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("vi");
  return JSON.stringify([name(row.product_name || row.product), name(row.unit || row.partner)]);
}

module.exports = { groupKey };
