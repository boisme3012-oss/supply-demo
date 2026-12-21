"use strict";

const XDDM_MODULES = new Set(["xddm", "xddmDemo", "xddmNotifications"]);
const HOSPITAL_COLLECTIONS = new Set(["hospitals", "centralTenders", "masterHospitals"]);
const CATALOG_COLLECTIONS = new Set(["hospitalCatalogs", "centralTenderCatalogs"]);
const text = value => typeof value === "string" ? value.trim() : "";
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const listScope = value => ({ central: "centralTenders", centralTenders: "centralTenders", hospitals: "hospitals", dashboard: "masterHospitals", master: "masterHospitals", masterHospitals: "masterHospitals" }[text(value)] || "");
const parentScope = collection => ({ hospitalCatalogs: "hospitals", centralTenderCatalogs: "centralTenders" }[collection] || collection);

// Small identities only: the list must not download catalogs or rebuild XDDM tables.
// Hospital names are independent from context.products (which may be empty).

function activityRecordHospitalRefs(value, collection = "") {
  const row = object(value);
  const scope = listScope(row.listType) || (HOSPITAL_COLLECTIONS.has(parentScope(collection)) ? parentScope(collection) : "");
  const key = text(row.hospitalId || row.hospital_id) || (HOSPITAL_COLLECTIONS.has(collection) ? text(row.id) : "");
  const name = text(row.hospitalName || row.hospital_name) || (HOSPITAL_COLLECTIONS.has(collection) ? text(row.name || row.fileName) : "");
  return key || name ? [{ ...(key ? { key } : {}), ...(name ? { name } : {}), ...(scope ? { listType: scope } : {}) }] : [];
}

function createActivityHospitalResolver(getCollections, getNotifications = () => []) {
  let index;
  return (ref, moduleName) => {
    if (!index) {
      index = new Map();
      const add = (key, refs) => {
        const previous = index.get(key);
        index.set(key, previous && JSON.stringify(previous) !== JSON.stringify(refs) ? [] : refs);
      };
      for (const [collection, rows] of Object.entries(getCollections() || {})) {
        if (!HOSPITAL_COLLECTIONS.has(collection) && !CATALOG_COLLECTIONS.has(collection)) continue;
        for (const row of Array.isArray(rows) ? rows : []) {
          const id = text(row.__auditKey || row.id);
          if (!id) continue;
          const refs = activityRecordHospitalRefs(row, collection);
          add(`${collection}::${id}`, refs);
          if (HOSPITAL_COLLECTIONS.has(collection)) add(`*::${id}`, refs);
        }
      }
      for (const row of getNotifications() || []) {
        if (text(row.id)) add(`notifications::${row.id}`, activityRecordHospitalRefs(row));
      }
    }
    if (text(ref.key)) {
      const scope = listScope(ref.listType) || (HOSPITAL_COLLECTIONS.has(parentScope(ref.collection)) ? parentScope(ref.collection) : "*");
      return index.get(`${scope}::${ref.key}`) || [];
    }
    const id = text(ref.recordId), collection = text(ref.collection);
    if (moduleName === "xddmNotifications") return index.get(`notifications::${id}`) || [];
    const found = index.get(`${collection}::${id}`);
    if (found) return found;
    // Known audit catalog keys encode hospitalId::catalogId. This fallback also
    // works after the catalog is deleted, without guessing a hospital by name.
    if (CATALOG_COLLECTIONS.has(collection) && id.includes("::")) return index.get(`${parentScope(collection)}::${id.split("::")[0]}`) || [];
    return [];
  };
}

function activityHospitalsForLog(row = {}, resolve = () => []) {
  const refs = Array.isArray(row.hospital_refs) ? row.hospital_refs : [];
  const items = new Map();
  const recordedKeys = new Set(refs.filter(ref => text(ref?.name)).map(ref => `${listScope(ref.listType) || parentScope(ref.collection) || ""}::${text(ref.key)}`));
  let unresolved = false;
  for (const ref of refs) {
    if (!ref || typeof ref !== "object") continue;
    if (text(ref.name)) { items.set(ref.name.trim(), { name: ref.name.trim(), fromCurrentState: false }); continue; }
    if (text(ref.key) && recordedKeys.has(`${listScope(ref.listType) || parentScope(ref.collection) || ""}::${text(ref.key)}`)) continue;
    if (!text(ref.key) && !text(ref.recordId)) continue;
    const current = resolve(ref, row.module_name).filter(item => text(item.name));
    if (!current.length) unresolved = true;
    for (const item of current) if (!items.has(item.name)) items.set(item.name, { name: item.name, fromCurrentState: true });
  }
  return { items: [...items.values()].sort((a, b) => a.name.localeCompare(b.name, "vi")), unresolved, truncated: row.products_truncated === true };
}

module.exports = { XDDM_MODULES, activityRecordHospitalRefs, createActivityHospitalResolver, activityHospitalsForLog };
