"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { initialize, sample } = require("../start");
const sales = require("../backend/sales-access");
const { groupKey } = require("../backend/npp-group-quantity");
const { preparePickup, cdccNppSalesQuantities } = require("../backend/npp-pickups");
const { prepareNppGroupRename } = require("../backend/npp-group-rename");
const { stockHistory } = require("../backend/inventory-stock-history");
const stock = require("../shared/npp-stock-balance");
const { canPermanentlyDeleteArchive } = require("../backend/archive-permissions");
const users = sample("accounts");
const user = name => users.find(u => u.username === "demo." + name);
const admin = user("admin");
const readLot = state => stockHistory(state, "lot-A", admin);
const deals = state => state.businessPlan.npp.filter(r => r.product_name === "MẪU ALPHA");
const pickup = state => {
  const row = state.businessNppGroupQuantities[0];
  return { groupKey: row.groupKey, action: "create", pickupId: "test-first", baseUpdatedAt: row.updated_at,
    quantity: 50, unit_price: 1000, date: row.pickups[0].date, stock_tracking: "lot-v1", stock_row_id: "lot-A" };
};

test("T01 · Các dòng và lô hàng cùng tham chiếu sản phẩm mẫu", () => {
  const s = sample("state");
  const names = new Set(s.products.map(p => p.standard_name));
  assert.equal(names.size, 6);
  for (const row of [...Object.values(s.businessPlan).flat(), ...s.inventoryPurchase.stock, ...s.inventoryPurchase.purchasePlan])
    assert(names.has(row.product_name));
  for (const group of s.businessNppGroupQuantities)
    assert.equal(s.businessPlan.npp.filter(r => groupKey(r) === group.groupKey).length, 2);
  assert.equal(users.length, 9);
  assert.equal(new Set(users.map(u => u.role)).size, 8);
  for (const u of users) assert(!("password" in u) && !("passwordHash" in u));
});

test("T02 · Kho công ty chỉ trừ ba lần, không trừ giao bệnh viện lần hai", () => {
  const result = readLot(sample("state"));
  assert.deepEqual(result.rows.map(r=>r.channel).sort(), ["NPP","QLĐB","Đại lý"].sort());
  assert.equal(result.totalQuantity, 600);
  assert.equal(result.stock.quantity, 1400);
});
test("T03 · Tồn NPP ở CDCC và Bán hàng cùng bằng 120", () => {
  const s = sample("state"), g = s.businessNppGroupQuantities[0], rows = deals(s);
  assert.equal(stock(g, rows, Number), 120);
  assert.equal(cdccNppSalesQuantities(s, rows)[0].stock_balance, 120);
  assert.equal(g.planned_quantity, 200);
});
test("T04 · Ghi đợt lấy 50 rồi gửi lại chỉ làm giảm kho một lần", () => {
  const s = sample("state"), input = pickup(s);
  const updated = { ...s, ...preparePickup(s, input, admin).patch };
  assert.equal(readLot(updated).stock.quantity, 1350);
  assert.equal(preparePickup(updated, input, admin).changed, false);
  assert.equal(readLot(updated).totalQuantity, 650);
});
test("T05 · Đổi tên cả nhóm giữ đúng đợt lấy hàng và lô đã trừ", () => {
  const s = sample("state"), first = deals(s)[0], nextName = "NPP mô phỏng mới";
  const edited = s.businessPlan.npp.map(r => r.id === first.id ? { ...r, unit: nextName } : r);
  const result = prepareNppGroupRename(s, edited, { idOf: r => r.id, user: admin, mode: "rename-group", editedRowId: first.id });
  const updated = { ...s, ...result.patch, businessPlan: { ...s.businessPlan, npp: result.nextRows } };
  assert(deals(updated).every(r => r.unit === nextName));
  assert.equal(readLot(updated).totalQuantity, 600);
  assert.equal(readLot(updated).stock.quantity, 1400);
  const moved = updated.businessNppGroupQuantities.filter(g => g.npp === nextName);
  assert.equal(moved.length, 1);
  assert.deepEqual(moved[0].pickups, s.businessNppGroupQuantities[0].pickups);
});
test("T06 · Hàng lấy vượt tồn bị từ chối", () => {
  const s = sample("state");
  assert.throws(() => preparePickup(s, { ...pickup(s), quantity: 1401 }, admin), /không đủ/);
  assert.equal(readLot(s).stock.quantity, 1400);
});
test("T07 · Quyền QLĐB, NPP, đại lý và xóa vĩnh viễn", () => {
  const s = sample("state"), [a,b] = deals(s);
  assert(sales.canReadRow(user("area1"), "npp", a));
  assert(!sales.canReadRow(user("area2"), "npp", a));
  assert(!sales.canWriteRow(user("area1"), "npp", b));
  assert(sales.canReadRow(user("sales"), "npp", b));
  assert.throws(() => preparePickup(s, pickup(s), user("sales")), { statusCode: 403 });
  assert(sales.canWriteRow(user("sales"), "dealers", s.businessPlan.dealers[0]));
  assert(!sales.canWriteRow(user("sales"), "executing", s.businessPlan.executing[0]));
  assert.deepEqual(users.filter(canPermanentlyDeleteArchive).map(u=>u.username), ["demo.admin"]);
});
test("T08 · Giao việc, phân quyền người xem, công nợ và địa bàn độc lập", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "supply-test-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  await initialize(dataDir);
  const s = sample("state");
  const resolve = require("../backend/task-source-access").createResolver({ readBusinessPlan: async () => s.businessPlan, rowId: row => row.id });
  const store = require("../backend/task-drafts").createStore({ dataDir });
  const visible = await store.list("demo", user("area1"), resolve);
  assert.equal(visible.length, 2);
  assert.equal(visible.find(r => r.sourceRef).permissions.canEditResult, false);
  assert.equal(visible.find(r => !r.sourceRef).permissions.canEditResult, true);
  const executor = await store.list("demo", user("area2"), resolve);
  assert.equal(executor.length, 1);
  assert.equal(executor[0].permissions.canEditResult, true);
  const viewer = await store.list("demo", user("read"), resolve);
  assert.equal(viewer.length, 2);
  assert(viewer.every(r => !r.permissions.canEditResult));
  const debt = require("../backend/receivables");
  const ledger = await debt.createStore({ dataDir }).read("demo", "main");
  assert.equal(debt.invoiceSummary(ledger.invoices[0]).remaining, 150000);
  const crm = await require("../backend/crm-workspace").createStore({ dataDir }).snapshot("demo", [], admin);
  assert.equal(crm.territories.length, 2);
  assert.equal(crm.people.filter(r => r.kind === "npp").length, 2);
});
