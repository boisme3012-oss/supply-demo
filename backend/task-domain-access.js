"use strict";
function xddmDomain(row) {
  return row?.sourceRef
    ? ["executing", "npp", "npp-group"].includes(row.sourceRef.tab)
    : ["Quản lí địa bàn", "NPP"].includes(row?.context?.contextLabel);
}
function canWrite(row, user) {
  return (xddmDomain(row) ? ["admin", "manager_xddm", "admin_xddm"] : ["admin", "manager", "admin_bhcdcc"]).includes(user?.role);
}
function canViewDomain(row, user) {
  return !["manager_xddm", "admin_xddm"].includes(user?.role) || xddmDomain(row);
}
function assertWrite(row, user) {
  if (!canWrite(row, user)) throw Object.assign(new Error("Bạn chỉ được xem công việc thuộc nhóm này."), { statusCode: 403 });
}
module.exports = { xddmDomain, canWrite, canViewDomain, assertWrite };
