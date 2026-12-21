/* Prepared, detached detail rows. No network or writes during filtering/rendering. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SUPPLYDEMO_XDDM_DETAIL_LAYER = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const cache = new WeakMap();
  const empty = [];
  const totals = new WeakMap();
  const sourceIndices = new WeakMap();
  const normalize = value => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase().trim();
  function value(row, field, aliases) {
    if (Object.prototype.hasOwnProperty.call(row, field)) return row[field];
    const raw = row.raw_source_row || {};
    return (aliases || []).map(key => raw[key]).find(item => item !== undefined && item !== null && item !== '') ?? '';
  }
  function number(input) {
    if (input === null || input === undefined || String(input).trim() === '') return null;
    if (typeof input === 'number') return Number.isFinite(input) ? input : null;
    let text = String(input).trim().replace(/\s/g, '');
    if (!/^-?[\d.,]+$/.test(text)) return null;
    if (text.includes(',') && text.includes('.')) text = text.replace(/\./g, '').replace(',', '.');
    else if (/^-?\d{1,3}([.,]\d{3})+$/.test(text)) text = text.replace(/[.,]/g, '');
    else text = text.replace(',', '.');
    const result = Number(text);
    return Number.isFinite(result) ? result : null;
  }
  function amount(row = {}) {
    const quantity = number(value(row, 'ql_forecast_quantity', ['SL Thầu dự kiến từ QL', 'SL Thau du kien tu QL']));
    const price = number(value(row, 'vat_price', ['Đơn giá (VAT)', 'Don gia VAT']));
    if (quantity === null || price === null) return '';
    const total = quantity * price;
    return Number.isFinite(total) ? String(total) : '';
  }
  function prepare(source, tab = 'build', revision = '', columns = []) {
    source = Array.isArray(source) ? source : empty;
    let variants = cache.get(source);
    if (!variants) { variants = new Map(); cache.set(source, variants); }
    const previous = variants.get(tab);
    if (previous && previous.revision === revision) return previous;
    const rows = JSON.parse(JSON.stringify(source));
    rows.forEach((row, index) => {
      sourceIndices.set(row, index);
      columns.forEach(column => {
        if (column.field && !column.auto && !Object.prototype.hasOwnProperty.call(row, column.field)) {
          row[column.field] = value(row, column.field, column.aliases || [column.label]);
        }
      });
      if (tab === 'build' || tab === 'capability') row.framework_amount = amount(row);
    });
    const search = rows.map(row => ({
      product: normalize(row.brand_name),
      partner: normalize(tab === 'capability' ? row.competitor : [row.partner, row.source_sheet].join(' ')),
      status: tab === 'capability' ? '' : normalize(row.tender_status)
    }));
    const options = {
      product: [...new Set(rows.map(row => row.brand_name).filter(Boolean))],
      partner: [...new Set(rows.flatMap(row => tab === 'capability' ? [row.competitor] : [row.partner, row.source_sheet, row.raw_source_row?.__source_sheet]).filter(Boolean))],
      status: tab === 'capability' ? [] : [...new Set(rows.map(row => row.tender_status).filter(Boolean))]
    };
    const prepared = { rows, options, revision, filter(filters = {}) {
      const queries = Object.entries(filters).filter(([key, query]) => options[key] && query && !(tab === 'capability' && key === 'status'))
        .map(([key, query]) => [key, normalize(query)]);
      return queries.length ? rows.filter((row, index) => queries.every(([key, query]) => search[index][key].includes(query))) : rows;
    } };
    variants.set(tab, prepared);
    return prepared;
  }
  function total(rows = empty) {
    if (totals.has(rows)) return totals.get(rows);
    const result = rows.reduce((sum, row) => {
      const value = row.framework_amount;
      const parsed = value === '' || value == null ? 0 : Number(value);
      return sum + (Number.isFinite(parsed) ? parsed : 0);
    }, 0);
    totals.set(rows, result);
    return result;
  }
  return { prepare, amount, number, total, sourceIndex: row => sourceIndices.get(row) };
});
