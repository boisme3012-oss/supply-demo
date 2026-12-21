(() => {
  'use strict';
  const layer = window.SUPPLYDEMO_CRM_WORKSPACE;
  const $ = id => document.getElementById(id);
  const labels = { qldb: 'QLĐB', npp: 'NPP', dealer: 'Đại lý', retail: 'NPP' };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let tab = 'capacity', kind = 'retail', regionId = '', snapshot = null, editing = null, saving = false, retryBody = null;
  let visibleRows = [], archiving = false, archiveDraft = null;
  const selected = new Set();
  const archiveCollection = () => ({territories:currentRegion() ? 'territories' : 'regions', capacity:'people'})[tab];
  const archiveToken = id => snapshot?.archiveRevisions?.[archiveCollection()]?.[id];
  const filterTools = window.SUPPLYDEMO_CRM_TERRITORY_FILTERS;
  const currentRegion = () => snapshot?.regions.find(row => row.id === regionId);
  const territoryFilterRows = () => regionId ? currentRegion()?.territories || [] : snapshot?.regionFilterRows || [];
  const territoryFilters = filterTools.bind({ getRows: territoryFilterRows, onChange: render });
  const retail = window.SUPPLYDEMO_CRM_RETAIL;
  const capacityRows = () => kind === 'retail' ? snapshot?.retailRows || [] : snapshot?.people || [];
  const capacityFilters = filterTools.bind({ getRows: capacityRows, onChange: render,
    panelId: 'crmCapacityFilters', inputIds: { qldb: 'crmQldbNameFilter', npp: 'crmNppNameFilter', area:'crmRetailAreaFilter' }, resetId: null,
    getOptions: (rows,filters,field,exact) => kind === 'retail' ? retail.options(rows,field,filters,'',exact,filterTools.matches) : filterTools.peopleOptions(rows,filters,field,exact),
    selectRows: (rows, filters, exact) => kind === 'retail' ? retail.select(rows,filters,exact,filterTools.matches) : filterTools.selectPeople(rows, kind, filters[kind], exact[kind]) });
  const closeFilters = () => [territoryFilters, capacityFilters].forEach(filter => filter.close());
  function readRoute() {
    const params = new URLSearchParams(location.search);
    const requested = params.get('tab');
    tab = ['territories', 'capacity'].includes(requested) ? requested : 'capacity';
    if (requested !== tab) {
      const url = new URL(location.href); url.searchParams.set('tab', tab);
      url.searchParams.delete('region'); url.searchParams.delete('kind');
      history.replaceState(null, '', url);
    }
    kind = 'retail';
    if (tab === 'capacity' && params.get('kind') && params.get('kind') !== kind) {
      const url = new URL(location.href); url.searchParams.set('tab', tab); url.searchParams.set('kind', kind); url.searchParams.delete('region');
      history.replaceState(null, '', url);
    }
    regionId = tab === 'territories' ? params.get('region') || '' : '';
  }
  function route(nextTab) {
    tab = nextTab; kind = 'retail'; regionId = ''; selected.clear(); closeFilters();
    const url = new URL(location.href); url.searchParams.set('tab', tab);
    url.searchParams.delete('region');
    if (tab === 'capacity') url.searchParams.set('kind', kind); else url.searchParams.delete('kind');
    history.replaceState(null, '', url); render();
  }
  function openRegion(id = '') {
    if (saving || archiving || (id && !snapshot?.regions.some(row => row.id === id))) return;
    regionId = id; selected.clear(); closeFilters();
    $('crmRegionFilter').value = ''; $('crmAreaFilter').value = '';
    const url = new URL(location.href); url.searchParams.set('tab', 'territories');
    if (id) url.searchParams.set('region', id); else url.searchParams.delete('region');
    history.pushState(null, '', url); render();
  }
  function setStatus(state) {
    const message = state.error ? `${state.snapshot ? 'Đang hiển thị dữ liệu đã tải. ' : ''}${state.error.message}` : state.snapshot ? '' : 'Đang tải Đánh giá triển khai…';
    $('crmStatus').textContent = message; $('crmStatus').classList.toggle('crm-error', Boolean(state.error));
    $('crmStatus').hidden = !message; $('crmContent').hidden = !state.snapshot; $('crmLogin').hidden = state.error?.status !== 401;
    if (state.error && [401, 403, 404].includes(state.error.status)) { editing = null; $('crmDialog').close(); archiveDraft = null; selected.clear(); $('crmArchiveDialog').close(); }
  }
  const expandedLists = new Set(), listLimit = 8, qldbList = {limit:6,collapsedText:'....'};
  const listKey = (view, id, field) => JSON.stringify([view, id, field]);
  const visibleItems = (items, key, {limit = listLimit} = {}) => expandedLists.has(key) ? items : items.slice(0, limit);
  function listToggle(items, key, label, {limit = listLimit, collapsedText} = {}) {
    if (items.length <= limit) return '';
    const expanded = expandedLists.has(key);
    return `<button type="button" class="crm-list-toggle" data-expand-list="${esc(key)}" aria-expanded="${expanded}" aria-label="${esc(expanded ? `Thu gọn ${label}` : `Xem đủ ${items.length} ${label}`)}">${expanded ? 'Thu gọn' : (collapsedText || `… (+${items.length - limit})`)}</button>`;
  }
  function listCell(items, key, label, renderItem, options) {
    return items.length ? visibleItems(items, key, options).map(renderItem).join('') + listToggle(items, key, label, options) : '<span class="crm-muted">Chưa có</span>';
  }
  function retailRow(row, index, check, button) {
    const key = listKey('retail',row.id,'qldb'), entries = visibleItems(row.retailAssignments,key,qldbList);
    const legacy = row.legacyTerritories.length ? [{personId:'legacy',personName:'Chưa gắn QLĐB (dữ liệu cũ)',territories:row.legacyTerritories}] : [];
    const lines = [...entries,...legacy], span = Math.max(1,lines.length);
    return Array.from({length:span},(_,i) => {
      const item = lines[i];
      return `<tr class="${i ? 'crm-pair-continuation' : 'crm-territory-start'}">${i ? '' : `${check.replace('<td ', `<td rowspan="${span}" `)}<td rowspan="${span}">${index+1}</td><td rowspan="${span}"><strong>${esc(row.name)}</strong></td>`}<td>${item ? esc(item.personName) : '<span class="crm-muted">Chưa chọn QLĐB</span>'}${i === entries.length-1 ? listToggle(row.retailAssignments,key,`QLĐB của ${row.name}`,qldbList) : ''}</td><td class="crm-capacity-territories">${item ? listCell(item.territories,listKey('retail',row.id,item.personId),`địa bàn của ${item.personName}`,area => `<div><strong>${esc(area.area)}</strong><div class="crm-muted">${esc(area.region)}</div></div>`) : '<span class="crm-muted">Chưa có</span>'}</td>${i ? '' : `<td rowspan="${span}">${button}</td>`}</tr>`;
    }).join('');
  }
  function regionRow(row, index, check) {
    const key = listKey('regions',row.id,'npps'), npps = visibleItems(row.npps,key);
    const groups = (npps.length ? npps : [null]).map(npp => {
      const people = npp ? visibleItems(npp.qldbs,listKey('regions',row.id,npp.id),qldbList) : [];
      return {npp,people:people.length ? people : [null]};
    });
    const span = groups.reduce((total,group) => total + group.people.length,0);
    return groups.map(({npp,people},groupIndex) => people.map((person,personIndex) => {
      const first = groupIndex === 0 && personIndex === 0;
      return `<tr class="crm-region-person-row">${first ? `${check.replace('<td ', `<td rowspan="${span}" `)}<td rowspan="${span}">${index+1}</td><td rowspan="${span}"><button class="crm-region-link" type="button" data-open-region="${esc(row.id)}">${esc(row.name)}</button></td><td rowspan="${span}">${row.territories.length} địa bàn</td>` : ''}
        ${personIndex === 0 ? `<td rowspan="${people.length}">${npp ? esc(npp.name) + (npp.available ? '' : '<small class="crm-muted"> (đang lưu trữ)</small>') : '<span class="crm-muted">Chưa có</span>'}${groupIndex === groups.length-1 ? listToggle(row.npps,key,`NPP của ${row.name}`) : ''}</td>` : ''}
        <td class="crm-region-person-name">${person ? esc(person.name) + (person.available ? '' : '<small class="crm-muted"> (không còn khả dụng)</small>') : '<span class="crm-muted">Chưa có</span>'}${npp && personIndex === people.length-1 ? listToggle(npp.qldbs,listKey('regions',row.id,npp.id),`QLĐB của ${npp.name}`,qldbList) : ''}</td>
        <td class="crm-managed-count">${person ? person.managedTerritoryCount : '—'}</td>
        ${first ? `<td rowspan="${span}" class="crm-region-note-cell">${esc(row.note)}</td><td rowspan="${span}"><div class="crm-region-actions"><button class="btn" type="button" data-open-region="${esc(row.id)}" aria-label="Mở khu vực ${esc(row.name)}">Mở khu vực</button><button class="btn" type="button" data-edit="${esc(row.id)}" aria-label="Điều chỉnh khu vực ${esc(row.name)}">Điều chỉnh</button></div></td>` : ''}</tr>`;
    }).join('')).join('');
  }
  function territoryRow(row,index,check,button) {
    const key = listKey('territories',row.id,'npps'), npps = visibleItems(row.npps,key);
    const groups = (npps.length ? npps : [null]).map(npp => {
      const people = npp ? visibleItems(npp.qldbs,listKey('territories',row.id,npp.id),qldbList) : [];
      return {npp,people:people.length ? people : [null]};
    });
    const span = groups.reduce((total,group) => total + group.people.length,0);
    return groups.map(({npp,people},groupIndex) => people.map((person,personIndex) => {
      const first = groupIndex === 0 && personIndex === 0;
      return `<tr>${first ? `${check.replace('<td ', `<td rowspan="${span}" `)}<td rowspan="${span}">${index+1}</td><td rowspan="${span}">${esc(row.region)}</td><td rowspan="${span}"><strong>${esc(row.area)}</strong>${row.note ? `<details class="crm-legacy-note"><summary>Ghi chú cũ của địa bàn</summary><p>${esc(row.note)}</p></details>` : ''}</td>` : ''}
        ${personIndex === 0 ? `<td rowspan="${people.length}">${npp ? esc(npp.name) + (npp.available ? '' : '<small class="crm-muted"> (đang lưu trữ)</small>') : '<span class="crm-muted">Chưa có</span>'}${groupIndex === groups.length-1 ? listToggle(row.npps,key,`NPP của ${row.area}`) : ''}</td>` : ''}
        <td class="crm-region-person-name">${person ? esc(person.name) + (person.available ? '' : '<small class="crm-muted"> (không còn khả dụng)</small>') : '<span class="crm-muted">Chưa có</span>'}${npp && personIndex === people.length-1 ? listToggle(npp.qldbs,listKey('territories',row.id,npp.id),`QLĐB của ${npp.name} tại ${row.area}`,qldbList) : ''}</td>
        <td class="crm-territory-note-cell">${person?.note ? esc(person.note) : '<span class="crm-muted">—</span>'}</td>${first ? `<td rowspan="${span}">${button}</td>` : ''}</tr>`;
    }).join('')).join('');
  }
  function render() {
    if (!snapshot) return;
    if (regionId && !currentRegion()) regionId = '';
    const isRetail = tab === 'capacity' && kind === 'retail';
    const region = currentRegion(), regionList = tab === 'territories' && !region;
    for (const el of document.querySelectorAll('[data-crm-tab]')) el.setAttribute('aria-selected', String(el.dataset.crmTab === tab));
    $('crmArchive').hidden = false;
    $('crmRegionBreadcrumb').hidden = tab !== 'territories' || !region;
    $('crmCurrentRegion').textContent = region?.name || '';
    $('crmTablePanel').setAttribute('data-view', tab);
    $('crmTablePanel').setAttribute('aria-labelledby', tab === 'capacity' ? 'crmTabCapacity' : 'crmTabTerritories');
    $('crmTitle').textContent = tab === 'territories' ? (region ? `Địa bàn · ${region.name}` : 'Khu vực') : 'Người triển khai';
    $('crmDescription').textContent = `Danh sách ${labels[kind]} và địa bàn triển khai.`;
    if (isRetail) $('crmDescription').textContent = 'Quản lý tên NPP và các QLĐB thuộc từng NPP.';
    if (tab === 'territories') $('crmDescription').textContent = region ? 'Thêm và quản lý các địa bàn trong khu vực này.' : 'Tạo khu vực, sau đó mở từng khu vực để quản lý địa bàn.';
    $('crmAdd').textContent = tab === 'territories' ? (regionList ? '+ Thêm khu vực' : '+ Thêm địa bàn') : `+ Thêm ${isRetail ? 'NPP' : labels[kind]}`;
    $('crmTerritoryFilters').hidden = tab !== 'territories'; $('crmCapacityFilters').hidden = tab !== 'capacity';
    for (const el of document.querySelectorAll('[data-capacity-kind]')) el.hidden = el.dataset.capacityKind !== kind;
    const activeFilter = {territories:territoryFilters, capacity:capacityFilters}[tab];
    let rows = activeFilter.select(tab === 'capacity' ? capacityRows() : territoryFilterRows());
    if (regionList) { const ids = new Set(rows.map(row => row.regionId)); rows = snapshot.regions.filter(row => ids.has(row.id)); }
    visibleRows = rows;
    for (const id of selected) if (!rows.some(row => row.id === id)) selected.delete(id);
    $('crmArchive').disabled = archiving || !selected.size || [...selected].some(id => !archiveToken(id));
    const hasFilters = tab === 'capacity' ? Object.entries(capacityFilters.read()).some(([field,value]) => (kind === 'retail' ? ['qldb','npp','area'].includes(field) : field === kind) && String(value || '').trim()) : activeFilter.active();
    territoryFilters.sync(); capacityFilters.sync();
    $('crmCount').textContent = regionList ? `${rows.length} khu vực · ${rows.reduce((sum,row) => sum + row.territories.length, 0)} địa bàn · ${selected.size} đang chọn` : `${rows.length} ${tab === 'territories' ? 'địa bàn' : 'dòng'} · ${selected.size} đang chọn`;
    const selectable = rows.filter(row => archiveToken(row.id));
    const selectHead = `<th class="crm-select-col"><input type="checkbox" data-crm-select-all aria-label="Chọn tất cả dòng đang hiển thị" ${selectable.length && selectable.every(row => selected.has(row.id)) ? 'checked' : ''} ${archiving || !selectable.length ? 'disabled' : ''}></th>`;
    const actions = '<th class="crm-actions-col">Thao tác</th>';
    $('crmTableHead').innerHTML = regionList ? `<tr>${selectHead}<th class="crm-stt">STT</th><th>Khu vực</th><th>Số địa bàn</th><th>NPP</th><th>QLĐB</th><th class="crm-managed-count">SL BV quản lí</th><th>Ghi chú</th><th class="crm-region-actions-col">Thao tác</th></tr>`
      : tab === 'territories' ? `<tr>${selectHead}<th class="crm-stt">STT</th><th>Khu vực</th><th>Địa bàn</th><th>NPP</th><th>QLĐB</th><th>Ghi chú</th>${actions}</tr>`
      : isRetail ? `<tr>${selectHead}<th class="crm-stt">STT</th><th>Tên NPP</th><th>Tên QLĐB</th><th>Địa bàn triển khai</th>${actions}</tr>`
      : `<tr>${selectHead}<th class="crm-stt">STT</th><th>Tên ${esc(labels[kind])}</th><th>Địa bàn triển khai</th>${actions}</tr>`;
    const selectAll = $('crmTableHead').querySelector?.('[data-crm-select-all]');
    if (selectAll) selectAll.indeterminate = selected.size > 0 && selected.size < selectable.length;
    $('crmTableBody').innerHTML = rows.map((row, i) => {
      const check = `<td class="crm-select-col"><input type="checkbox" data-crm-select="${esc(row.id)}" aria-label="Chọn ${esc(row.area || row.name)}" ${selected.has(row.id) ? 'checked' : ''} ${archiving || !archiveToken(row.id) ? 'disabled' : ''}></td>`;
      const button = `<button class="btn" type="button" data-edit="${esc(row.id)}" aria-label="Điều chỉnh ${esc(row.area || row.name)}">Điều chỉnh</button>`;
      if (regionList) return regionRow(row,i,check);
      if (isRetail) return retailRow(row,i,check,button);
      if (tab === 'capacity') return `<tr>${check}<td>${i + 1}</td><td><strong>${esc(row.name)}</strong></td><td class="crm-capacity-territories">${listCell(snapshot.territories.filter(item => row.territoryIds.includes(item.id)), listKey('capacity', row.id, 'territories'), `địa bàn của ${row.name}`, item => `<div><strong>${esc(item.area)}</strong><div class="crm-muted">${esc(item.region)}</div></div>`)}</td><td>${button}</td></tr>`;
      if (tab === 'territories') return territoryRow(row,i,check,button);
    }).join('') || `<tr><td class="crm-empty" colspan="${regionList ? 9 : isRetail ? 6 : tab === 'territories' ? 8 : 5}">${hasFilters ? 'Không có dòng phù hợp.' : regionList ? 'Chưa có khu vực. Bấm + Thêm khu vực để bắt đầu.' : tab === 'territories' ? 'Khu vực này chưa có địa bàn. Bấm + Thêm địa bàn để nhập.' : isRetail ? 'Chưa có NPP. Bấm + Thêm NPP để bắt đầu.' : `Chưa có ${esc(labels[kind])}. Bấm + Thêm ${esc(labels[kind])} để nhập tên.`}</td></tr>`;
  }
  const territoryPickers = [{stem:'Person', collection:'people', label:'triển khai'}];
  const areaLabel = row => [row.area, row.region].filter(Boolean).join(' · ');
  const openedPickers = new Set();
  const pickerItems = () => editing.territoryIds.map(territoryId => ({territoryId}));
  function setPickerItems(picker, items) { editing.territoryIds = items.map(item => item.territoryId); }
  function resetPickers() {
    openedPickers.clear(); $('crmPersonTerritory').value = ''; $('crmPersonTerritories').scrollTop = 0;
  }
  function renderPickers() {
    if (!editing || !snapshot) return;
    if (editing.collection === 'regions') regionPeopleEditor.render();
    if (editing.collection === 'territories') territoryPeopleEditor.render();
    if (editing.collection === 'retail') retailEditor.render();
    for (const picker of territoryPickers.filter(item => item.collection === editing.collection)) {
      const stem = picker.stem, items = pickerItems(picker), chosen = new Map(items.map(item => [item.territoryId,item]));
      const input = $(`crm${stem}Territory`), list = $(`crm${stem}Territories`), scrollTop = list.scrollTop || 0;
      const focus = document.activeElement?.dataset;
      const focusedId = focus?.territoryOption;
      const focusedKind = 'territoryOption';
      const restoreFocus = Boolean(focusedId && list.contains?.(document.activeElement));
      const rows = snapshot.territories.filter(row => filterTools.matches(areaLabel(row), input.value))
        .slice().sort((a,b) => a.region.localeCompare(b.region,'vi') || a.area.localeCompare(b.area,'vi') || a.id.localeCompare(b.id));
      const opened = openedPickers.has(stem);
      $(`crm${stem}TerritoryCount`).textContent = `${items.length} địa bàn đã chọn`;
      $(`crm${stem}TerritorySelected`).textContent = items.map(item => areaLabel(snapshot.territories.find(row => row.id === item.territoryId) || item)).join('; ') || 'Chưa chọn địa bàn.';
      $(`crm${stem}TerritoryPanel`).hidden = !opened;
      const toggle = $(`crm${stem}TerritoryToggle`);
      toggle.setAttribute('aria-expanded',String(opened)); toggle.textContent = opened ? 'Thu gọn' : 'Chọn địa bàn'; toggle.disabled = saving;
      input.disabled = saving;
      $(`crm${stem}TerritoryClear`).hidden = false;
      $(`crm${stem}TerritoryClear`).disabled = saving || !items.length;
      $(`crm${stem}TerritoryClose`).disabled = saving;
      $(`crm${stem}TerritoryMatches`).textContent = `${rows.length} địa bàn phù hợp`;
      let region = null;
      list.innerHTML = rows.map(row => {
        const selected = chosen.has(row.id), limit = !selected && items.length >= 200;
        const heading = region !== row.region ? `<div class="crm-picker-region">${esc(row.region)}</div>` : ''; region = row.region;
        const reason = limit ? 'Đã chọn tối đa 200 địa bàn.' : '';
        return `${heading}<div class="crm-picker-option${limit ? ' is-disabled' : ''}"><label class="crm-picker-choice"><input type="checkbox" data-territory-option="${esc(row.id)}" ${selected ? 'checked' : ''} ${saving || limit ? 'disabled' : ''} aria-label="${esc(areaLabel(row))}" /><span><strong>${esc(row.area)}</strong>${reason ? `<small>${esc(reason)}</small>` : ''}</span></label></div>`;
      }).join('') || '<div class="crm-picker-empty">Không có địa bàn phù hợp.</div>';
      list.scrollTop = scrollTop;
      if (restoreFocus) [...(list.querySelectorAll?.('[data-territory-option]') || [])].find(el => el.dataset[focusedKind] === focusedId)?.focus({preventScroll:true});
    }
  }
  function chooseTerritory(picker, id, checked) {
    if (saving || editing?.collection !== picker.collection) return;
    const items = pickerItems(picker), selected = items.some(item => item.territoryId === id), row = snapshot.territories.find(row => row.id === id);
    if (checked && !selected) {
      if (!row) { $('crmFormError').textContent = 'Địa bàn không còn trong danh sách. Hãy tải lại trang.'; renderPickers(); return; }
      if (items.length >= 200) { $('crmFormError').textContent = 'Chọn tối đa 200 địa bàn.'; renderPickers(); return; }
      setPickerItems(picker,[...items,{territoryId:id}]);
    } else if (!checked && selected) setPickerItems(picker,items.filter(item => item.territoryId !== id));
    $('crmFormError').textContent = ''; renderPickers();
  }
  let territoryRows = [];
  function renderTerritoryRows() {
    $('crmAddTerritoryRow').hidden = editing?.collection !== 'territories' || editing.version > 0;
    $('crmAddTerritoryRow').disabled = saving || territoryRows.length >= 100;
    $('crmRegion').disabled = $('crmArea').disabled = saving;
    $('crmExtraTerritories').innerHTML = territoryRows.slice(1).map((row, i) => `<div class="crm-area-create-row"><label>Địa bàn ${i + 2}<input type="text" data-territory-row="${esc(row.id)}" maxlength="200" required placeholder="Nhập tên địa bàn" value="${esc(row.area)}" ${saving ? 'disabled' : ''} /></label><button type="button" class="btn crm-square-button" data-remove-territory-row="${esc(row.id)}" aria-label="Bỏ địa bàn ${i + 2}" ${saving ? 'disabled' : ''}>×</button></div>`).join('');
  }
  function openForm(id = '') {
    if (!snapshot || saving || archiving) return;
    const collection = tab === 'territories' ? (currentRegion() ? 'territories' : 'regions') : kind === 'retail' ? 'retail' : 'people';
    const rows = collection === 'retail' ? snapshot.retailRows : snapshot[collection];
    const row = rows.find(item => item.id === id);
    if ((collection === 'people' && row && !row.membershipRevision) || (collection === 'retail' && row && !row.retailRevision)) { $('crmStatus').textContent = 'Hãy tải lại trang và mở lại biểu mẫu để tải đủ dữ liệu.'; $('crmStatus').hidden = false; return; }
    editing = { collection, territoryIds: [], ...(row ? structuredClone(row) : { id: crypto.randomUUID(), version: 0, kind, name: '', region: '', area: '' }) };
    if (collection === 'territories') { editing.regionId = currentRegion().id; editing.region = currentRegion().name; }
    territoryRows = collection === 'territories' ? [{id:editing.id, area:editing.area || ''}] : []; renderTerritoryRows();
    retryBody = null; $('crmFormError').textContent = '';
    $('crmDialogTitle').textContent = collection === 'regions' ? (row ? 'Điều chỉnh khu vực' : 'Thêm khu vực') : `${row ? 'Điều chỉnh' : 'Thêm'} ${collection === 'territories' ? 'địa bàn' : collection === 'retail' ? 'NPP' : labels[kind]}`;
    $('crmRegionFields').hidden = collection !== 'regions'; $('crmRegionName').value = collection === 'regions' ? editing.name : ''; $('crmRegionName').required = collection === 'regions';
    $('crmRegionNote').value = collection === 'regions' ? editing.note || '' : '';
    if (collection === 'regions') regionPeopleEditor.open(editing,{compactSelection:!row});
    $('crmTerritoryPeopleFields').hidden = collection !== 'territories' || !row;
    if (collection === 'territories') territoryPeopleEditor.open({regionAssignments:editing.territoryAssignments || [],qldbNotes:editing.qldbNotes || []},{scopeId:editing.regionId});
    $('crmPersonFields').hidden = !['people','retail'].includes(collection);
    $('crmRetailFields').hidden = collection !== 'retail';
    if (collection === 'retail') retailEditor.open(editing); $('crmTerritoryFields').hidden = collection !== 'territories';
    $('crmPersonTerritoryFields').hidden = collection !== 'people';
    resetPickers();
    $('crmNameLabel').textContent = `Tên ${collection === 'retail' ? 'NPP' : labels[kind]}`;
    $('crmName').value = editing.name || ''; $('crmRegion').value = editing.region || ''; $('crmArea').value = editing.area || ''; $('crmTerritoryLegacyNote').textContent = collection === 'territories' ? editing.note || '' : ''; $('crmTerritoryLegacyNoteBox').hidden = collection !== 'territories' || !editing.note;
    $('crmRegion').readOnly = true;
    $('crmName').required = ['people','retail'].includes(collection); $('crmRegion').required = $('crmArea').required = collection === 'territories';
    renderPickers();
    $('crmSave').disabled = false; $('crmDialog').showModal();
    $(collection === 'regions' ? 'crmRegionName' : ['people','retail'].includes(collection) ? 'crmName' : 'crmArea').focus();
  }
  function closeForm() { if (saving) return; $('crmDialog').close(); editing = null; retryBody = null; }
  async function save(event) {
    event.preventDefault(); if (!editing || saving) return;
    let body, saveCollection = editing.collection;
    if (editing.collection === 'retail') {
      const retailDraft = retailEditor.read();
      if (!retailDraft) { $('crmFormError').textContent = retailEditor.getError(); return; }
      body = {id:editing.id,version:editing.version,name:$('crmName').value,retailRevision:editing.retailRevision,...retailDraft};
    } else if (editing.collection === 'regions') {
      body = {id:editing.id, version:editing.version, name:$('crmRegionName').value, regionAssignments:regionPeopleEditor.read(), note:$('crmRegionNote').value};
    } else if (editing.collection === 'territories') {
      // Existing metadata stays intact on the server.
      territoryRows[0].area = $('crmArea').value;
      if (territoryRows.some(row => !row.area.trim())) { $('crmFormError').textContent = 'Nhập tên cho tất cả địa bàn trước khi lưu.'; return; }
      if (!editing.version && territoryRows.length > 1) {
        saveCollection = 'territories-batch';
        body = {regionId:editing.regionId, region:editing.region, territories:territoryRows.map(row => ({id:row.id,area:row.area}))};
      } else body = { id: editing.id, version: editing.version, regionId:editing.regionId, region: editing.region, area: $('crmArea').value, deploymentModel: 2, ...(editing.version ? {territoryAssignments:territoryPeopleEditor.read(),qldbNotes:territoryPeopleEditor.readNotes()} : {}) };
    } else body = { id: editing.id, version: editing.version, kind: editing.kind, name: $('crmName').value, territoryIds: editing.territoryIds, membershipRevision: editing.membershipRevision };
    const signature = JSON.stringify(body);
    if (!retryBody || retryBody.signature !== signature) retryBody = { signature, payload: { ...body, mutationId: crypto.randomUUID() } };
    saving = true; renderPickers(); renderTerritoryRows(); $('crmSave').disabled = true; $('crmSave').textContent = 'Đang lưu…'; $('crmFormError').textContent = '';
    try {
      await layer.save(saveCollection, retryBody.payload);
      const newRegion = editing.collection === 'regions' && !editing.version ? editing.id : '';
      saving = false; closeForm();
      if (newRegion) openRegion(newRegion);
      $('crmStatus').textContent = 'Đã lưu.'; $('crmStatus').hidden = false; $('crmStatus').classList.remove('crm-error');
    } catch (error) { $('crmFormError').textContent = error.message; }
    finally { saving = false; renderPickers(); renderTerritoryRows(); $('crmSave').disabled = false; $('crmSave').textContent = 'Lưu'; }
  }
  function closeArchive() {
    if (archiving) return;
    $('crmArchiveDialog').close(); archiveDraft = null;
  }
  function openArchive() {
    if (saving || archiving || !selected.size) return;
    const rows = visibleRows.filter(row => selected.has(row.id));
    if (rows.length > 200) { $('crmStatus').textContent = 'Mỗi lần lưu trữ tối đa 200 dòng.'; $('crmStatus').hidden = false; return; }
    if (rows.some(row => !archiveToken(row.id))) return;
    const blocked = archiveCollection() === 'people' ? rows.filter(row => snapshot.nppArchiveBlockers?.[row.id]?.length) : [];
    $('crmArchiveConfirm').disabled = blocked.length > 0;
    if (blocked.length) {
      archiveDraft = null;
      $('crmArchiveMessage').textContent = 'Chưa thể đưa vào Lưu trữ: NPP còn liên kết với các địa bàn sau. Gỡ liên kết trước rồi chọn lại.';
      $('crmArchiveList').innerHTML = blocked.map(row => `<li><strong>${esc(row.name)}</strong><ul>${snapshot.nppArchiveBlockers[row.id].map(area => `<li>${esc(area.area)} · ${esc(area.region)}${area.archived ? ' (đang lưu trữ)' : ''}</li>`).join('')}</ul></li>`).join('');
      $('crmArchiveError').textContent = blocked.some(row => snapshot.nppArchiveBlockers[row.id].some(area => area.archived))
        ? 'Với địa bàn đang lưu trữ, khôi phục địa bàn để gỡ liên kết NPP.' : '';
      $('crmArchiveDialog').showModal();
      return;
    }
    archiveDraft = {collection:archiveCollection(),items:rows.map(row => ({id:row.id,baseRevision:archiveToken(row.id)})),mutationId:crypto.randomUUID()};
    $('crmArchiveMessage').textContent = archiveCollection() === 'regions' ? `Đưa ${rows.length} khu vực và toàn bộ địa bàn bên trong vào Lưu trữ? Các liên kết NPP – QLĐB của khu vực và địa bàn sẽ được gỡ. Có thể khôi phục khu vực, địa bàn và ghi chú; cần chọn lại NPP – QLĐB sau khi khôi phục.` : `Đưa ${rows.length} dòng vào Lưu trữ → Đánh giá triển khai? Các dòng sẽ ẩn khỏi module và có thể khôi phục cùng thông tin đã lưu.`;
    $('crmArchiveList').innerHTML = rows.map(row => `<li>${esc(row.area || row.name)}${row.region ? ` · ${esc(row.region)}` : ''}</li>`).join('');
    $('crmArchiveError').textContent = ''; $('crmArchiveDialog').showModal();
  }
  async function confirmArchive() {
    if (archiving || !archiveDraft) return;
    archiving = true; $('crmArchiveConfirm').disabled = $('crmArchiveCancel').disabled = true; $('crmArchiveError').textContent = ''; render();
    try {
      await layer.save('archive',archiveDraft);
      selected.clear(); archiving = false; closeArchive();
      $('crmStatus').textContent = 'Đã đưa vào Lưu trữ → Đánh giá triển khai.'; $('crmStatus').hidden = false;
    } catch(error) { $('crmArchiveError').textContent = error.message; }
    finally { archiving = false; $('crmArchiveConfirm').disabled = $('crmArchiveCancel').disabled = false; render(); }
  }
  const regionPeopleEditor = window.SUPPLYDEMO_CRM_REGION_PEOPLE.createEditor({element:$('crmRegionPeople'),matches:filterTools.matches,isSaving:()=>saving});
  const territoryPeopleEditor = window.SUPPLYDEMO_CRM_REGION_PEOPLE.createEditor({element:$('crmTerritoryPeople'),matches:filterTools.matches,isSaving:()=>saving,scopeByRegion:true,withNotes:true,idPrefix:'crmTerritory'});
  const retailEditor = retail.createEditor({element:$('crmRetailFields'),getSnapshot:()=>snapshot,matches:filterTools.matches,uuid:()=>crypto.randomUUID(),isSaving:()=>saving});
  readRoute();
  document.querySelectorAll('[data-crm-tab]').forEach(el => el.addEventListener('click', () => route(el.dataset.crmTab)));
  document.querySelectorAll('[role="tablist"]').forEach(list => list.addEventListener('keydown', event => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...list.querySelectorAll('[role="tab"]')], current = tabs.indexOf(document.activeElement); if (current < 0) return;
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault(); tabs[index].focus(); tabs[index].click();
  }));
  $('crmTableHead').addEventListener('change',event => {
    if (archiving || !event.target.matches('[data-crm-select-all]')) return;
    selected.clear(); if (event.target.checked) visibleRows.filter(row => archiveToken(row.id)).forEach(row => selected.add(row.id)); render();
  });
  $('crmTableBody').addEventListener('change',event => {
    const id = event.target.dataset.crmSelect;
    if (archiving || !id || !archiveToken(id) || !visibleRows.some(row => row.id === id)) return;
    if (event.target.checked) selected.add(id); else selected.delete(id); render();
  });
  $('crmArchive').addEventListener('click',openArchive);
  $('crmArchiveCancel').addEventListener('click',closeArchive);
  $('crmArchiveDialog').addEventListener('cancel',event => {event.preventDefault();closeArchive();});
  $('crmArchiveConfirm').addEventListener('click',confirmArchive);
  $('crmAdd').addEventListener('click', () => openForm());
  $('crmBackToRegions').addEventListener('click', () => openRegion());
  $('crmTableBody').addEventListener('click', event => {
    const button = event.target.closest('[data-expand-list], [data-edit], [data-open-region]');
    if (!button) return;
    if (button.dataset.openRegion) openRegion(button.dataset.openRegion);
    else if (button.dataset.expandList) {
      const key = button.dataset.expandList;
      if (expandedLists.has(key)) expandedLists.delete(key); else expandedLists.add(key);
      render();
      [...($('crmTableBody').querySelectorAll?.('[data-expand-list]') || [])].find(el => el.dataset.expandList === key)?.focus({preventScroll:true});
    } else if (button.dataset.edit) openForm(button.dataset.edit);
  });
  for (const picker of territoryPickers) {
    const stem = picker.stem, input = $(`crm${stem}Territory`), list = $(`crm${stem}Territories`), toggle = $(`crm${stem}TerritoryToggle`);
    toggle.addEventListener('click', () => {
      if (saving || editing?.collection !== picker.collection) return;
      if (openedPickers.has(stem)) openedPickers.delete(stem); else openedPickers.add(stem);
      renderPickers();
      if (openedPickers.has(stem)) input.focus();
    });
    $(`crm${stem}TerritoryClose`).addEventListener('click', () => { if (!saving) { openedPickers.delete(stem); renderPickers(); toggle.focus(); } });
    input.addEventListener('input', () => { if (!saving && editing?.collection === picker.collection) { openedPickers.add(stem); list.scrollTop = 0; renderPickers(); } });
    input.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
    $(`crm${stem}TerritoryPicker`).addEventListener('keydown', event => {
      if (event.key === 'Escape' && openedPickers.has(stem)) { event.preventDefault(); event.stopPropagation(); if (!saving) { openedPickers.delete(stem); renderPickers(); toggle.focus(); } }
    });
    $(`crm${stem}TerritoryClear`).addEventListener('click', () => {
      if (saving || editing?.collection !== picker.collection) return;
      setPickerItems(picker,[]); $('crmFormError').textContent = ''; renderPickers();
    });
    list.addEventListener('change', event => { const id = event.target.dataset.territoryOption; if (id) chooseTerritory(picker,id,event.target.checked); });
  }
  $('crmAddTerritoryRow').addEventListener('click', () => {
    if (saving || editing?.collection !== 'territories' || editing.version || territoryRows.length >= 100) return;
    territoryRows.push({id:crypto.randomUUID(),area:''}); renderTerritoryRows();
    [...($('crmExtraTerritories').querySelectorAll?.('[data-territory-row]') || [])].at(-1)?.focus();
  });
  $('crmExtraTerritories').addEventListener('input', event => {
    if (saving) return;
    const row = territoryRows.find(row => row.id === event.target.dataset.territoryRow);
    if (row) row.area = event.target.value;
  });
  $('crmExtraTerritories').addEventListener('click', event => {
    const button = event.target.closest('[data-remove-territory-row]');
    if (!button || saving) return;
    territoryRows = territoryRows.filter(row => row.id !== button.dataset.removeTerritoryRow); renderTerritoryRows();
  });
  $('crmCloseDialog').addEventListener('click', closeForm); $('crmCancel').addEventListener('click', closeForm);
  $('crmDialog').addEventListener('cancel', event => { event.preventDefault(); closeForm(); });
  $('crmForm').addEventListener('submit', save);
  $('crmSidebarToggle').addEventListener('click', () => { const collapsed = document.body.classList.toggle('sidebar-collapsed'); $('crmSidebarToggle').setAttribute('aria-pressed', String(collapsed)); });
  window.addEventListener('popstate', () => { closeFilters(); readRoute(); render(); });
  layer.subscribe(state => { snapshot = state.snapshot; regionPeopleEditor.sync(snapshot); territoryPeopleEditor.sync(snapshot); setStatus(state); render(); });
  const initial = layer.get(); snapshot = initial.snapshot; regionPeopleEditor.sync(snapshot); territoryPeopleEditor.sync(snapshot); setStatus(initial); render();
  void layer.refresh();
})();
