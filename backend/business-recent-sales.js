"use strict";

// Same ordering/date fallback as the Sales column. A snapshot carries only
// these three display entries; it never joins deals by product/customer name.
function recentBusinessSalesEntries(row = {}, limit = 3) {
  return (Array.isArray(row.sales_records) ? row.sales_records : [])
    .map((record, index) => {
      const recordedAt = record.created_at || record.recorded_at || record.updated_at || record.sold_date || record.date || "";
      const timestamp = Date.parse(recordedAt);
      return { record, index, recordedAt, timestamp: Number.isFinite(timestamp) ? timestamp : 0 };
    })
    .sort((a, b) => b.timestamp - a.timestamp || b.index - a.index)
    .slice(0, Math.max(0, Number(limit) || 0))
    .map(({record, recordedAt}) => ({ recordedAt, quantity: record.quantity ?? record.sold_quantity ?? record.qty }));
}

module.exports = { recentBusinessSalesEntries };
