(function (root) {
  'use strict';
  // The current workspace only needs people. Explicit empty lists override legacy links.
  function split(row) {
    const people = new Map();
    for (const person of row.implementers ?? row.assignments ?? []) {
      if (!person.personId || people.has(person.personId)) continue;
      people.set(person.personId, {personId:person.personId, personName:person.personName || '', personKind:person.personKind || ''});
    }
    return {implementers:[...people.values()]};
  }
  if (typeof module === 'object' && module.exports) module.exports = {split};
  else root.SUPPLYDEMO_CRM_TERRITORY_MODEL = {split};
})(globalThis);
