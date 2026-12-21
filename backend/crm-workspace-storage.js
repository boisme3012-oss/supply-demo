"use strict";
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const empty = () => ({schemaVersion:1, people:[], territories:[], updatedAt:''});
function validate(data) {
  if (data?.schemaVersion !== 1 || !Array.isArray(data.people) || !Array.isArray(data.territories)) throw new Error('Không đọc được cấu trúc Đánh giá triển khai đã lưu.');
  return data;
}
function createStorage({dataDir}) {
  const queues = new Map();
  const file = stateId => path.join(dataDir, `crm-workspace-${createHash('sha256').update(JSON.stringify(stateId)).digest('hex')}.json`);
  async function version(stateId) {

    try { const s = await fs.stat(file(stateId)); return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; }
    catch (e) { if (e.code === 'ENOENT') return 'absent'; throw e; }
  }
  async function read(stateId) {

    try { return validate(JSON.parse(await fs.readFile(file(stateId), 'utf8'))); }
    catch (e) { if (e.code === 'ENOENT') return empty(); throw e; }
  }
  async function mutate(stateId, change) {

    const operation = (queues.get(stateId) || Promise.resolve()).catch(() => {}).then(async () => {
      const data = await read(stateId), before = JSON.stringify(data);
      const result = await change(data);
      if (JSON.stringify(data) !== before) {
        await fs.mkdir(dataDir, {recursive:true});
        const temp = `${file(stateId)}.${randomUUID()}.tmp`;
        try { await fs.writeFile(temp, JSON.stringify(data), {mode:0o600, flag:'wx'}); await fs.rename(temp, file(stateId)); }
        finally { await fs.rm(temp, {force:true}); }
      }
      return result;
    });
    queues.set(stateId, operation);
    try { return await operation; }
    finally { if (queues.get(stateId) === operation) queues.delete(stateId); }
  }
  return {version, read, mutate};
}
module.exports = {createStorage};
