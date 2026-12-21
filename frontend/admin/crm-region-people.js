(function(root) {
  'use strict';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function createEditor({element,matches,isSaving,scopeByRegion = false,withNotes = false,idPrefix = 'crmRegion'}) {
    let scopeId = '', scopes = new Map(), notes = new Map(), noteNodes = [];
    const pairKey = (nppId,qldbId) => JSON.stringify([nppId,qldbId]);
    const allowed = (npp,person) => !scopeByRegion || (person ? Boolean(scopes.get(scopeId)?.get(npp.id)?.has(person.id)) : Boolean(scopes.get(scopeId)?.has(npp.id)));
    const available = (npp,person) => Boolean(npp.available && (!person || person.available) && allowed(npp,person));
    let selected = [], query = '', activeNpp = '', catalog = [], revision, loaded = false, mounted = false;
    let byId = new Map(), choiceNodes = [], selectedNodes = [], suggestionNodes = [];
    let selectedQuery = '', selectedExact = null, suggestionsOpen = false, compactSelection = false;
    const findAll = selector => [...(element.querySelectorAll?.(selector) || [])];
    const button = (action,npp,person,text) => `<button type="button" class="btn" data-region-action="${action}" data-npp-id="${esc(npp.id)}" data-person-id="${esc(person?.id || '')}" aria-label="${action === 'browse' ? 'Xem QLĐB của' : action.startsWith('filter-') ? 'Lọc' : text} ${person ? `${esc(person.name)} của ` : ''}${esc(npp.name)}"${action === 'browse' ? ' aria-pressed="false"' : action.startsWith('filter-') ? ' role="option" aria-selected="false"' : ''}>${text}</button>`;
    function choices(type) {
      if (type === 'suggestions') return catalog.map(npp => button('filter-npp',npp,null,`${esc(npp.name)} <small>NPP</small>`) + npp.qldbs.map(person => button('filter-person',npp,person,`${esc(person.name)} <small>${esc(npp.name)}</small>`)).join('')).join('');
      if (type === 'npp') return catalog.map(npp => `<div class="crm-picker-option crm-region-npp-option" data-region-row>${button('browse',npp,null,esc(npp.name))}</div>`).join('');
      if (type === 'qldb') return catalog.flatMap(npp => npp.qldbs.map(person => `<div class="crm-picker-option crm-region-choice-row" data-region-row hidden><span><strong>${esc(person.name)}</strong><small data-region-unavailable hidden>Không còn khả dụng</small></span>${button('add',npp,person,'Chọn')}</div>`)).join('');
      return catalog.map(npp => `<tr data-region-row hidden><td>${esc(npp.name)}</td><td class="crm-muted">Chưa chọn QLĐB</td>${withNotes ? '<td></td>' : ''}<td>${button('remove-npp',npp,null,'Xóa')}</td></tr>` + npp.qldbs.map(person => `<tr data-region-row hidden><td>${esc(npp.name)}</td><td><strong>${esc(person.name)}</strong><small data-region-unavailable hidden>Không còn khả dụng</small></td>${withNotes ? `<td class="crm-person-note-editor"><textarea data-region-note data-npp-id="${esc(npp.id)}" data-person-id="${esc(person.id)}" maxlength="5000" rows="3" aria-label="Ghi chú của ${esc(person.name)} · ${esc(npp.name)}" placeholder="Nhập ghi chú cho QLĐB này…"></textarea></td>` : ''}<td>${button('remove',npp,person,'Xóa')}</td></tr>`).join('')).join('');
    }
    function sync(snapshot) {
      const nextRevision = snapshot ? snapshot.revision ?? snapshot.regionPeopleCatalog : null;
      if (loaded && nextRevision === revision) return;
      loaded = true; revision = nextRevision;
      scopes = new Map(Object.entries(snapshot?.regionPeopleScopes || {}).map(([id,npps]) => [id,new Map(Object.entries(npps).map(([id,people]) => [id,new Set(people)]))]));
      const focused = element.ownerDocument?.activeElement;
      const focusChoice = focused?.dataset.regionAction ? {...focused.dataset} : null;
      const focusNote = focused?.dataset.regionNote !== undefined ? {nppId:focused.dataset.nppId,personId:focused.dataset.personId,start:focused.selectionStart,end:focused.selectionEnd} : null;
      const scroll = new Map(findAll('[data-region-options]').map(el => [el.dataset.regionOptions,el.scrollTop]));
      // Use the prepared workspace copy; source joins never run on open/search/select.
      const next = (snapshot?.regionPeopleCatalog || []).map(npp => ({...npp,qldbs:[...npp.qldbs]}));
      const nextIds = new Map(next.map(npp => [npp.id,npp]));
      if (!snapshot) { selected = []; activeNpp = ''; notes.clear(); }
      // Preserve draft labels when a background update archives/removes a source.
      for (const link of selected) {
        const old = byId.get(link.nppId); if (!old) continue;
        let npp = nextIds.get(link.nppId);
        if (!npp) { npp = {...old,available:false,qldbs:[]}; next.push(npp); nextIds.set(npp.id,npp); }
        for (const id of link.qldbIds) if (!npp.qldbs.some(person => person.id === id)) {
          const person = old.qldbs.find(item => item.id === id);
          if (person) npp.qldbs.push({...person,available:false});
        }
      }
      catalog = next; byId = nextIds;
      if (!byId.get(activeNpp)?.available) activeNpp = '';
      if (!mounted) {
        element.innerHTML = `<section data-region-selection class="crm-region-selection" aria-label="Danh sách NPP và QLĐB đã chọn"><div class="crm-picker-summary"><h3>Danh sách đã chọn</h3><span class="crm-muted" data-region-status role="status" aria-live="polite"></span></div><div class="crm-region-selected-filter crm-filter-field" data-region-filter-host><label for="${esc(idPrefix)}SelectedSearch">Tìm NPP / QLĐB</label><div class="filter-dropdown-host filter-input-host"><input id="${esc(idPrefix)}SelectedSearch" type="search" role="combobox" aria-autocomplete="list" aria-haspopup="listbox" aria-expanded="false" aria-controls="${esc(idPrefix)}SelectedSuggestions" data-region-search="selected" placeholder="Nhập tên NPP hoặc QLĐB…" autocomplete="off"><button type="button" class="filter-clear-btn" data-region-clear aria-label="Xóa lọc NPP / QLĐB">×</button><div id="${esc(idPrefix)}SelectedSuggestions" class="filter-option-menu" role="listbox" aria-label="Gợi ý NPP / QLĐB" data-region-suggestions hidden><div data-region-options="suggestions"></div><div class="filter-option empty" data-region-empty="suggestions">Không có gợi ý phù hợp.</div></div></div></div><div class="crm-region-selected-table"><table><thead><tr><th>NPP</th><th>QLĐB</th>${withNotes ? '<th>Ghi chú riêng</th>' : ''}<th>Thao tác</th></tr></thead><tbody data-region-options="selected"></tbody></table></div><p class="crm-picker-empty" data-region-empty="selected">Chưa chọn QLĐB. Tìm NPP bên dưới để thêm.</p></section><section class="crm-region-add" aria-label="Tìm và thêm NPP – QLĐB"><div class="crm-picker-summary"><h3>Tìm và thêm NPP – QLĐB</h3><span class="crm-muted" data-region-add-status role="status" aria-live="polite" hidden></span></div><div class="crm-region-people-grid"><div class="crm-picker-panel"><label class="crm-picker-search">Tìm NPP<input type="search" data-region-search="npp" placeholder="Nhập tên NPP…" autocomplete="off"></label><div class="crm-picker-tools"><span class="crm-muted">Bấm NPP để xem QLĐB</span></div><div class="crm-picker-options" data-region-options="npp"></div><p class="crm-picker-empty" data-region-empty="npp">Không có NPP phù hợp.</p></div><div class="crm-picker-panel"><div class="crm-picker-search"><strong data-region-active>QLĐB của NPP</strong></div><div class="crm-picker-tools"><span class="crm-muted" data-region-add-help>Bấm Chọn để thêm vào danh sách phía trên</span></div><div class="crm-picker-options" data-region-options="qldb"></div><p class="crm-picker-empty" data-region-empty="qldb"></p></div></div></section>`;
        mounted = true;
      }
      // Pre-mount both selected and available rows once per source revision.
      for (const el of findAll('[data-region-options]')) el.innerHTML = choices(el.dataset.regionOptions);
      const nodes = findAll('[data-region-action]').map(control => ({control,row:control.closest('[data-region-row]') || control,npp:byId.get(control.dataset.nppId),person:byId.get(control.dataset.nppId)?.qldbs.find(p => p.id === control.dataset.personId)}));
      choiceNodes = nodes.filter(node => ['browse','add'].includes(node.control.dataset.regionAction));
      selectedNodes = nodes.filter(node => ['remove','remove-npp'].includes(node.control.dataset.regionAction));
      suggestionNodes = nodes.filter(node => node.control.dataset.regionAction.startsWith('filter-'));
      for (const {control} of suggestionNodes) control.className = 'filter-option';
      noteNodes = findAll('[data-region-note]');
      render();
      for (const el of findAll('[data-region-options]')) el.scrollTop = scroll.get(el.dataset.regionOptions) || 0;
      if (focusNote) {
        const replacement = noteNodes.find(input => input.dataset.nppId === focusNote.nppId && input.dataset.personId === focusNote.personId);
        if (replacement && !replacement.closest('[data-region-row]').hidden && !replacement.disabled) {
          replacement.focus({preventScroll:true}); replacement.setSelectionRange(focusNote.start,focusNote.end);
        }
      }
      if (focusChoice) {
        const replacement = nodes.find(node => ['regionAction','nppId','personId'].every(key => node.control.dataset[key] === focusChoice[key]));
        if (replacement && !replacement.row.hidden && !replacement.control.disabled) replacement.control.focus({preventScroll:true});
      }
    }
    function render({resetScroll} = {}) {
      const saving = isSaving(), chosen = new Map(selected.map(link => [link.nppId,new Set(link.qldbIds)]));
      const visible = {npp:0,qldb:0,selected:0,suggestions:0};
      for (const node of choiceNodes) {
        if (node.control.dataset.regionAction === 'browse') {
          node.row.hidden = !available(node.npp) || !matches(node.npp.searchText,query);
          node.control.disabled = saving;
          node.control.setAttribute('aria-pressed',String(node.npp.id === activeNpp));
          if (!node.row.hidden) visible.npp++;
        } else {
          const added = chosen.get(node.npp.id)?.has(node.person.id) || false;
          node.row.hidden = node.npp.id !== activeNpp || !allowed(node.npp,node.person);
          node.control.disabled = saving || (added ? !compactSelection : !available(node.npp,node.person));
          node.control.textContent = added ? (compactSelection ? 'Bỏ chọn' : 'Đã chọn') : 'Chọn';
          node.control.setAttribute('aria-label',`${node.control.textContent} ${node.person.name} của ${node.npp.name}`);
          if (!node.row.hidden) visible.qldb++;
        }
      }
      for (const node of [...choiceNodes,...selectedNodes]) {
        const warning = node.row.querySelector?.('[data-region-unavailable]');
        if (warning) warning.hidden = available(node.npp,node.person);
      }
      for (const node of selectedNodes) {
        const ids = chosen.get(node.npp.id);
        const included = node.person ? ids?.has(node.person.id) : ids && ids.size === 0;
        const matchesFilter = selectedExact ? node.npp.id === selectedExact.nppId && (!selectedExact.personId || node.person?.id === selectedExact.personId) : matches(node.person?.searchText || node.npp.searchText, selectedQuery);
        node.row.hidden = !included || !matchesFilter;
        node.control.disabled = saving;
        if (!node.row.hidden) visible.selected++;
      }
      for (const node of suggestionNodes) {
        const ids = chosen.get(node.npp.id);
        const included = node.person ? ids?.has(node.person.id) : Boolean(ids);
        node.control.hidden = !included || !matches(node.person?.searchText || node.npp.searchText,selectedQuery) || visible.suggestions >= 120;
        node.control.disabled = saving;
        node.control.setAttribute('aria-selected',String(Boolean(selectedExact && node.npp.id === selectedExact.nppId && (node.person?.id || '') === selectedExact.personId)));
        if (!node.control.hidden) visible.suggestions++;
      }
      for (const input of noteNodes) {
        const value = notes.get(pairKey(input.dataset.nppId,input.dataset.personId)) || '';
        if (input.value !== value) input.value = value;
        input.disabled = saving;
      }
      for (const input of findAll('[data-region-search]')) {
        const value = input.dataset.regionSearch === 'selected' ? selectedQuery : query;
        if (input.value !== value) input.value = value;
        if (input.dataset.regionSearch === 'selected') input.setAttribute('aria-expanded',String(suggestionsOpen && !saving));
        input.disabled = saving;
      }
      for (const el of findAll('[data-region-selection]')) el.hidden = compactSelection;
      for (const el of findAll('[data-region-add-status]')) {el.hidden = !compactSelection;el.textContent = `${selected.length} NPP · ${selected.reduce((sum,link) => sum+link.qldbIds.length,0)} QLĐB đã chọn`;}
      for (const el of findAll('[data-region-add-help]')) el.textContent = compactSelection ? 'Bấm Chọn để thêm QLĐB; bấm Bỏ chọn để hủy lựa chọn.' : 'Bấm Chọn để thêm vào danh sách phía trên';
      for (const el of findAll('[data-region-status]')) el.textContent = `${selected.length} NPP · ${selected.reduce((sum,link) => sum+link.qldbIds.length,0)} QLĐB${selectedQuery.trim() ? ` · ${visible.selected} dòng phù hợp` : ''}`;
      for (const el of findAll('[data-region-suggestions]')) el.hidden = !suggestionsOpen || saving;
      for (const el of findAll('[data-region-clear]')) {el.hidden = !selectedQuery;el.disabled = saving;}
      for (const el of findAll('[data-region-filter-host]')) el.classList.toggle('is-filter-open',suggestionsOpen && !saving);
      for (const el of findAll('[data-region-active]')) el.textContent = activeNpp ? `QLĐB · ${byId.get(activeNpp).name}` : 'QLĐB của NPP';
      for (const el of findAll('[data-region-empty]')) {
        const type = el.dataset.regionEmpty; el.hidden = visible[type] > 0;
        if (type === 'selected') el.textContent = selected.length ? 'Không có NPP / QLĐB phù hợp. Xóa lọc để xem toàn bộ danh sách đã chọn.' : 'Chưa chọn QLĐB. Tìm NPP bên dưới để thêm.';
        if (type === 'qldb') el.textContent = activeNpp ? (scopeByRegion ? 'NPP này chưa có QLĐB khả dụng trong khu vực. Điều chỉnh khu vực để bổ sung.' : 'NPP này chưa có QLĐB. Thêm tên tại tab Người triển khai.') : 'Bấm vào một NPP để xem toàn bộ QLĐB.';
      }
      if (resetScroll) for (const el of findAll('[data-region-options]')) if (resetScroll === 'all' || el.dataset.regionOptions === resetScroll) el.scrollTop = 0;
    }
    const selectedInput = () => findAll('[data-region-search]').find(input => input.dataset.regionSearch === 'selected');
    element.addEventListener('input',event => {
      if (isSaving()) return;
      if (withNotes && event.target.dataset.regionNote !== undefined) {
        const {nppId,personId} = event.target.dataset;
        if (selected.some(link => link.nppId === nppId && link.qldbIds.includes(personId))) notes.set(pairKey(nppId,personId),event.target.value);
      } else if (event.target.dataset.regionSearch === 'selected') {
        selectedQuery = event.target.value; selectedExact = null; suggestionsOpen = true; render({resetScroll:'selected'});
      } else if (event.target.dataset.regionSearch === 'npp') {
        query = event.target.value; render({resetScroll:'npp'});
      }
    });
    element.addEventListener('focusin',event => {
      if (!isSaving() && event.target.dataset.regionSearch === 'selected') {suggestionsOpen=true;render();}
    });
    element.addEventListener('focusout',event => {
      if (event.target.closest?.('[data-region-filter-host]') && !event.relatedTarget?.closest?.('[data-region-filter-host]')) {suggestionsOpen=false;render();}
    });
    element.addEventListener('keydown',event => {
      const isInput = event.target.dataset.regionSearch === 'selected';
      const isOption = event.target.dataset.regionAction?.startsWith('filter-');
      if ((isInput || isOption) && event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation?.(); selectedInput()?.focus({preventScroll:true}); suggestionsOpen=false;render();return;
      }
      if (!isSaving() && (isInput || isOption) && ['ArrowDown','ArrowUp','Home','End'].includes(event.key) && (isOption || event.key.startsWith('Arrow'))) {
        event.preventDefault(); suggestionsOpen=true;render();
        const options=suggestionNodes.filter(node=>!node.control.hidden).map(node=>node.control),index=options.indexOf(event.target);
        const next=event.key==='Home'?0:event.key==='End'?options.length-1:index<0?(event.key==='ArrowUp'?options.length-1:0):(index+(event.key==='ArrowUp'?options.length-1:1))%options.length;
        options[next]?.focus({preventScroll:true});return;
      }
      if (event.key === 'Enter' && event.target.dataset.regionSearch) event.preventDefault();
      if (event.key === 'Enter' && isInput && suggestionsOpen && !isSaving()) suggestionNodes.find(node=>!node.control.hidden)?.control.click();
    });
    element.addEventListener('click',event => {
      if (isSaving()) return;
      if (event.target.closest?.('[data-region-clear]')) {selectedQuery='';selectedExact=null;selectedInput()?.focus({preventScroll:true});suggestionsOpen=true;render({resetScroll:'selected'});return;}
      if (event.target.dataset.regionSearch === 'selected') {suggestionsOpen=true;render();return;}
      const control = event.target.closest?.('[data-region-action]');
      if (!control || control.disabled) return;
      const {regionAction:action,nppId,personId} = control.dataset, npp = byId.get(nppId);
      if (!npp) return;
      if (action.startsWith('filter-')) {
        const link=selected.find(item=>item.nppId===nppId),person=npp.qldbs.find(item=>item.id===personId);
        if (!link || (personId && !link.qldbIds.includes(personId))) return;
        selectedQuery=person?`${person.name} · ${npp.name}`:npp.name; selectedExact={nppId,personId};
        selectedInput()?.focus({preventScroll:true});suggestionsOpen=false;render({resetScroll:'selected'});return;
      }
      suggestionsOpen=false;
      if (action === 'browse') {
        if (!available(npp)) return;
        activeNpp = nppId; render({resetScroll:'qldb'}); return;
      }
      if (action === 'add') {
        if (activeNpp !== nppId) return;
        let link = selected.find(item => item.nppId === nppId);
        if (compactSelection && link?.qldbIds.includes(personId)) {
          link.qldbIds = link.qldbIds.filter(id => id !== personId);
          if (!link.qldbIds.length) selected = selected.filter(item => item !== link);
          render();return;
        }
        if (!npp.qldbs.some(p => p.id === personId && available(npp,p))) return;
        if (!link) { link = {nppId,qldbIds:[]}; selected.push(link); }
        if (!link.qldbIds.includes(personId)) link.qldbIds.push(personId);
      } else if (action === 'remove') {
        const link = selected.find(item => item.nppId === nppId);
        if (!link || !link.qldbIds.includes(personId)) return;
        link.qldbIds = link.qldbIds.filter(id => id !== personId);
        if (!link.qldbIds.length) selected = selected.filter(item => item !== link);
      } else if (action === 'remove-npp') {
        selected = selected.filter(item => item.nppId !== nppId || item.qldbIds.length);
      } else return;
      render();
      // Removing a row must not leave keyboard focus on a hidden button.
      if (action.startsWith('remove')) {
        const next = selectedNodes.find(node => !node.row.hidden)?.control || choiceNodes.find(node => node.control.dataset.regionAction === 'browse' && !node.row.hidden)?.control;
        next?.focus({preventScroll:true});
      }
    });
    return {sync,open(row,options = {}) {compactSelection=Boolean(options.compactSelection);scopeId=options.scopeId || ''; selected=structuredClone(row.regionAssignments || []);notes=new Map((row.qldbNotes || []).map(item=>[pairKey(item.nppId,item.qldbId),item.note]));query='';selectedQuery='';selectedExact=null;suggestionsOpen=false;activeNpp='';render({resetScroll:'all'});},read:()=>structuredClone(selected),readNotes:()=>withNotes ? selected.flatMap(link=>link.qldbIds.map(qldbId=>({nppId:link.nppId,qldbId,note:notes.get(pairKey(link.nppId,qldbId)) || ''}))).filter(item=>item.note) : [],render};
  }
  const api={createEditor};if(typeof module === 'object' && module.exports) module.exports=api;else root.SUPPLYDEMO_CRM_REGION_PEOPLE=api;
})(globalThis);
