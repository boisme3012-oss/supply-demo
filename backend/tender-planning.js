"use strict";

const PLANNED_STATUS = "Dự kiến thầu";
const isPlanned = row => String(row?.status || row?.tender_status || "").normalize("NFC").trim().toLocaleLowerCase("vi") === PLANNED_STATUS.toLocaleLowerCase("vi");

// Reclassify legacy rows without changing IDs, timestamps, assignments or CDCC
// identity. Repeated reads/migrations never duplicate or discard a source row.
function migratePlan(plan = {}, rowId = row => String(row.id || row.row_id || row.key || row.source_id || "")) {
  const upcoming = Array.isArray(plan.upcoming) ? plan.upcoming : [];
  const legacy = upcoming.filter(isPlanned);
  if (!legacy.length) return plan;
  const migrated = legacy.map(row => ({
    ...row,
    status: PLANNED_STATUS,
    planning_legacy_source_tab: "upcoming",
    tender_source_refs: [
      ...(Array.isArray(row.tender_source_refs) ? row.tender_source_refs : []),
      { tab: "upcoming", rowId: rowId({ ...row, sourceKey: "upcoming" }) }
    ]
  }));
  return { ...plan, upcoming: upcoming.filter(row => !isPlanned(row)),
    planned: [...(Array.isArray(plan.planned) ? plan.planned : []), ...migrated] };
}

function assertStatuses(tab, rows) {
  for (const row of rows) {
    if (tab === "planned" && row.status !== PLANNED_STATUS) {
      throw Object.assign(new Error("Tab Dự kiến thầu chỉ có tình trạng Dự kiến thầu."), { statusCode: 422 });
    }
    if (tab === "upcoming" && isPlanned(row)) {
      throw Object.assign(new Error("Hãy chuyển dòng có tình trạng Dự kiến thầu sang tab Dự kiến thầu."), { statusCode: 422 });
    }
  }
}

module.exports = { PLANNED_STATUS, isPlanned, migratePlan, assertStatuses };
