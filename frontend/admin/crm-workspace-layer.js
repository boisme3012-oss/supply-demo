(function (root) {
  "use strict";
  const clone = value => structuredClone(value);
  const PREPARED_VERSION = 14;
  const LABELS = { qldb: "QLĐB", npp: "NPP", dealer: "Đại lý" };
  const model = typeof module === 'object' && module.exports ? require('./crm-territory-model') : root.SUPPLYDEMO_CRM_TERRITORY_MODEL;
  const filters = typeof module === 'object' && module.exports ? require('./crm-territory-filters') : root.SUPPLYDEMO_CRM_TERRITORY_FILTERS;
  function prepareRegionPeople(retailRows, regions) {
    const catalog = new Map(retailRows.map(npp => [npp.id, {id:npp.id,name:npp.name,available:true,qldbs:npp.retailAssignments.map(person => ({id:person.personId,name:person.personName,available:true}))}]));
    for (const region of regions) for (const linked of region.npps) {
      let npp = catalog.get(linked.id);
      if (!npp) { npp = {...linked,available:false,qldbs:[]}; catalog.set(npp.id,npp); }
      for (const person of linked.qldbs) if (!npp.qldbs.some(item => item.id === person.id)) npp.qldbs.push({...person,available:false});
    }
    return [...catalog.values()].map(npp => ({...npp,searchText:filters.normalize(npp.name),
      qldbs:npp.qldbs.map(person => ({...person,searchText:filters.normalize(`${person.name} ${npp.name}`)}))}));
  }
  function prepareRetail(people, territories) {
    const peopleMap = new Map(people.map(person => [person.id,person])), areas = new Map(territories.map(area => [area.id,area]));
    return people.filter(person => person.kind === 'npp').map(npp => {
      const retailAssignments = (npp.retailAssignments || []).filter(item => peopleMap.get(item.personId)?.kind === 'qldb').map(item => {
        const territoryIds = [...new Set([...item.territoryIds,...territories.filter(area => area.territoryAssignments?.some(link => link.nppId === npp.id && link.qldbIds.includes(item.personId))).map(area => area.id)])].filter(id => areas.has(id));
        return {personId:item.personId,personName:peopleMap.get(item.personId).name,territoryIds:item.territoryIds.filter(id => areas.has(id)),territories:territoryIds.map(id => areas.get(id))};
      });
      const legacyTerritoryIds = npp.legacyTerritoryIds || npp.territoryIds || [];
      return {...npp,retailAssignments,legacyTerritoryIds,legacyTerritories:legacyTerritoryIds.flatMap(id => areas.has(id) ? [areas.get(id)] : [])};
    });
  }

  function prepare(payload) {
    const copy = clone(payload), people = new Map(copy.people.map(row => [row.id, row]));
    for (const field of ['products','productRevisions','productTerritories','dashboardTerritories','responsibilityGroups']) delete copy[field];
    copy.archive = (copy.archive || []).filter(row => ['regions','people','territories'].includes(row.collection));
    copy.archiveRevisions = Object.fromEntries(Object.entries(copy.archiveRevisions || {}).filter(([field]) => ['regions','people','territories'].includes(field)));
    copy.territories = copy.territories.map(source => {
      const {assignments,legacyAssignments,deployedProducts,blockedProducts,inactiveProducts,pendingProducts,retailAssessments,assessmentRevision,...row} = source;
      return {...row,implementers:model.split(source).implementers.map(({personId}) => ({personId,
        personName:people.get(personId)?.name || 'Người triển khai không còn trong danh sách', personKind:people.get(personId)?.kind || ''}))};
    });
    copy.people = copy.people.map(person => ({...person, territoryIds: copy.territories.filter(row => row.implementers.some(item => item.personId === person.id)).map(row => row.id)}));
    copy.retailRows = prepareRetail(copy.people, copy.territories);
    const regionKey = name => String(name || '').normalize('NFC').trim().toLocaleLowerCase('vi').replace(/\s+/g, ' ');
    const regions = new Map((copy.regions || []).map(row => [regionKey(row.name), {...row, territories:[]} ]));
    for (const row of copy.territories) {
      const key = regionKey(row.region);
      if (!regions.has(key)) regions.set(key, {id:row.regionId || `legacy:${key}`, name:row.region, version:1, territories:[]});
      const region = regions.get(key); row.regionId = region.id; region.territories.push(row);
    }
    const archivedPeople = new Map((copy.archive || []).filter(row => row.collection === 'people').map(row => [row.id,row]));
    const linkedPeople = (links, scope) => (links || []).map(link => {
      const npp = people.get(link.nppId);
      return {id:link.nppId,name:npp?.name || archivedPeople.get(link.nppId)?.name || 'NPP không còn trong danh sách',available:npp?.kind === 'npp',
        qldbs:link.qldbIds.map(id => ({id,name:people.get(id)?.name || archivedPeople.get(id)?.name || 'QLĐB không còn trong danh sách',
          available:npp?.kind === 'npp' && people.get(id)?.kind === 'qldb' && Boolean(npp.retailAssignments?.some(item => item.personId === id)) && (!scope || Boolean(scope[link.nppId]?.includes(id)))}))};
    });
    copy.regions = [...regions.values()].sort((a,b) => a.name.localeCompare(b.name, 'vi')).map(region => ({...region,
      note:region.note || '',regionAssignments:region.regionAssignments || [],npps:linkedPeople(region.regionAssignments)
    }));
    copy.regionPeopleScopes = Object.fromEntries(copy.regions.map(region => [region.id,Object.fromEntries(region.regionAssignments.map(link => [link.nppId,link.qldbIds]))]));
    for (const territory of copy.territories) {
      territory.territoryAssignments ||= [];
      territory.npps = linkedPeople(territory.territoryAssignments,copy.regionPeopleScopes[territory.regionId] || {});
      const notes = new Map((territory.qldbNotes || []).map(item => [JSON.stringify([item.nppId,item.qldbId]),item.note]));
      for (const npp of territory.npps) for (const person of npp.qldbs) person.note = notes.get(JSON.stringify([npp.id,person.id])) || '';
    }
    // Count explicit territory membership once per source revision, before filtering/rendering.
    for (const region of copy.regions) {
      const assignedAreas = new Map();
      for (const area of region.territories) for (const link of area.territoryAssignments) {
        for (const personId of link.qldbIds) {
          const key = JSON.stringify([link.nppId,personId]);
          if (!assignedAreas.has(key)) assignedAreas.set(key,new Set());
          assignedAreas.get(key).add(area.id);
        }
      }
      for (const npp of region.npps) for (const person of npp.qldbs) {
        person.managedTerritoryCount = assignedAreas.get(JSON.stringify([npp.id,person.id]))?.size || 0;
      }
    }
    copy.regionPeopleCatalog = prepareRegionPeople(copy.retailRows, [...copy.regions,...copy.territories]);
    // Prepare the parent/filter views once; tab navigation only renders this copy.
    copy.regionFilterRows = copy.regions.flatMap(region => region.territories.length ? region.territories : [{regionId:region.id, region:region.name, area:''}]);
    return copy;
  }
  function createLayer({ identity, request, cache, now = Date.now }) {
    let scope, snapshot = null, checkedAt = 0, error = null, pending = null, epoch = 0, again = false;
    const listeners = new Set();
    const same = (a, b) => Boolean(a && b && a.key === b.key && a.token === b.token);
    function sync() {
      const next = identity();
      if (next?.key !== scope?.key || next?.token !== scope?.token) {
        scope = next; snapshot = null; checkedAt = 0; error = null; pending = null; epoch++; again = false;
        try {
          const saved = cache.get();
          if (scope && same(saved, scope) && saved.preparedVersion === PREPARED_VERSION && saved.snapshot?.schemaVersion === 1
            && saved.snapshot.user?.username === scope.username && saved.snapshot.user?.role === scope.role
            && ['people','territories','regions','regionFilterRows','retailRows','regionPeopleCatalog'].every(key => Array.isArray(saved.snapshot[key]))
            && saved.snapshot.regionPeopleScopes && typeof saved.snapshot.regionPeopleScopes === 'object'
            && Number.isFinite(saved.checkedAt) && now() >= saved.checkedAt && now() - saved.checkedAt < 1800000) {
            snapshot = clone(saved.snapshot); checkedAt = saved.checkedAt;
          } else cache.remove();
        } catch {}
      }
      return scope;
    }
    const get = () => { sync(); return { snapshot: clone(snapshot), checkedAt, error }; };
    const emit = () => listeners.forEach(fn => fn(get()));
    function commit(payload, captured) {
      if (payload.user?.username !== captured.username || payload.user?.role !== captured.role) throw new Error("Dữ liệu CRM không đúng phiên đăng nhập.");
      if (payload.unchanged) {
        if (!snapshot || payload.revision !== snapshot.revision) throw new Error("Bản sao CRM chưa đầy đủ. Hãy cập nhật lại.");
      } else {
        if (payload.schemaVersion !== 1 || !Array.isArray(payload.people) || !Array.isArray(payload.territories)) throw new Error("Dữ liệu CRM không hợp lệ.");
        snapshot = prepare(payload);
      }
      checkedAt = now(); error = null;
      try { cache.put({ preparedVersion: PREPARED_VERSION, key: captured.key, token: captured.token, snapshot, checkedAt }); } catch {}
      emit();
    }
    function accept(payload, captured) {
      sync(); if (!same(scope, captured)) return false;
      epoch++; commit(payload, captured); return true;
    }
    function invalidate() { sync(); epoch++; checkedAt = 0; if (pending) again = true; }
    function refresh() {
      const captured = sync();
      if (!captured) { error = Object.assign(new Error("Vui lòng đăng nhập bằng tài khoản Admin hoặc Manager."), { status: 401 }); emit(); return Promise.resolve(get()); }
      if (pending) return pending;
      const started = epoch;
      let operation;
      operation = (async () => {
        try {
          const payload = await request(captured, snapshot?.revision || "");
          sync(); if (same(scope, captured) && started === epoch) commit(payload, captured);
        } catch (failure) {
          sync();
          if (same(scope, captured) && started === epoch) {
            error = failure;
            if ([401, 403, 404].includes(failure.status)) { snapshot = null; checkedAt = 0; try { cache.remove(); } catch {} }
            emit();
          }
        } finally {
          if (pending === operation) { pending = null; if (again) { again = false; void refresh(); } }
        }
        return get();
      })();
      pending = operation; return operation;
    }
    return { get, refresh, invalidate, accept, identity, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  }
  if (typeof module === "object" && module.exports) { module.exports = { LABELS, PREPARED_VERSION, prepare, prepareRegionPeople, createLayer }; return; }
  const authKey = "supplyDemoLocal.authSession.v1", tokenKey = "supplyDemoLocal.authSessionToken.v1", expiresKey = "supplyDemoLocal.authSessionExpiresAt.v1";
  const cacheKey = "supplydemo.crm.workspace.v1";
  function identity() {
    try {
      const user = JSON.parse(localStorage.getItem(authKey) || "null"), token = localStorage.getItem(tokenKey), expires = Date.parse(localStorage.getItem(expiresKey) || "");
      if (!user?.username || !["admin", "manager"].includes(user.role) || !token || !Number.isFinite(expires) || expires <= Date.now()) return null;
      const api = String(root.SUPPLYDEMO_API_BASE_URL || location.origin).replace(/\/+$/, "");
      return { ...user, api, token, key: JSON.stringify([api, user.username, user.role]) };
    } catch { return null; }
  }
  async function request(user, route, body) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`${user.api}/api/crm/workspace${route}`, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${user.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), cache: "no-store", signal: controller.signal });
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error(data.error || "Chưa cập nhật được CRM."), { status: response.status });
      return data;
    } catch (error) {
      if (error.name === "AbortError") throw new Error("Kết nối quá thời gian. Bạn có thể thử lưu/cập nhật lại.");
      throw error;
    } finally { clearTimeout(timer); }
  }
  const layer = createLayer({ identity, request: (user, revision) => request(user, `?ifRevision=${encodeURIComponent(revision)}`),
    cache: { get: () => JSON.parse(sessionStorage.getItem(cacheKey) || "null"), put: value => sessionStorage.setItem(cacheKey, JSON.stringify(value)), remove: () => sessionStorage.removeItem(cacheKey) } });
  layer.save = async (collection, body) => {
    const captured = identity(); if (!captured) throw new Error("Phiên đăng nhập đã hết hạn.");
    const payload = await request(captured, `/${collection}`, body);
    if (!layer.accept(payload, captured)) throw new Error("Phiên đăng nhập đã thay đổi. Vui lòng tải lại CRM.");
  };
  root.SUPPLYDEMO_CRM_WORKSPACE = layer;
  let events, debounce, disabled = false;
  function warm(force = false) {
    if (!identity()) { void layer.refresh(); events?.close(); events = null; return; }
    if (disabled) return;
    if (!events && "EventSource" in root) {
      events = new EventSource(`${identity().api}/api/events`);
      events.addEventListener("state-updated", () => { layer.invalidate(); clearTimeout(debounce); debounce = setTimeout(() => warm(true), 300); });
    }
    const current = layer.get();
    if (force || !current.snapshot || Date.now() - current.checkedAt > 15000) void layer.refresh();
  }
  layer.subscribe(state => { if (state.error?.status === 404) { disabled = true; events?.close(); events = null; } });
  layer.get();
  setTimeout(warm, 0);
  root.addEventListener("focus", () => warm());
  root.addEventListener("pageshow", () => warm());
  document.addEventListener("visibilitychange", () => { if (!document.hidden) warm(); });
  root.addEventListener("storage", event => { if (!event.key || [authKey, tokenKey, expiresKey].includes(event.key)) { disabled = false; layer.get(); void layer.refresh(); } });
  setInterval(() => { if (!document.hidden) warm(); }, 15000);
  root.addEventListener("pagehide", () => { events?.close(); events = null; });
})(globalThis);
