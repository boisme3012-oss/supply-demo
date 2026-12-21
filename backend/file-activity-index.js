"use strict";
const fs = require("node:fs/promises"), path = require("node:path"), crypto = require("node:crypto");

// The two JSON workspaces commit their audit outboxes atomically with business
// data. Assign shared cursor IDs only after those commits become visible. This
// prevents ID collisions and missed deltas during concurrent cross-module writes.
function createReader({ dataDir, sources }) {
  const queues = new Map();
  return async function read(stateId, target) {
    const file = path.join(dataDir, `activity-index-${crypto.createHash("sha256").update(JSON.stringify([target, stateId])).digest("hex")}.json`);
    const pending = (queues.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
      const groups = await sources(stateId, target);
      let index;
      try { index = JSON.parse(await fs.readFile(file, "utf8")); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      let dirty = !index;
      if (!index) {
        index = { next: 0, ids: {} };
        // Preserve all existing task links/cursors when introducing the second source.
        for (const row of groups.tasks || []) {
          index.ids[`tasks:${row.id}`] = String(row.id);
          index.next = Math.max(index.next, Number(row.id));
        }
      }
      const rows = [];
      for (const [source, entries] of Object.entries(groups)) for (const row of entries) {
        const key = `${source}:${row.id}`;
        if (!index.ids[key]) { index.ids[key] = String(++index.next); dirty = true; }
        rows.push({ ...row, id: index.ids[key] });
      }
      if (dirty) {
        const temp = `${file}.${crypto.randomUUID()}.tmp`;
        try { await fs.writeFile(temp, JSON.stringify(index), { mode: 0o600 }); await fs.rename(temp, file); }
        finally { await fs.unlink(temp).catch(() => {}); }
      }
      return rows;
    });
    queues.set(file, pending);
    try { return await pending; } finally { if (queues.get(file) === pending) queues.delete(file); }
  };
}
module.exports = { createReader };
