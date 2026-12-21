(function(root) {
  'use strict';
  const clone = value => structuredClone(value);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const values = (row, field) => field === 'npp' ? [row.name] : field === 'qldb' ? row.retailAssignments.map(item => item.personName)
    : [...row.retailAssignments.flatMap(item => item.territories),...row.legacyTerritories].map(item => `${item.area} · ${item.region}`);
  function select(rows, filters = {}, exact = {}, matches) {
    return rows.filter(row => ['npp','qldb','area'].every(field => !filters[field] || values(row,field).some(value => exact[field] ? value === filters[field] : matches(value,filters[field]))));
  }
  function options(rows, field, filters, query, exact, matches) {
    return [...new Set(select(rows,{...filters,[field]:''},{...exact,[field]:false},matches).flatMap(row => values(row,field)))].filter(value => matches(value,query)).sort((a,b)=>a.localeCompare(b,'vi'));
  }
  function createEditor({element, getSnapshot, uuid, isSaving}) {
    let draft = null, newName = '', error = '';
    const catalog = () => [...getSnapshot().people.filter(person => person.kind === 'qldb'),...draft.newQldbs];
    function render() {
      if (!draft) return;
      const focused = element.ownerDocument?.activeElement, focusKey = focused?.dataset.retailFocus, cursor = focused?.selectionStart;
      const disabled = isSaving() ? 'disabled' : '', people = catalog(), selected = new Set(draft.retailAssignments.map(item => item.personId));
      element.innerHTML = `<p class="crm-description">Nhập tên QLĐB để gắn vào NPP này.</p>
        <div class="crm-picker-summary"><strong>${selected.size} QLĐB của NPP</strong></div>
        <div class="crm-retail-new"><label>QLĐB mới<input type="text" maxlength="200" data-retail-new-name data-retail-focus="new-name" value="${esc(newName)}" placeholder="Nhập tên QLĐB mới…" autocomplete="off" ${disabled}></label><button type="button" class="btn" data-retail-action="new" ${disabled}>+ Thêm QLĐB</button></div>
        <p class="crm-error" role="alert">${esc(error)}</p>
        <div class="crm-retail-cards">${draft.retailAssignments.map(item => {
          const person = people.find(person => person.id === item.personId);
          return `<section class="crm-retail-card"><div class="crm-picker-summary"><h3>${esc(person?.name)}</h3><button type="button" class="row-btn" data-retail-remove="${esc(item.personId)}" aria-label="Bỏ QLĐB ${esc(person?.name)}" ${disabled}>Bỏ QLĐB</button></div></section>`;
        }).join('')}</div>`;
      if (focusKey) {
        const next = [...(element.querySelectorAll?.('[data-retail-focus]') || [])].find(el=>el.dataset.retailFocus===focusKey);
        next?.focus({preventScroll:true}); if (cursor != null && next?.setSelectionRange && ['text','search'].includes(next.type)) next.setSelectionRange(cursor,cursor);
      }
    }
    function addNew({allowExisting = false} = {}) {
      const name=newName.normalize('NFC').trim(), key=value=>value.normalize('NFC').trim().toLocaleLowerCase('vi').replace(/\s+/g,' ');
      const selectedNames=catalog().filter(person=>draft.retailAssignments.some(item=>item.personId===person.id));
      if (!name || name.length>200 || /[\x00-\x1f]/.test(name)) error='Nhập tên QLĐB hợp lệ (tối đa 200 ký tự).';
      else if(selectedNames.some(person=>key(person.name)===key(name))) {
        // Save uses the selected list; repeated pending text must not block it.
        if (allowExisting) {newName='';error='';return true;}
        error='Tên QLĐB đã có trong NPP này.';
      }
      else if(draft.retailAssignments.length>=200) error='Tối đa 200 QLĐB.';
      else {
        const person={id:uuid(),name,kind:'qldb'};
        draft.newQldbs.push(person);draft.retailAssignments.push({personId:person.id,territoryIds:[]});
        newName='';error='';return true;
      }
      return false;
    }
    element.addEventListener('input',event=>{
      if (!draft || isSaving()) return;
      if (event.target.hasAttribute?.('data-retail-new-name')) {newName=event.target.value;return;}
    });
    element.addEventListener('keydown',event=>{
      if (event.key!=='Enter') return;
      if (event.target.hasAttribute?.('data-retail-new-name')) event.preventDefault();
      if (draft && !isSaving() && event.target.hasAttribute?.('data-retail-new-name')) {addNew();render();}
    });
    element.addEventListener('click',event=>{
      if (!draft || isSaving()) return;
      const button=event.target.closest('button'); if(!button) return;
      const {retailAction:action,retailRemove:remove}=button.dataset;
      if (action==='new') addNew();
      if(remove) {draft.retailAssignments=draft.retailAssignments.filter(item=>item.personId!==remove);error='';}
      render();
    });
    return {open(row) {draft={retailAssignments:clone(row.retailAssignments || []).map(({personId,territoryIds})=>({personId,territoryIds})),legacyTerritoryIds:[...(row.legacyTerritoryIds || [])],newQldbs:[]};newName='';error='';render();},
      read() {
        if(newName.trim()) {
          const accepted=addNew({allowExisting:true});render();
          if(!accepted) {element.querySelector?.('[data-retail-new-name]')?.focus();return null;}
        } else error='';
        const copy=clone(draft);
        copy.newQldbs=copy.newQldbs.filter(person=>copy.retailAssignments.some(item=>item.personId===person.id)).map(({id,name})=>({id,name}));
        return copy;
      }, getError:()=>error, render};
  }
  const api={select,options,createEditor};
  if(typeof module==='object' && module.exports) module.exports=api;else root.SUPPLYDEMO_CRM_RETAIL=api;
})(globalThis);
