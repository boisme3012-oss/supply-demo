"use strict";

// Manual Đánh giá triển khai workspace. Legacy Đánh giá triển khai metadata and business modules are never written here.
const { createHash } = require("node:crypto");
const { createStorage } = require("./crm-workspace-storage");
function assertUser(user) {
  if (!user?.username || !["admin", "manager"].includes(user.role)) fail("Chỉ Admin và Manager được sử dụng Đánh giá triển khai.", 403);
}
const { assertArchivePermanentDeleter } = require("./archive-permissions");
const { split } = require('./crm-legacy-territory');
const KINDS = ["qldb", "npp", "dealer"];
// Revisions must remain stable regardless of the order of keys in JSON.
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const clone = value => structuredClone(value);
const fail = (message, statusCode = 422) => { throw Object.assign(new Error(message), { statusCode }); };
const key = value => value.normalize("NFC").toLocaleLowerCase("vi").replace(/\s+/g, " ");
function text(value, label, max = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) fail(`${label} không hợp lệ.`);
  return value.normalize("NFC").trim();
}

function noteText(value = '') {
  if (typeof value !== 'string' || value.length > 5000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) fail('Ghi chú không hợp lệ (tối đa 5.000 ký tự).');
  return value.normalize('NFC').trim();
}
function uuid(value) {
  if (typeof value !== "string" || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)) fail("Mã dòng không hợp lệ.");
  return value;
}

const memberships = (territories, personId) => territories.filter(row => split(row).implementers.some(person => person.personId === personId)).map(row => row.id).sort();
const assessments = row => split(row).implementers.map(({personId, tenderAssessment, salesAssessment}) => ({personId, tenderAssessment: tenderAssessment || '', salesAssessment: salesAssessment || ''}));
function withImplementers(row, implementers, timestamp, username) {
  const { assignments, ...rest } = row;
  return { ...rest, ...split(row), deploymentModel: 2, implementers,
    ...(row.legacyAssignments || assignments ? {legacyAssignments: clone(row.legacyAssignments || assignments)} : {}),
    version: row.version + 1, updatedAt: timestamp, updatedBy: username };
}
const activeTerritories = data => data.territories.filter(row => !row.archivedAt);
// Active legacy region names become stable parents without rewriting territories on read.
function regionCatalog(data) {
  const regions = new Map((data.regions || []).map(row => [key(row.name.trim()), clone(row)]));
  for (const row of data.territories) {
    if (row.archivedAt) continue;
    const name = String(row.region || '').trim(), normalized = key(name);
    if (!name || regions.has(normalized)) continue;
    const id = hash(['crm-region', normalized]).slice(0, 32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
    regions.set(normalized, {id, name, version:1});
  }
  return [...regions.values()];
}
function territoryRegion(data, input) {
  const regions = regionCatalog(data);
  const name = input.regionId ? '' : text(input.region, 'Khu vực');
  const row = input.regionId ? regions.find(row => row.id === uuid(input.regionId)) : regions.find(row => key(row.name) === key(name));
  if (row?.archivedAt || (input.regionId && !row)) fail('Khu vực không còn trong danh sách. Hãy khôi phục khu vực hoặc mở lại biểu mẫu.', 409);
  return row?.name || name;
}
const activePeople = data => data.people.filter(row => !row.archivedAt);
const deletedRecord = (data, collection, id) => typeof id === 'string' && data.deletedRecords?.[collection]?.[hash(id)];
function retailRevision(data, row) {
  return hash([row?.retailAssignments || [], memberships(activeTerritories(data), row?.id),
    (row?.retailAssignments || []).map(item => [data.people.find(person => person.id === item.personId)?.archivedAt || '',
      item.territoryIds.map(id => [id, data.territories.find(area => area.id === id)?.archivedAt || ''])])]);
}
// Prepare once per workspace revision. Region membership alone is not a territory link.
// Archived territories keep their links so restoring one cannot revive an archived NPP.
function nppArchiveBlockers(data) {
  const territories = new Map(data.territories.map(row => [row.id, row]));
  const links = new Map(data.people.filter(row => row.kind === 'npp').map(row => [row.id, new Map()]));
  const add = (nppId, territoryId) => {
    const territory = territories.get(territoryId), bucket = links.get(nppId);
    if (territory && bucket) bucket.set(territoryId, {id:territory.id, area:territory.area, region:territory.region, archived:Boolean(territory.archivedAt)});
  };
  for (const npp of data.people) if (links.has(npp.id)) {
    for (const assignment of npp.retailAssignments || []) for (const id of assignment.territoryIds || []) add(npp.id, id);
  }
  for (const territory of data.territories) {
    for (const assignment of territory.territoryAssignments || []) add(assignment.nppId, territory.id);
    for (const person of split(territory).implementers) add(person.personId, territory.id);
  }
  return Object.fromEntries([...links].map(([id, rows]) => [id, [...rows.values()]]));
}
function archiveRevision(data, products, collection, id) {
  if (collection === 'regions') {
    const row = regionCatalog(data).find(row => row.id === id);
    return hash([row, data.territories.filter(area => key(area.region.trim()) === key(row.name)).map(area =>
      [area.id, archiveRevision(data, products, 'territories', area.id)])]);
  }
  const row = data[collection].find(row => row.id === id);
  const links = data.people.filter(person => person.retailAssignments?.some(item => collection === 'people' ? item.personId === id : item.territoryIds.includes(id)))
    .map(person => [person.id,person.archivedAt || '',person.retailAssignments]);
  const regionLinks = (data.regions || []).filter(region => region.regionAssignments?.some(item => item.nppId === id || item.qldbIds.includes(id)));
  const territoryLinks = collection === 'people' ? data.territories.filter(area => area.territoryAssignments?.some(item => item.nppId === id || item.qldbIds.includes(id))) : [];
  return hash(collection === 'people' ? [row, memberships(data.territories, id),links,regionLinks,territoryLinks] : [row,links]);
}
function purge(data, collection, targets, timestamp, username) {
  const ids = new Set(targets.map(row => row.id));
  if (collection === 'regions') {
    const names = new Set(targets.map(row => key(row.name)));
    purge(data, 'territories', data.territories.filter(row => names.has(key(row.region.trim()))), timestamp, username);
    data.regions = data.regions.filter(row => !ids.has(row.id));
    data.deletedRecords ||= {}; data.deletedRecords.regions ||= {};
    for (const id of ids) data.deletedRecords.regions[hash(id)] = {deletedAt:timestamp, deletedBy:username};
    return;
  }
  if (collection === 'people') data.responsibilityGroups = (data.responsibilityGroups || []).map(group => {
    const npps = group.npps.filter(p => !ids.has(p.id));
    const pairs = group.pairs;
    return npps.length === group.npps.length && pairs.length === group.pairs.length ? group : {...group,npps,pairs,version:group.version+1,updatedAt:timestamp,updatedBy:username};
  });
  data.deletedRecords ||= {};
  data.deletedRecords[collection] ||= {};
  for (const id of ids) data.deletedRecords[collection][hash(id)] = {deletedAt:timestamp, deletedBy:username};
  // Remove retired references from active AND archived NPPs; archived links otherwise survive restore.
  if (collection === 'territories' || collection === 'people') data.people = data.people.map(person => {
    if (!person.retailAssignments) return person;
    const retailAssignments = person.retailAssignments.filter(item => collection !== 'people' || !ids.has(item.personId))
      .map(item => ({...item, territoryIds:item.territoryIds.filter(id => collection !== 'territories' || !ids.has(id))}));
    return hash(retailAssignments) === hash(person.retailAssignments) ? person : {...person, retailAssignments, version:person.version + 1, updatedAt:timestamp, updatedBy:username};
  });
  if (collection === 'people') data.territories = data.territories.map(row => ({...row,
    ...(row.retailAssessments ? {retailAssessments:row.retailAssessments.filter(person => !ids.has(person.personId))} : {})}));
  if (collection === 'territories') {
    data.territories = data.territories.filter(row => !ids.has(row.id));
    for (const id of ids) if (data.assessmentMutations) delete data.assessmentMutations[id];
    return;
  }
  if (collection === 'people') {
    data.regions = (data.regions || []).map(region => {
      if (!region.regionAssignments) return region;
      const regionAssignments = region.regionAssignments.filter(item => !ids.has(item.nppId))
        .map(item => ({...item, qldbIds:item.qldbIds.filter(id => !ids.has(id))}));
      return hash(regionAssignments) === hash(region.regionAssignments) ? region : {...region,regionAssignments,version:region.version+1,updatedAt:timestamp,updatedBy:username};
    });
    data.territories = data.territories.map(row => {
      if (!row.territoryAssignments && !row.qldbNotes) return row;
      const territoryAssignments = (row.territoryAssignments || []).filter(item => !ids.has(item.nppId))
        .map(item => ({...item,qldbIds:item.qldbIds.filter(id => !ids.has(id))})).filter(item => item.qldbIds.length);
      const qldbNotes = (row.qldbNotes || []).filter(item => !ids.has(item.nppId) && !ids.has(item.qldbId));
      return hash(territoryAssignments) === hash(row.territoryAssignments || []) && hash(qldbNotes) === hash(row.qldbNotes || []) ? row : {...row,territoryAssignments,qldbNotes,version:row.version+1,updatedAt:timestamp,updatedBy:username};
    });
    data.people = data.people.filter(row => !ids.has(row.id));
  }
  // Preserve retired product metadata when cleaning a removed person's links.
  const retain = item => !ids.has(item.personId);
  data.territories = data.territories.map(row => {
    const view = {...row, ...split(row)};
    const fields = ['implementers'];
    const linked = fields.some(field => (view[field] || []).some(item => !retain(item)))
      || ['assignments','legacyAssignments'].some(field => (row[field] || []).some(item => !retain(item)));
    if (!linked) return row;
    const next = withImplementers(row, view.implementers, timestamp, username);
    for (const field of fields) next[field] = (view[field] || []).filter(retain);
    if (next.legacyAssignments) next.legacyAssignments = next.legacyAssignments.filter(retain);
    if (data.assessmentMutations) delete data.assessmentMutations[row.id];
    return next;
  });
}

// Assign concrete NPP/QLDB identities to one territory; never inherit the entire region.
function validateTerritoryAssignments(data, input, existing, regionName) {
  if (input.territoryAssignments === undefined) return clone(existing?.territoryAssignments || []);
  const requested = input.territoryAssignments;
  if (!Array.isArray(requested) || requested.length > 200) fail('Chọn tối đa 200 NPP cho địa bàn.');
  const region = regionCatalog(data).find(item => key(item.name) === key(regionName));
  const seen = new Set();
  return requested.map(item => {
    const nppId = uuid(item?.nppId), npp = data.people.find(person => person.id === nppId && person.kind === 'npp');
    if (seen.has(nppId)) fail('NPP bị chọn trùng trong địa bàn.');
    seen.add(nppId);
    if (!Array.isArray(item.qldbIds) || !item.qldbIds.length || item.qldbIds.length > 200 || new Set(item.qldbIds).size !== item.qldbIds.length) fail('Danh sách QLĐB của địa bàn không hợp lệ.');
    const old = existing && key(existing.region) === key(regionName) ? existing.territoryAssignments?.find(link => link.nppId === nppId) : null;
    const parent = region?.regionAssignments?.find(link => link.nppId === nppId);
    const qldbIds = item.qldbIds.map(value => {
      const id = uuid(value), person = data.people.find(person => person.id === id && person.kind === 'qldb');
      const available = npp && !npp.archivedAt && person && !person.archivedAt && parent?.qldbIds.includes(id) && npp.retailAssignments?.some(link => link.personId === id);
      // Existing unavailable pairs stay visible/removable, but cannot be newly selected.
      if (!npp || !person || (!available && !old?.qldbIds.includes(id))) fail('Cặp NPP – QLĐB không còn thuộc khu vực này. Hãy mở lại biểu mẫu.',409);
      return id;
    });
    return {nppId,qldbIds};
  });
}

// Notes belong to the exact NPP/QLDB pair in this territory, never to a name.
// Stored separately so archiving a region can detach memberships without losing notes.
function validateTerritoryNotes(input, existing, assignments) {
  const pairs = new Map(assignments.map(link => [link.nppId,new Set(link.qldbIds)]));
  if (input.qldbNotes === undefined) return clone((existing?.qldbNotes || []).filter(item =>
    input.territoryAssignments === undefined || pairs.get(item.nppId)?.has(item.qldbId)));
  if (!Array.isArray(input.qldbNotes) || input.qldbNotes.length > 40000) fail('Danh sách ghi chú QLĐB không hợp lệ.');
  const seen = new Set();
  return input.qldbNotes.map(item => {
    const nppId = uuid(item?.nppId), qldbId = uuid(item?.qldbId), pair = JSON.stringify([nppId,qldbId]);
    if (seen.has(pair) || !pairs.get(nppId)?.has(qldbId)) fail('Ghi chú phải thuộc một QLĐB đã chọn trong địa bàn.');
    seen.add(pair);
    return {nppId,qldbId,note:noteText(item.note)};
  }).filter(item => item.note);
}

function createStore({ dataDir, now = () => new Date().toISOString() }) {
  const storage = createStorage({dataDir});
  const enqueue = (stateId, change) => storage.mutate(stateId, data => {
    data.regions = regionCatalog(data);
    return change(data);
  });
  const prepared = new Map(), pending = new Map();
  async function preparedSnapshot(stateId, products, user, ifRevision = '') {
    const sourceVersion = await storage.version(stateId), cacheKey = hash(sourceVersion);
    let cached = prepared.get(stateId);
    if (cached?.key !== cacheKey) {
      const requestKey = JSON.stringify([stateId, cacheKey]);
      let request = pending.get(requestKey);
      if (!request) {
        request = (async () => {
          const data = await storage.read(stateId);
          const payload = snapshot(data, products, user);
          delete payload.user;
          return {key:cacheKey, payload};
        })();
        pending.set(requestKey, request);
      }
      try { cached = await request; }
      finally { if (pending.get(requestKey) === request) pending.delete(requestKey); }
      prepared.set(stateId, cached);
      if (prepared.size > 32) prepared.delete(prepared.keys().next().value);
    }
    const identity = {username:user.username, role:user.role};
    return ifRevision === cached.payload.revision ? {unchanged:true, revision:cached.payload.revision, user:identity}
      : {...clone(cached.payload), user:identity};
  }
  function snapshot(data, products, user, ifRevision = "") {
    const publicRow = ({lastMutation,legacyAssignments,assessment,...row}) => row;
    const people = activePeople(data), territories = activeTerritories(data);
    const regions = regionCatalog(data);
    const archive = ['regions','territories','people'].flatMap(collection => (collection === 'regions' ? regions : data[collection]).filter(row => row.archivedAt).map(row => ({
      collection,id:row.id,name:row.area || row.name,region:row.region || '',kind:row.kind || '',
      archivedAt:row.archivedAt,archivedBy:row.archivedBy,baseRevision:archiveRevision(data,products,collection,row.id)
    })));
    const archiveRevisions = Object.fromEntries([['regions',regions.filter(row => !row.archivedAt)],['territories',territories],['people',people]].map(([collection,rows]) =>
      [collection,Object.fromEntries(rows.map(row => [row.id,archiveRevision(data,products,collection,row.id)]))]));
    const regionIds = new Map(regions.map(row => [key(row.name),row.id]));
    const payload = {schemaVersion:1,regions:regions.filter(row => !row.archivedAt).map(publicRow),
      people:people.map(row => ({...publicRow(row),territoryIds:memberships(territories,row.id),membershipRevision:hash(memberships(territories,row.id)),
        ...(row.kind === 'npp' ? {retailRevision:retailRevision(data,row),legacyTerritoryIds:memberships(territories,row.id)} : {})})),
      territories:territories.map(row => ({id:row.id,region:row.region,area:row.area,version:row.version,regionId:regionIds.get(key(row.region.trim())),
        createdAt:row.createdAt,updatedAt:row.updatedAt,updatedBy:row.updatedBy,
        note:row.note || '', territoryAssignments:row.territoryAssignments || [],qldbNotes:row.qldbNotes || [],
        implementers:split(row).implementers.map(({personId}) => ({personId}))})),
      archive,archiveRevisions,nppArchiveBlockers:nppArchiveBlockers(data),updatedAt:data.updatedAt};
    const revision = hash(payload), identity = {username:user.username,role:user.role};
    return ifRevision === revision ? {unchanged:true,revision,user:identity} : clone({...payload,revision,user:identity});
  }
  async function saveTerritoryBatch(stateId, input, products, user) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Danh sách địa bàn không hợp lệ.');
    const mutationId = uuid(input.mutationId);
    if (!Array.isArray(input.territories) || !input.territories.length || input.territories.length > 100) fail('Nhập từ 1 đến 100 địa bàn cho một lần lưu.');
    const rows = input.territories.map(item => ({id:uuid(item?.id), area:text(item?.area, 'Tên địa bàn'), note:noteText(item?.note)}));
    if (new Set(rows.map(row => row.id)).size !== rows.length || new Set(rows.map(row => key(row.area))).size !== rows.length) fail('Tên địa bàn hoặc mã dòng bị trùng trong danh sách.');
    return enqueue(stateId, async data => {
      const region = territoryRegion(data, input);
      const fingerprint = hash(input), previous = data.territoryBatchMutations?.[mutationId];
      if (previous) {
        if (previous.fingerprint !== fingerprint || previous.actor !== user.username) fail('Mã lần lưu đã được dùng cho nội dung khác.',409);
        return snapshot(data,products,user);
      }
      for (const row of rows) {
        if (data.territories.some(saved => saved.id === row.id) || deletedRecord(data,'territories',row.id)) fail('Mã địa bàn đã tồn tại. Hãy mở lại biểu mẫu.',409);
        if (activeTerritories(data).some(saved => key(saved.region) === key(region) && key(saved.area) === key(row.area))) fail(`Địa bàn “${row.area}” đã có trong khu vực này.`,409);
      }
      const timestamp = now();
      data.territories.push(...rows.map(row => ({...row, region, deploymentModel:2, implementers:[], version:1, createdAt:timestamp, updatedAt:timestamp, updatedBy:user.username})));
      data.territoryBatchMutations = {...data.territoryBatchMutations, [mutationId]:{fingerprint,actor:user.username}};
      data.updatedAt = timestamp;
      return snapshot(data,products,user);
    });
  }
  async function saveRegion(stateId, input, products, user) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Khu vực không hợp lệ.');
    const id = uuid(input.id), mutationId = uuid(input.mutationId), name = text(input.name, 'Tên khu vực');
    if (!Number.isSafeInteger(input.version) || input.version < 0) fail('Phiên bản khu vực không hợp lệ.');
    return enqueue(stateId, async data => {
      const existing = data.regions.find(row => row.id === id), fingerprint = hash(input);
      if (deletedRecord(data,'regions',id) || existing?.archivedAt) fail('Khu vực đã được lưu trữ hoặc xóa. Hãy tải lại danh sách.',409);
      if (existing?.lastMutation?.id === mutationId) {
        if (existing.lastMutation.fingerprint !== fingerprint || existing.updatedBy !== user.username) fail('Mã lần lưu đã được dùng cho nội dung khác.', 409);
        return snapshot(data, products, user);
      }
      if ((existing?.version || 0) !== input.version) fail('Khu vực vừa thay đổi. Hãy đóng biểu mẫu và mở lại.', 409);
      if (data.regions.some(row => row.id !== id && key(row.name) === key(name))) fail('Khu vực này đã có trong danh sách.', 409);
      let regionAssignments = clone(existing?.regionAssignments || []);
      if (input.regionAssignments !== undefined) {
        if (!Array.isArray(input.regionAssignments) || input.regionAssignments.length > 200) fail('Chọn tối đa 200 NPP.');
        const seen = new Set();
        regionAssignments = input.regionAssignments.map(item => {
          const nppId = uuid(item?.nppId), npp = data.people.find(person => person.id === nppId && person.kind === 'npp');
          const old = existing?.regionAssignments?.find(link => link.nppId === nppId);
          if (!npp || (npp.archivedAt && !old)) fail('NPP không còn trong danh sách Người triển khai. Hãy mở lại biểu mẫu.',409);
          if (seen.has(nppId)) fail('NPP bị chọn trùng.');
          seen.add(nppId);
          if (!Array.isArray(item.qldbIds) || item.qldbIds.length > 200 || new Set(item.qldbIds).size !== item.qldbIds.length) fail('Danh sách QLĐB không hợp lệ.');
          const qldbIds = item.qldbIds.map(value => {
            const personId = uuid(value), person = data.people.find(person => person.id === personId && person.kind === 'qldb');
            const belongs = npp.retailAssignments?.some(link => link.personId === personId);
            // Existing unavailable links remain visible until removed; new selections must belong to the chosen NPP.
            if (!person || ((!belongs || person.archivedAt || npp.archivedAt) && !old?.qldbIds.includes(personId))) fail('QLĐB không còn thuộc NPP đã chọn. Hãy mở lại biểu mẫu.',409);
            return personId;
          });
          return {nppId,qldbIds};
        });
      }
      const note = input.note === undefined ? existing?.note || '' : input.note;
      if (typeof note !== 'string' || note.length > 5000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(note)) fail('Ghi chú không hợp lệ (tối đa 5.000 ký tự).');
      const timestamp = now();
      // Keep territory IDs, assessments and product links, including archived territories.
      if (existing && existing.name !== name) data.territories = data.territories.map(row => key(row.region.trim()) === key(existing.name)
        ? {...row, region:name, version:row.version + 1, updatedAt:timestamp, updatedBy:user.username} : row);
      const next = {id, name, regionAssignments, note:note.normalize('NFC').trim(), version:(existing?.version || 0) + 1, createdAt:existing?.createdAt || timestamp,
        updatedAt:timestamp, updatedBy:user.username, lastMutation:{id:mutationId, fingerprint}};
      if (existing) data.regions[data.regions.indexOf(existing)] = next; else data.regions.push(next);
      data.updatedAt = timestamp;
      return snapshot(data, products, user);
    });
  }
  async function saveRetail(stateId, input, products, user) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Nội dung Bán lẻ không hợp lệ.');
    const id = uuid(input.id), mutationId = uuid(input.mutationId), name = text(input.name, 'Tên NPP');
    if (!Number.isSafeInteger(input.version) || input.version < 0) fail('Phiên bản NPP không hợp lệ.');
    return enqueue(stateId, async data => {
      const row = data.people.find(person => person.id === id), fingerprint = hash(input);
      if (deletedRecord(data,'people',id) || row?.archivedAt) fail('NPP đã được lưu trữ hoặc xóa.',409);
      if (row?.lastMutation?.id === mutationId) {
        if (row.lastMutation.fingerprint !== fingerprint) fail('Mã lần lưu đã được dùng cho nội dung khác.',409);
        return snapshot(data,products,user);
      }
      if (row && row.kind !== 'npp') fail('Dòng này không phải NPP.');
      if ((row?.version || 0) !== input.version || (row && input.retailRevision !== retailRevision(data,row))) fail('NPP hoặc liên kết địa bàn vừa thay đổi. Hãy đóng và mở lại biểu mẫu.',409);
      if (activePeople(data).some(person => person.id !== id && person.kind === 'npp' && key(person.name) === key(name))) fail('Tên NPP đã có trong danh sách.',409);
      const additions = input.newQldbs || [], requested = input.retailAssignments;
      if (!Array.isArray(additions) || additions.length > 200 || !Array.isArray(requested) || requested.length > 200) fail('Chọn tối đa 200 QLĐB.');
      // New QLDB identities belong to this NPP; equal names in other NPPs stay independent.
      const selectedIds = new Set(requested.map(item => item?.personId));
      const timestamp = now(), newIds = new Set(), names = new Set(activePeople(data).filter(person => selectedIds.has(person.id)).map(person => key(person.name)));
      const newPeople = additions.map(item => {
        const personId = uuid(item?.id), personName = text(item?.name, 'Tên QLĐB');
        if (personId === id || data.people.some(person => person.id === personId) || deletedRecord(data,'people',personId) || newIds.has(personId) || names.has(key(personName))) fail('Tên QLĐB bị trùng trong NPP này hoặc mã QLĐB đã tồn tại.',409);
        newIds.add(personId); names.add(key(personName));
        return {id:personId,name:personName,kind:'qldb',retailNppId:id,assessment:'',version:1,createdAt:timestamp,updatedAt:timestamp,updatedBy:user.username};
      });
      const validPeople = new Set([...activePeople(data),...newPeople].filter(person => person.kind === 'qldb' && (!person.retailNppId || person.retailNppId === id)).map(person => person.id));
      const validAreas = new Set(activeTerritories(data).map(area => area.id)), seen = new Set();
      const validateAreas = ids => {
        if (!Array.isArray(ids) || ids.length > 200 || new Set(ids).size !== ids.length || ids.some(id => !validAreas.has(id))) fail('Danh sách địa bàn không hợp lệ. Hãy mở lại biểu mẫu.');
        return [...ids];
      };
      const retailAssignments = requested.map(item => {
        if (!item || !validPeople.has(item.personId) || seen.has(item.personId)) fail('Danh sách QLĐB không hợp lệ hoặc bị trùng.');
        seen.add(item.personId);
        return {personId:item.personId,territoryIds:validateAreas(item.territoryIds)};
      });
      if (newPeople.some(person => !seen.has(person.id))) fail('QLĐB mới phải được chọn trong NPP này.');
      // Keep archived references out of the editor without losing them on a later restore.
      for (const old of row?.retailAssignments || []) {
        if (data.people.some(person => person.id === old.personId && person.archivedAt)) retailAssignments.push(clone(old));
        else {
          const current = retailAssignments.find(item => item.personId === old.personId);
          if (current) current.territoryIds.push(...old.territoryIds.filter(id => data.territories.some(area => area.id === id && area.archivedAt)));
        }
      }
      if (retailAssignments.length > 200 || retailAssignments.some(item => item.territoryIds.length > 200)) fail('Tối đa 200 QLĐB / địa bàn, kể cả mục đang lưu trữ.');
      const legacyIds = validateAreas(input.legacyTerritoryIds || []);
      if (legacyIds.some(areaId => !memberships(activeTerritories(data),id).includes(areaId))) fail('Địa bàn mới cần được chọn riêng trong từng QLĐB.');
      // Explicitly assigned territories no longer need a legacy NPP-only membership.
      const assignedAreas = new Set(retailAssignments.flatMap(item => item.territoryIds));
      data.territories = data.territories.map(area => {
        const links = split(area).implementers;
        if (area.archivedAt || !links.some(person => person.personId === id) || (legacyIds.includes(area.id) && !assignedAreas.has(area.id))) return area;
        const old = assessments(area).find(person => person.personId === id);
        return {...withImplementers(area,links.filter(person => person.personId !== id),timestamp,user.username),
          retailAssessments:[...(area.retailAssessments || []).filter(person => person.personId !== id),old]};
      });
      const next = {...row,id,kind:'npp',name,assessment:row?.assessment || '',retailAssignments,version:(row?.version || 0)+1,
        createdAt:row?.createdAt || timestamp,updatedAt:timestamp,updatedBy:user.username,lastMutation:{id:mutationId,fingerprint}};
      data.people.push(...newPeople);
      if (row) data.people[data.people.indexOf(row)] = next; else data.people.push(next);
      data.updatedAt = timestamp;
      return snapshot(data,products,user);
    });
  }
  async function saveArchive(stateId, operation, input, products, user) {
    if (operation === "permanent-delete") assertArchivePermanentDeleter(user);
    if (!input || typeof input !== 'object' || Array.isArray(input) || !['regions','territories','people'].includes(input.collection)) fail('Nhóm lưu trữ không hợp lệ.');
    const collection = input.collection, mutationId = uuid(input.mutationId), items = input.items;
    if (!Array.isArray(items) || !items.length || items.length > 200 || new Set(items.map(item => item?.id)).size !== items.length) fail('Chọn từ 1 đến 200 dòng khác nhau.');
    return enqueue(stateId, async data => {
      const fingerprint = hash([operation,input]);
      const receipt = data.archiveMutations?.find(item => item.id === mutationId);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) fail('Mã lần lưu đã được dùng cho nội dung khác.',409);
        return snapshot(data, products, user);
      }
      const targets = items.map(item => {
        if (!item || typeof item.id !== 'string' || typeof item.baseRevision !== 'string' || !/^[a-f0-9]{64}$/.test(item.baseRevision)) fail('Dòng lưu trữ không hợp lệ.');
        const row = (data[collection] || []).find(row => row.id === item.id);
        if (!row || deletedRecord(data, collection, item.id) || Boolean(row.archivedAt) !== (operation !== 'archive')) fail('Dòng đã thay đổi trạng thái lưu trữ. Hãy tải lại danh sách.',409);
        if (item.baseRevision !== archiveRevision(data, products, collection, item.id)) fail('Dòng vừa thay đổi. Hãy tải lại danh sách rồi chọn lại.',409);
        return row;
      });
      if (operation === 'archive' && collection === 'people') {
        const blockers = nppArchiveBlockers(data);
        const blocked = targets.filter(row => row.kind === 'npp' && blockers[row.id]?.length);
        if (blocked.length) {
          const detail = blocked.map(row => `${row.name}: ${blockers[row.id].map(area => `${area.area} · ${area.region}${area.archived ? ' (đang lưu trữ)' : ''}`).join(', ')}`).join('; ');
          fail(`Chưa thể đưa NPP vào Lưu trữ vì còn liên kết địa bàn. Gỡ liên kết trước: ${detail}`,409);
        }
      }
      if (operation === 'restore' && collection === 'territories' && targets.some(row => data.regions.some(region => region.archivedAt && key(region.name) === key(row.region.trim())))) {
        fail('Hãy khôi phục khu vực trước khi khôi phục địa bàn bên trong.',409);
      }
      if (operation === 'restore') {
        const all = [...data[collection].filter(row => !row.archivedAt),...targets], names = new Set();
        for (const row of all) {
          const linkedRetailOwner = row.retailNppId && data.people.some(npp => npp.id === row.retailNppId && npp.retailAssignments?.some(item => item.personId === row.id));
          const scope = row.kind === 'qldb' && row.retailNppId ? (linkedRetailOwner ? row.retailNppId : row.id) : '';
          const name = collection === 'territories' ? JSON.stringify([key(row.region),key(row.area)]) : JSON.stringify([row.kind,scope,key(row.name)]);
          if (names.has(name)) fail('Tên đã có trong danh sách đang triển khai. Hãy đổi tên dòng trùng trước khi khôi phục.',409);
          names.add(name);
        }
      }
      const timestamp = now();
      if (operation === 'permanent-delete') {
        purge(data, collection, targets, timestamp, user.username);
      } else {
        if (collection === 'regions') {
          const regionByName = new Map(targets.map(row => [key(row.name),row]));
          const children = data.territories.filter(row => regionByName.has(key(row.region.trim())));
          const childIds = new Set(children.map(row => row.id));
          if (operation === 'archive') {
            // Detach every descendant, including previously archived areas and legacy memberships.
            // Restoring the region must not silently reassign staff.
            for (const row of targets) row.regionAssignments = [];
            data.people = data.people.map(person => {
              if (!person.retailAssignments) return person;
              const retailAssignments = person.retailAssignments.map(item => ({...item,territoryIds:item.territoryIds.filter(id => !childIds.has(id))}));
              return hash(retailAssignments) === hash(person.retailAssignments) ? person : {...person,retailAssignments,version:person.version+1,updatedAt:timestamp,updatedBy:user.username};
            });
            data.territories = data.territories.map(area => {
              if (!childIds.has(area.id)) return area;
              const next = {...withImplementers(area,[],timestamp,user.username),territoryAssignments:[],retailAssessments:[]};
              if (next.legacyAssignments) next.legacyAssignments = [];
              if (!area.archivedAt) Object.assign(next,{archivedAt:timestamp,archivedBy:user.username,archivedWithRegion:regionByName.get(key(area.region.trim())).id});
              if (data.assessmentMutations) delete data.assessmentMutations[area.id];
              return next;
            });
          } else {
            const restoring = children.filter(area => area.archivedWithRegion === regionByName.get(key(area.region.trim())).id);
            const names = new Set(data.territories.filter(area => !area.archivedAt).map(area => JSON.stringify([key(area.region),key(area.area)])));
            for (const area of restoring) {
              const name = JSON.stringify([key(area.region),key(area.area)]);
              if (names.has(name)) fail('Có địa bàn trùng tên. Hãy xử lý dòng trùng trước khi khôi phục khu vực.',409);
              names.add(name);
              delete area.archivedAt; delete area.archivedBy; delete area.archivedWithRegion;
              area.version++; area.updatedAt = timestamp; area.updatedBy = user.username;
            }
          }
        }
        for (const row of targets) {
        if (operation === 'archive') { row.archivedAt = timestamp; row.archivedBy = user.username; }
        else { delete row.archivedAt; delete row.archivedBy; }
        row.version++; row.updatedAt = timestamp; row.updatedBy = user.username;
        }
      }
      data.archiveMutations = [...(data.archiveMutations || []).slice(-199),{id:mutationId,fingerprint}];
      data.updatedAt = timestamp;
      return snapshot(data,products,user);
    });
  }
  return {
    async snapshot(stateId, products, user, ifRevision) {
      assertUser(user); return preparedSnapshot(stateId, products, user, ifRevision);
    },
    async save(stateId, collection, input, products, user) {
      assertUser(user);
      if (['archive','restore','permanent-delete'].includes(collection)) return saveArchive(stateId, collection, input, products, user);
      if (collection === 'retail') return saveRetail(stateId, input, products, user);
      if (collection === 'regions') return saveRegion(stateId, input, products, user);
      if (collection === 'territories-batch') return saveTerritoryBatch(stateId, input, products, user);
      if (!["people", "territories"].includes(collection)) fail("Không tìm thấy bảng Đánh giá triển khai.", 404);
      if (!input || typeof input !== "object" || Array.isArray(input)) fail("Nội dung Đánh giá triển khai không hợp lệ.");
      const id = uuid(input.id), mutationId = uuid(input.mutationId);
      if (!Number.isSafeInteger(input.version) || input.version < 0) fail("Phiên bản dòng không hợp lệ.");
      return enqueue(stateId, async data => {
        const rows = data[collection], existing = rows.find(row => row.id === id);
        if (deletedRecord(data, collection, id)) fail('Dòng đã bị xóa vĩnh viễn. Hãy tải lại danh sách.',409);
        if (existing?.archivedAt) fail("Dòng đã được lưu trữ. Hãy khôi phục trước khi điều chỉnh.",409);
        const fingerprint = hash(input);
        if (existing?.lastMutation?.id === mutationId) {
          if (existing.lastMutation.fingerprint !== fingerprint) fail("Mã lần lưu đã được dùng cho nội dung khác.", 409);
          return snapshot(data, products, user);
        }
        if ((existing?.version || 0) !== input.version) fail("Dòng này vừa được thay đổi. Hãy đóng biểu mẫu, cập nhật và mở lại trước khi lưu.", 409);
        let fields;
        if (collection === "people") {
          if (existing?.retailAssignments) fail('Hãy điều chỉnh NPP tại tab Bán lẻ.',409);
          if (!KINDS.includes(input.kind)) fail("Loại người triển khai không hợp lệ.");
          if (existing && existing.kind !== input.kind) fail("Không thể chuyển loại của dòng đã tạo.");
          const name = text(input.name, "Tên");
          if (rows.some(row => !row.archivedAt && row.id !== id && row.kind === input.kind && key(row.name) === key(name))) fail("Tên này đã có trong danh sách.", 409);
          const assessment = existing?.assessment || "";
          if (typeof assessment !== "string" || assessment.length > 5000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(assessment)) fail("Đánh giá không hợp lệ (tối đa 5.000 ký tự).");
          if (input.territoryIds !== undefined) {
            const ids = input.territoryIds;
            if (!Array.isArray(ids) || ids.length > 200 || new Set(ids).size !== ids.length || ids.some(value => !activeTerritories(data).some(row => row.id === value))) fail('Danh sách địa bàn không hợp lệ.');
            if (existing && input.membershipRevision !== hash(memberships(activeTerritories(data), id))) fail('Địa bàn của người triển khai vừa thay đổi. Hãy cập nhật Đánh giá triển khai và mở lại.', 409);
            const timestamp = now();
            data.territories = data.territories.map(row => {
              if (row.archivedAt) return row;
              const current = split(row).implementers, linked = current.some(person => person.personId === id);
              if (linked === ids.includes(row.id)) return row;
              const next = linked ? current.filter(person => person.personId !== id) : [...current, {personId:id,tenderAssessment:'',salesAssessment:''}];
              if (next.length > 200) fail('Địa bàn đã có tối đa 200 người triển khai.');
              return withImplementers(row, next, timestamp, user.username);
            });
          }
          fields = { kind: input.kind, name, assessment: assessment.trim() };
        } else {
          const region = territoryRegion(data, input), area = text(input.area, "Địa bàn");
          if (rows.some(row => !row.archivedAt && row.id !== id && key(row.region) === key(region) && key(row.area) === key(area))) fail("Địa bàn này đã có trong khu vực. Hãy điều chỉnh dòng hiện có.", 409);
          if (input.deploymentModel !== undefined && input.deploymentModel !== 2) fail('Cấu trúc địa bàn không hợp lệ.');
          if (['assignments','implementers','deployedProducts','blockedProducts','inactiveProducts','pendingProducts','retailAssessments'].some(field => input[field] !== undefined))
            fail('Biểu mẫu này đã cũ. Hãy tải lại Đánh giá triển khai trước khi lưu.',409);
          const territoryAssignments = validateTerritoryAssignments(data,input,existing,region);
          const qldbNotes = validateTerritoryNotes(input,existing,territoryAssignments);
          fields = {region,area,note:noteText(input.note === undefined ? existing?.note : input.note),territoryAssignments,qldbNotes,...(!existing ? {deploymentModel:2,implementers:[]} : {})};
        }
        const row = { ...existing, id, ...fields, version: (existing?.version || 0) + 1, createdAt: existing?.createdAt || now(), updatedAt: now(), updatedBy: user.username,
          lastMutation: { id: mutationId, fingerprint } };
        if (existing) rows[rows.indexOf(existing)] = row; else rows.push(row);
        data.updatedAt = row.updatedAt;
        return snapshot(data, products, user);
      });
    }
  };
}
module.exports = { KINDS, createStore, assertUser };
