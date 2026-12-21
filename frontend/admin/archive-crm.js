(() => {
  'use strict';
  const layer = window.SUPPLYDEMO_CRM_WORKSPACE, filters = window.SUPPLYDEMO_CRM_TERRITORY_FILTERS;
  const $ = id => document.getElementById(id);
  const labels = {regions:'Khu vực',territories:'Địa bàn',qldb:'QLĐB',npp:'NPP',dealer:'Đại lý'};
  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let snapshot = null, busy = false, draft = null, search = '';
  const enabled = () => Boolean(snapshot && Array.isArray(snapshot.archive) && ['admin','manager'].includes(snapshot.user?.role));
  const canDelete = () => enabled() && snapshot.user?.role === 'admin';
  const rows = () => enabled() ? snapshot.archive : [];
  function render(query = search) {
    search = query;
    const group = $('archiveCrmKind').value || 'all';
    const shown = rows().filter(row => (group === 'all' || (row.collection === 'people' ? row.kind : row.collection) === group) && filters.matches([row.name,row.region,row.archivedBy,labels[row.kind || row.collection]].join(' '),search));
    $('archiveCrmSummary').textContent = `${shown.length} / ${rows().length} dòng Đánh giá triển khai đã lưu trữ`;
    $('archiveCrmBody').innerHTML = shown.map((row,index) => `<tr><td>${index+1}</td><td>${esc(labels[row.kind || row.collection])}</td><td><strong>${esc(row.name)}</strong>${row.region ? `<div class="subtext">${esc(row.region)}</div>` : ''}</td><td>${esc(new Date(row.archivedAt).toLocaleString('vi-VN'))}</td><td>${esc(row.archivedBy)}</td><td><button type="button" class="row-btn" data-crm-restore="${esc(row.id)}" data-crm-collection="${esc(row.collection)}" ${busy ? 'disabled' : ''}>Khôi phục</button> ${canDelete() ? `<button type="button" class="row-btn" data-crm-delete="${esc(row.id)}" data-crm-collection="${esc(row.collection)}" ${busy ? 'disabled' : ''}>Xóa vĩnh viễn</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="6">${snapshot ? 'Chưa có dòng lưu trữ phù hợp.' : 'Đang tải dữ liệu…'}</td></tr>`;
  }
  function receive(state) {
    snapshot = state.snapshot;
    if ((!enabled() || (draft?.operation === 'permanent-delete' && !canDelete())) && $('archiveCrmConfirmDialog').open) { $('archiveCrmConfirmDialog').close(); draft = null; }
    if (state.error) $('archiveCrmStatus').textContent = state.error.message;
    render(); window.renderArchiveSurface?.();
  }
  window.SUPPLYDEMO_CRM_ARCHIVE = Object.freeze({get:()=>({enabled:enabled(),rows:rows()}),render});
  layer.subscribe(receive); receive(layer.get());
  $('archiveCrmKind').addEventListener('change',()=>render());
  $('archiveCrmReload').addEventListener('click',async()=>{
    $('archiveCrmReload').disabled = true;
    try { const state = await layer.refresh(); $('archiveCrmStatus').textContent = state.error?.message || ''; }
    finally { $('archiveCrmReload').disabled = false; }
  });
  $('archiveCrmBody').addEventListener('click',event=>{
    const button = event.target.closest('[data-crm-restore], [data-crm-delete]');
    if (!button || busy) return;
    const deleting = button.dataset.crmDelete !== undefined;
    if (deleting && !canDelete()) return;
    const row = rows().find(row=>row.id === (deleting ? button.dataset.crmDelete : button.dataset.crmRestore) && row.collection === button.dataset.crmCollection);
    if (!row) return;
    draft = {operation:deleting ? 'permanent-delete' : 'restore', body:{collection:row.collection,items:[{id:row.id,baseRevision:row.baseRevision}],mutationId:crypto.randomUUID()}};
    $('archiveCrmConfirmTitle').textContent = deleting ? 'Xóa vĩnh viễn dữ liệu' : 'Khôi phục dữ liệu';
    $('archiveCrmConfirm').textContent = deleting ? 'Xóa vĩnh viễn' : 'Khôi phục';
    const consequences = {regions:'Toàn bộ địa bàn còn trong khu vực này cũng sẽ bị xóa.',territories:'Các liên kết của địa bàn này cũng sẽ bị xóa.',people:'Các liên kết NPP – QLĐB và địa bàn của người/đơn vị này cũng sẽ bị xóa.'};
    $('archiveCrmConfirmText').textContent = deleting ? `Xóa vĩnh viễn “${row.name}”? ${consequences[row.collection]} Bao gồm cả liên kết với dòng đang lưu trữ. Không thể khôi phục sau khi xóa.` : `Khôi phục “${row.name}” về Đánh giá triển khai cùng các liên kết, ghi chú và đánh giá đã lưu? Các dòng liên quan còn trong Lưu trữ chỉ hiện lại sau khi cũng được khôi phục.`;
    $('archiveCrmConfirmError').textContent = ''; $('archiveCrmConfirmDialog').showModal();
  });
  function cancel() {if (!busy) {$('archiveCrmConfirmDialog').close();draft=null;}}
  $('archiveCrmCancel').addEventListener('click',cancel);
  $('archiveCrmConfirmDialog').addEventListener('cancel',event=>{event.preventDefault();cancel();});
  $('archiveCrmConfirm').addEventListener('click',async()=>{
    if (busy || !draft || !enabled() || (draft.operation === 'permanent-delete' && !canDelete())) return;
    busy=true;$('archiveCrmConfirm').disabled=$('archiveCrmCancel').disabled=true;render();
    const {operation,body} = draft;
    try {await layer.save(operation,body);busy=false;cancel();$('archiveCrmStatus').textContent=operation === 'permanent-delete' ? 'Đã xóa vĩnh viễn dữ liệu Đánh giá triển khai.' : 'Đã khôi phục về Đánh giá triển khai.';}
    catch(error) {$('archiveCrmConfirmError').textContent=error.message;}
    finally {busy=false;$('archiveCrmConfirm').disabled=$('archiveCrmCancel').disabled=false;render();}
  });
  void layer.refresh();
})();
