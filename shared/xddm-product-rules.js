(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SUPPLYDEMO_XDDM_PRODUCT_RULES = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const indexes = new WeakMap();
  const empty = [];
  const clean = value => String(value ?? '').trim();
  const nameKey = value => clean(value).normalize('NFC').replace(/\s+/g, ' ').toLocaleLowerCase('vi');
  function productName(row = {}) {
    return clean(row.brand_name || row.product || row.productName ||
      row.raw_source_row?.['Tên biệt dược'] || row.raw_source_row?.['Ten biet duoc'] || '');
  }
  function identity(row = {}) {
    return { id: clean(row.source_product_id), name: nameKey(productName(row)) };
  }
  function index(rows) {
    rows = Array.isArray(rows) ? rows : empty;
    if (indexes.has(rows)) return indexes.get(rows);
    const ids = new Set(), names = new Set();
    rows.forEach(row => { const key = identity(row); if (key.id) ids.add(key.id); if (key.name) names.add(key.name); });
    const copy = { has(row) { const key = identity(row); return Boolean((key.id && ids.has(key.id)) || (key.name && names.has(key.name))); } };
    indexes.set(rows, copy);
    return copy;
  }
  function oppositeTab(tab) { return tab === 'build' ? 'capability' : 'build'; }
  function tabLabel(tab) { return tab === 'build' ? 'DMSP xây dựng' : 'SP không được triển khai'; }
  function rowsFor(catalog, tab) { return catalog?.[tab === 'build' ? 'buildRows' : 'capabilityRows']; }
  function blocked(catalog, tab, row) { return index(rowsFor(catalog, oppositeTab(tab))).has(row); }
  function assertCatalog(catalog = {}) {
    const conflicts = (Array.isArray(catalog.buildRows) ? catalog.buildRows : []).filter(row => blocked(catalog, 'build', row));
    if (!conflicts.length) return;
    const names = [...new Set(conflicts.map(row => productName(row) || clean(row.source_product_id)))];
    const error = new Error(`Sản phẩm đã có ở cả DMSP xây dựng và SP không được triển khai: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}. Bỏ sản phẩm khỏi tab hiện tại trước khi chọn ở tab còn lại.`);
    error.statusCode = 409;
    throw error;
  }
  // Move original records together in one catalog patch. Never rebuild rows from display cells.
  function transfer(catalog, fromTab, sourceIndices) {
    if (!['build', 'capability'].includes(fromTab)) throw new Error('Tab chuyển sản phẩm không hợp lệ.');
    if (!Array.isArray(catalog?.buildRows) || !Array.isArray(catalog?.capabilityRows)) {
      throw new Error('Chi tiết danh mục chưa tải đủ. Vui lòng tải lại trước khi chuyển.');
    }
    const source = rowsFor(catalog, fromTab), target = rowsFor(catalog, oppositeTab(fromTab));
    const selected = new Set(sourceIndices);
    if (!selected.size || [...selected].some(i => !Number.isInteger(i) || i < 0 || i >= source.length)) {
      throw new Error('Các dòng đã chọn không còn khớp. Vui lòng chọn lại.');
    }
    const moving = source.filter((row, i) => selected.has(i));
    const ids = new Set(target.map(row => clean(row.id)).filter(Boolean));
    if (moving.some(row => clean(row.id) && ids.has(clean(row.id)))) {
      throw new Error('Tab nhận đã có dòng cùng mã. Vui lòng tải lại và kiểm tra trước khi chuyển.');
    }
    const result = {
      buildRows: catalog.buildRows, capabilityRows: catalog.capabilityRows,
      [fromTab === 'build' ? 'buildRows' : 'capabilityRows']: source.filter((row, i) => !selected.has(i)),
      [fromTab === 'build' ? 'capabilityRows' : 'buildRows']: [...target, ...moving]
    };
    assertCatalog(result);
    return result;
  }
  return { identity, productName, index, oppositeTab, tabLabel, blocked, assertCatalog, transfer };
});
