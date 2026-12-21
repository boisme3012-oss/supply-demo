"use strict";

// Only consume trusted server notifications/audit exports, never browser-supplied authorship.
const text = value => String(value ?? "").trim();
const lists = { hospitals: "hospitals", centralTenders: "central", masterHospitals: "dashboard" };
const collections = { hospitals: "hospitalCatalogs", central: "centralTenderCatalogs" };
const listName = value => lists[value] || value;

function actions(catalog = {}) {
  const source = catalog.plannedActions ?? catalog.planned_actions;
  if (Array.isArray(source) && source.length) return source.map(value => {
    const action = typeof value === "string" ? { text: value } : value;
    if (!action || typeof action !== "object") return null;
    const result = action.result ?? action.actionResult ?? action.action_result ?? action.outcome;
    return { ...action, text: text(action.text || action.action || action.label),
      ...(result === undefined ? {} : { result: text(result) }) };
  }).filter(action => action?.text);
  return text(catalog.plannedAction || catalog.planned_action).split(/\r?\n/).filter(Boolean).map(value => ({ text: text(value) }));
}

function recoverXddmActionCreators(demo = {}, { notifications = [], auditLogs = [], users = [] } = {}) {
  const output = { ...demo };
  for (const key of Object.keys(lists)) {
    output[key] = (demo[key] || []).map(hospital => ({ ...hospital,
      ...(Array.isArray(hospital.catalogs) ? { catalogs: hospital.catalogs.map(catalog => ({ ...catalog })) } : {})
    }));
  }
  const repairs = [];
  const unresolved = [];
  const catalogs = [];
  for (const [key, listType] of Object.entries(lists)) {
    for (const hospital of output[key] || []) {
      for (const catalog of hospital.catalogs || []) {
        catalogs.push({ listType, hospitalId: text(hospital.id), catalogId: text(catalog.id), catalog });
      }
    }
  }
  const knownUsers = new Map(users.map(user => [text(user.username).toLowerCase(), user]));
  for (const location of catalogs) {
    const { listType, hospitalId, catalogId, catalog } = location;
    const current = actions(catalog);
    if (!current.length) continue;
    const evidence = current.map(() => ({ action: [], result: [] }));
    const match = candidate => {
      // Explicit IDs take precedence: identical wording is not proof of identity.
      const matches = current.map((action, index) => ({ action, index })).filter(({ action }) =>
        text(candidate.id) && text(action.id)
          ? text(candidate.id) === text(action.id)
          : text(candidate.text) === text(action.text));
      return matches.length === 1 ? matches[0].index : -1;
    };
    const add = (candidate, kind, creator, source) => {
      const index = match(candidate);
      if (index < 0 || !text(creator.username)) return;
      evidence[index][kind].push({ ...creator, username: text(creator.username), source });
    };
    const explicit = (candidate, source) => {
      add(candidate, "action", { username: candidate.createdBy || candidate.created_by,
        role: candidate.createdByRole || candidate.created_by_role,
        displayName: candidate.createdByDisplayName || candidate.created_by_display_name,
        createdAt: candidate.createdAt || candidate.created_at }, source);
      add(candidate, "result", { username: candidate.resultCreatedBy || candidate.result_created_by,
        role: candidate.resultCreatedByRole || candidate.result_created_by_role,
        displayName: candidate.resultCreatedByDisplayName || candidate.result_created_by_display_name,
        createdAt: candidate.resultCreatedAt || candidate.result_created_at }, source);
    };
    current.forEach(action => explicit(action, "stored"));
    for (const notification of notifications) {
      if (notification.type !== "action_created" || listName(notification.listType) !== listType ||
          text(notification.hospitalId) !== hospitalId || text(notification.catalogId) !== catalogId) continue;
      add({ id: notification.actionId, text: notification.actionText }, "action", {
        username: notification.actorUsername, displayName: notification.actorDisplayName,
        createdAt: notification.createdAt
      }, `notification:${text(notification.id)}`);
    }
    for (const log of auditLogs) {
      if ((log.module_name || log.moduleName) !== "xddmDemo" || Number(log.status_code ?? log.statusCode) !== 200) continue;
      const before = log.before_data || log.beforeData || {};
      const after = log.after_data || log.afterData || {};
      const relevant = entry => entry.collection === collections[listType] && entry.id === `${hospitalId}::${catalogId}`;
      const source = `audit:${text(log.id)}`;
      for (const entry of [...(before.removed || []), ...(before.updated || []), ...(after.added || []), ...(after.updated || [])].filter(relevant)) {
        // Compact fingerprints cannot prove the author of individual actions.
        if (Array.isArray(entry.value?.plannedActions) || Array.isArray(entry.value?.planned_actions)) {
          actions(entry.value).forEach(action => explicit(action, source));
        }
      }
      if ((log.request_path || log.requestPath) !== "/api/xddm" ||
          (log.request_method || log.requestMethod) !== "POST") continue;
      for (const entry of (after.updated || []).filter(relevant)) {
        const previous = (before.updated || []).find(item => relevant(item));
        const oldSource = previous?.value?.plannedActions ?? previous?.value?.planned_actions;
        const newSource = entry.value?.plannedActions ?? entry.value?.planned_actions;
        if (!Array.isArray(oldSource) || !Array.isArray(newSource)) continue;
        const oldActions = actions({ plannedActions: oldSource });
        if (oldActions.some(action => !text(action.id))) continue;
        for (const action of actions({ plannedActions: newSource })) {
          if (!text(action.id)) continue;
          const old = oldActions.find(item => text(item.id) === text(action.id));
          const creator = { username: log.actor_username || log.actorUsername, createdAt: log.created_at || log.createdAt };
          if (!old) add(action, "action", creator, source);
          // An existing non-empty result is not evidence that its latest editor created it.
          if (old && Object.hasOwn(old, "result") && !text(old.result) &&
              !text(old.resultCreatedBy || old.result_created_by) && text(action.result)) {
            add(action, "result", creator, source);
          }
        }
      }
    }
    let changed = false;
    current.forEach((action, index) => {
      for (const kind of ["action", "result"]) {
        const prefix = kind === "action" ? "created" : "resultCreated";
        const ownerField = `${prefix}By`;
        const candidates = evidence[index][kind];
        const owners = new Set(candidates.map(item => item.username.toLowerCase()));
        const locationInfo = { listType, hospitalId, catalogId, actionId: text(action.id), actionText: action.text, kind };
        if (owners.size === 1) {
          const owner = candidates[0].username;
          const user = knownUsers.get(owner.toLowerCase());
          const nonEmpty = field => candidates.map(item => text(item[field])).find(Boolean) || "";
          const fields = { [ownerField]: owner, [`${prefix}ByRole`]: nonEmpty("role") || text(user?.role),
            [`${prefix}ByDisplayName`]: nonEmpty("displayName") || text(user?.displayName || user?.display),
            [`${prefix}At`]: nonEmpty("createdAt") };
          const patch = Object.fromEntries(Object.entries(fields).filter(([field, value]) => !text(action[field]) && value));
          if (Object.keys(patch).length) {
            Object.assign(action, patch);
            changed = true;
            repairs.push({ ...locationInfo, fields: patch, sources: [...new Set(candidates.map(item => item.source))] });
          }
        } else if (!text(action[ownerField]) && (kind === "action" || text(action.result))) {
          unresolved.push({ ...locationInfo, reason: owners.size > 1 ? "conflicting_evidence" : "missing_evidence" });
        }
      }
    });
    if (changed) catalog.plannedActions = current;
  }
  return { xddmDemo: output, repairs, unresolved };
}

module.exports = { recoverXddmActionCreators };
