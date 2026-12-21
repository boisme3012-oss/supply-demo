(function (root) {
  'use strict';
  // Match Sales: accent-insensitive search, compact words and unordered tokens.
  const normalize = value => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  function matches(value, query) {
    const needle = normalize(query), text = normalize(value);
    if (!needle) return true;
    const compact = text.replace(/\s+/g, '');
    return text.includes(needle) || compact.includes(needle.replace(/\s+/g, '')) || needle.split(/\s+/).every(token => text.includes(token) || compact.includes(token));
  }
  const peopleFor = row => row.implementers ?? row.assignments ?? [];
  function matchingRows(rows, filters = {}, exclude = '', exact = {}) {
    const match = (value, field) => field === exclude || !normalize(filters[field]) || (exact[field] ? normalize(value) === normalize(filters[field]) : matches(value, filters[field]));
    return rows.filter(row => match(row.region, 'region') && match(row.area, 'area')
      && (exclude === 'person' || !normalize(filters.person) || peopleFor(row).some(person => match(person.personName, 'person'))));
  }
  function select(rows, filters = {}, exclude = '', exact = {}) {
    // Filters choose territories; keep the full matching row available for display.
    return matchingRows(rows, filters, exclude, exact).map(row => ({...row,
      ...(row.assignments ? {assignments:[...row.assignments]} : {}),
      ...(row.implementers ? {implementers:[...row.implementers]} : {})
    }));
  }
  function options(rows, filters, field, exact = {}) {
    if (!['region','area','person'].includes(field)) return [];
    const selected = matchingRows(rows, filters, field, exact);
    return uniqueOptions(field === 'person' ? selected.flatMap(row => peopleFor(row).map(person => person.personName)) : selected.map(row => row[field]));
  }
  function uniqueOptions(values) {
    const unique = new Map();
    for (const value of values) {
      const text = String(value ?? '').trim(), key = normalize(text);
      if (key && !unique.has(key)) unique.set(key, text);
    }
    return [...unique.values()].sort((a, b) => a.localeCompare(b, 'vi'));
  }
  function selectPeople(rows, kind, query = '', exact = false) {
    return rows.filter(row => row.kind === kind && (!normalize(query) || (exact ? normalize(row.name) === normalize(query) : matches(row.name, query))));
  }
  function peopleOptions(rows, filters, kind) {
    return uniqueOptions(selectPeople(rows, kind).map(row => row.name));
  }
  function bind({ getRows, onChange, panelId = 'crmTerritoryFilters', inputIds, resetId = 'crmResetTerritoryFilters', getOptions = options,
    selectRows = (rows, filters, exact) => select(rows, filters, '', exact) }) {
    const panel = document.getElementById(panelId);
    const inputs = inputIds ? Object.fromEntries(Object.entries(inputIds).map(([key, id]) => [key, document.getElementById(id)]))
      : Object.fromEntries([...panel.querySelectorAll('[data-territory-filter]')].map(input => [input.dataset.territoryFilter, input]));
    const reset = resetId ? document.getElementById(resetId) : null;
    const exact = {};
    let opened = '';
    const read = () => Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]));
    function close() {
      opened = '';
      for (const input of Object.values(inputs)) {
        document.getElementById(`${input.id}Dropdown`).hidden = true;
        input.setAttribute('aria-expanded', 'false');
        input.parentElement.classList.remove('is-filter-open');
      }
    }
    function sync() {
      const filters = read();
      if (reset) reset.disabled = !Object.values(filters).some(value => value.trim());
      for (const input of Object.values(inputs)) input.parentElement.classList.toggle('has-filter-value', Boolean(input.value.trim()));
      if (!opened || panel.hidden) return;
      const field = opened, input = inputs[field], menu = document.getElementById(`${input.id}Dropdown`);
      const visible = getOptions(getRows(), filters, field, exact).filter(value => matches(value, input.value));
      const fragment = document.createDocumentFragment();
      for (const value of visible.slice(0, 120)) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'filter-option'; button.textContent = value;
        button.setAttribute('role', 'option'); button.setAttribute('aria-selected', String(exact[field] && value === input.value));
        button.addEventListener('click', () => { input.value = value; exact[field] = true; input.focus(); close(); onChange(); });
        button.addEventListener('keydown', event => {
          if (event.key === 'Escape') { event.preventDefault(); input.focus(); close(); }
          if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            const siblings = [...menu.querySelectorAll('button')], index = siblings.indexOf(button);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? siblings.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : siblings.length - 1)) % siblings.length;
            siblings[next]?.focus();
          }
        });
        fragment.appendChild(button);
      }
      if (!visible.length || visible.length > 120) {
        const message = document.createElement('div'); message.className = 'filter-option empty';
        message.textContent = visible.length ? `+${visible.length - 120} lựa chọn khác — nhập thêm để tìm` : 'Không có lựa chọn phù hợp';
        fragment.appendChild(message);
      }
      menu.replaceChildren(fragment); menu.hidden = false;
      input.setAttribute('aria-expanded', 'true'); input.parentElement.classList.add('is-filter-open');
    }
    function open(field) { close(); opened = field; sync(); }
    for (const [field, input] of Object.entries(inputs)) {
      input.addEventListener('focus', () => open(field));
      input.addEventListener('click', () => { if (opened !== field) open(field); });
      input.addEventListener('input', () => { exact[field] = false; opened = field; onChange(); });
      input.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (event.key === 'ArrowDown') { event.preventDefault(); open(field); document.getElementById(`${input.id}Dropdown`).querySelector('button')?.focus(); }
        if (event.key === 'Enter' && opened === field) {
          event.preventDefault(); document.getElementById(`${input.id}Dropdown`).querySelector('button')?.click();
        }
      });
      document.getElementById(`${input.id}Clear`).addEventListener('click', () => { input.value = ''; exact[field] = false; input.focus(); opened = field; onChange(); });
    }
    reset?.addEventListener('click', () => {
      for (const [field, input] of Object.entries(inputs)) { input.value = ''; exact[field] = false; }
      close(); onChange();
    });
    const closeOutside = event => { if (!event.target.closest?.(`#${panelId} .filter-input-host`)) close(); };
    document.addEventListener('click', closeOutside); document.addEventListener('focusin', closeOutside);
    return { read, sync, close, select: rows => selectRows(rows, read(), exact), active: () => Object.values(read()).some(value => value.trim()) };
  }
  const api = { normalize, matches, uniqueOptions, select, options, selectPeople, peopleOptions, bind };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SUPPLYDEMO_CRM_TERRITORY_FILTERS = api;
})(globalThis);
