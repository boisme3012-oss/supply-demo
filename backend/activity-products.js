"use strict";

const { parseCdccActivityKey } = require("./activity-cdcc");
const { XDDM_MODULES, activityRecordHospitalRefs } = require("./activity-hospitals");

const CDCC_PRODUCT_MODULES = ["cdccConfigs", "cdccForecasts", "cdccForecastMeta", "cdccSalesHistory", "cdccAssignments"];

const RECORD_PRODUCT_MODULES = ["products", "businessPlan", "sales", "tenders", "inventoryPurchase", "archive", "xddmDemo", "xddm", "salesApprovals", "notes", "settingsImportLogs"];

// Project only distinct product identities, not the full before/after snapshots.
// 80 changed forecast cells for one product become one reference in the list.
// This also reads removed entries so deleted forecasts/products remain identifiable.

const text = value => typeof value === "string" ? value.trim() : "";
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const catalogCollection = (moduleName, collection) => moduleName === "products" || ["products", "customProducts"].includes(collection);
const productName = (row, catalog = false) => text(catalog
  ? row.brand_name || row.standard_name || row.raw_product_name || row.productName || row.product_name || row.name
  : row.productName || row.product_name || (typeof row.product === "string" ? row.product : ""));
const productKey = row => text(row.productKey || row.product_key || row.product_id || row.productId || row.productCode || row.product_code);
const identity = row => text(row.__auditKey || row.id || row.row_id || row.rowId || row.record_id || row.product_id || row.productKey);
const uniqueRefs = refs => [...new Map(refs.filter(ref => ref.key || ref.name).map(ref => [JSON.stringify(ref), ref])).values()];

// Only traverse known product-bearing structures, never search note text, user
// names, arbitrary JSON or the entire request's unchanged product catalog.
const containers = ["record", "product", "target", "proposed", "products", "rows", "buildRows", "partnerRows", "expectedRows", "capabilityRows"];
function activityRecordProductRefs(value, { moduleName = "", collection = "", against } = {}) {
  const refs = [];
  const visit = (input, previous, catalog) => {
    if (Array.isArray(input)) {
      const oldRows = Array.isArray(previous) ? previous : [];
      const byId = new Map(oldRows.map(row => [identity(object(row)), row]).filter(([id]) => id));
      input.forEach((row, index) => {
        const prior = identity(object(row)) ? byId.get(identity(row)) : oldRows[index];
        if (previous !== undefined && JSON.stringify(row) === JSON.stringify(prior)) return;
        visit(row, prior, catalog);
      });
      return;
    }
    const row = object(input), old = object(previous);
    const key = catalog ? identity(row) || productKey(row) : productKey(row);
    const name = productName(row, catalog);
    if (key || name) refs.push({ ...(key ? { key } : {}), ...(name ? { name } : {}) });
    for (const field of containers) {
      if (!row[field] || typeof row[field] !== "object") continue;
      if (previous !== undefined && JSON.stringify(row[field]) === JSON.stringify(old[field])) continue;
      visit(row[field], old[field], field === "product" || field === "products" || (field === "record" && catalog));
    }
  };
  visit(value, against, catalogCollection(moduleName, collection));
  return uniqueRefs(refs);
}

function attachActivityProductContexts(diff, beforeCollections, afterCollections, moduleName, recordId) {
  for (const collection of diff.collections) {
    const index = rows => new Map((rows || []).map((row, i) => [row?.__auditKey || recordId(row, i, collection.collection), row]));
    const before = index(beforeCollections[collection.collection]), after = index(afterCollections[collection.collection]);
    const context = (row, previous) => {
      // An archived wrapper's ID identifies the archive, not the product.
      const source = moduleName === "archive" && collection.collection === "products" ? object(row).record || row : row;
      const old = moduleName === "archive" && collection.collection === "products" && previous ? object(previous).record || previous : previous;
      return { products: activityRecordProductRefs(source, { moduleName, collection: collection.collection, against: old }),
        ...(XDDM_MODULES.has(moduleName) ? { hospitals: activityRecordHospitalRefs(source, collection.collection) } : {}) };
    };
    collection.added.forEach(item => { item.context = context(after.get(item.id)); });
    collection.removed.forEach(item => { item.context = context(before.get(item.id)); });
    collection.updated.forEach(item => {
      item.beforeContext = context(before.get(item.id), after.get(item.id));
      item.afterContext = context(after.get(item.id), before.get(item.id));
    });
  }
  return diff;
}

function createActivityRecordProductResolver(getCollections, recordId) {
  const indexes = new Map();
  return (ref, moduleName) => {
    const module = ref.lookupModule || ({ sales: "businessPlan", tenders: "businessPlan", xddm: "xddmDemo" }[moduleName] || moduleName);
    if (!RECORD_PRODUCT_MODULES.includes(module)) return { refs: [], found: true };
    if (!indexes.has(module)) {
      const index = new Map();
      for (const [collection, rows] of Object.entries(getCollections(module) || {})) {
        for (const [i, row] of (Array.isArray(rows) ? rows : []).entries()) {
          const id = text(row?.__auditKey || recordId(row, i, collection));
          if (!id) continue;
          // Old XDDM array fingerprints cannot identify which nested product
          // changed. Do not substitute every product currently in that catalog.
          const value = module === "xddmDemo" && !catalogCollection(module, collection)
            ? Object.fromEntries(Object.entries(object(row)).filter(([key]) => !containers.includes(key)))
            : module === "archive" && collection === "products" ? row.record || row : row;
          const refs = activityRecordProductRefs(value, { moduleName: module, collection });
          for (const key of [`${collection}::${id}`, `*::${id}`]) {
            const current = index.get(key);
            index.set(key, current && JSON.stringify(current.refs) !== JSON.stringify(refs) ? { refs: [], ambiguous: true } : current || { refs, found: true });
          }
        }
      }
      indexes.set(module, index);
    }
    return indexes.get(module).get(`${ref.collection || "*"}::${ref.recordId}`) || { refs: [], found: false };
  };
}

function createActivityProductResolver(getProducts) {
  let exact;
  let aliases;
  const add = (index, key, product) => {
    const normalized = text(key);
    if (!normalized) return;
    if (index.has(normalized) && index.get(normalized) !== product) index.set(normalized, null);
    else if (!index.has(normalized)) index.set(normalized, product);
  };
  return key => {
    if (!exact) {
      exact = new Map();
      aliases = new Map();
      let products;
      try { products = getProducts?.(); } catch { products = []; }
      for (const product of Array.isArray(products) ? products : []) {
        if (!product || !text(product.productName)) continue;
        [product.productKey, product.productId, product.productCode].forEach(value => add(exact, value, product));
        (Array.isArray(product.aliases) ? product.aliases : []).forEach(value => add(aliases, value, product));
      }
    }
    const product = exact.has(key) ? exact.get(key) : aliases.get(key);
    return text(product?.productName);
  };
}

function activityProductsForLog(row = {}, resolveProduct = () => "") {
  let unresolved = false;
  const refs = (Array.isArray(row.product_refs) ? row.product_refs : []).flatMap(ref => {
    if (ref?.partialProducts) unresolved = true;
    if (!text(ref?.recordId)) return [ref];
    const resolved = resolveProduct.records?.(ref, row.module_name);
    if (!resolved?.found || resolved?.ambiguous) unresolved = true;
    return (resolved?.refs || []).map(item => ({ ...item, fromCurrentState: true }));
  });
  const byKey = new Map();
  const recordedNames = new Set();
  for (const ref of refs) {
    if (!ref || typeof ref !== "object") continue;
    let key = text(ref.key);
    if (key && CDCC_PRODUCT_MODULES.includes(row.module_name)) key = text(parseCdccActivityKey(key).productKey);
    const name = text(ref.name);
    if (name && !ref.fromCurrentState) recordedNames.add(name);
    if (!key && !name) continue;
    const identity = key || `name:${name}`;
    const names = byKey.get(identity) || new Set();
    if (name) names.add(name);
    byKey.set(identity, names);
  }
  const items = new Map();
  for (const [key, names] of byKey) {
    if (!names.size) {
      const current = text(resolveProduct(key, row.module_name));
      if (current) names.add(current);
      else unresolved = true;
    }
    for (const name of names) {
      items.set(name, { name, fromCurrentState: !recordedNames.has(name) });
    }
  }
  if (!byKey.size && CDCC_PRODUCT_MODULES.includes(row.module_name)) unresolved = true;
  return {
    items: [...items.values()].sort((left, right) => left.name.localeCompare(right.name, "vi")),
    unresolved,
    truncated: row.products_truncated === true
  };
}

function activityRecordProductsForLog(log, resolveProduct) {
  const result = {};
  const before = object(log.beforeData), after = object(log.afterData);
  for (const entry of [before.removed, before.updated, after.added, after.updated].flatMap(rows => Array.isArray(rows) ? rows : [])) {
    if (!entry || typeof entry !== "object") continue;
    const collection = entry.collection || "rows";
    let refs = Array.isArray(entry.context?.products) ? entry.context.products : activityRecordProductRefs(entry.value, { moduleName: log.moduleName, collection });
    if (!refs.length && !Array.isArray(entry.context?.products)) {
      if (log.moduleName === "products") refs = [{ key: text(entry.id), ...(text(entry.label) ? { name: text(entry.label) } : {}) }];
      else if (RECORD_PRODUCT_MODULES.includes(log.moduleName) && !["notes", "settingsImportLogs"].includes(log.moduleName)) refs = [{ recordId: text(entry.id), collection }];
    }
    const products = activityProductsForLog({ module_name: log.moduleName, product_refs: refs }, resolveProduct);
    const id = `${collection}::${entry.id}`;
    const previous = result[id];
    // A name present on either side is stronger evidence than a missing lookup.
    if (products.items.length || !previous?.items.length) result[id] = products;
  }
  return result;
}

module.exports = { createActivityProductResolver, activityProductsForLog,
  activityRecordProductRefs, attachActivityProductContexts, createActivityRecordProductResolver, activityRecordProductsForLog, productName };
