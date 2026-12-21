"use strict";

const text = value => String(value || "").trim();
const list = value => (Array.isArray(value) ? value : []).filter(item => item && typeof item === "object");
const nameKey = value => text(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/đ/gi, "d").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const identityFields = [
  { field: "active_ingredient", columns: ["Tên hoạt chất", "Ten hoat chat"], key: nameKey },
  { field: "strength", columns: ["Nồng độ - Hàm lượng", "Nong do Ham luong"],
    key: value => text(value).toLowerCase().replace(/,/g, ".").replace(/\s+/g, "") },
  { field: "visa_number", columns: ["Giấy phép lưu hành sản phẩm"],
    key: value => nameKey(value).replace(/ /g, "") }
];
const fieldValue = (record, field, columns) => text(record[field]) ||
  columns.map(column => text(record.raw_source_row?.[column])).find(Boolean) || "";
const memberName = member => fieldValue(member, "brand_name", ["Tên biệt dược", "Ten biet duoc"]);

function importedIdentityConflicts(member, product) {
  // A unique exact name can identify an old Excel row without link metadata,
  // but must not override a conflicting ingredient, strength or registration.
  return identityFields.filter(({ field, columns, key }) => {
    const source = key(fieldValue(member, field, columns));
    const base = key(fieldValue(product, field, columns));
    return source && base && source !== base;
  }).map(({ field }) => field);
}

// This is a read projection of scoped source data. It never writes back to packages.
function buildXddmProductSummary(demo = {}, { catalogsForHospital = hospital => list(hospital.catalogs) } = {}) {
  const rows = [];
  const byId = new Map();
  const byName = new Map();
  for (const product of list(demo.customProducts)) {
    const id = text(product.id || product.product_id);
    if (!id || byId.has(id)) continue;
    const row = {
      id, name: text(product.brand_name || product.name) || "Chưa có tên sản phẩm",
      ingredient: text(product.active_ingredient), strength: text(product.strength),
      hospitals: [], central: [], reviewHospitals: [], reviewCentral: []
    };
    rows.push(row);
    byId.set(id, row);
    const key = nameKey(row.name);
    if (key) byName.set(key, byName.has(key) ? null : { row, product });
  }
  for (const [sourceKey, column] of [["hospitals", "hospitals"], ["centralTenders", "central"]]) {
    const seen = new Set();
    for (const hospital of list(demo[sourceKey])) {
      const hospitalId = text(hospital.id);
      if (!hospitalId) continue;
      for (const catalog of catalogsForHospital(hospital)) {
        const catalogId = text(catalog.id);
        if (!catalogId) continue;
        // Only actual DMSP XÂY DỰNG members count; capability/partner/notes are not membership.
        for (const member of list(catalog.buildRows)) {
          const productId = text(member.source_product_id);
          const named = productId ? null : byName.get(nameKey(memberName(member)));
          const conflicts = named ? importedIdentityConflicts(member, named.product) : [];
          // Explicit IDs remain authoritative, including a deleted/unresolved ID:
          // do not reattach it to a different product just because its name matches.
          const product = productId ? byId.get(productId)
            : named?.row;
          if (!product) continue;
          const target = conflicts.length ? (column === "hospitals" ? "reviewHospitals" : "reviewCentral") : column;
          const key = JSON.stringify([product.id, hospitalId, catalogId, target]);
          if (seen.has(key)) continue;
          seen.add(key);
          product[target].push({
            hospitalId, hospitalName: text(hospital.name) || "Chưa có tên",
            catalogId, catalogName: text(catalog.name || catalog.fileName) || "Danh mục mặc định",
            ...(conflicts.length ? { conflicts } : {})
          });
        }
      }
    }
  }
  const compare = (a, b) => a.localeCompare(b, "vi", { numeric: true, sensitivity: "base" });
  rows.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id));
  for (const row of rows) {
    for (const column of ["hospitals", "central", "reviewHospitals", "reviewCentral"]) {
      row[column].sort((a, b) => compare(a.hospitalName, b.hospitalName) || compare(a.catalogName, b.catalogName));
    }
  }
  return rows;
}

module.exports = { buildXddmProductSummary };
