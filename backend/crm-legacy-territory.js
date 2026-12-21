// Storage compatibility only: preserve historical product/assessment metadata on person edits.
(function (root) {
  'use strict';
  // Interpret existing pairs without rewriting stored data. New rows use independent lists.
  function split(row) {
    const assignments = row.assignments || [];
    const products = new Map(), people = new Map();
    for (const pair of assignments) {
      if (pair.productId && !products.has(pair.productId)) products.set(pair.productId, { productId: pair.productId, productName: pair.productName || '', note: '' });
      if (!pair.personId) continue;
      if (!people.has(pair.personId)) people.set(pair.personId, []);
      people.get(pair.personId).push(pair);
    }
    const combine = (pairs, field) => {
      const entries = pairs.map(pair => ({ name: pair.productName || pair.productId || '', value: field === 'tenderAssessment' ? pair.tenderAssessment ?? pair.assessment ?? '' : pair.salesAssessment || '' })).filter(item => item.value);
      const values = [...new Set(entries.map(item => item.value))];
      if (values.length < 2) return values[0] || '';
      return entries.map(item => `${item.name}:\n${item.value}`).join('\n\n');
    };
    return {
      deployedProducts: structuredClone(row.deployedProducts ?? [...products.values()]),
      implementers: structuredClone(row.implementers ?? [...people].map(([personId, pairs]) => ({
        personId, personName: pairs[0].personName || '', personKind: pairs[0].personKind || '',
        tenderAssessment: combine(pairs, 'tenderAssessment'), salesAssessment: combine(pairs, 'salesAssessment')
      })))
    };
  }
  if (typeof module === 'object' && module.exports) module.exports = { split };
  else root.SUPPLYDEMO_CRM_TERRITORY_MODEL = { split };
})(globalThis);
