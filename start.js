"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, randomUUID: uuid } = require("node:crypto");
const { hashPassword } = require("./backend/password-auth");
const { createResolver } = require("./backend/task-source-access");
const { createStore: taskStore } = require("./backend/task-drafts");
const { createStore: crmStore } = require("./backend/crm-workspace");
const debt = require("./backend/receivables");

// The reference month in sample/ is December 2026. Keep sample contracts
// visible when running the demonstration in other months or years.
function sample(name, asOf = new Date()) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "numeric"
  }).formatToParts(asOf);
  const year = Number(parts.find(p => p.type === "year").value);
  const month = Number(parts.find(p => p.type === "month").value);
  const shift = (year - 2026) * 12 + month - 12;
  const raw = fs.readFileSync(path.join(__dirname, "sample", name + ".json"), "utf8");
  const out = JSON.parse(raw, (key, val) => {
    if (typeof val !== "string") return val;
    return val.replace(/^(20\d\d)-(\d\d)(?=-|$)/, (_, y, m) =>
      new Date(Date.UTC(Number(y), Number(m) - 1 + shift, 1)).toISOString().slice(0, 7));
  });
  if (name === "state") out.cdccYears = [year - 1, year, year + 1, year + 2];
  return out;
}

async function initialize(dataDir) {
  const now = new Date();
  const users = sample("accounts", now);
  const state = sample("state", now);
  const examples = sample("workflows", now);
  const credentials = [];
  const auth = [];
  for (const user of users) {
    const pass = randomBytes(12).toString("base64url");
    credentials.push([user.username, pass]);
    auth.push({ ...user, passwordHash: await hashPassword(pass) });
  }
  const save = (name, value) => fs.writeFileSync(path.join(dataDir, name),
    JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
  save("state.json", state);
  save("auth-users.json", auth);

  const actor = users.find(u => u.role === "admin");
  const stateId = "demo";
  const tasks = taskStore({ dataDir });
  const resolve = createResolver({ readBusinessPlan: async () => state.businessPlan, rowId: row => row.id });
  for (const { contextLabel, objectName, sourceRef, action, performers, viewers } of examples.tasks) {
    const context = { contextLabel, objectName };
    let link = context;
    if (sourceRef) {
      const id = uuid();
      await tasks.createHandoff(stateId, { ...context, sourceRef, id }, actor, resolve);
      link = { handoffId: id };
    }
    await tasks.save(stateId, { ...link, id: uuid(), version: 0, mutationId: uuid(),
      priority: "normal", expectedResult: "", assigneeName: "", dueDate: "", note: "",
      actions: [{ id: uuid(), text: action, result: "" }], participants: { performers, viewers }
    }, actor, resolve, users);
  }
  const ledger = debt.createStore({ dataDir });
  await ledger.write(stateId, "main", data =>
    debt.createInvoiceForNewDealer(data, { ...examples.invoice, mutationId: uuid() }, actor));
  const crm = crmStore({ dataDir });
  const fresh = () => ({ id: uuid(), mutationId: uuid(), version: 0 });
  for (const { region, area, name, distributor } of examples.territories) {
    const territory = fresh();
    await crm.save(stateId, "territories", { ...territory, region, area }, [], actor);
    const person = uuid();
    await crm.save(stateId, "retail", {
      ...fresh(), name: distributor, newQldbs: [{ id: person, name }],
      retailAssignments: [{ personId: person, territoryIds: [territory.id] }]
    }, [], actor);
  }
  save("ready", true);
  return credentials;
}

async function main() {
  const root = path.join(__dirname, ".demo-local");
  if (!fs.existsSync(root)) {
    const temp = fs.mkdtempSync(path.join(__dirname, ".demo-new-"));
    const credentials = await initialize(temp);
    fs.renameSync(temp, root);
    console.log("Tài khoản mẫu và mật khẩu ngẫu nhiên chỉ hiện lần đầu. Hãy lưu riêng để dùng lại.");
    for (const [name, pass] of credentials) console.log(name.padEnd(17), pass);
  } else {
    if (fs.lstatSync(root).isSymbolicLink() || !["ready", "state.json", "auth-users.json"].every(file =>
      fs.existsSync(path.join(root, file)) && fs.lstatSync(path.join(root, file)).isFile())) {
      throw new Error("Thư mục .demo-local không hợp lệ. Hãy giải nén bộ demo vào thư mục mới.");
    }
    console.log("Dùng lại dữ liệu và mật khẩu cục bộ từ lần khởi tạo đầu tiên.");
  }
  require("./backend/server");
}
if (require.main === module) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { initialize, sample };
