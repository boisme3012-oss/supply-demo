const { recoverXddmActionCreators } = require("./xddm-action-creators");
const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const passwordAuth = require("./password-auth");
const accountManagement = require("./account-management");
const { applySecurityHeaders } = require("./browser-security");
const { AsyncLocalStorage } = require("async_hooks");
const { isDeepStrictEqual } = require("node:util");
const { prepareEntityWrite, serverUpdateTime, stampEntityUpdate, entityTimeReceipt, committedMutationData } = require("./entity-write-guard");
const {
  findSimilarSalesApprovals,
  findTechnicalDuplicate,
  sourceBatchIdFromPayload
} = require("./sales-approval-duplicates");
const {
  findRemovedAiApprovalSaleRecords,
  inspectSalesApprovalConsistency
} = require("./sales-approval-consistency");
const {
  buildXddmProductsLookup,
  buildXddmProductsSummary
} = require("../shared/xddm-products-query");
const { buildXddmProductSummary } = require("./xddm-product-summary");
const xddmProductRules = require("../shared/xddm-product-rules");
const { recentBusinessSalesEntries } = require("./business-recent-sales");
const { nppCompanySales, cdccNppSalesQuantities } = require("./npp-pickups");
const { groupKey: nppGroupKey, readableQuantities: readableNppQuantities } = require("./npp-group-quantity");
const { nppGroupIdentityChanged, prepareNppGroupRename } = require("./npp-group-rename");
const { buildBusinessSummary, NPP_HOSPITAL_DELIVERY_BASIS } = require("./business-summary");
const { createManualRowsWriter } = require("./manual-rows-writer");
const { createBusinessPreparedLayer, writableNppGroups } = require("./business-prepared-layer");
const { scopePayload: scopeBusinessPayload } = require("./business-read-access");
const { createInventoryPreparedLayer } = require("./inventory-prepared-layer");
const { createStockHistoryReader } = require("./inventory-stock-history");
const { assertArchivePermanentDeleter } = require("./archive-permissions");
const { createArchiveRowsWriter } = require("./archive-rows-writer");
const { CDCC_ACTIVITY_MODULES, createCdccActivityContextResolver, cdccActivityContextsForLog, cdccActivityOperation } = require("./activity-cdcc");
const { createActivityProductResolver, activityProductsForLog,
  attachActivityProductContexts, createActivityRecordProductResolver, activityRecordProductsForLog,
  activityRecordProductRefs, productName: activityCatalogProductName } = require("./activity-products");
const { createActivityHospitalResolver, activityHospitalsForLog } = require("./activity-hospitals");

// Standalone edition. One local origin and a private, fixed data directory.
const PORT = Number(process.argv[2] || 43170);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) throw Error("Cổng cần nằm trong khoảng 1024–65535.");
const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, ".demo-local");
if (!fs.existsSync(path.join(DATA_DIR,"ready"))) throw Error("Hãy chạy node start.js từ thư mục chính.");
const taskDrafts = require("./task-drafts");
const taskSourceAccess = require("./task-source-access");
const taskActivity = require("./task-activity");
const taskDraftStore = taskDrafts.createStore({ dataDir: DATA_DIR, auditMeta: () => activityAuditRequestMeta() });
const crmWorkspace = require("./crm-workspace");
const crmWorkspaceStores = new Map();
function crmWorkspaceStoreFor(dbTarget) {
  if (!crmWorkspaceStores.has(dbTarget)) crmWorkspaceStores.set(dbTarget, crmWorkspace.createStore({
    dataDir: DATA_DIR
  }));
  return crmWorkspaceStores.get(dbTarget);
}
const STATE_FILE = path.join(DATA_DIR, "state.json");
const AUTH_USERS_FILE = path.join(DATA_DIR, "auth-users.json");
const loginProtection = require("./login-throttle");
const LOGIN_PROXY_HOPS = 0;
const loginThrottle = loginProtection.createLoginThrottle({
  dataDir: DATA_DIR
});
const APP_STATE_ID = "demo";
const MAX_BODY_BYTES = 15 * 1024 * 1024;
const JSON_GZIP_MIN_BYTES = 1024;
const AUTH_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const AUTH_SESSION_SECRET = crypto.randomBytes(32).toString("hex");
const sseClients = new Set();
const CDCC_SNAPSHOT_CACHE_LIMIT = 12;
const cdccSnapshotPayloadCache = new Map();
const PRODUCT_SOURCE_SUMMARY_CACHE_LIMIT = 12;
const productSourceSummaryCache = new Map();
const XDDM_SUMMARY_CACHE_LIMIT = 12;
const xddmSummaryPayloadCache = new Map();
const XDDM_PRODUCTS_CACHE_LIMIT = 32;
const xddmProductsPayloadCache = new Map();
const salesApprovalMutationQueues = new Map();
const activityAuditContext = new AsyncLocalStorage();
const receivables = require("./receivables");
const receivablesStore = receivables.createStore({ dataDir: DATA_DIR, auditMeta: () => activityAuditRequestMeta() });
const readFileActivity = require("./file-activity-index").createReader({ dataDir: DATA_DIR, sources: async (stateId, target) => {
  const [tasks, ledger] = await Promise.all([taskDraftStore.activityLogs(stateId), receivablesStore.read(stateId, target)]);
  return { tasks, receivables: ledger.activityLogs || [] };
} });
const businessPreparedLayer = createBusinessPreparedLayer({
  readState,
  userFromRequest: (req, state) => businessPlanUserFromRequest(req, withSystemAuthUsers(state)),
  readablePlan: businessPlanReadableByUser,
  summarizePlan: summarizeBusinessPlanPayload,
  rowId: salesApprovalBusinessRowId
});
const inventoryPreparedLayer = createInventoryPreparedLayer({
  readState,
  userFromRequest: (req, state) => salesApprovalUserFromRequest(req, withSystemAuthUsers(state)),
  readablePlan: businessPlanReadableByUser,
  normalizeInventory: normalizeInventoryPayload
});
const readStockHistory = createStockHistoryReader({
  readState,
  userFromRequest: (req, state) => salesApprovalUserFromRequest(req, withSystemAuthUsers(state))
});
const writeArchiveRows = createArchiveRowsWriter({
  readState, patchState,
  normalizeState: normalizedStatePayload, cleanup: buildCdccSourceLifecycleCleanup,
  audit: writeStateMutationAudit,
  prepare(kind, payload, state) {
    const user = salesApprovalUserFromRequest(payload.request, state);
    if (kind === "businessPlan") {
      const tab = payload.tab || payload.businessPlanTab || "";
      assertBusinessArchiveWriter(user, tab);
      for (const row of state.businessPlan?.[tab] || []) {
        if ((payload.rowIds || []).includes(salesApprovalBusinessRowId(row))) salesAccess.assertRow(user, tab, row);
      }
      require("./business-group-archive").validateGroupArchive(state, tab, payload, user, salesApprovalBusinessRowId);
      return { user, prepared: prepareBusinessRowsArchive(state, tab, payload.rowIds, user) };
    }
    assertInventoryRecordDeleter(user);
    return { user, prepared: prepareInventoryRowsArchive(state, payload.rowIds, user,
      payload.tab || payload.inventoryPurchaseTab || "stock") };
  }
});

const salesAccess = require("./sales-access");
const businessAssignments = require("./business-assignment");
const businessRegions = require("./business-region-assignment");
const writeBusinessRegions = businessRegions.createWriter({
  readState, patchState,
  userFromRequest: (req, state) => salesApprovalUserFromRequest(req, withSystemAuthUsers(state)),
  rowId: salesApprovalBusinessRowId, audit: writeStateMutationAudit
});
const writeBusinessAssignment = businessAssignments.createBusinessAssignmentWriter({
  readState, patchState,
  userFromRequest: (req, state) => salesApprovalUserFromRequest(req, withSystemAuthUsers(state)),
  rowId: salesApprovalBusinessRowId, audit: writeStateMutationAudit
});

const dealerPlans = require("./dealer-plan");
const writeDealerPlan = dealerPlans.createDealerPlanWriter({
  readState, patchState,
  userFromRequest: (req, state) => salesApprovalUserFromRequest(req, withSystemAuthUsers(state)),
  rowId: salesApprovalBusinessRowId, audit: writeStateMutationAudit
});

const writeCdccProductMeta = require("./cdcc-product-meta").createCdccProductMetaWriter({
  readState, patchState,
  prepare: prepareCdccProductMeta, receipt: cdccProductMetaReceipt, audit: writeStateMutationAudit
});

const writeNppGroupQuantity = require("./npp-group-quantity").createQuantityWriter({
  readState, patchState,
  userFromRequest: (req, state) => salesApprovalUserFromRequest(req, withSystemAuthUsers(state)),
  audit: writeStateMutationAudit
});

const writeNppPickup = require("./npp-group-quantity").createQuantityWriter({
  readState, patchState,
  userFromRequest: (req, state) => salesApprovalUserFromRequest(req, withSystemAuthUsers(state)),
  audit: writeStateMutationAudit, prepareMutation: require("./npp-pickups").preparePickup
});

const writeManualRows = createManualRowsWriter({
  readState, patchState, audit: writeStateMutationAudit,
  prepare(moduleName, payload, state) {
    if (!Array.isArray(payload.rows) || !payload.rows.length || payload.rows.length > 500) {
      throw salesApprovalError("Danh sách dòng mới không hợp lệ (tối đa 500 dòng).", 400);
    }
    const user = businessPlanUserFromRequest(payload.req, withSystemAuthUsers(state));
    if (businessPlanRole(user) === "viewer") throw salesApprovalError("Bạn chỉ có quyền xem dữ liệu.", 403);
    const tab = String(payload.tab || "");
    const allowed = moduleName === "businessPlan" ? ["upcoming", "tenders", "planned", "dealers"] : ["stock", "purchasePlan"];
    if (!allowed.includes(tab)) throw salesApprovalError("Không được tạo dòng trực tiếp trong tab này.", 400);
    let rows = (moduleName === "businessPlan" ? normalizeBusinessPlanPayload : normalizeInventoryPayload)({ [tab]: payload.rows })[tab];
    const current = state[moduleName]?.[tab] || [];
    if (moduleName === "businessPlan" && tab === "dealers") {
      rows = dealerPlans.inheritDealerPlans(rows, current);
      rows = businessAssignments.inheritDealerAssignments(rows, current, user);
    }
    const currentIds = new Set(current.map(row => row.id));
    const next = [...rows.filter(row => !currentIds.has(row.id)), ...current];
    if (moduleName === "businessPlan") {
      assertBusinessPlanWritableByUser(user);
      salesAccess.assertTab(user, tab);
      salesAccess.assertRowsChange(user, tab, current, next, salesApprovalBusinessRowId);
      assertBusinessTabWriteSafe(tab, current, next);
    } else {
      assertInventoryModuleWriter(user);
      assertInventoryTabWriter(user, tab, current, next);
    }
    return { tab, rows };
  }
});

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon"
};

const DEFAULT_STATE = {
  products: [],
  businessPlan: {
    executing: [],
    npp: [],
    dealers: [],
    tenders: [],
    upcoming: [],
    planned: []
  },
  businessPlanUpdatedAt: {},
  businessNppGroupQuantities: [],
  businessNppGroupDeletionVersions: {},
  inventoryPurchase: {
    stock: [],
    purchasePlan: []
  },
  archive: {
    products: [],
    inventory: [],
    purchasePlan: [],
    sales: [],
    tenders: [],
    notes: []
  },
  permanentlyDeletedStockRowIds: [],
  settingsImportLogs: {
    history: [],
    errors: []
  },
  cdccConfigs: {},
  cdccForecasts: {},
  cdccForecastMeta: {},
  cdccSalesHistory: {},
  cdccAssignments: {},
  cdccYears: [2025, 2026, 2027],
  xddmDemo: {
    hospitals: [],
    centralTenders: [],
    masterHospitals: [],
    customProducts: []
  },
  xddmNotifications: [],
  salesApprovals: [],
  notes: [],
  authUsers: []
};

const tenderPlanning = require("./tender-planning");
const BUSINESS_RECORD_KEYS = Object.keys(DEFAULT_STATE.businessPlan);
const ARCHIVE_RECORD_KEYS = Object.keys(DEFAULT_STATE.archive);

const SYSTEM_AUTH_USERS = [];
const authStore = require("./auth-store").createAuthStore({
  stateFile: STATE_FILE, authFile: AUTH_USERS_FILE,
  systemUsers: SYSTEM_AUTH_USERS, filterUsers: withoutQldbAuthUsers
});

function allowedOrigins() {
  return [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`];
}

function setCors(req, res) {
  const origins = allowedOrigins();
  const requestOrigin = req.headers.origin;
  if (!origins.length) {
    res.setHeader("Access-Control-Allow-Origin", requestOrigin || "*");
  } else if (requestOrigin && origins.includes(requestOrigin)) {
    res.setHeader("Access-Control-Allow-Origin", requestOrigin);
  }
  res.setHeader("Vary", "Origin, Accept-Encoding");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "600");
}

function appStateIdForRequest() {
  return APP_STATE_ID;
}

function databaseTargetForRequest() {
  return "main";
}

function sendJson(req, res, statusCode, payload) {
  const auditContext = activityAuditContext.getStore();
  if (auditContext) auditContext.statusCode = Number(statusCode || 0);
  setCors(req, res);
  const body = Buffer.from(JSON.stringify(scopeBusinessPayload(payload, req.currentAuthUser)));
  const acceptsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
  if (acceptsGzip && body.length >= JSON_GZIP_MIN_BYTES) {
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
      "Cache-Control": "no-store"
    });
    res.end(zlib.gzipSync(body));
    return;
  }
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function sendSseEvent(res, eventName, payload = {}) {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function openEventStream(req, res) {
  setCors(req, res);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.write(": connected\n\n");
  const heartbeat = setInterval(() => {
    res.write(": ping\n\n");
  }, 25000);
  sseClients.add(res);
  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
    res.end();
  });
}

function broadcastStateUpdated(moduleName = "state", updatedAt = new Date().toISOString(), details = {}) {
  clearCdccSnapshotPayloadCache();
  clearProductSourceSummaryCache();
  clearXddmSummaryPayloadCache();
  clearXddmProductsPayloadCache();
  const payload = {
    moduleName,
    updatedAt,
    ...(details && typeof details === "object" && !Array.isArray(details) ? details : {})
  };
  for (const client of [...sseClients]) {
    try {
      sendSseEvent(client, "state-updated", payload);
    } catch (error) {
      sseClients.delete(client);
    }
  }
}

function clearCdccSnapshotPayloadCache() {
  cdccSnapshotPayloadCache.clear();
}

function cdccSnapshotPayloadCacheKey(state = {}, options = {}) {
  const user = options.user || {};
  return [
    options.dbTarget || "main",
    options.stateId || APP_STATE_ID,
    options.view || "full",
    String(user.role || "legacy-admin").toLowerCase(),
    String(user.username || "legacy-admin").toLowerCase(),
    state.updatedAt || "",
    businessPlanVietnamDateKey()
  ].join("::");
}

function rememberCdccSnapshotPayload(cacheKey = "", payload = {}) {
  if (!cacheKey) return payload;
  if (cdccSnapshotPayloadCache.size >= CDCC_SNAPSHOT_CACHE_LIMIT && !cdccSnapshotPayloadCache.has(cacheKey)) {
    const oldestKey = cdccSnapshotPayloadCache.keys().next().value;
    if (oldestKey) cdccSnapshotPayloadCache.delete(oldestKey);
  }
  cdccSnapshotPayloadCache.set(cacheKey, payload);
  return payload;
}

function clearProductSourceSummaryCache() {
  productSourceSummaryCache.clear();
}

function clearXddmSummaryPayloadCache() {
  xddmSummaryPayloadCache.clear();
}

function clearXddmProductsPayloadCache() {
  xddmProductsPayloadCache.clear();
}

function xddmProductsPayloadCacheKey(state = {}, options = {}) {
  return [
    options.dbTarget || "main",
    options.stateId || APP_STATE_ID,
    state.updatedAt || "",
    options.view || "lookup",
    options.offset || "0",
    options.limit || "",
    options.search || "",
    options.productType || "",
    options.activeIngredient || "",
    options.tt40Group || ""
  ].join("::");
}

function rememberXddmProductsPayload(cacheKey = "", payload = {}) {
  if (!cacheKey) return payload;
  if (xddmProductsPayloadCache.size >= XDDM_PRODUCTS_CACHE_LIMIT && !xddmProductsPayloadCache.has(cacheKey)) {
    const oldestKey = xddmProductsPayloadCache.keys().next().value;
    if (oldestKey) xddmProductsPayloadCache.delete(oldestKey);
  }
  xddmProductsPayloadCache.set(cacheKey, payload);
  return payload;
}

function xddmSummaryPayloadCacheKey(state = {}, options = {}) {
  return [
    options.dbTarget || "main",
    options.stateId || APP_STATE_ID,
    state.updatedAt || "",
    options.viewerKey || "public",
    options.scope || "all",
    options.listType || ""
  ].join("::");
}

function rememberXddmSummaryPayload(cacheKey = "", payload = {}) {
  if (!cacheKey) return payload;
  if (xddmSummaryPayloadCache.size >= XDDM_SUMMARY_CACHE_LIMIT && !xddmSummaryPayloadCache.has(cacheKey)) {
    const oldestKey = xddmSummaryPayloadCache.keys().next().value;
    if (oldestKey) xddmSummaryPayloadCache.delete(oldestKey);
  }
  xddmSummaryPayloadCache.set(cacheKey, payload);
  return payload;
}

function productSourceSummaryCacheKey(state = {}, options = {}) {
  return [
    options.dbTarget || "main",
    options.stateId || APP_STATE_ID,
    state.updatedAt || ""
  ].join("::");
}

function rememberProductSourceSummary(cacheKey = "", payload = {}) {
  if (!cacheKey) return payload;
  if (productSourceSummaryCache.size >= PRODUCT_SOURCE_SUMMARY_CACHE_LIMIT && !productSourceSummaryCache.has(cacheKey)) {
    const oldestKey = productSourceSummaryCache.keys().next().value;
    if (oldestKey) productSourceSummaryCache.delete(oldestKey);
  }
  productSourceSummaryCache.set(cacheKey, payload);
  return payload;
}

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function readAuthUsers(fallbackUsers = []) {
  return withoutQldbAuthUsers(fs.existsSync(AUTH_USERS_FILE)
    ? readJsonFile(AUTH_USERS_FILE, []) : fallbackUsers);
}

async function readTaskAuthState(stateId, dbTarget) {
  return withSystemAuthUsers({ authUsers: readAuthUsers() });
}

// Read-only projection. Do not call readState here: its normalization may write
// back business data. Assignment checks must never modify the source store.
async function readTaskBusinessPlan() {
  try { return JSON.parse(await fs.promises.readFile(STATE_FILE, "utf8")).businessPlan || {}; }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}

async function readTaskCdccRows(stateId, dbTarget) {
  let source;
  {
    try { source = JSON.parse(await fs.promises.readFile(STATE_FILE, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
  }
  // Exact live CDCC keys only. Display names are not permission identifiers.
  // These pure snapshot helpers never persist or prune forecasts/source data.
  const assignments = normalizeCdccAssignments(source.cdccAssignments);
  return buildCdccSnapshotBalanceRows(source).map(row => ({
    key: row.key, assignedUsername: assignments[row.key]?.assignedUsername || ""
  }));
}

function writeAuthUsers(users = []) {
  ensureDataDir();
  const nextUsers = withoutQldbAuthUsers(users);
  if (nextUsers.some(user => Object.hasOwn(user, "password") || Object.hasOwn(user, "legacy_password"))) {
    throw Object.assign(new Error("Thông tin xác thực phải được hash trước khi lưu."), { statusCode: 500 });
  }
  require("./auth-store").atomicJson(AUTH_USERS_FILE, nextUsers);
  return nextUsers;
}

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function normalizeProductText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isQldbAuthUser(user = {}) {
  return user?.role === "qldb" || String(user?.username || "").toLowerCase().startsWith("qldb.");
}

function withoutQldbAuthUsers(users = []) {
  return (Array.isArray(users) ? users : []).filter(user => !isQldbAuthUser(user));
}

function safeAuthUserForClient(user = {}) {
  if (!user || typeof user !== "object" || Array.isArray(user)) return {};
  const {
    password,
    passwordHash,
    password_hash,
    legacy_password,
    credentialVersion,
    sessionVersion,
    token,
    secret,
    credential,
    authorization,
    ...safeUser
  } = user;
  return safeUser;
}

function safeAuthUsersForClient(users = []) {
  return withoutQldbAuthUsers(users).map(safeAuthUserForClient);
}

function safeStateForClient(state = {}, user = {}) {
  const { salesApprovals, xddmNotifications, notes, permanentlyDeletedStockRowIds,
    businessNppGroupDeletionVersions, ...publicState } = state;
  const archive = normalizeArchivePayload(state.archive);
  // Legacy sync/backup and AI reads must obey the same scope as module APIs.
  // Only project the response: never persist a user's filtered snapshot.
  const cdcc = !CDCC_VIEW_ROLES.has(cdccUserRole(user))
    ? normalizeCdccPayload({})
    : cdccUserIsAssignmentRestricted(user) ? buildCdccPayloadForUser(state, user) : {};
  return scopeBusinessPayload({
    ...publicState,
    ...cdcc,
    xddmDemo: XDDM_VIEW_ROLES.has(xddmUserRole(user))
      ? xddmDemoScopedForUser(state.xddmDemo, user)
      : normalizeXddmDemoPayload({}),
    archive: {
      ...archive,
      notes: []
    },
    authUsers: safeAuthUsersForClient(state.authUsers)
  }, user);
}

async function readClientState(req, stateId, dbTarget) {
  const state = await readState(stateId, dbTarget);
  return safeStateForClient(state, salesApprovalUserFromRequest(req, state));
}

function base64UrlEncode(value = "") {
  return Buffer.from(String(value))
    .toString("base64")
    .replace(/=+$/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlDecode(value = "") {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(normalized.length + ((4 - normalized.length % 4) % 4), "=");
  return Buffer.from(padded, "base64").toString("utf8");
}

function authSessionSignature(body = "") {
  return crypto
    .createHmac("sha256", AUTH_SESSION_SECRET)
    .update(String(body))
    .digest("base64")
    .replace(/=+$/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function createAuthSessionForUser(user = {}, now = Date.now()) {
  const safeUser = safeAuthUserForClient(user);
  const expiresAtMs = now + AUTH_SESSION_TTL_MS;
  const body = base64UrlEncode(JSON.stringify({
    sub: String(safeUser.username || ""),
    username: String(safeUser.username || ""),
    role: String(safeUser.role || ""),
    displayName: String(safeUser.displayName || safeUser.display || ""),
    scopeName: String(safeUser.scopeName || ""),
    cv: passwordAuth.credentialVersion(user, AUTH_SESSION_SECRET),
    iat: now,
    exp: expiresAtMs
  }));
  return {
    token: `${body}.${authSessionSignature(body)}`,
    expiresAt: new Date(expiresAtMs).toISOString()
  };
}

function verifyAuthSessionToken(token = "", users = [], now = Date.now()) {
  const [body, signature, extra] = String(token || "").split(".");
  if (!body || !signature || extra) return null;
  if (!constantTimeEqual(signature, authSessionSignature(body))) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(body));
    if (!payload?.username || !Number.isFinite(payload.exp) || now >= payload.exp ||
        !Number.isFinite(payload.iat) || payload.iat > now || typeof payload.cv !== "string") return null;
    const username = String(payload.username || "").toLowerCase();
    const user = (Array.isArray(users) ? users : []).find(item =>
      String(item.username || "").toLowerCase() === username
    );
    return user && user.active !== false && constantTimeEqual(payload.cv, passwordAuth.credentialVersion(user, AUTH_SESSION_SECRET))
      ? safeAuthUserForClient(user) : null;
  } catch {
    return null;
  }
}

function withSystemAuthUsers(state) {
  // Environment identities seed an absent directory once in authStore.
  // They must never overwrite a password reset or resurrect deleted accounts.
  return { ...state, authUsers: withoutQldbAuthUsers(state?.authUsers) };
}

function normalizeXddmDemoPayload(value = {}) {
  const source = value && typeof value === "object" ? value : {};
  const list = values => Array.isArray(values)
    ? values.filter(item => item && typeof item === "object" && !Array.isArray(item))
    : [];
  return {
    hospitals: list(source.hospitals),
    centralTenders: list(source.centralTenders),
    masterHospitals: list(source.masterHospitals),
    customProducts: list(source.customProducts)
  };
}

function normalizeXddmNotifications(value = []) {
  return (Array.isArray(value) ? value : [])
    .filter(item => item && typeof item === "object" && !Array.isArray(item))
    .map(item => ({
      id: String(item.id || "").trim(),
      type: ["action_created", "action_completed", "action_approved"].includes(String(item.type || "").trim())
        ? String(item.type || "").trim()
        : "action_created",
      targetRole: String(item.targetRole || "").trim().toLowerCase() === "admin_xddm"
        ? "admin_xddm"
        : "manager_xddm",
      targetUsername: String(item.targetUsername || "").trim(),
      actorUsername: String(item.actorUsername || "").trim(),
      actorDisplayName: String(item.actorDisplayName || "").trim(),
      listType: xddmListTypeForKey(xddmListKey(item.listType)),
      hospitalId: String(item.hospitalId || "").trim(),
      hospitalName: String(item.hospitalName || "").trim(),
      catalogId: String(item.catalogId || "").trim(),
      catalogName: String(item.catalogName || "").trim(),
      actionId: String(item.actionId || "").trim(),
      actionText: String(item.actionText || "").trim(),
      originalNotificationId: String(item.originalNotificationId || "").trim(),
      createdAt: String(item.createdAt || "").trim(),
      approvedAt: String(item.approvedAt || "").trim(),
      readAt: String(item.readAt || "").trim()
    }))
    .filter(item => item.id && item.actionText && item.createdAt);
}

function normalizeXddmCustomProduct(product = {}) {
  const source = product && typeof product === "object" && !Array.isArray(product) ? product : {};
  const clean = value => String(value || "").replace(/\s+/g, " ").trim();
  const brandName = clean(source.brand_name || source.standard_name || source.product_name);
  const productType = clean(source.xddm_product_type || source.product_type).toLowerCase() === "partner"
    ? "partner"
    : "primary";
  return {
    id: clean(source.id) || `xddm-product-${crypto.randomBytes(12).toString("hex")}`,
    brand_name: brandName,
    standard_name: clean(source.standard_name),
    tt20: clean(source.tt20),
    tt40_group: clean(source.tt40_group || source.tt40),
    active_ingredient: clean(source.active_ingredient || source.active_ingredient_tt40),
    strength: clean(source.strength),
    tender_dosage_form: clean(source.tender_dosage_form || source.dosage_form),
    route: clean(source.route),
    unit: clean(source.unit),
    packaging: clean(source.packaging),
    vat_price: clean(source.vat_price),
    public_price: clean(source.public_price),
    visa_number: clean(source.visa_number),
    manufacturer: clean(source.manufacturer),
    country: clean(source.country),
    winning_price: clean(source.winning_price),
    winning_decision_info: clean(source.winning_decision_info),
    xddm_product_type: productType,
    product_group: "xddm",
    source_module: "xddm",
    xddm_custom_product: true,
    createdAt: clean(source.createdAt) || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

function xddmListKey(listType = "") {
  const normalized = String(listType || "").trim();
  if (normalized === "central") return "centralTenders";
  if (normalized === "dashboard" || normalized === "master" || normalized === "masterHospitals") return "masterHospitals";
  return "hospitals";
}

function xddmListTypeForKey(key = "") {
  if (key === "centralTenders") return "central";
  if (key === "masterHospitals") return "dashboard";
  return "hospitals";
}

const XDDM_ROW_KEYS = ["buildRows", "partnerRows", "expectedRows", "capabilityRows"];
const XDDM_BASE_PRODUCT_SYNC_COLUMNS = [
  { field: "tt20", label: "STT TT20/2022", aliases: ["STT TT20/2022"] },
  { field: "tt40_group", label: "Phân nhóm theo TT 40", aliases: ["Phân nhóm theo TT 40", "Phan nhom theo TT 40"] },
  { field: "brand_name", label: "Tên biệt dược", aliases: ["Tên biệt dược", "Ten biet duoc"] },
  { field: "active_ingredient", label: "Tên hoạt chất", aliases: ["Tên hoạt chất", "Ten hoat chat"] },
  { field: "strength", label: "Nồng độ - Hàm lượng", aliases: ["Nồng độ - Hàm lượng", "Nong do Ham luong"] },
  { field: "dosage_route", label: "Dạng bào chế, đường dùng", aliases: ["Dạng bào chế, đường dùng", "Dang bao che duong dung"] },
  { field: "unit", label: "Đơn vị tính", aliases: ["Đơn vị tính", "Don vi tinh"] },
  { field: "packaging", label: "Quy cách đóng gói", aliases: ["Quy cách đóng gói", "Quy cach dong goi"] },
  { field: "vat_price", label: "Đơn giá (VAT)", aliases: ["Đơn giá (VAT)", "Don gia VAT"] },
  { field: "public_price", label: "Giá Công Khai", aliases: ["Giá Công Khai", "Gia Cong Khai"] },
  { field: "visa_number", label: "Giấy phép lưu hành sản phẩm", aliases: ["Giấy phép lưu hành sản phẩm", "Giay phep luu hanh san pham"] },
  { field: "manufacturer", label: "Hãng sản xuất", aliases: ["Hãng sản xuất", "Hang san xuat"] },
  { field: "country", label: "Nước sản xuất", aliases: ["Nước sản xuất", "Nuoc san xuat"] },
  { field: "winning_price", label: "Thông Tin Trúng Thầu - Giá TT", aliases: ["Thông Tin Trúng Thầu - Giá TT", "Thong Tin Trung Thau - Gia TT"] },
  { field: "winning_decision_info", label: "Thông tin trúng thầu (QĐTT, ngày QĐ, nơi TT)", aliases: ["Thông tin trúng thầu (QĐTT, ngày QĐ, nơi TT)", "Thong tin trung thau QDTT ngay QD noi TT"] }
];

function xddmBaseProductSyncValues(product = {}) {
  const clean = value => String(value || "").replace(/\s+/g, " ").trim();
  const dosageForm = clean(product.tender_dosage_form || product.license_dosage_form || product.dosage_form);
  const route = clean(product.route);
  return {
    tt20: clean(product.tt20),
    tt40_group: clean(product.tt40_group || product.tt40),
    brand_name: clean(product.brand_name || product.standard_name || product.product_name),
    active_ingredient: clean(product.active_ingredient || product.active_ingredient_tt40),
    strength: clean(product.strength),
    dosage_route: [dosageForm, route].filter((value, index, values) => value && values.indexOf(value) === index).join(" / "),
    unit: clean(product.unit),
    packaging: clean(product.packaging),
    vat_price: clean(product.vat_price),
    public_price: clean(product.public_price),
    visa_number: clean(product.visa_number),
    manufacturer: clean(product.manufacturer),
    country: clean(product.country),
    winning_price: clean(product.winning_price),
    winning_decision_info: clean(product.winning_decision_info)
  };
}

function xddmRowLinkedToBaseProduct(row = {}, productId = "", previousProduct = {}) {
  const rowProductId = String(row?.source_product_id || "").trim();
  if (rowProductId) return rowProductId === productId;
  if (row?.base_product_linked !== true) return false;
  const previousName = previousProduct.brand_name || previousProduct.standard_name || previousProduct.product_name;
  const rowName = row.brand_name ||
    row.raw_source_row?.["Tên biệt dược"] ||
    row.raw_source_row?.["Ten biet duoc"];
  return Boolean(previousName && sourceProductExactKey(rowName) === sourceProductExactKey(previousName));
}

function syncXddmAssignmentProductNames(assignments = [], previousProduct = {}, product = {}) {
  const previousName = previousProduct.brand_name || previousProduct.standard_name || previousProduct.product_name;
  const nextName = product.brand_name || product.standard_name || product.product_name;
  const previousKey = sourceProductExactKey(previousName);
  if (!previousKey || !nextName || previousKey === sourceProductExactKey(nextName)) {
    return { changed: false, assignments };
  }
  let changed = false;
  const replaceName = value => {
    if (sourceProductExactKey(value) !== previousKey) return value;
    changed = true;
    return nextName;
  };
  const nextAssignments = (Array.isArray(assignments) ? assignments : []).map(assignment => {
    const nextAssignment = { ...assignment };
    if (Array.isArray(assignment?.products)) nextAssignment.products = assignment.products.map(replaceName);
    ["product", "brand_name", "productName"].forEach(field => {
      if (Object.prototype.hasOwnProperty.call(assignment || {}, field)) {
        nextAssignment[field] = replaceName(assignment[field]);
      }
    });
    return nextAssignment;
  });
  return { changed, assignments: changed ? nextAssignments : assignments };
}

function syncXddmBaseProductIntoDemo(currentDemo = {}, previousProduct = {}, product = {}) {
  const demo = normalizeXddmDemoPayload(currentDemo);
  const productId = String(product.id || "").trim();
  const values = xddmBaseProductSyncValues(product);
  const syncedAt = new Date().toISOString();
  const stats = { rows: 0, catalogs: 0, hospitals: 0 };

  const syncRows = rows => {
    let changed = false;
    const nextRows = (Array.isArray(rows) ? rows : []).map(row => {
      if (!xddmRowLinkedToBaseProduct(row, productId, previousProduct)) return row;
      changed = true;
      stats.rows += 1;
      const rawSourceRow = row.raw_source_row && typeof row.raw_source_row === "object" && !Array.isArray(row.raw_source_row)
        ? { ...row.raw_source_row }
        : {};
      XDDM_BASE_PRODUCT_SYNC_COLUMNS.forEach(column => {
        rawSourceRow[column.label] = values[column.field];
        column.aliases.forEach(alias => {
          rawSourceRow[alias] = values[column.field];
        });
      });
      return {
        ...row,
        ...values,
        source_product_id: productId,
        base_product_linked: true,
        xddm_custom_product_linked: true,
        raw_source_row: rawSourceRow,
        base_product_synced_at: syncedAt
      };
    });
    return { changed, rows: nextRows };
  };

  const syncHospital = hospital => {
    let hospitalChanged = false;
    let nextHospital = hospital;
    if (Array.isArray(hospital.catalogs)) {
      const catalogs = hospital.catalogs.map(catalog => {
        const synced = syncRows(catalog?.buildRows);
        const blocked = syncRows(catalog?.capabilityRows);
        if (!synced.changed && !blocked.changed) return catalog;
        const syncedAssignments = syncXddmAssignmentProductNames(catalog?.participantAssignments, previousProduct, product);
        hospitalChanged = true;
        stats.catalogs += 1;
        return {
          ...catalog,
          buildRows: synced.rows,
          buildRowsCount: synced.rows.length,
          capabilityRows: blocked.rows,
          capabilityRowsCount: blocked.rows.length,
          ...(syncedAssignments.changed ? { participantAssignments: syncedAssignments.assignments } : {}),
          updatedAt: syncedAt,
          summaryOnly: false
        };
      });
      if (hospitalChanged) nextHospital = { ...hospital, catalogs, updatedAt: syncedAt, summaryOnly: false };
    } else {
      const synced = syncRows(hospital.buildRows);
      const blocked = syncRows(hospital.capabilityRows);
      if (synced.changed || blocked.changed) {
        const syncedAssignments = syncXddmAssignmentProductNames(hospital.participantAssignments, previousProduct, product);
        hospitalChanged = true;
        stats.catalogs += 1;
        nextHospital = {
          ...hospital,
          buildRows: synced.rows,
          buildRowsCount: synced.rows.length,
          capabilityRows: blocked.rows,
          capabilityRowsCount: blocked.rows.length,
          ...(syncedAssignments.changed ? { participantAssignments: syncedAssignments.assignments } : {}),
          updatedAt: syncedAt,
          summaryOnly: false
        };
      }
    }
    if (hospitalChanged) stats.hospitals += 1;
    return nextHospital;
  };

  return {
    xddmDemo: {
      ...demo,
      hospitals: demo.hospitals.map(syncHospital),
      centralTenders: demo.centralTenders.map(syncHospital)
    },
    stats
  };
}

function xddmHospitalNameKey(hospital = {}) {
  return normalizeText(hospital?.name || hospital?.fileName || "");
}

function xddmSourceHospitalDirectlyLinkedToMaster(sourceHospital = {}, masterHospital = {}) {
  const masterId = String(masterHospital?.id || "").trim();
  const linkedId = String(sourceHospital?.masterHospitalId || "").trim();
  if (masterId && linkedId && linkedId === masterId) return true;
  const masterName = xddmHospitalNameKey(masterHospital);
  return Boolean(masterName && !linkedId && xddmHospitalNameKey(sourceHospital) === masterName);
}

function xddmCatalogParticipantIds(catalog = {}) {
  const ids = [];
  const addId = value => {
    const id = String(value || "").trim();
    if (id && !ids.includes(id)) ids.push(id);
  };
  (Array.isArray(catalog.participantHospitalIds) ? catalog.participantHospitalIds : []).forEach(addId);
  (Array.isArray(catalog.participantMasterHospitalIds) ? catalog.participantMasterHospitalIds : []).forEach(addId);
  (Array.isArray(catalog.participantHospitals) ? catalog.participantHospitals : []).forEach(hospital => addId(hospital?.id));
  return ids;
}

function xddmCatalogLinkedToMaster(catalog = {}, masterHospital = {}) {
  const masterId = String(masterHospital?.id || "").trim();
  if (masterId && xddmCatalogParticipantIds(catalog).includes(masterId)) return true;
  const masterName = xddmHospitalNameKey(masterHospital);
  if (!masterName) return false;
  return (Array.isArray(catalog.participantHospitals) ? catalog.participantHospitals : [])
    .some(hospital => xddmHospitalNameKey(hospital) === masterName);
}

function xddmMasterHospitalDeleteBlockers(currentDemo = {}, masters = []) {
  const demo = normalizeXddmDemoPayload(currentDemo);
  const selectedMasters = Array.isArray(masters) ? masters.filter(Boolean) : [];
  const blockers = [];
  selectedMasters.forEach(master => {
    demo.hospitals.forEach(sourceHospital => {
      if (!xddmSourceHospitalDirectlyLinkedToMaster(sourceHospital, master)) return;
      xddmCatalogsForHospital(sourceHospital).forEach(catalog => blockers.push({ master, sourceHospital, catalog, sourceListType: "hospitals" }));
    });
    demo.centralTenders.forEach(sourceHospital => {
      const directlyLinked = xddmSourceHospitalDirectlyLinkedToMaster(sourceHospital, master);
      xddmCatalogsForHospital(sourceHospital).forEach(catalog => {
        if (directlyLinked || xddmCatalogLinkedToMaster(catalog, master)) {
          blockers.push({ master, sourceHospital, catalog, sourceListType: "central" });
        }
      });
    });
  });
  return blockers;
}

function xddmCatalogsForHospital(hospital = {}) {
  if (Array.isArray(hospital.catalogs)) {
    return hospital.catalogs.filter(item => item && typeof item === "object" && !Array.isArray(item));
  }
  const hospitalId = String(hospital.id || "hospital").trim() || "hospital";
  if (xddmRowCountFor(hospital, "buildRows") ||
    xddmRowCountFor(hospital, "partnerRows") ||
    xddmRowCountFor(hospital, "expectedRows") ||
    xddmRowCountFor(hospital, "capabilityRows") ||
    hospital.fileName ||
    hospital.importedAt ||
    hospital.updatedAt) {
    return [{
      id: hospital.defaultCatalogId || `${hospitalId}-catalog-default`,
      name: hospital.catalogName || hospital.fileName || "Danh mục mặc định",
      note: hospital.catalogNote || "",
      status: hospital.catalogStatus || hospital.status || "",
      statusDescription: hospital.catalogStatusDescription || hospital.statusDescription || hospital.status_description || "",
      plannedAction: hospital.catalogPlannedAction || hospital.plannedAction || hospital.planned_action || "",
      plannedActions: Array.isArray(hospital.catalogPlannedActions)
        ? hospital.catalogPlannedActions
        : Array.isArray(hospital.plannedActions)
          ? hospital.plannedActions
          : [],
      expectedBuildDate: hospital.expectedBuildDate || hospital.expected_build_date || "",
      officialBuildDate: hospital.officialBuildDate || hospital.official_build_date || "",
      fileName: hospital.fileName || "",
      createdAt: hospital.createdAt || "",
      updatedAt: hospital.updatedAt || hospital.importedAt || hospital.createdAt || "",
      importedAt: hospital.importedAt || "",
      sourceSheets: Array.isArray(hospital.sourceSheets) ? hospital.sourceSheets : [],
      participantHospitalIds: Array.isArray(hospital.participantHospitalIds) ? hospital.participantHospitalIds : [],
      participantMasterHospitalIds: Array.isArray(hospital.participantMasterHospitalIds) ? hospital.participantMasterHospitalIds : [],
      participantHospitals: Array.isArray(hospital.participantHospitals) ? hospital.participantHospitals : [],
      buildRows: Array.isArray(hospital.buildRows) ? hospital.buildRows : [],
      partnerRows: Array.isArray(hospital.partnerRows) ? hospital.partnerRows : [],
      expectedRows: Array.isArray(hospital.expectedRows) ? hospital.expectedRows : [],
      capabilityRows: Array.isArray(hospital.capabilityRows) ? hospital.capabilityRows : [],
      summaryOnly: hospital.summaryOnly === true
    }];
  }
  return [];
}

function assertXddmCrossTabProducts(previousDemo = {}, nextDemo = {}) {
  for (const key of ["hospitals", "centralTenders", "masterHospitals"]) {
    const beforeById = new Map((previousDemo[key] || []).map(hospital => [String(hospital.id || ""), hospital]));
    for (const hospital of nextDemo[key] || []) {
      const beforeCatalogs = new Map(xddmCatalogsForHospital(beforeById.get(String(hospital.id || "")) || {})
        .map(catalog => [xddmCatalogId(catalog), catalog]));
      for (const catalog of xddmCatalogsForHospital(hospital)) {
        const before = beforeCatalogs.get(xddmCatalogId(catalog));
        // Metadata-only updates do not rewrite old product data.
        if (before && isDeepStrictEqual(before.buildRows, catalog.buildRows) &&
            isDeepStrictEqual(before.capabilityRows, catalog.capabilityRows)) continue;
        xddmProductRules.assertCatalog(catalog);
      }
    }
  }
}

function xddmRowCountFor(value = {}, rowsKey = "") {
  return Array.isArray(value?.[rowsKey]) ? value[rowsKey].length : 0;
}

function xddmReportedRowCountFor(value = {}, rowsKey = "") {
  const countKey = `${rowsKey}Count`;
  if (value?.[countKey] !== undefined && value?.[countKey] !== null && value?.[countKey] !== "") {
    return toNumber(value[countKey]);
  }
  return xddmRowCountFor(value, rowsKey);
}

function xddmConcreteRowCount(value = {}) {
  return XDDM_ROW_KEYS.reduce((sum, rowsKey) => sum + xddmRowCountFor(value, rowsKey), 0);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function xddmCatalogId(catalog = {}) {
  return String(catalog?.id || "").trim();
}

function xddmSafeIdSegment(value = "") {
  return (normalizeText(value).replace(/\s+/g, "-") || String(Date.now()))
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function xddmUniqueCatalogId(baseName = "", existingCatalogs = [], clonedAt = new Date().toISOString()) {
  const existingIds = new Set((Array.isArray(existingCatalogs) ? existingCatalogs : [])
    .map(xddmCatalogId)
    .filter(Boolean));
  const base = `xddm-catalog-${xddmSafeIdSegment(`${baseName}-${clonedAt}`)}`;
  let candidate = base;
  let index = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base}-${index}`;
    index += 1;
  }
  return candidate;
}

function xddmCatalogNeedsDetailRows(catalog = {}) {
  return Boolean(catalog && typeof catalog === "object" && !Array.isArray(catalog) &&
    XDDM_ROW_KEYS.reduce((sum, rowsKey) => sum + xddmReportedRowCountFor(catalog, rowsKey), 0) > 0 &&
    xddmConcreteRowCount(catalog) === 0);
}

function duplicateXddmCatalogInDemo(currentDemo = {}, options = {}) {
  const demo = normalizeXddmDemoPayload(currentDemo);
  const targetKey = xddmListKey(options.listType || "");
  const hospitalId = String(options.hospitalId || "").trim();
  const catalogId = String(options.catalogId || "").trim();
  if (!hospitalId) {
    const error = new Error("Thiếu bệnh viện/gói thầu để nhân bản XDDM.");
    error.statusCode = 400;
    throw error;
  }
  if (!catalogId) {
    const error = new Error("Thiếu danh mục/gói thầu cần nhân bản.");
    error.statusCode = 400;
    throw error;
  }
  const hospitalIndex = demo[targetKey].findIndex(hospital => String(hospital.id || "") === hospitalId);
  if (hospitalIndex < 0) {
    const error = new Error("Không tìm thấy bệnh viện/gói thầu XDDM trên server.");
    error.statusCode = 404;
    throw error;
  }
  const hospital = demo[targetKey][hospitalIndex];
  const catalogs = xddmCatalogsForHospital(hospital).map(cloneJson);
  const sourceIndex = catalogs.findIndex(catalog => xddmCatalogId(catalog) === catalogId);
  if (sourceIndex < 0) {
    const error = new Error("Không tìm thấy danh mục/gói thầu cần nhân bản trên server.");
    error.statusCode = 404;
    throw error;
  }
  const sourceCatalog = catalogs[sourceIndex];
  const payloadSourceCatalog = options.sourceCatalog && typeof options.sourceCatalog === "object" && !Array.isArray(options.sourceCatalog)
    ? cloneJson(options.sourceCatalog)
    : null;
  const payloadSourceMatches = payloadSourceCatalog && xddmCatalogId(payloadSourceCatalog) === catalogId;
  let hydratedSourceCatalog = sourceCatalog;
  if (payloadSourceMatches &&
    xddmConcreteRowCount(payloadSourceCatalog) > 0 &&
    xddmConcreteRowCount(payloadSourceCatalog) >= xddmConcreteRowCount(sourceCatalog)) {
    hydratedSourceCatalog = {
      ...cloneJson(sourceCatalog),
      ...payloadSourceCatalog,
      id: catalogId,
      summaryOnly: false
    };
    XDDM_ROW_KEYS.forEach(rowsKey => {
      if (!Array.isArray(hydratedSourceCatalog[rowsKey]) && Array.isArray(sourceCatalog?.[rowsKey])) {
        hydratedSourceCatalog[rowsKey] = cloneJson(sourceCatalog[rowsKey]);
      }
      if (Array.isArray(hydratedSourceCatalog[rowsKey])) {
        hydratedSourceCatalog[`${rowsKey}Count`] = hydratedSourceCatalog[rowsKey].length;
      }
    });
    hydratedSourceCatalog.totalRowsCount = XDDM_ROW_KEYS.reduce((sum, rowsKey) => sum + xddmRowCountFor(hydratedSourceCatalog, rowsKey), 0);
    catalogs[sourceIndex] = hydratedSourceCatalog;
  }
  if (xddmCatalogNeedsDetailRows(hydratedSourceCatalog)) {
    const error = new Error("Danh mục/gói thầu cần nhân bản mới có dữ liệu tóm tắt. Mở chi tiết để tải đủ bảng XDDM rồi thử lại.");
    error.statusCode = 409;
    throw error;
  }
  const clonedAt = new Date().toISOString();
  const duplicateCatalog = {
    ...cloneJson(hydratedSourceCatalog),
    id: xddmUniqueCatalogId(hydratedSourceCatalog.name || hydratedSourceCatalog.fileName || "catalog", catalogs, clonedAt),
    createdAt: clonedAt,
    updatedAt: clonedAt,
    clonedAt,
    clonedFromCatalogId: xddmCatalogId(hydratedSourceCatalog),
    summaryOnly: false
  };
  XDDM_ROW_KEYS.forEach(rowsKey => {
    duplicateCatalog[rowsKey] = Array.isArray(hydratedSourceCatalog?.[rowsKey]) ? cloneJson(hydratedSourceCatalog[rowsKey]) : [];
    duplicateCatalog[`${rowsKey}Count`] = duplicateCatalog[rowsKey].length;
  });
  duplicateCatalog.totalRowsCount = XDDM_ROW_KEYS.reduce((sum, rowsKey) => sum + duplicateCatalog[rowsKey].length, 0);
  const nextCatalogs = cloneJson(catalogs);
  nextCatalogs.splice(sourceIndex + 1, 0, duplicateCatalog);
  const nextHospital = {
    ...cloneJson(hospital),
    catalogs: nextCatalogs,
    updatedAt: clonedAt,
    summaryOnly: false
  };
  const nextDemo = {
    ...demo,
    [targetKey]: [
      nextHospital,
      ...demo[targetKey].filter((_, index) => index !== hospitalIndex)
    ]
  };
  return {
    xddmDemo: nextDemo,
    hospital: nextHospital,
    catalog: duplicateCatalog,
    listType: xddmListTypeForKey(targetKey)
  };
}

function mergeXddmCatalogPreservingRows(existingCatalog = {}, incomingCatalog = {}, options = {}) {
  const merged = { ...incomingCatalog };
  let restoredRows = false;
  XDDM_ROW_KEYS.forEach(rowsKey => {
    const incomingRows = Array.isArray(incomingCatalog?.[rowsKey]) ? incomingCatalog[rowsKey] : [];
    const existingRows = Array.isArray(existingCatalog?.[rowsKey]) ? existingCatalog[rowsKey] : [];
    const incomingOnlyHasSummaryCount = options.forcePreserveRows === true ||
      incomingCatalog?.summaryOnly === true ||
      xddmReportedRowCountFor(incomingCatalog, rowsKey) > 0;
    if (!incomingRows.length && existingRows.length && incomingOnlyHasSummaryCount) {
      merged[rowsKey] = existingRows;
      restoredRows = true;
    }
    if (Array.isArray(merged[rowsKey])) merged[`${rowsKey}Count`] = merged[rowsKey].length;
  });
  if (XDDM_ROW_KEYS.some(rowsKey => Array.isArray(merged[rowsKey]))) {
    merged.totalRowsCount = XDDM_ROW_KEYS.reduce((sum, rowsKey) => sum + xddmRowCountFor(merged, rowsKey), 0);
  }
  if (restoredRows) merged.summaryOnly = false;
  return merged;
}

function mergeXddmHospitalPreservingCatalogRows(existingHospital = {}, incomingHospital = {}) {
  if (!Array.isArray(incomingHospital?.catalogs)) return incomingHospital;
  const { preserveCatalogRowsOnWrite, ...safeIncomingHospital } = incomingHospital;
  const forcePreserveRows = preserveCatalogRowsOnWrite === true;
  const existingByCatalogId = new Map(
    xddmCatalogsForHospital(existingHospital).map(catalog => [String(catalog.id || ""), catalog])
  );
  return {
    ...safeIncomingHospital,
    catalogs: safeIncomingHospital.catalogs.map(catalog => {
      const catalogId = String(catalog?.id || "").trim();
      const existingCatalog = catalogId ? existingByCatalogId.get(catalogId) : null;
      return existingCatalog && xddmConcreteRowCount(existingCatalog) > 0
        ? mergeXddmCatalogPreservingRows(existingCatalog, catalog, { forcePreserveRows })
        : catalog;
    })
  };
}

function xddmHospitalRowCount(hospital = {}) {
  return xddmCatalogsForHospital(hospital).reduce((total, catalog) => (
    total + XDDM_ROW_KEYS.reduce((sum, key) => sum + xddmRowCountFor(catalog, key), 0)
  ), 0);
}

function xddmHospitalRowCountFor(hospital = {}, rowsKey = "") {
  return xddmCatalogsForHospital(hospital).reduce((sum, catalog) => sum + xddmRowCountFor(catalog, rowsKey), 0);
}

function xddmCatalogCount(hospital = {}) {
  if (Array.isArray(hospital.catalogs)) return hospital.catalogs.length;
  return xddmHospitalRowCount(hospital) || hospital.fileName || hospital.importedAt ? 1 : 0;
}

function xddmHospitalSourceSheetsCount(hospital = {}) {
  const catalogs = xddmCatalogsForHospital(hospital);
  if (catalogs.length !== 1 || catalogs[0] !== hospital) {
    return catalogs.reduce((sum, catalog) => sum + (Array.isArray(catalog.sourceSheets) ? catalog.sourceSheets.length : 0), 0);
  }
  return Array.isArray(hospital.sourceSheets) ? hospital.sourceSheets.length : 0;
}

function xddmPlannedActionHash(value = "") {
  let hash = 2166136261;
  String(value || "").split("").forEach(character => {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  });
  return (hash >>> 0).toString(36);
}

function xddmPlannedActionId(text = "", index = 0) {
  return `xddm-action-${index + 1}-${xddmPlannedActionHash(text)}`;
}

function xddmCatalogPlannedActionSource(catalog = {}) {
  const structuredSource = Array.isArray(catalog.plannedActions)
    ? catalog.plannedActions
    : Array.isArray(catalog.planned_actions)
      ? catalog.planned_actions
      : [];
  if (structuredSource.length) {
    return structuredSource
      .map((action, index) => {
        const safeAction = typeof action === "string" ? { text: action } : action;
        if (!safeAction || typeof safeAction !== "object" || Array.isArray(safeAction)) return null;
        const text = String(safeAction.text || safeAction.action || safeAction.label || "").trim();
        if (!text) return null;
        return {
          ...safeAction,
          id: String(safeAction.id || "").trim() || xddmPlannedActionId(text, index),
          text,
          result: String(
            safeAction.result ??
            safeAction.actionResult ??
            safeAction.action_result ??
            safeAction.outcome ??
            ""
          ).trim()
        };
      })
      .filter(Boolean);
  }
  return String(catalog.plannedAction || catalog.planned_action || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map((text, index) => ({
      id: xddmPlannedActionId(text, index),
      text,
      result: "",
      completed: false,
      completedAt: "",
      completionApprovalRequired: false,
      completionApproved: false,
      completionApprovedAt: "",
      completionApprovedBy: "",
      createdBy: "",
      createdByDisplayName: "",
      createdAt: ""
    }));
}

function xddmCatalogPlannedActionsSummary(catalog = {}) {
  const source = xddmCatalogPlannedActionSource(catalog);
  return source
    .filter(action => action && typeof action === "object" && !Array.isArray(action))
    .map(action => ({
      id: String(action.id || "").trim(),
      text: String(action.text || action.action || action.label || "").trim(),
      result: String(
        action.result ??
        action.actionResult ??
        action.action_result ??
        action.outcome ??
        ""
      ).trim(),
      completed: action.completed === true || action.done === true,
      completedAt: String(action.completedAt || action.completed_at || "").trim(),
      completionApprovalRequired: action.completionApprovalRequired === true ||
        action.completion_approval_required === true,
      completionApproved: action.completionApproved === true ||
        action.completion_approved === true,
      completionApprovedAt: String(
        action.completionApprovedAt || action.completion_approved_at || ""
      ).trim(),
      completionApprovedBy: String(
        action.completionApprovedBy || action.completion_approved_by || ""
      ).trim(),
      createdBy: String(action.createdBy || action.created_by || "").trim(),
      createdByRole: String(action.createdByRole || action.created_by_role || "").trim(),
      createdByDisplayName: String(
        action.createdByDisplayName || action.created_by_display_name || ""
      ).trim(),
      createdAt: String(action.createdAt || action.created_at || "").trim(),
      resultCreatedBy: String(action.resultCreatedBy || action.result_created_by || "").trim(),
      resultCreatedByRole: String(action.resultCreatedByRole || action.result_created_by_role || "").trim(),
      resultCreatedByDisplayName: String(action.resultCreatedByDisplayName || action.result_created_by_display_name || "").trim(),
      resultCreatedAt: String(action.resultCreatedAt || action.result_created_at || "").trim()
    }))
    .filter(action => action.text);
}

function xddmDemoWithActionCreatorsFromNotifications(value = {}, notifications = [], authUsers = []) {
  return recoverXddmActionCreators(normalizeXddmDemoPayload(value), {
    notifications,
    users: authUsers
  }).xddmDemo;
}

function xddmNotificationCatalogKey(catalog = {}, index = 0) {
  return String(catalog.id || "").trim() ||
    `${normalizeText(catalog.name || catalog.fileName || "catalog")}::${index}`;
}

function xddmNotificationActionKey(action = {}, index = 0) {
  return String(action.id || "").trim() ||
    `${normalizeText(action.text || "")}::${index}`;
}

function xddmActionAwaitingCompletionApproval(action = {}) {
  return action.completed === true &&
    action.completionApprovalRequired === true &&
    action.completionApproved !== true;
}

function xddmPlannedActionOwnerUsername(action = {}) {
  return String(action.createdBy || action.created_by || "").trim().toLowerCase();
}

function xddmPlannedActionCreatorRole(action = {}, authUsers = []) {
  const storedRole = String(action.createdByRole || action.created_by_role || "").trim().toLowerCase();
  if (storedRole) return storedRole;
  const owner = xddmPlannedActionOwnerUsername(action);
  const user = authUsers.find(item => String(item.username || "").trim().toLowerCase() === owner);
  return user ? xddmUserRole(user) : "";
}

function xddmUserCanEditActionResult(action = {}, user = {}) {
  const role = xddmUserRole(user);
  if (["admin", "manager_xddm"].includes(role)) return true;
  if (role !== "admin_xddm") return false;
  const resultOwner = String(action.resultCreatedBy || action.result_created_by || "").trim().toLowerCase();
  if (resultOwner) {
    return action.resultCreatedByRole === "admin_xddm" &&
      resultOwner === String(user.username || "").trim().toLowerCase();
  }
  // Legacy results with unknown authorship must not be attributed to the action creator.
  if (String(action.result || "").trim()) return false;
  return xddmUserCanMutatePlannedAction(action, user) ||
    xddmPlannedActionCreatorRole(action) === "manager_xddm";
}

function xddmUserCanMutatePlannedAction(action = {}, user = {}) {
  const role = xddmUserRole(user);
  if (["admin", "manager_xddm"].includes(role)) return true;
  if (role !== "admin_xddm") return false;
  const ownerUsername = xddmPlannedActionOwnerUsername(action);
  const actorUsername = String(user.username || "").trim().toLowerCase();
  return Boolean(ownerUsername && actorUsername && ownerUsername === actorUsername);
}

function xddmPlannedActionMutationSnapshot(action = {}) {
  const summary = xddmCatalogPlannedActionsSummary({ plannedActions: [action] })[0] || {};
  return {
    text: summary.text || "",
    result: summary.result || "",
    completed: summary.completed === true,
    completedAt: summary.completedAt || "",
    completionApprovalRequired: summary.completionApprovalRequired === true,
    completionApproved: summary.completionApproved === true,
    completionApprovedAt: summary.completionApprovedAt || "",
    completionApprovedBy: summary.completionApprovedBy || ""
  };
}

function assertXddmPlannedActionMutationAllowed(previousHospital = {}, nextHospital = {}, actor = {}) {
  if (xddmUserRole(actor) !== "admin_xddm") return;
  const nextCatalogs = xddmCatalogsForHospital(nextHospital);
  nextCatalogs.forEach(catalog => {
    const ids = xddmCatalogPlannedActionsSummary(catalog).map((action, index) => xddmNotificationActionKey(action, index));
    if (new Set(ids).size !== ids.length) throw salesApprovalError("Danh sách hành động có mã trùng nhau.", 400);
  });
  const nextByCatalogKey = new Map(nextCatalogs.map((catalog, index) => [
    xddmNotificationCatalogKey(catalog, index),
    catalog
  ]));
  xddmCatalogsForHospital(previousHospital).forEach((previousCatalog, catalogIndex) => {
    const nextCatalog = nextByCatalogKey.get(
      xddmNotificationCatalogKey(previousCatalog, catalogIndex)
    );
    const nextActions = nextCatalog ? xddmCatalogPlannedActionsSummary(nextCatalog) : [];
    const nextByActionKey = new Map(nextActions.map((action, actionIndex) => [
      xddmNotificationActionKey(action, actionIndex),
      action
    ]));
    xddmCatalogPlannedActionsSummary(previousCatalog).forEach((previousAction, actionIndex) => {
      const nextAction = nextByActionKey.get(
        xddmNotificationActionKey(previousAction, actionIndex)
      );
      const canEditAction = xddmUserCanMutatePlannedAction(previousAction, actor);
      const canEditResult = xddmUserCanEditActionResult(previousAction, actor);
      if (!nextAction) {
        // Deleting the pair is an action-level permission. The result owner does
        // not become a second owner who can prevent the action creator deleting it.
        if (canEditAction) return;
      } else {
        const before = xddmPlannedActionMutationSnapshot(previousAction);
        const after = xddmPlannedActionMutationSnapshot(nextAction);
        const actionUnchanged = JSON.stringify({ ...before, result: "" }) ===
          JSON.stringify({ ...after, result: "" });
        if ((actionUnchanged || canEditAction) && (before.result === after.result || canEditResult)) return;
      }
      throw salesApprovalError(
        "Admin XDDM chỉ được sửa hoặc xóa hành động của mình và chỉ được sửa kết quả do chính mình tạo; được thêm kết quả còn trống cho hành động của Manager XDDM.",
        403
      );
    });
  });
}

function xddmApplyActionApprovalLifecycle(previousHospital = {}, nextHospital = {}, context = {}) {
  if (!Array.isArray(nextHospital.catalogs)) {
    if (!["plannedAction", "planned_action", "plannedActions", "planned_actions"].some(key =>
      Object.prototype.hasOwnProperty.call(nextHospital, key))) return nextHospital;
    // Older payloads keep their single catalog directly on the hospital record.
    return xddmApplyActionApprovalLifecycle(
      { catalogs: [previousHospital] }, { catalogs: [nextHospital] }, context
    ).catalogs[0];
  }
  const actorUsername = String(context.actor?.username || "").trim();
  const actorDisplayName = String(
    context.actor?.displayName || context.actor?.display || context.actor?.username || ""
  ).trim();
  const actionCreatedAt = String(context.createdAt || "").trim() || new Date().toISOString();
  const previousByCatalogKey = new Map(xddmCatalogsForHospital(previousHospital).map((catalog, index) => [
    xddmNotificationCatalogKey(catalog, index),
    catalog
  ]));
  const nextCatalogs = nextHospital.catalogs.map((catalog, catalogIndex) => {
    const previousCatalog = previousByCatalogKey.get(
      xddmNotificationCatalogKey(catalog, catalogIndex)
    ) || {};
    const previousActions = xddmCatalogPlannedActionsSummary(previousCatalog);
    const previousByActionKey = new Map(previousActions.map((action, index) => [
      xddmNotificationActionKey(action, index),
      action
    ]));
    // Text-only/legacy clients must pass through the same creator stamping.
    const sourceActions = xddmCatalogPlannedActionSource(catalog);
    const nextActionKeys = new Set(sourceActions.map((action, index) => (
      xddmNotificationActionKey(action, index)
    )));
    const removedPendingAction = previousActions.find((action, index) => (
      xddmActionAwaitingCompletionApproval(action) &&
      !nextActionKeys.has(xddmNotificationActionKey(action, index))
    ));
    if (removedPendingAction) {
      const error = new Error(
        `Hành động “${removedPendingAction.text}” đã hoàn thành và đang chờ Manager XDDM duyệt trước khi xóa.`
      );
      error.statusCode = 409;
      throw error;
    }
    const plannedActions = sourceActions.map((action, actionIndex) => {
      const summary = xddmCatalogPlannedActionsSummary({ plannedActions: [action] })[0];
      if (!summary) return action;
      const previousAction = previousByActionKey.get(
        xddmNotificationActionKey(summary, actionIndex)
      );
      const preserveResultCreator = Boolean(previousAction?.resultCreatedBy || previousAction?.result);
      const actionWithCreator = {
        ...action,
        createdBy: previousAction ? previousAction.createdBy : actorUsername,
        createdByRole: previousAction ? previousAction.createdByRole : xddmUserRole(context.actor),
        createdByDisplayName: previousAction ? previousAction.createdByDisplayName : actorDisplayName,
        createdAt: previousAction ? previousAction.createdAt : actionCreatedAt,
        // Never accept result authorship supplied by the browser.
        // Preserve the creator even after edits/clearing, so ownership cannot be reassigned by a later fill.
        resultCreatedBy: preserveResultCreator ? previousAction.resultCreatedBy : summary.result ? actorUsername : "",
        resultCreatedByRole: preserveResultCreator ? previousAction.resultCreatedByRole : summary.result ? xddmUserRole(context.actor) : "",
        resultCreatedByDisplayName: preserveResultCreator ? previousAction.resultCreatedByDisplayName : summary.result ? actorDisplayName : "",
        resultCreatedAt: preserveResultCreator ? previousAction.resultCreatedAt : summary.result ? actionCreatedAt : ""
      };
      if (previousAction && xddmActionAwaitingCompletionApproval(previousAction)) {
        if (!summary.completed || summary.completionApproved) {
          const error = new Error(
            `Hành động “${previousAction.text}” đang chờ Manager XDDM duyệt hoàn thành.`
          );
          error.statusCode = 409;
          throw error;
        }
        return {
          ...actionWithCreator,
          completionApprovalRequired: true,
          completionApproved: false,
          completionApprovedAt: "",
          completionApprovedBy: ""
        };
      }
      if (summary.completed && previousAction?.completed !== true) {
        return {
          ...actionWithCreator,
          completionApprovalRequired: true,
          completionApproved: false,
          completionApprovedAt: "",
          completionApprovedBy: ""
        };
      }
      if (previousAction?.completionApproved === true && summary.completed) {
        return {
          ...actionWithCreator,
          completionApprovalRequired: true,
          completionApproved: true,
          completionApprovedAt: previousAction.completionApprovedAt,
          completionApprovedBy: previousAction.completionApprovedBy
        };
      }
      return actionWithCreator;
    });
    return {
      ...catalog,
      plannedAction: plannedActions
        .map(action => String(action?.text || action?.action || action?.label || "").trim())
        .filter(Boolean)
        .join("\n"),
      plannedActions
    };
  });
  return { ...nextHospital, catalogs: nextCatalogs };
}

function xddmApproveCompletedActions(currentDemo = {}, notifications = [], user = {}, approvedAt = "") {
  let xddmDemo = normalizeXddmDemoPayload(currentDemo);
  let changedCount = 0;
  (Array.isArray(notifications) ? notifications : [])
    .filter(notification => notification.type === "action_completed")
    .forEach(notification => {
      const targetKey = xddmListKey(notification.listType);
      xddmDemo = {
        ...xddmDemo,
        [targetKey]: xddmDemo[targetKey].map(hospital => {
          if (String(hospital.id || "").trim() !== notification.hospitalId) return hospital;
          if (!Array.isArray(hospital.catalogs)) return hospital;
          const catalogs = hospital.catalogs.map(catalog => {
            if (String(catalog.id || "").trim() !== notification.catalogId) return catalog;
            const sourceActions = Array.isArray(catalog.plannedActions)
              ? catalog.plannedActions
              : Array.isArray(catalog.planned_actions)
                ? catalog.planned_actions
                : [];
            const plannedActions = sourceActions.map(action => {
              const actionId = String(action?.id || "").trim();
              const matches = notification.actionId
                ? actionId === notification.actionId
                : normalizeText(action?.text || action?.action || action?.label || "") ===
                  normalizeText(notification.actionText);
              if (!matches || action?.completed !== true || action?.completionApproved === true) {
                return action;
              }
              changedCount += 1;
              return {
                ...action,
                completionApprovalRequired: true,
                completionApproved: true,
                completionApprovedAt: approvedAt,
                completionApprovedBy: String(user.username || "").trim()
              };
            });
            return { ...catalog, plannedActions, updatedAt: approvedAt };
          });
          return { ...hospital, catalogs, updatedAt: approvedAt };
        })
      };
    });
  return { xddmDemo, changedCount };
}

function xddmActionNotificationsForHospital(previousHospital = {}, nextHospital = {}, context = {}) {
  if (String(context.actor?.role || "").trim().toLowerCase() !== "admin_xddm") return [];
  const previousCatalogs = xddmCatalogsForHospital(previousHospital);
  const previousByKey = new Map(previousCatalogs.map((catalog, index) => [
    xddmNotificationCatalogKey(catalog, index),
    catalog
  ]));
  const createdAt = new Date().toISOString();
  const notifications = [];

  xddmCatalogsForHospital(nextHospital).forEach((catalog, catalogIndex) => {
    const catalogKey = xddmNotificationCatalogKey(catalog, catalogIndex);
    const previousCatalog = previousByKey.get(catalogKey) || {};
    const previousActions = xddmCatalogPlannedActionsSummary(previousCatalog);
    const previousActionsByKey = new Map(previousActions.map((action, index) => [
      xddmNotificationActionKey(action, index),
      action
    ]));
    xddmCatalogPlannedActionsSummary(catalog).forEach((action, actionIndex) => {
      const actionKey = xddmNotificationActionKey(action, actionIndex);
      const previousAction = previousActionsByKey.get(actionKey);
      let type = "";
      if (!previousAction) type = "action_created";
      else if (!previousAction.completed && action.completed) type = "action_completed";
      if (!type) return;
      notifications.push({
        id: `xddm-notification-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
        type,
        targetRole: "manager_xddm",
        actorUsername: String(context.actor?.username || "").trim(),
        actorDisplayName: String(context.actor?.displayName || context.actor?.display || context.actor?.username || "").trim(),
        listType: xddmListTypeForKey(xddmListKey(context.listType)),
        hospitalId: String(nextHospital.id || "").trim(),
        hospitalName: String(nextHospital.name || nextHospital.fileName || "").trim(),
        catalogId: String(catalog.id || "").trim(),
        catalogName: String(catalog.name || catalog.fileName || "Danh mục chưa đặt tên").trim(),
        actionId: String(action.id || "").trim(),
        actionText: action.text,
        createdAt,
        readAt: ""
      });
    });
  });
  return notifications;
}

function xddmHospitalCatalogsSummary(hospital = {}) {
  return xddmCatalogsForHospital(hospital).map(catalog => ({
    id: catalog.id || "",
    name: catalog.name || "",
    note: catalog.note || "",
    status: catalog.status || "",
    statusDescription: catalog.statusDescription || catalog.status_description || "",
    plannedAction: catalog.plannedAction || catalog.planned_action || "",
    plannedActions: xddmCatalogPlannedActionsSummary(catalog),
    expectedBuildDate: catalog.expectedBuildDate || catalog.expected_build_date || "",
    officialBuildDate: catalog.officialBuildDate || catalog.official_build_date || "",
    fileName: catalog.fileName || "",
    createdAt: catalog.createdAt || "",
    updatedAt: catalog.updatedAt || catalog.importedAt || catalog.createdAt || "",
    importedAt: catalog.importedAt || "",
    participantHospitalIds: Array.isArray(catalog.participantHospitalIds) ? catalog.participantHospitalIds : [],
    participantMasterHospitalIds: Array.isArray(catalog.participantMasterHospitalIds) ? catalog.participantMasterHospitalIds : [],
    participantHospitals: Array.isArray(catalog.participantHospitals) ? catalog.participantHospitals : [],
    sourceSheetsCount: Array.isArray(catalog.sourceSheets) ? catalog.sourceSheets.length : 0,
    buildRowsCount: xddmRowCountFor(catalog, "buildRows"),
    partnerRowsCount: xddmRowCountFor(catalog, "partnerRows"),
    expectedRowsCount: xddmRowCountFor(catalog, "expectedRows"),
    capabilityRowsCount: xddmRowCountFor(catalog, "capabilityRows"),
    totalRowsCount: XDDM_ROW_KEYS.reduce((sum, key) => sum + xddmRowCountFor(catalog, key), 0),
    summaryOnly: true
  }));
}

function xddmHospitalSummary(hospital = {}) {
  return {
    id: hospital.id || "",
    xddmListType: hospital.xddmListType || "",
    masterHospitalId: hospital.masterHospitalId || "",
    name: hospital.name || "",
    code: hospital.code || "",
    note: hospital.note || "",
    closeStatus: hospital.closeStatus || hospital.close_status || hospital.closingStatus || hospital.closing_status || "",
    closeStatusDate: hospital.closeStatusDate || hospital.close_status_date || hospital.closingStatusDate || hospital.closing_status_date || "",
    ongoingTenders: Array.isArray(hospital.ongoingTenders)
      ? hospital.ongoingTenders
          .filter(item => item && typeof item === "object" && !Array.isArray(item))
          .map(item => ({
            name: String(item.name || "").trim(),
            validFrom: String(item.validFrom || item.valid_from || "").trim(),
            validTo: String(item.validTo || item.valid_to || "").trim(),
            validity: String(item.validity || "").trim()
          }))
          .filter(item => item.name || item.validFrom || item.validTo || item.validity)
      : [],
    fileName: hospital.fileName || "",
    assigned_username: hospital.assigned_username || hospital.assignedUsername || hospital.assigned_to || "",
    assigned_at: hospital.assigned_at || "",
    assigned_by: hospital.assigned_by || "",
    createdAt: hospital.createdAt || "",
    updatedAt: hospital.updatedAt || hospital.importedAt || hospital.createdAt || "",
    importedAt: hospital.importedAt || "",
    catalogsCount: xddmCatalogCount(hospital),
    catalogs: xddmHospitalCatalogsSummary(hospital),
    sourceSheetsCount: xddmHospitalSourceSheetsCount(hospital),
    buildRowsCount: xddmHospitalRowCountFor(hospital, "buildRows"),
    partnerRowsCount: xddmHospitalRowCountFor(hospital, "partnerRows"),
    expectedRowsCount: xddmHospitalRowCountFor(hospital, "expectedRows"),
    capabilityRowsCount: xddmHospitalRowCountFor(hospital, "capabilityRows"),
    totalRowsCount: xddmHospitalRowCount(hospital),
    summaryOnly: true
  };
}

function xddmDashboardTenderPackageSummary(catalog = {}, sourceHospital = {}) {
  return {
    id: String(catalog.id || "").trim(),
    sourceHospitalId: String(sourceHospital.id || "").trim(),
    name: String(catalog.name || catalog.fileName || "Gói thầu chưa đặt tên").trim(),
    status: String(catalog.status || "").trim(),
    closeStatus: String(sourceHospital.closeStatus || sourceHospital.close_status || sourceHospital.closingStatus || sourceHospital.closing_status || "").trim(),
    closeStatusDate: String(sourceHospital.closeStatusDate || sourceHospital.close_status_date || sourceHospital.closingStatusDate || sourceHospital.closing_status_date || "").trim(),
    expectedBuildDate: String(catalog.expectedBuildDate || catalog.expected_build_date || "").trim(),
    officialBuildDate: String(catalog.officialBuildDate || catalog.official_build_date || "").trim()
  };
}

function xddmMasterHospitalSummary(masterHospital = {}, demo = {}, options = {}) {
  const normalizedDemo = options.normalized === true ? demo : normalizeXddmDemoPayload(demo);
  const summary = xddmHospitalSummary(masterHospital);
  const linkedCatalogs = [];
  const hospitalTenderPackages = [];
  const centralTenderPackages = [];
  normalizedDemo.hospitals.forEach(sourceHospital => {
    if (!xddmSourceHospitalDirectlyLinkedToMaster(sourceHospital, masterHospital)) return;
    xddmCatalogsForHospital(sourceHospital).forEach(catalog => {
      linkedCatalogs.push(catalog);
      hospitalTenderPackages.push(xddmDashboardTenderPackageSummary(catalog, sourceHospital));
    });
  });
  normalizedDemo.centralTenders.forEach(sourceHospital => {
    const directlyLinked = xddmSourceHospitalDirectlyLinkedToMaster(sourceHospital, masterHospital);
    xddmCatalogsForHospital(sourceHospital).forEach(catalog => {
      if (directlyLinked || xddmCatalogLinkedToMaster(catalog, masterHospital)) {
        linkedCatalogs.push(catalog);
        centralTenderPackages.push(xddmDashboardTenderPackageSummary(catalog, sourceHospital));
      }
    });
  });
  const countFor = rowsKey => linkedCatalogs.reduce((sum, catalog) => sum + xddmRowCountFor(catalog, rowsKey), 0);
  const linkedUpdatedAt = linkedCatalogs
    .map(catalog => catalog.updatedAt || catalog.importedAt || catalog.createdAt || "")
    .filter(Boolean)
    .sort()
    .pop() || "";
  return {
    ...summary,
    catalogs: [],
    catalogsCount: linkedCatalogs.length,
    hospitalTenderPackages,
    centralTenderPackages,
    buildRowsCount: countFor("buildRows"),
    partnerRowsCount: countFor("partnerRows"),
    expectedRowsCount: countFor("expectedRows"),
    capabilityRowsCount: countFor("capabilityRows"),
    totalRowsCount: XDDM_ROW_KEYS.reduce((sum, rowsKey) => sum + countFor(rowsKey), 0),
    updatedAt: [summary.updatedAt, linkedUpdatedAt].filter(Boolean).sort().pop() || ""
  };
}

function summarizeXddmDemoPayload(value = {}) {
  const demo = normalizeXddmDemoPayload(value);
  return {
    hospitals: demo.hospitals.map(xddmHospitalSummary),
    centralTenders: demo.centralTenders.map(xddmHospitalSummary),
    masterHospitals: demo.masterHospitals.map(hospital => xddmMasterHospitalSummary(hospital, demo, { normalized: true }))
  };
}

function summarizeXddmDemoListPayload(value = {}, listType = "dashboard") {
  const demo = normalizeXddmDemoPayload(value);
  const safeListType = xddmListTypeForKey(xddmListKey(listType));
  const targetKey = xddmListKey(safeListType);
  const xddmDemo = { hospitals: [], centralTenders: [], masterHospitals: [] };
  xddmDemo[targetKey] = targetKey === "masterHospitals"
    ? demo.masterHospitals.map(hospital => xddmMasterHospitalSummary(hospital, demo, { normalized: true }))
    : demo[targetKey].map(xddmHospitalSummary);
  return {
    xddmDemo,
    summaryListType: safeListType,
    lookupData: safeListType === "dashboard"
      ? undefined
      : { masterHospitals: demo.masterHospitals.map(xddmHospitalSummary) }
  };
}

function xddmSummaryFilterValue(value = "") {
  return normalizeText(value || "");
}

function xddmSummaryFilterMatches(value = "", filter = "", knownOptions = []) {
  const needle = xddmSummaryFilterValue(filter);
  if (!needle) return true;
  const normalizedValue = xddmSummaryFilterValue(value);
  const exact = knownOptions.some(option => xddmSummaryFilterValue(option) === needle);
  return exact ? normalizedValue === needle : normalizedValue.includes(needle);
}

function xddmUniqueSummaryOptions(values = []) {
  const seen = new Set();
  const output = [];
  values.forEach(value => {
    const clean = String(value || "").trim();
    const key = xddmSummaryFilterValue(clean);
    if (!clean || !key || seen.has(key)) return;
    seen.add(key);
    output.push(clean);
  });
  return output.sort((a, b) => a.localeCompare(b, "vi", { sensitivity: "base" }));
}

function xddmTenderStatusValue(value = "") {
  const cleanValue = String(value || "").trim();
  const normalizedValue = normalizeText(cleanValue).replace(/đ/g, "d");
  if (["chua xay", "chua xay dung"].includes(normalizedValue)) return "Chưa xây";
  if (["", "chua cap nhat", "sap xay", "sap xay dung"].includes(normalizedValue)) return "Sắp xây";
  if (["dang xay", "dang xay dung", "dang chuan bi"].includes(normalizedValue)) return "Đang xây";
  if (["dang dau thau", "dang moi thau", "dang danh gia", "da hoan tat"].includes(normalizedValue)) {
    return "Đang đấu thầu";
  }
  return ["Chưa xây", "Sắp xây", "Đang xây", "Đang đấu thầu"].includes(cleanValue) ? cleanValue : "Sắp xây";
}

function xddmSummaryTenderStatuses(hospital = {}) {
  const statuses = xddmCatalogsForHospital(hospital).map(catalog => xddmTenderStatusValue(catalog.status));
  return xddmUniqueSummaryOptions(statuses.length ? statuses : ["Sắp xây"]);
}

const XDDM_CLOSE_STATUS_OPTIONS = ["Chưa chốt", "Đã chốt"];
const XDDM_ACTION_STATUS_OPTIONS = ["Đã hoàn thành", "Chưa hoàn thành"];

function xddmActionStatusValue(value = "") {
  const normalizedValue = normalizeText(value || "").replace(/đ/g, "d");
  if (!normalizedValue) return "";
  if (normalizedValue === "da hoan thanh") return "Đã hoàn thành";
  if (normalizedValue === "chua hoan thanh") return "Chưa hoàn thành";
  const matches = XDDM_ACTION_STATUS_OPTIONS.filter(option => (
    normalizeText(option).replace(/đ/g, "d").includes(normalizedValue)
  ));
  if (matches.length === 1) return matches[0];
  return "";
}

function xddmActionCreatedDateMode(value = "") {
  return ["date", "range"].includes(value) ? value : "month";
}

function xddmActionCreatedDateFilterValue(value = "", mode = "month") {
  const cleanValue = String(value || "").trim();
  const safeMode = xddmActionCreatedDateMode(mode);
  if (safeMode === "month") return /^\d{4}-\d{2}$/.test(cleanValue) ? cleanValue : "";
  if (safeMode === "date") return /^\d{4}-\d{2}-\d{2}$/.test(cleanValue) ? cleanValue : "";
  const [rangeValue = "", extraDatesValue = ""] = cleanValue.split("|", 2);
  let [from = "", to = ""] = rangeValue.split("..", 2);
  from = /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : "";
  to = /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : "";
  if (from && to && from > to) [from, to] = [to, from];
  const extraDates = xddmActionCreatedDates(extraDatesValue);
  if (!from && !to && extraDates.length === 0) return "";
  return `${from}..${to}|${extraDates.join(",")}`;
}

function xddmActionCreatedDates(value = "") {
  return [...new Set(String(value || "")
    .split(",")
    .map(item => item.trim())
    .filter(item => /^\d{4}-\d{2}-\d{2}$/.test(item)))]
    .sort()
    .slice(0, 62);
}

function xddmActionCreatedDateRange(value = "") {
  const normalizedValue = xddmActionCreatedDateFilterValue(value, "range");
  if (!normalizedValue) return { from: "", to: "" };
  const [rangeValue = ""] = normalizedValue.split("|", 1);
  const [from = "", to = ""] = rangeValue.split("..", 2);
  return { from, to };
}

function xddmActionCreatedDateExtraDates(value = "") {
  const normalizedValue = xddmActionCreatedDateFilterValue(value, "range");
  if (!normalizedValue) return [];
  return xddmActionCreatedDates(normalizedValue.split("|", 2)[1] || "");
}

function xddmVietnamDateKeyFromTimestamp(value = "") {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Ho_Chi_Minh",
      day: "2-digit",
      month: "2-digit",
      year: "numeric"
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    if (values.year && values.month && values.day) {
      return `${values.year}-${values.month}-${values.day}`;
    }
  } catch {
    // Dùng ngày UTC nếu môi trường không hỗ trợ bộ định dạng múi giờ.
  }
  return date.toISOString().slice(0, 10);
}

function xddmPlannedActionIsFullyCompleted(action = {}) {
  const summary = xddmCatalogPlannedActionsSummary({ plannedActions: [action] })[0];
  if (!summary?.completed) return false;
  return !summary.completionApprovalRequired || summary.completionApproved;
}

function xddmHospitalMatchesActionSummaryFilters(hospital = {}, filters = {}) {
  const actionStatus = xddmActionStatusValue(filters.actionStatus);
  const actionCreatedDateMode = xddmActionCreatedDateMode(filters.actionCreatedDateMode);
  const actionCreatedDate = xddmActionCreatedDateFilterValue(
    filters.actionCreatedDate,
    actionCreatedDateMode
  );
  if (!actionStatus && !actionCreatedDate) return true;
  return xddmCatalogsForHospital(hospital).some(catalog =>
    xddmCatalogPlannedActionsSummary(catalog).some(action => {
      const completed = xddmPlannedActionIsFullyCompleted(action);
      const matchesStatus = !actionStatus ||
        (actionStatus === "Đã hoàn thành" ? completed : !completed);
      if (!matchesStatus) return false;
      if (!actionCreatedDate) return true;
      const createdDate = xddmVietnamDateKeyFromTimestamp(action.createdAt || "");
      if (!createdDate) return false;
      if (actionCreatedDateMode === "month") return createdDate.slice(0, 7) === actionCreatedDate;
      if (actionCreatedDateMode === "date") return createdDate === actionCreatedDate;
      if (actionCreatedDateMode === "range") {
        const { from, to } = xddmActionCreatedDateRange(actionCreatedDate);
        const matchesRange = Boolean(from || to) &&
          (!from || createdDate >= from) &&
          (!to || createdDate <= to);
        return matchesRange || xddmActionCreatedDateExtraDates(actionCreatedDate).includes(createdDate);
      }
      return false;
    })
  );
}

function xddmSummaryCloseStatus(hospital = {}) {
  const value = String(
    hospital.closeStatus ||
    hospital.close_status ||
    hospital.closingStatus ||
    hospital.closing_status ||
    ""
  ).trim();
  return normalizeText(value).replace(/đ/g, "d") === "da chot" ? "Đã chốt" : "Chưa chốt";
}

function xddmDashboardTenderStatuses(hospital = {}, sourceListType = "hospitals") {
  const key = sourceListType === "central" ? "centralTenderPackages" : "hospitalTenderPackages";
  const packages = Array.isArray(hospital?.[key]) ? hospital[key] : [];
  return xddmUniqueSummaryOptions(packages.map(item => xddmTenderStatusValue(item?.status)));
}

function paginateXddmSummaryPayload(payload = {}, options = {}) {
  const listType = xddmListTypeForKey(xddmListKey(options.listType));
  const targetKey = xddmListKey(listType);
  const source = normalizeXddmDemoPayload(payload.xddmDemo)[targetKey];
  const limit = Math.min(Math.max(Number(options.limit) || 30, 1), 100);
  const offset = Math.max(Number(options.offset) || 0, 0);
  const regionFilter = listType === "central" ? "" : String(options.region || "").trim();
  const hospitalFilter = String(options.hospital || "").trim();
  const statusFilter = ["hospitals", "central"].includes(listType)
    ? String(options.status || "").trim()
    : "";
  const closeStatusFilter = ["hospitals", "central"].includes(listType)
    ? String(options.closeStatus || "").trim()
    : "";
  const actionStatusFilter = ["hospitals", "central"].includes(listType)
    ? String(options.actionStatus || "").trim()
    : "";
  const actionCreatedDateModeFilter = ["hospitals", "central"].includes(listType)
    ? xddmActionCreatedDateMode(options.actionCreatedDateMode)
    : "month";
  const actionCreatedDateFilter = ["hospitals", "central"].includes(listType)
    ? xddmActionCreatedDateFilterValue(options.actionCreatedDate, actionCreatedDateModeFilter)
    : "";
  const hospitalTenderStatusFilter = listType === "dashboard"
    ? String(options.hospitalTenderStatus || "").trim()
    : "";
  const centralTenderStatusFilter = listType === "dashboard"
    ? String(options.centralTenderStatus || "").trim()
    : "";
  const regionOptions = xddmUniqueSummaryOptions(source.map(hospital => hospital.note || ""));
  const hospitalOptions = xddmUniqueSummaryOptions(source.map(hospital => hospital.name || hospital.fileName || ""));
  const statusOptions = xddmUniqueSummaryOptions(source.flatMap(xddmSummaryTenderStatuses));
  const closeStatusOptions = ["hospitals", "central"].includes(listType)
    ? XDDM_CLOSE_STATUS_OPTIONS
    : [];
  const hospitalTenderStatusOptions = xddmUniqueSummaryOptions(source
    .flatMap(hospital => xddmDashboardTenderStatuses(hospital, "hospitals")));
  const centralTenderStatusOptions = xddmUniqueSummaryOptions(source
    .flatMap(hospital => xddmDashboardTenderStatuses(hospital, "central")));
  const matchesRegion = hospital => xddmSummaryFilterMatches(hospital.note || "", regionFilter, regionOptions);
  const matchesHospital = hospital => xddmSummaryFilterMatches(
    hospital.name || hospital.fileName || "",
    hospitalFilter,
    hospitalOptions
  );
  const matchesStatus = hospital => !statusFilter || xddmSummaryTenderStatuses(hospital)
    .some(status => xddmSummaryFilterMatches(status, statusFilter, statusOptions));
  const matchesCloseStatus = hospital => !closeStatusFilter ||
    xddmSummaryFilterMatches(xddmSummaryCloseStatus(hospital), closeStatusFilter, closeStatusOptions);
  const matchesActionFilters = hospital => (
    !actionStatusFilter && !actionCreatedDateFilter
  ) || xddmHospitalMatchesActionSummaryFilters(hospital, {
    actionStatus: actionStatusFilter,
    actionCreatedDateMode: actionCreatedDateModeFilter,
    actionCreatedDate: actionCreatedDateFilter
  });
  const matchesHospitalTenderStatus = hospital => !hospitalTenderStatusFilter ||
    xddmDashboardTenderStatuses(hospital, "hospitals")
      .some(status => xddmSummaryFilterMatches(status, hospitalTenderStatusFilter, hospitalTenderStatusOptions));
  const matchesCentralTenderStatus = hospital => !centralTenderStatusFilter ||
    xddmDashboardTenderStatuses(hospital, "central")
      .some(status => xddmSummaryFilterMatches(status, centralTenderStatusFilter, centralTenderStatusOptions));
  const filtered = source.filter(hospital => (
    matchesRegion(hospital) &&
    matchesHospital(hospital) &&
    matchesStatus(hospital) &&
    matchesCloseStatus(hospital) &&
    matchesActionFilters(hospital) &&
    matchesHospitalTenderStatus(hospital) &&
    matchesCentralTenderStatus(hospital)
  ));
  const pageRows = filtered.slice(offset, offset + limit);
  const nextOffset = offset + pageRows.length < filtered.length ? offset + pageRows.length : null;
  const pageDemo = { hospitals: [], centralTenders: [], masterHospitals: [] };
  pageDemo[targetKey] = pageRows;
  return {
    ...payload,
    xddmDemo: pageDemo,
    lookupData: listType === "dashboard"
      ? undefined
      : { masterHospitals: normalizeXddmDemoPayload(payload.xddmDemo).masterHospitals },
    summaryPage: {
      listType,
      key: targetKey,
      offset,
      limit,
      returned: pageRows.length,
      total: filtered.length,
      unfilteredTotal: source.length,
      totalRowsCount: filtered.reduce((sum, hospital) => sum + Number(hospital.totalRowsCount || 0), 0),
      nextOffset,
      hasMore: nextOffset !== null,
      filterOptions: {
        regions: xddmUniqueSummaryOptions(source
          .filter(hospital => matchesHospital(hospital) && matchesStatus(hospital) &&
            matchesCloseStatus(hospital) &&
            matchesActionFilters(hospital) &&
            matchesHospitalTenderStatus(hospital) && matchesCentralTenderStatus(hospital))
          .map(hospital => hospital.note || "")),
        hospitals: xddmUniqueSummaryOptions(source
          .filter(hospital => matchesRegion(hospital) && matchesStatus(hospital) &&
            matchesCloseStatus(hospital) &&
            matchesActionFilters(hospital) &&
            matchesHospitalTenderStatus(hospital) && matchesCentralTenderStatus(hospital))
          .map(hospital => hospital.name || hospital.fileName || "")),
        statuses: xddmUniqueSummaryOptions(source
          .filter(hospital => matchesRegion(hospital) && matchesHospital(hospital) &&
            matchesCloseStatus(hospital) &&
            matchesActionFilters(hospital) &&
            matchesHospitalTenderStatus(hospital) && matchesCentralTenderStatus(hospital))
          .flatMap(xddmSummaryTenderStatuses)),
        closeStatuses: closeStatusOptions,
        actionStatuses: ["hospitals", "central"].includes(listType)
          ? XDDM_ACTION_STATUS_OPTIONS
          : [],
        hospitalTenderStatuses: xddmUniqueSummaryOptions(source
          .filter(hospital => matchesRegion(hospital) && matchesHospital(hospital) &&
            matchesStatus(hospital) && matchesCloseStatus(hospital) &&
            matchesActionFilters(hospital) && matchesCentralTenderStatus(hospital))
          .flatMap(hospital => xddmDashboardTenderStatuses(hospital, "hospitals"))),
        centralTenderStatuses: xddmUniqueSummaryOptions(source
          .filter(hospital => matchesRegion(hospital) && matchesHospital(hospital) &&
            matchesStatus(hospital) && matchesCloseStatus(hospital) &&
            matchesActionFilters(hospital) && matchesHospitalTenderStatus(hospital))
          .flatMap(hospital => xddmDashboardTenderStatuses(hospital, "central")))
      }
    }
  };
}

function xddmRelatedSummaryForMaster(masterHospital = {}, demo = {}) {
  const normalizedDemo = normalizeXddmDemoPayload(demo);
  const hospitals = normalizedDemo.hospitals
    .filter(sourceHospital => xddmSourceHospitalDirectlyLinkedToMaster(sourceHospital, masterHospital))
    .map(xddmHospitalSummary);
  const centralTenders = normalizedDemo.centralTenders
    .filter(sourceHospital => {
      if (xddmSourceHospitalDirectlyLinkedToMaster(sourceHospital, masterHospital)) return true;
      return xddmCatalogsForHospital(sourceHospital)
        .some(catalog => xddmCatalogLinkedToMaster(catalog, masterHospital));
    })
    .map(xddmHospitalSummary);
  return { hospitals, centralTenders, masterHospitals: [] };
}

function mergeXddmHospitalIntoDemo(currentDemo = {}, hospital = {}, listType = "") {
  const demo = normalizeXddmDemoPayload(currentDemo);
  const targetKey = xddmListKey(listType || hospital.xddmListType);
  const hospitalId = String(hospital.id || "").trim();
  if (!hospitalId) return demo;
  const existingHospital = demo[targetKey].find(item => String(item.id || "") === hospitalId) || {};
  const nextHospital = mergeXddmHospitalPreservingCatalogRows(existingHospital, hospital);
  const exists = demo[targetKey].some(item => String(item.id || "") === hospitalId);
  return {
    ...demo,
    [targetKey]: exists
      ? demo[targetKey].map(item => String(item.id || "") === hospitalId ? nextHospital : item)
      : [...demo[targetKey], nextHospital]
  };
}

function deleteXddmHospitalsFromDemo(currentDemo = {}, hospitalIds = [], listType = "") {
  const demo = normalizeXddmDemoPayload(currentDemo);
  const targetKey = xddmListKey(listType);
  const deleteIds = new Set((Array.isArray(hospitalIds) ? hospitalIds : [])
    .map(id => String(id || "").trim())
    .filter(Boolean));
  if (!deleteIds.size) return demo;
  const deletedHospitals = demo[targetKey].filter(hospital => deleteIds.has(String(hospital.id || "").trim()));
  if (targetKey === "masterHospitals") {
    const blockers = xddmMasterHospitalDeleteBlockers(demo, deletedHospitals);
    if (blockers.length) {
      const names = [...new Set(blockers.map(item => item.master?.name || item.master?.fileName || "bệnh viện").filter(Boolean))];
      const error = new Error(`Không thể xóa ${names.join(", ")} vì còn ${blockers.length} danh mục/deal liên quan ở DS bệnh viện hoặc DS đấu thầu tập trung. Hãy xóa các deal liên quan ở 2 tab đó trước.`);
      error.statusCode = 409;
      throw error;
    }
  }
  const nextDemo = {
    ...demo,
    [targetKey]: demo[targetKey].filter(hospital => !deleteIds.has(String(hospital.id || "").trim()))
  };
  return nextDemo;
}

function normalizeNotes(value = []) {
  return (Array.isArray(value) ? value : [])
    .filter(note => note && typeof note === "object" && !Array.isArray(note))
    .map(note => ({
      id: String(note.id || "").trim(),
      title: String(note.title || "").trim().slice(0, 200),
      content: String(note.content || "").trim().slice(0, 20000),
      createdAt: String(note.createdAt || note.created_at || ""),
      updatedAt: String(note.updatedAt || note.updated_at || note.createdAt || note.created_at || ""),
      createdBy: String(note.createdBy || note.created_by || "").trim(),
      updatedBy: String(note.updatedBy || note.updated_by || note.createdBy || note.created_by || "").trim()
    }))
    .filter(note => note.id && note.title && note.content);
}

function notesRevision(value = []) {
  const notes = normalizeNotes(value)
    .sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(notes))
    .digest("hex")
    .slice(0, 24);
}

async function readNotesModuleState(stateId = APP_STATE_ID, dbTarget = "main") {
  const state = await readState(stateId, dbTarget);
  return {
    notes: normalizeNotes(state.notes),
    authUsers: state.authUsers,
    updatedAt: state.updatedAt || ""
  };
}

function normalizedStatePayload(state = {}) {
  const nextState = { ...DEFAULT_STATE, ...state };
  delete nextState.cdccForecastNotifications;
  delete nextState.xddm;
  nextState.xddmDemo = normalizeXddmDemoPayload(nextState.xddmDemo);
  nextState.xddmNotifications = normalizeXddmNotifications(nextState.xddmNotifications);
  nextState.businessPlan = normalizeBusinessPlanPayload(nextState.businessPlan);
  nextState.archive = normalizeArchivePayload(nextState.archive);
  nextState.notes = normalizeNotes(nextState.notes);
  return withSystemAuthUsers(nextState);
}

function arrayHasData(value) {
  return Array.isArray(value) && value.length > 0;
}

function objectHasData(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length);
}

function preserveNonEmptyArray(previousValue, nextValue) {
  const previousArray = Array.isArray(previousValue) ? previousValue : [];
  const nextArray = Array.isArray(nextValue) ? nextValue : [];
  return nextArray.length || !previousArray.length ? nextArray : previousArray;
}

function preserveNonEmptyObject(previousValue, nextValue) {
  const previousObject = previousValue && typeof previousValue === "object" && !Array.isArray(previousValue) ? previousValue : {};
  const nextObject = nextValue && typeof nextValue === "object" && !Array.isArray(nextValue) ? nextValue : {};
  return objectHasData(nextObject) || !objectHasData(previousObject) ? nextObject : previousObject;
}

function preserveXddmDemo(previousValue, nextValue) {
  const previousDemo = normalizeXddmDemoPayload(previousValue);
  const nextDemo = normalizeXddmDemoPayload(nextValue);
  return {
    hospitals: preserveNonEmptyArray(previousDemo.hospitals, nextDemo.hospitals),
    centralTenders: preserveNonEmptyArray(previousDemo.centralTenders, nextDemo.centralTenders),
    masterHospitals: preserveNonEmptyArray(previousDemo.masterHospitals, nextDemo.masterHospitals),
    customProducts: preserveNonEmptyArray(previousDemo.customProducts, nextDemo.customProducts)
  };
}

function preserveNonEmptyModules(nextState, previousState = {}) {
  const next = normalizedStatePayload(nextState);
  const previous = normalizedStatePayload(previousState);
  return {
    ...next,
    products: preserveNonEmptyArray(previous.products, next.products),
    businessPlan: Object.fromEntries(BUSINESS_RECORD_KEYS.map(key => [
      key,
      preserveNonEmptyArray(previous.businessPlan?.[key], next.businessPlan?.[key])
    ])),
    inventoryPurchase: {
      stock: preserveNonEmptyArray(previous.inventoryPurchase?.stock, next.inventoryPurchase?.stock),
      purchasePlan: preserveNonEmptyArray(previous.inventoryPurchase?.purchasePlan, next.inventoryPurchase?.purchasePlan)
    },
    archive: Object.fromEntries(ARCHIVE_RECORD_KEYS.map(key => [
      key,
      preserveNonEmptyArray(previous.archive?.[key], next.archive?.[key])
    ])),
    permanentlyDeletedStockRowIds: preserveNonEmptyArray(previous.permanentlyDeletedStockRowIds, next.permanentlyDeletedStockRowIds),
    settingsImportLogs: {
      history: preserveNonEmptyArray(previous.settingsImportLogs?.history, next.settingsImportLogs?.history),
      errors: preserveNonEmptyArray(previous.settingsImportLogs?.errors, next.settingsImportLogs?.errors)
    },
    cdccConfigs: preserveNonEmptyObject(previous.cdccConfigs, next.cdccConfigs),
    cdccForecasts: preserveNonEmptyObject(previous.cdccForecasts, next.cdccForecasts),
    cdccForecastMeta: preserveNonEmptyObject(previous.cdccForecastMeta, next.cdccForecastMeta),
    cdccSalesHistory: preserveNonEmptyObject(previous.cdccSalesHistory, next.cdccSalesHistory),
    cdccAssignments: preserveNonEmptyObject(previous.cdccAssignments, next.cdccAssignments),
    cdccYears: arrayHasData(next.cdccYears) ? next.cdccYears : previous.cdccYears,
    xddmDemo: preserveXddmDemo(previous.xddmDemo, next.xddmDemo),
    xddmNotifications: preserveNonEmptyArray(previous.xddmNotifications, next.xddmNotifications),
    notes: preserveNonEmptyArray(previous.notes, next.notes),
    authUsers: arrayHasData(next.authUsers) ? next.authUsers : previous.authUsers
  };
}

function readStateFromFiles() {
  ensureDataDir();
  const stored = readJsonFile(STATE_FILE, {});
  const state = { ...DEFAULT_STATE, ...stored };
  state.businessPlan = tenderPlanning.migratePlan(state.businessPlan, salesApprovalBusinessRowId);
  state.authUsers = readAuthUsers(Array.isArray(stored.authUsers) ? stored.authUsers : []);
  return withSystemAuthUsers(state);
}

function writeStateToFiles(state, options = {}) {
  ensureDataDir();
  const previousState = readJsonFile(STATE_FILE, {});
  previousState.businessPlan = tenderPlanning.migratePlan(previousState.businessPlan || {}, salesApprovalBusinessRowId);
  const normalizedState = options.preserveNonEmpty === false
    ? normalizedStatePayload(state)
    : preserveNonEmptyModules(state, previousState);
  const nextState = { ...prepareEntityWrite(previousState, normalizedState, options.stampEntityWrites !== false), updatedAt: new Date().toISOString() };
  // Business snapshot writes cannot restore credentials captured before a reset.
  nextState.authUsers = writeAuthUsers(readAuthUsers(nextState.authUsers));
  nextState.authDeletedUsernames = previousState.authDeletedUsernames || [];
  nextState.authCredentialFormat = previousState.authCredentialFormat;
  fs.writeFileSync(STATE_FILE, JSON.stringify(nextState, null, 2), "utf8");
  return nextState;
}

async function readState(stateId = APP_STATE_ID, dbTarget = "main") {
  return readStateFromFiles();
}

async function writeState(state, options = {}, stateId = APP_STATE_ID, dbTarget = "main") {
  return writeStateToFiles(state, options);
}

function cdccConfigRowIsValidForLifecycle(row = {}, productKey = "", validityIndex = null) {
  if (!row || typeof row !== "object" || Array.isArray(row) || !productKey || !validityIndex) return false;
  const sourceType = String(row.source_type || row.sourceKey || "").toLowerCase();
  if (row.is_manual_row === true || sourceType === "manual") return true;
  const rowId = String(row.cdcc_row_id || row.id || "").trim();
  return Boolean(rowId && validityIndex.validRowIdsByProduct.get(productKey)?.has(rowId));
}

function buildCdccSourceLifecycleCleanup(state = {}) {
  const normalized = normalizedStatePayload(state);
  const balanceRows = buildCdccSnapshotBalanceRows({
    ...normalized,
    cdccForecasts: {},
    cdccForecastMeta: {}
  });
  const validityIndex = snapshotCdccForecastValidityIndex(normalized, balanceRows);
  const currentForecasts = normalized.cdccForecasts && typeof normalized.cdccForecasts === "object" && !Array.isArray(normalized.cdccForecasts)
    ? normalized.cdccForecasts
    : {};
  const currentMeta = normalized.cdccForecastMeta && typeof normalized.cdccForecastMeta === "object" && !Array.isArray(normalized.cdccForecastMeta)
    ? normalized.cdccForecastMeta
    : {};
  const currentConfigs = normalized.cdccConfigs && typeof normalized.cdccConfigs === "object" && !Array.isArray(normalized.cdccConfigs)
    ? normalized.cdccConfigs
    : {};
  const currentAssignments = normalizeCdccAssignments(normalized.cdccAssignments);
  const removedForecastKeys = [];
  const removedMetaKeys = [];
  const removedConfigKeys = [];
  let removedConfigRows = 0;
  const removedAssignmentKeys = [];

  const cdccForecasts = Object.fromEntries(Object.entries(currentForecasts).filter(([key]) => {
    const valid = snapshotCdccForecastEntryIsValid(parseCdccDetailForecastKey(key), validityIndex);
    if (!valid) removedForecastKeys.push(key);
    return valid;
  }));

  const cdccForecastMeta = Object.fromEntries(Object.entries(currentMeta).filter(([key]) => {
    const balanceStatus = parseCdccBalanceStatusMetaKey(key);
    const productNote = parseCdccProductNoteMetaKey(key);
    if (balanceStatus?.productKey || productNote?.productKey) {
      const rawProductKey = balanceStatus?.productKey || productNote?.productKey || "";
      const productKey = validityIndex.canonicalKeyMap.get(rawProductKey) || "";
      const valid = Boolean(productKey && validityIndex.activeProductKeys.has(productKey));
      if (!valid) removedMetaKeys.push(key);
      return valid;
    }
    const parsed = parseCdccDetailForecastKey(key);
    if (!parsed) return true;
    const valid = snapshotCdccForecastEntryIsValid(parsed, validityIndex);
    if (!valid) removedMetaKeys.push(key);
    return valid;
  }));

  const cdccConfigs = {};
  Object.entries(currentConfigs).forEach(([configKey, config]) => {
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      removedConfigKeys.push(configKey);
      return;
    }
    const productKey = snapshotCdccCanonicalProductKey(
      validityIndex.canonicalKeyMap,
      config.product_key,
      config.product_id,
      String(config.config_key || configKey).split("::")[0]
    );
    if (!productKey || !validityIndex.activeProductKeys.has(productKey)) {
      removedConfigKeys.push(configKey);
      removedConfigRows += (config.proposal_rows || []).length + (config.rows || []).length;
      return;
    }
    const proposalRows = (Array.isArray(config.proposal_rows) ? config.proposal_rows : [])
      .filter(row => cdccConfigRowIsValidForLifecycle(row, productKey, validityIndex));
    const rows = (Array.isArray(config.rows) ? config.rows : [])
      .filter(row => cdccConfigRowIsValidForLifecycle(row, productKey, validityIndex));
    removedConfigRows += ((config.proposal_rows || []).length - proposalRows.length) +
      ((config.rows || []).length - rows.length);
    cdccConfigs[configKey] = { ...config, proposal_rows: proposalRows, rows };
  });

  const cdccAssignments = Object.fromEntries(Object.entries(currentAssignments).filter(([key, record]) => {
    const productKey = snapshotCdccCanonicalProductKey(
      validityIndex.canonicalKeyMap,
      key,
      record.productKey,
      record.productName
    );
    const valid = Boolean(productKey && validityIndex.activeProductKeys.has(productKey));
    if (!valid) removedAssignmentKeys.push(key);
    return valid;
  }));

  const patch = {};
  if (removedForecastKeys.length) patch.cdccForecasts = cdccForecasts;
  if (removedMetaKeys.length) patch.cdccForecastMeta = cdccForecastMeta;
  if (removedConfigKeys.length || removedConfigRows) patch.cdccConfigs = cdccConfigs;
  if (removedAssignmentKeys.length) patch.cdccAssignments = cdccAssignments;
  return {
    patch,
    stats: {
      removedForecastKeys,
      removedMetaKeys,
      removedConfigKeys,
      removedConfigRows,
      removedAssignmentKeys
    }
  };
}

function patchTouchesCdccSourceLifecycle(patch = {}) {
  return ["products", "businessPlan", "inventoryPurchase"]
    .some(key => Object.prototype.hasOwnProperty.call(patch, key));
}

async function withCdccSourceLifecycleCleanup(patch = {}, stateId = APP_STATE_ID, dbTarget = "main") {
  if (!patchTouchesCdccSourceLifecycle(patch)) return { patch, cleanup: null };
  const currentState = await readState(stateId, dbTarget);
  const candidateState = normalizedStatePayload({ ...currentState, ...patch });
  const cleanup = buildCdccSourceLifecycleCleanup(candidateState);
  return {
    patch: { ...patch, ...cleanup.patch },
    cleanup
  };
}

async function patchState(patch = {}, options = {}, stateId = APP_STATE_ID, dbTarget = "main") {
  if (patchTouchesCdccSourceLifecycle(patch) && options.cdccLifecycleCleanup !== false) {
    const expanded = await withCdccSourceLifecycleCleanup(patch, stateId, dbTarget);
    patch = expanded.patch;
  }

  const currentState = await readState(stateId, dbTarget);
  for (const [tab, baseRows] of Object.entries(options.inventoryBaseRows || {})) {
    assertInventoryBaseRows(tab, normalizeInventoryPayload(currentState.inventoryPurchase)[tab], baseRows);
  }
  if (options.requireFresh) assertFreshWrite(options.baseUpdatedAt, currentState);
  return writeState({ ...currentState, ...patch }, options, stateId, dbTarget);
}

async function readInventoryState(stateId = APP_STATE_ID, dbTarget = "main") {
  const state = await readState(stateId, dbTarget);
  return {
    inventoryPurchase: normalizeInventoryPayload(state.inventoryPurchase),
    updatedAt: state.updatedAt || ""
  };
}

async function readInventoryTabState(tabName = "stock", stateId = APP_STATE_ID, dbTarget = "main") {
  const inventoryState = await readInventoryState(stateId, dbTarget);
  const tab = normalizeInventoryTabName(tabName);
  return {
    inventoryPurchase: {
      [tab]: Array.isArray(inventoryState.inventoryPurchase?.[tab]) ? inventoryState.inventoryPurchase[tab] : []
    },
    inventoryPurchaseTab: tab,
    inventoryPurchasePartialTabs: [tab],
    updatedAt: inventoryState.updatedAt || ""
  };
}

async function writeInventoryTabState(tabName = "stock", rows = [], stateId = APP_STATE_ID, dbTarget = "main", options = {}) {
  const tab = normalizeInventoryTabName(tabName);
  const inventoryState = await readInventoryState(stateId, dbTarget);
  const nextRows = Array.isArray(rows) ? rows.map(compactInventoryRow) : [];
  if (options.user) {
    assertInventoryTabWriter(
      options.user,
      tab,
      inventoryState.inventoryPurchase?.[tab] || [],
      nextRows,
      { allowDestructiveWrite: options.allowDestructiveWrite === true }
    );
  }
  assertInventoryBaseRows(tab, inventoryState.inventoryPurchase[tab], options.baseRows);
  if (tab === "stock") assertInventoryStockAppendOnly(inventoryState.inventoryPurchase.stock, nextRows);
  const stampedRows = stampInventoryChangedRows(inventoryState.inventoryPurchase[tab], nextRows);
  const inventoryPurchase = normalizeInventoryPayload({
    inventoryPurchase: {
      ...inventoryState.inventoryPurchase,
      [tab]: stampedRows
    }
  });
  // Validate the versions of both inventory tabs before saving.
  return writeInventoryState(inventoryPurchase, inventoryState.updatedAt || "", stateId, dbTarget, inventoryState.inventoryPurchase);
}

// A global app-state timestamp can advance independently of the inventory shown
// in a browser. Require the actual snapshot that the editor started with.
function assertInventoryBaseRows(tab, currentRows, baseRows) {
  const comparable = rows => normalizeInventoryPayload({ [tab]: rows })[tab]
    .map(comparableInventoryMutationRow)
    .sort((a, b) => salesApprovalInventoryRowId(a).localeCompare(salesApprovalInventoryRowId(b)));
  if (!Array.isArray(baseRows) || !isDeepStrictEqual(comparable(currentRows), comparable(baseRows))) {
    throw salesApprovalError(
      "Bảng tồn kho/mua hàng đã thay đổi hoặc chưa có bản gốc để đối chiếu. Vui lòng tải lại dữ liệu rồi thực hiện lại; chưa có dữ liệu nào bị ghi đè.",
      409,
      { code: "INVENTORY_SNAPSHOT_CONFLICT", tab }
    );
  }
}

function stampInventoryChangedRows(currentRows, nextRows) {
  const currentById = new Map(currentRows.map(row => [salesApprovalInventoryRowId(row), row]));
  const withoutTimestamp = row => {
    const { updated_at, ...value } = comparableInventoryMutationRow(row);
    return value;
  };
  return nextRows.map(row => {
    const current = currentById.get(salesApprovalInventoryRowId(row));
    return current && isDeepStrictEqual(withoutTimestamp(current), withoutTimestamp(row))
      ? current
      : { ...row, updated_at: serverUpdateTime(current || {}) };
  });
}

function comparableInventoryMutationRow(row = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  return Object.fromEntries(
    Object.entries(compactInventoryRow(row))
      .filter(([key, value]) => key !== "__field_lookup" && value !== undefined)
  );
}

function inventoryRowConflictError(tabName, rowId, currentRow = null) {
  const error = new Error(
    "Dòng tồn kho/mua hàng đã được người khác cập nhật. Dữ liệu mới nhất đã được tải về; vui lòng kiểm tra rồi lưu lại."
  );
  error.statusCode = 409;
  error.code = "INVENTORY_ROW_CONFLICT";
  error.tab = tabName;
  error.rowId = rowId;
  error.currentRow = currentRow;
  return error;
}

function prepareInventoryRowMutation(
  state = {},
  tabName = "stock",
  rowId = "",
  nextRow = {},
  baseRow = {},
  options = {}
) {
  const tab = normalizeInventoryTabName(tabName);
  if (tab === "stock") throw inventoryStockAdjustmentDisabledError();
  const inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
  const requestedRowId = String(
    rowId || salesApprovalInventoryRowId(baseRow) || salesApprovalInventoryRowId(nextRow)
  ).trim();
  if (!requestedRowId) throw salesApprovalError("Dòng tồn kho/mua hàng chưa có mã định danh.", 400);

  const currentRows = inventoryPurchase[tab];
  const currentIndex = currentRows.findIndex(row => salesApprovalInventoryRowId(row) === requestedRowId);
  const currentRow = currentIndex >= 0 ? currentRows[currentIndex] : null;
  if (!currentRow) throw inventoryRowConflictError(tab, requestedRowId, null);

  const normalizedBaseRow = normalizeInventoryPayload({ [tab]: [baseRow] })[tab][0] || {};
  if (!isDeepStrictEqual(
    comparableInventoryMutationRow(currentRow),
    comparableInventoryMutationRow(normalizedBaseRow)
  )) {
    throw inventoryRowConflictError(tab, requestedRowId, currentRow);
  }

  const updatedAt = serverUpdateTime(currentRow);
  const normalizedNextRow = normalizeInventoryPayload({
    [tab]: [{ ...nextRow, updated_at: updatedAt, ...("updatedAt" in currentRow || "updatedAt" in nextRow ? { updatedAt } : {}) }]
  })[tab][0] || {};
  const nextRows = currentRows.map((row, index) => index === currentIndex ? normalizedNextRow : row);
  assertInventoryTabWriter(options.user || {}, tab, currentRows, nextRows);
  return {
    tab,
    inventoryPurchase,
    currentRow,
    nextRow: normalizedNextRow,
    nextRows,
    requestedRowId,
    updatedAt
  };
}

async function writeInventoryRowState(
  tabName = "stock",
  rowId = "",
  nextRow = {},
  baseRow = {},
  stateId = APP_STATE_ID,
  dbTarget = "main",
  options = {}
) {
  const state = await readState(stateId, dbTarget);
  const mutation = prepareInventoryRowMutation(state, tabName, rowId, nextRow, baseRow, { ...options,
    user: options.userSource ? options.userSource(state) : options.user });
  const writtenState = await patchState({
    inventoryPurchase: {
      ...mutation.inventoryPurchase,
      [mutation.tab]: mutation.nextRows
    }
  }, { preserveNonEmpty: false, stampEntityWrites: false }, stateId, dbTarget);
  return { state: writtenState, ...mutation };
}

async function writeInventoryState(inventoryPurchase, baseUpdatedAt = "", stateId = APP_STATE_ID, dbTarget = "main", inventoryBaseRows = {}) {
  return patchState(
    { inventoryPurchase: normalizeInventoryPayload(inventoryPurchase) },
    {
      preserveNonEmpty: false,
      requireFresh: Boolean(baseUpdatedAt),
      baseUpdatedAt,
      inventoryBaseRows
    },
    stateId,
    dbTarget
  );
}

function staleWriteError(currentUpdatedAt) {
  const error = new Error("Dữ liệu trên server đã thay đổi. Vui lòng tải lại trước khi lưu.");
  error.statusCode = 409;
  error.currentUpdatedAt = currentUpdatedAt;
  return error;
}

function assertFreshWrite(baseUpdatedAt, currentState = {}) {
  const currentUpdatedAt = String(currentState.updatedAt || "");
  if (!baseUpdatedAt) return;
  if (!currentUpdatedAt) return;
  if (String(baseUpdatedAt || "") !== currentUpdatedAt) throw staleWriteError(currentUpdatedAt);
}

function writeBaseUpdatedAt(payload = {}) {
  return String(payload?.baseUpdatedAt || payload?.__baseUpdatedAt || "");
}

function sendApiError(req, res, error) {
  const statusCode = Number(error.statusCode || 400);
  sendJson(req, res, statusCode, {
    ok: false,
    error: error.message || "Invalid request",
    code: error.code || undefined,
    validation: error.validation,
    duplicateCheck: error.duplicateCheck,
    consistency: error.consistency,
    currentUpdatedAt: error.currentUpdatedAt || "",
    currentRows: error.currentRows,
    nextRows: error.nextRows,
    removedRows: error.removedRows,
    approvalIds: error.approvalIds,
    protectedSaleRecordIds: error.protectedSaleRecordIds,
    tab: error.tab,
    moduleName: error.moduleName,
    collection: error.collection,
    timestampField: error.timestampField,
    currentEntityUpdatedAt: error.currentEntityUpdatedAt,
    incomingEntityUpdatedAt: error.incomingEntityUpdatedAt,
    rowId: error.rowId,
    currentRow: error.currentRow
  });
}

function agentApiError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

const AI_SALES_APPROVALS_DISABLED_CODE = "AI_SALES_APPROVALS_DISABLED";

function aiSalesApprovalsEnabled() { return false; }

function aiSalesApprovalsDisabledError() {
  const error = agentApiError("Tính năng ghi nhận bán hàng bằng AI đã tạm ngưng.", 410);
  error.code = AI_SALES_APPROVALS_DISABLED_CODE;
  return error;
}

function bearerTokenFromRequest(req = {}) {
  const authorization = String(req.headers?.authorization || "").trim();
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function constantTimeEqual(a = "", b = "") {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

const AI_CONTEXT_MAX_FIELD_LENGTH = 220;
function agentSensitiveKey(key = "") {
  return /password|passwd|pwd|hash|token|secret|credential|authorization|authUsers|legacy_password|password_hash/i.test(String(key || ""));
}

function sanitizeAgentPayload(value, depth = 0, { preserveValues = false } = {}) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return !preserveValues && value.length > AI_CONTEXT_MAX_FIELD_LENGTH ? `${value.slice(0, AI_CONTEXT_MAX_FIELD_LENGTH)}...` : value;
  }
  if (typeof value !== "object") return value;
  if (!preserveValues && depth >= 8) return Array.isArray(value) ? [] : {};
  if (Array.isArray(value)) return value.map(item => sanitizeAgentPayload(item, depth + 1, { preserveValues }));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !agentSensitiveKey(key))
      .map(([key, item]) => [key, sanitizeAgentPayload(item, depth + 1, { preserveValues })])
  );
}

async function writeAgentAccessAudit({
  dbTarget = "main",
  stateId = APP_STATE_ID,
  actor = "openclaw:sales",
  action = "sales_context_read",
  moduleName = "",
  affectedModules = [],
  productRecords = [],
  details = {}
} = {}) {
  const resolvedModule = String(moduleName || activityModuleForLegacyAction(action) || "unassigned").trim();
  const primaryModule = activityModuleGroup(resolvedModule);
  const touchedModules = [...new Set([
    ...activityAffectedModulesForAction(action, primaryModule, details),
    ...(Array.isArray(affectedModules) ? affectedModules : []),
    ...(Array.isArray(details?.affectedModules) ? details.affectedModules : [])
  ].map(item => activityModuleGroup(item)).filter(item => item && item !== "unassigned"))];
  await writeActivityAudit({
    dbTarget,
    stateId,
    actorUsername: actor,
    action,
    moduleName: resolvedModule,
    entityType: activityActionGroup(action) === "view" ? "data_access" : "data_operation",
    entityId: stateId,
    summary: activityAgentAuditSummary(action, primaryModule),
    afterData: {
      ...sanitizeAgentPayload({ ...details, primaryModule, affectedModules: touchedModules }),
      ...(productRecords.length ? { productRefs: productRecords.flatMap(record => activityRecordProductRefs(record, { moduleName: resolvedModule })) } : {})
    }
  });
}

const ACTIVITY_AUDIT_MODULE_LABELS = {
  products: "Sản phẩm",
  businessPlan: "Bán hàng & Thầu",
  sales: "Bán hàng",
  tenders: "Thầu & Dự kiến thầu",
  inventoryPurchase: "Tồn kho & Mua hàng",
  archive: "Lưu trữ",
  import: "Import",
  settingsImportLogs: "Import",
  cdcc: "CDCC",
  cdccConfigs: "CDCC",
  cdccForecasts: "CDCC",
  cdccForecastMeta: "CDCC",
  cdccSalesHistory: "CDCC",
  cdccAssignments: "CDCC",
  cdccYears: "CDCC",
  xddm: "XDDM",
  xddmDemo: "XDDM",
  xddmNotifications: "XDDM",
  notes: "Ghi chú",
  tasks: "Giao việc KD",
  receivables: "Công nợ",
  accounts: "Tài khoản",
  salesApprovals: "Bán hàng AI",
  authUsers: "Tài khoản",
  authentication: "Đăng nhập",
  settings: "Cài đặt hệ thống",
  unassigned: "Chưa phân loại",
  system: "Chưa phân loại"
};

function activityModuleForLegacyAction(action = "") {
  const normalized = String(action || "").trim().toLowerCase();
  if (["cdcc_row_assigned", "cdcc_row_unassigned"].includes(normalized)) return "cdcc";
  if (
    normalized.startsWith("sales_record_") ||
    ["sales_context_read", "business_sale_record_deleted", "business_deals_archived"].includes(normalized)
  ) return "sales";
  if (["business_deals_deleted", "business_tenders_archived"].includes(normalized)) return "tenders";
  if (["inventory_rows_archived", "purchase_plan_rows_archived"].includes(normalized)) return "inventoryPurchase";
  if ([
    "inventory_row_restored_from_archive",
    "purchase_plan_row_restored_from_archive",
    "archived_inventory_row_permanently_deleted",
    "archived_purchase_plan_row_permanently_deleted",
    "business_deal_restored_from_archive",
    "business_tender_restored_from_archive",
    "archived_business_deal_permanently_deleted",
    "archived_business_tender_permanently_deleted"
  ].includes(normalized)) return "archive";
  if (["create_or_sync", "account_update"].includes(normalized)) return "settings";
  if (normalized.startsWith("login_")) return "authentication";
  return "";
}

function activityAgentAuditSummary(action = "", moduleName = "") {
  const summaries = {
    sales_record_draft_targets_read: "Đã xem dữ liệu phục vụ ghi nhận bán hàng",
    sales_record_draft_duplicate: "Đã phát hiện bản nháp ghi nhận bán hàng bị trùng",
    sales_record_draft_created: "Đã tạo bản nháp ghi nhận bán hàng",
    sales_context_read: "Đã xem dữ liệu bán hàng",
    business_sale_record_deleted: "Đã xóa lần ghi nhận bán hàng",
    business_deals_archived: "Đã chuyển dữ liệu bán hàng vào lưu trữ",
    business_tenders_archived: "Đã chuyển dữ liệu Thầu/Dự kiến thầu vào lưu trữ",
    inventory_rows_archived: "Đã chuyển dữ liệu tồn kho vào lưu trữ",
    purchase_plan_rows_archived: "Đã chuyển dữ liệu mua hàng vào lưu trữ",
    inventory_row_restored_from_archive: "Đã khôi phục dữ liệu tồn kho từ lưu trữ",
    purchase_plan_row_restored_from_archive: "Đã khôi phục dữ liệu mua hàng từ lưu trữ",
    archived_inventory_row_permanently_deleted: "Đã xóa vĩnh viễn dữ liệu tồn kho trong lưu trữ",
    archived_purchase_plan_row_permanently_deleted: "Đã xóa vĩnh viễn dữ liệu mua hàng trong lưu trữ",
    business_deal_restored_from_archive: "Đã khôi phục dữ liệu bán hàng từ lưu trữ",
    business_tender_restored_from_archive: "Đã khôi phục dữ liệu Thầu/Dự kiến thầu từ lưu trữ",
    archived_business_deal_permanently_deleted: "Đã xóa vĩnh viễn dữ liệu bán hàng trong lưu trữ",
    archived_business_tender_permanently_deleted: "Đã xóa vĩnh viễn dữ liệu Thầu/Dự kiến thầu trong lưu trữ",
    note_archived: "Đã chuyển ghi chú vào lưu trữ",
    note_restored_from_archive: "Đã khôi phục ghi chú từ lưu trữ",
    archived_note_permanently_deleted: "Đã xóa vĩnh viễn ghi chú trong lưu trữ",
    business_deals_deleted: "Đã xóa dữ liệu dự thầu",
    cdcc_row_assigned: "Đã phân quyền dòng CDCC",
    cdcc_row_unassigned: "Đã bỏ phân quyền dòng CDCC",
    create_or_sync: "Đã thêm hoặc đồng bộ tài khoản"
  };
  return summaries[String(action || "").trim().toLowerCase()] ||
    `Đã ghi nhận hoạt động · ${ACTIVITY_AUDIT_MODULE_LABELS[moduleName] || "Chưa phân loại"}`;
}

function activityAffectedModulesForAction(action = "", primaryModule = "", details = {}) {
  const normalized = String(action || "").trim().toLowerCase();
  const primary = activityModuleGroup(primaryModule);
  const affected = [primary];
  if (["business_deals_archived"].includes(normalized)) affected.push("archive");
  if (["business_tenders_archived"].includes(normalized)) affected.push("archive");
  if (["inventory_rows_archived"].includes(normalized)) affected.push("archive");
  if (["purchase_plan_rows_archived"].includes(normalized)) affected.push("archive");
  if (["note_archived"].includes(normalized)) affected.push("archive");
  if (["inventory_row_restored_from_archive"].includes(normalized)) affected.push("inventoryPurchase");
  if (["purchase_plan_row_restored_from_archive"].includes(normalized)) affected.push("inventoryPurchase");
  if (["business_deal_restored_from_archive"].includes(normalized)) affected.push("sales");
  if (["business_tender_restored_from_archive"].includes(normalized)) affected.push("tenders");
  if (["note_restored_from_archive"].includes(normalized)) affected.push("notes");
  if (
    ["sales_record_draft_approve", "sales_record_draft_rollback", "business_sale_record_deleted"].includes(normalized)
  ) affected.push("inventoryPurchase");
  if (normalized === "business_deals_deleted" && (details?.inventoryRestored || details?.inventoryChanged)) {
    affected.push("inventoryPurchase");
  }
  return [...new Set(affected.filter(item => item && item !== "unassigned"))];
}

function activityActionGroup(action = "") {
  const normalized = String(action || "").trim().toLowerCase();
  if (["sync_anomaly", "system_error"].includes(normalized)) return "error";
  if (normalized.startsWith("login_")) return "login";
  if (normalized === "archive" || normalized.endsWith("_archived")) return "archive";
  if (
    ["create", "restore", "duplicate", "create_or_sync"].includes(normalized) ||
    normalized.includes("_created") ||
    normalized.includes("_duplicate") ||
    normalized.includes("_restored_")
  ) return "create";
  if (["delete", "permanent_delete", "archived_inventory_row_permanently_deleted"].includes(normalized) || normalized.includes("delete")) {
    return "delete";
  }
  if (normalized !== "mark_read" && (normalized.endsWith("_read") || normalized.includes("_read_") || normalized.includes("_view"))) return "view";
  return "update";
}

function activityModuleGroup(moduleName = "", context = activityAuditContext.getStore() || {}) {
  const normalized = String(moduleName || "").trim();
  if (["cdccConfigs", "cdccForecasts", "cdccForecastMeta", "cdccSalesHistory", "cdccAssignments", "cdccYears"].includes(normalized)) {
    return "cdcc";
  }
  if (["xddmDemo", "xddmNotifications"].includes(normalized)) return "xddm";
  if (normalized === "salesApprovals") return "sales";
  if (["authUsers", "accounts", "settingsImportLogs", "import", "settings"].includes(normalized)) return "settings";
  if (normalized === "businessPlan") {
    const payload = context.payload && typeof context.payload === "object" ? context.payload : {};
    const tab = String(payload.tab || payload.businessPlanTab || "").trim();
    if (["executing", "npp", "dealers"].includes(tab)) return "sales";
    if (["tenders", "upcoming", "planned"].includes(tab)) return "tenders";
  }
  return normalized && normalized !== "system" ? normalized : "unassigned";
}

// Config snapshots saved by /api/cdcc are supporting data, not a second
// employee action. Keep historical records accessible by ID for technical audit.

// The old assignment endpoint wrote a state diff, then a second data_operation
// audit. Keep the state diff (the authoritative old -> new accounts). Match the
// exact product/transition, request and nearest preceding change for that product;
// matching only the label or timestamp would hide genuine assignments. Legacy
// entity_id is the state ID, whereas the state diff usually uses the product key.
// Do not delete either raw record or suppress incomplete/unmatched evidence.

// Collapse only exact, adjacent legacy forecast deltas. Look up the previous
// forecast record before applying actor/date/pagination filters so an intervening
// restore or another editor's change can never disappear from this comparison.
// Original audit rows remain available by ID; this is a read-only presentation rule.

function activityLogPayload(row = {}, options = {}) {
  const includeDetails = options.includeDetails !== false;
  const moduleGroup = row.module_group || activityModuleGroup(row.module_name);
  const payload = {
    id: row.id,
    actorUsername: row.actor_username || "",
    action: row.action || "",
    actionGroup: row.action_group || activityActionGroup(row.action),
    entityType: row.entity_type || "",
    entityId: row.entity_id || "",
    moduleName: row.module_name || "",
    moduleGroup,
    summary: row.summary || "",
    requestMethod: row.request_method || "",
    requestPath: row.request_path || "",
    statusCode: row.status_code || 0,
    ipAddress: row.ip_address || "",
    userAgent: row.user_agent || "",
    createdAt: row.created_at,
    detailsLoaded: includeDetails,
    products: activityProductsForLog(row, options.resolveProduct)
  };
  if (moduleGroup === "xddm") payload.hospitals = activityHospitalsForLog(row, options.resolveProduct?.hospitals);
  const operation = cdccActivityOperation({
    ...payload,
    operation: row.operation,
    beforeData: row.before_data,
    afterData: row.after_data
  });
  if (operation) payload.operation = operation;
  if (moduleGroup === "tasks") {
    const context = row.task_context || row.after_data?.taskContext || {};
    payload.taskContext = { objectName: String(context.objectName || ""), contextLabel: String(context.contextLabel || "") };
  }
  if (moduleGroup === "receivables") {
    const context = row.receivables_context || row.after_data?.receivablesContext || {};
    payload.receivablesContext = { customerName: String(context.customerName || ""), invoiceNumber: String(context.invoiceNumber || ""), total: Number(context.total) || 0 };
  }
  if (!includeDetails) return payload;

  // Detail views need the complete stored audit values in every module, not
  // the shortened AI context preview. Secret-key filtering still applies.
  const preserveValues = true;
  const sanitizedAfterData = sanitizeAgentPayload(row.after_data, 0, { preserveValues });
  const afterData = sanitizedAfterData && typeof sanitizedAfterData === "object" && !Array.isArray(sanitizedAfterData)
    ? { ...sanitizedAfterData }
    : sanitizedAfterData;
  if (afterData && typeof afterData === "object") {
    const inferredAffectedModules = activityAffectedModulesForAction(row.action, moduleGroup, afterData);
    afterData.primaryModule = afterData.primaryModule || moduleGroup;
    afterData.affectedModules = Array.isArray(afterData.affectedModules) && afterData.affectedModules.length
      ? afterData.affectedModules
      : inferredAffectedModules;
  }
  const detail = { ...payload, beforeData: sanitizeAgentPayload(row.before_data, 0, { preserveValues }), afterData };
  if (!CDCC_ACTIVITY_MODULES.has(row.module_name)) {
    // Product identity uses the names recorded with the change.
    detail.recordProducts = activityRecordProductsForLog({
      ...payload, beforeData: row.before_data, afterData: row.after_data
    }, options.resolveProduct);
  }
  return detail;
}

function activityArraySummary(value = []) {
  const rows = Array.isArray(value) ? value : [];
  return { count: rows.length };
}

function activityObjectSummary(value = {}) {
  const object = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return { count: Object.keys(object).length };
}

function activityModuleSummary(moduleName = "", value) {
  if (moduleName === "businessPlan") {
    const plan = normalizeBusinessPlanPayload(value || {});
    const tabs = Object.fromEntries(BUSINESS_RECORD_KEYS.map(key => [key, Array.isArray(plan[key]) ? plan[key].length : 0]));
    return { count: Object.values(tabs).reduce((sum, count) => sum + count, 0), tabs };
  }
  if (moduleName === "inventoryPurchase") {
    const inventory = normalizeInventoryPayload(value || {});
    const tabs = {
      stock: inventory.stock.length,
      purchasePlan: inventory.purchasePlan.length
    };
    return { count: tabs.stock + tabs.purchasePlan, tabs };
  }
  if (moduleName === "archive") {
    const archive = normalizeArchivePayload(value || {});
    const tabs = Object.fromEntries(ARCHIVE_RECORD_KEYS.map(key => [key, Array.isArray(archive[key]) ? archive[key].length : 0]));
    return { count: Object.values(tabs).reduce((sum, count) => sum + count, 0), tabs };
  }
  if (moduleName === "xddmDemo") {
    const demo = normalizeXddmDemoPayload(value || {});
    const tabs = {
      hospitals: demo.hospitals.length,
      centralTenders: demo.centralTenders.length,
      masterHospitals: demo.masterHospitals.length,
      customProducts: demo.customProducts.length
    };
    return { count: Object.values(tabs).reduce((sum, count) => sum + count, 0), tabs };
  }
  if (moduleName === "authUsers") {
    const users = withoutQldbAuthUsers(value || []);
    return {
      count: users.length,
      users: users.slice(0, 100).map(user => ({
        username: String(user.username || ""),
        role: String(user.role || ""),
        displayName: String(user.displayName || "")
      }))
    };
  }
  if (moduleName === "settingsImportLogs") {
    const source = value && typeof value === "object" ? value : {};
    const tabs = {
      history: Array.isArray(source.history) ? source.history.length : 0,
      errors: Array.isArray(source.errors) ? source.errors.length : 0
    };
    return { count: tabs.history + tabs.errors, tabs };
  }
  if (Array.isArray(value)) return activityArraySummary(value);
  if (value && typeof value === "object") return activityObjectSummary(value);
  return { count: value === undefined || value === null || value === "" ? 0 : 1 };
}

const ACTIVITY_AUDIT_MAX_CHANGES = 40;
const ACTIVITY_AUDIT_MAX_FIELDS = 80;

function activityAuditCompactValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  // Only the UI preview may shorten text; retain the historical value and
  // detect edits that occur beyond the preview's character limit.
  if (typeof value === "string") return value;
  if (["number", "boolean"].includes(typeof value)) return value;
  if (Array.isArray(value)) {
    return {
      count: value.length,
      fingerprint: crypto.createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 12)
    };
  }
  if (typeof value === "object") {
    if (depth >= 1) {
      return {
        keys: Object.keys(value).filter(key => !agentSensitiveKey(key)).length,
        fingerprint: crypto.createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 12)
      };
    }
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !agentSensitiveKey(key) && !["raw_source_row", "rawSourceRow"].includes(key))
        .slice(0, ACTIVITY_AUDIT_MAX_FIELDS)
        .map(([key, item]) => [key, activityAuditCompactValue(item, depth + 1)])
    );
  }
  return String(value).slice(0, 600);
}

function activityAuditRecordId(record, index = 0, collectionName = "rows", { fullData = false } = {}) {
  const identityText = (value, limit) => fullData ? String(value).trim() : String(value).trim().slice(0, limit);
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    const value = String(record ?? index);
    return `${collectionName}:${fullData ? value : value.slice(0, 160)}`;
  }
  for (const key of [
    "id", "row_id", "rowId", "record_id", "recordId", "product_id", "productId", "product_key",
    "productKey", "hospitalId", "hospital_id", "catalogId", "catalog_id", "config_key", "username"
  ]) {
    if (String(record[key] || "").trim()) return identityText(record[key], 220);
  }
  const name = record.product_name || record.brand_name || record.name || record.hospitalName || record.hospital_name;
  return name ? `${collectionName}:${identityText(name, 180)}` : `${collectionName}:index-${index + 1}`;
}

function activityAuditRecordSnapshot(record, { fullData = false } = {}) {
  // Compare and persist complete business values for CDCC, not fingerprints or
  // previews. This preserves nested changes and differences beyond text limits.
  const value = fullData ? sanitizeAgentPayload(record, 0, { preserveValues: true }) : activityAuditCompactValue(record);
  if (!fullData && record && typeof record === "object" && !Array.isArray(record)) {
    for (const field of ["plannedActions", "planned_actions"]) {
      if (Array.isArray(record[field])) {
        value[field] = sanitizeAgentPayload(record[field], 0, { preserveValues: true });
      }
    }
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { value };
  }
  return value;
}

function activityAuditRecordLabel(snapshot = {}) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return "";
  const hospitalName = String(snapshot.hospitalName || snapshot.hospital_name || "").trim();
  const itemName = String(
    snapshot.catalogName || snapshot.productName || snapshot.product_name || snapshot.customerName ||
    snapshot.customer_name || snapshot.name || snapshot.username || ""
  ).trim();
  return [hospitalName, itemName].filter(Boolean).join(" · ").slice(0, 260);
}

function activityXddmCollections(value = {}) {
  const demo = normalizeXddmDemoPayload(value || {});
  const splitHospitalsAndCatalogs = (hospitals = [], catalogCollection = "hospitalCatalogs", listType = "hospitals") => {
    const catalogRows = [];
    const hospitalRows = hospitals.map((hospital, hospitalIndex) => {
      const source = hospital && typeof hospital === "object" ? hospital : {};
      const { catalogs, updatedAt, ...hospitalSummary } = source;
      const hospitalId = String(source.id || `hospital-${hospitalIndex + 1}`);
      const hospitalName = String(source.hospitalName || source.hospital_name || source.name || source.fileName || "").trim();
      xddmCatalogsForHospital(source).forEach((catalog, catalogIndex) => {
        const catalogId = String(xddmCatalogId(catalog) || `catalog-${catalogIndex + 1}`);
        catalogRows.push({
          ...catalog,
          hospitalId,
          hospitalName,
          listType,
          __auditKey: `${hospitalId}::${catalogId}`
        });
      });
      return hospitalSummary;
    });
    return { hospitalRows, [catalogCollection]: catalogRows };
  };
  const hospitals = splitHospitalsAndCatalogs(demo.hospitals, "hospitalCatalogs", "hospitals");
  const central = splitHospitalsAndCatalogs(demo.centralTenders, "centralTenderCatalogs", "central");
  return {
    hospitals: hospitals.hospitalRows,
    hospitalCatalogs: hospitals.hospitalCatalogs,
    centralTenders: central.hospitalRows,
    centralTenderCatalogs: central.centralTenderCatalogs,
    masterHospitals: demo.masterHospitals,
    customProducts: demo.customProducts
  };
}

function activityModuleCollections(moduleName = "", value) {
  if (moduleName === "businessPlan") return normalizeBusinessPlanPayload(value || {});
  if (moduleName === "inventoryPurchase") return normalizeInventoryPayload(value || {});
  if (moduleName === "archive") return normalizeArchivePayload(value || {});
  if (moduleName === "xddmDemo") return activityXddmCollections(value || {});
  if (moduleName === "authUsers") return { users: withoutQldbAuthUsers(value || []) };
  if (moduleName === "notes") return { notes: normalizeNotes(value) };
  if (Array.isArray(value)) return { rows: value };
  if (value && typeof value === "object") {
    return {
      entries: Object.entries(value).map(([key, item]) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? { __auditKey: key, ...item }
          : { __auditKey: key, value: item }
      )
    };
  }
  return { value: [value] };
}

function activityCollectionDiff(collectionName = "rows", beforeRows = [], afterRows = [], { fullData = false } = {}) {
  const before = Array.isArray(beforeRows) ? beforeRows : [];
  const after = Array.isArray(afterRows) ? afterRows : [];
  const beforeMap = new Map(before.map((record, index) => [
    record?.__auditKey || activityAuditRecordId(record, index, collectionName, { fullData }),
    activityAuditRecordSnapshot(record, { fullData })
  ]));
  const afterMap = new Map(after.map((record, index) => [
    record?.__auditKey || activityAuditRecordId(record, index, collectionName, { fullData }),
    activityAuditRecordSnapshot(record, { fullData })
  ]));
  const added = [];
  const removed = [];
  const updated = [];
  afterMap.forEach((snapshot, id) => {
    if (!beforeMap.has(id)) {
      added.push({ id, value: snapshot });
      return;
    }
    const previous = beforeMap.get(id);
    if (JSON.stringify(previous) === JSON.stringify(snapshot)) return;
    const changedFields = [...new Set([...Object.keys(previous || {}), ...Object.keys(snapshot || {})])]
      .filter(key => JSON.stringify(previous?.[key]) !== JSON.stringify(snapshot?.[key]));
    updated.push({
      id,
      label: activityAuditRecordLabel(snapshot) || activityAuditRecordLabel(previous),
      changedFields,
      before: Object.fromEntries(changedFields.map(key => [key, previous?.[key]])),
      after: Object.fromEntries(changedFields.map(key => [key, snapshot?.[key]]))
    });
  });
  beforeMap.forEach((snapshot, id) => {
    if (!afterMap.has(id)) removed.push({ id, value: snapshot });
  });
  return {
    collection: collectionName,
    counts: { added: added.length, removed: removed.length, updated: updated.length },
    added: fullData ? added : added.slice(0, ACTIVITY_AUDIT_MAX_CHANGES),
    removed: fullData ? removed : removed.slice(0, ACTIVITY_AUDIT_MAX_CHANGES),
    updated: fullData ? updated : updated.slice(0, ACTIVITY_AUDIT_MAX_CHANGES),
    truncated: !fullData && (added.length > ACTIVITY_AUDIT_MAX_CHANGES || removed.length > ACTIVITY_AUDIT_MAX_CHANGES || updated.length > ACTIVITY_AUDIT_MAX_CHANGES)
  };
}

function activityModuleDiff(moduleName = "", beforeValue, afterValue) {
  const beforeCollections = activityModuleCollections(moduleName, beforeValue);
  const afterCollections = activityModuleCollections(moduleName, afterValue);
  const collectionNames = [...new Set([...Object.keys(beforeCollections), ...Object.keys(afterCollections)])];
  const collections = collectionNames
    .map(name => activityCollectionDiff(name, beforeCollections[name], afterCollections[name], { fullData: CDCC_ACTIVITY_MODULES.has(moduleName) }))
    .filter(diff => diff.counts.added || diff.counts.removed || diff.counts.updated);
  const diff = {
    counts: collections.reduce((totals, diff) => ({
      added: totals.added + diff.counts.added,
      removed: totals.removed + diff.counts.removed,
      updated: totals.updated + diff.counts.updated
    }), { added: 0, removed: 0, updated: 0 }),
    collections
  };
  if (!CDCC_ACTIVITY_MODULES.has(moduleName)) {
    attachActivityProductContexts(diff, beforeCollections, afterCollections, moduleName, activityAuditRecordId);
  }
  return diff;
}

function activityAuditRequestMeta(context = activityAuditContext.getStore() || {}) {
  const req = context.req || {};
  const forwarded = String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
  return {
    method: String(context.method || req.method || "").toUpperCase(),
    path: String(context.pathname || ""),
    ipAddress: context.loginIp || forwarded || String(req.socket?.remoteAddress || ""),
    userAgent: String(req.headers?.["user-agent"] || "").slice(0, 500),
    statusCode: Number(context.statusCode || 200)
  };
}

function activityPayloadDetails(payload = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  const details = {};
  [
    "tab", "businessPlanTab", "inventoryPurchaseTab", "listType", "productKey", "productId",
    "hospitalId", "catalogId", "recordId", "rowId", "groupKey", "assignedUsername", "action", "changeType"
  ].forEach(key => {
    const value = payload[key];
    if (["string", "number", "boolean"].includes(typeof value) && String(value).trim()) details[key] = value;
  });
  ["rowIds", "recordIds", "productIds", "hospitalIds", "deleteHospitalIds", "ids"].forEach(key => {
    if (Array.isArray(payload[key])) details[`${key}Count`] = payload[key].length;
  });
  if (payload.rows && Array.isArray(payload.rows)) details.rowsCount = payload.rows.length;
  return details;
}

function activityActionForMutation(moduleName = "", beforeSummary = {}, afterSummary = {}, context = activityAuditContext.getStore() || {}) {
  const pathName = String(context.pathname || "");
  const method = String(context.method || context.req?.method || "").toUpperCase();
  const payload = context.payload || {};
  const auditIntent = String(payload.auditIntent || payload.mutationIntent || "").trim().toLowerCase();
  if (pathName.includes("permanent-delete")) return "permanent_delete";
  if (pathName.includes("/restore")) return "restore";
  if (moduleName === "archive" && pathName.startsWith("/api/notes/") && method === "DELETE") return "archive";
  if (pathName.includes("archive-rows")) return "archive";
  if (pathName.includes("delete-rows") || method === "DELETE") return "delete";
  if (auditIntent === "delete") return "delete";
  if (pathName.includes("duplicate-catalog")) return "duplicate";
  if (pathName.includes("/assignment")) return String(payload.assignedUsername || "").trim() ? "assign" : "unassign";
  if (pathName === "/api/auth-users") return "account_update";
  if (pathName.includes("/notifications/read")) return "mark_read";
  if (pathName.includes("/sales-approvals/")) return `sales_${String(payload.action || pathName.split("/").pop() || "update")}`;
  if (method === "PUT") return "update";
  const beforeCount = Number(beforeSummary.count || 0);
  const afterCount = Number(afterSummary.count || 0);
  if (afterCount > beforeCount) return "create";
  if (afterCount < beforeCount) {
    if (moduleName === "inventoryPurchase" && ["/api/inventory", "/api/inventory/tab"].includes(pathName)) {
      return "sync_anomaly";
    }
    return "update";
  }
  return "update";
}

function activitySummaryForMutation(moduleName = "", action = "update", beforeSummary = {}, afterSummary = {}, diff = {}) {
  const label = ACTIVITY_AUDIT_MODULE_LABELS[moduleName] || moduleName || "Chưa phân loại";
  const beforeCount = Number(beforeSummary.count || 0);
  const afterCount = Number(afterSummary.count || 0);
  const counts = diff.counts || {};
  const changeParts = [
    Number(counts.added || 0) ? `+${counts.added}` : "",
    Number(counts.removed || 0) ? `-${counts.removed}` : "",
    Number(counts.updated || 0) ? `sửa ${counts.updated}` : ""
  ].filter(Boolean);
  if (action === "sync_anomaly") {
    const changeText = changeParts.length
      ? changeParts.join(" · ")
      : `${beforeCount} → ${afterCount}`;
    return `Lỗi đồng bộ hệ thống · ${label}: ${changeText} dòng · không phải thao tác xóa chủ động`;
  }
  if (changeParts.length) return `${label}: ${changeParts.join(" · ")} dòng`;
  if (beforeCount !== afterCount) return `${label}: ${beforeCount} → ${afterCount} dòng`;
  const actionLabels = {
    update: "Đã cập nhật dữ liệu",
    create: "Đã thêm dữ liệu",
    delete: "Đã xóa dữ liệu",
    archive: "Đã chuyển dữ liệu vào lưu trữ",
    restore: "Đã khôi phục dữ liệu",
    permanent_delete: "Đã xóa vĩnh viễn dữ liệu",
    duplicate: "Đã nhân bản dữ liệu",
    assign: "Đã phân quyền dữ liệu",
    unassign: "Đã bỏ phân quyền dữ liệu",
    account_update: "Đã cập nhật tài khoản",
    mark_read: "Đã xử lý thông báo"
  };
  return `${actionLabels[action] || "Đã thay đổi dữ liệu"} · ${label}`;
}

// The local edition has no central audit database. File-backed modules keep their own history.
async function writeActivityAudit() {}

function activityCdccContextResolver(state = {}, balanceRows = null) {
  return createCdccActivityContextResolver({
    getProducts: () => (balanceRows || buildCdccSnapshotBalanceRows(state)).map(row => ({
      productKey: row.key,
      productId: row.product_id,
      productCode: row.product_code,
      productName: row.product_name,
      aliases: [...snapshotForecastProductAliasesForRow(row)]
    })),
    getRows: () => BUSINESS_RECORD_KEYS.flatMap(tab => (Array.isArray(state.businessPlan?.[tab]) ? state.businessPlan[tab] : []).map((row, index) => ({
      ...row,
      productName: snapshotSourceProductName(row),
      productKey: snapshotProductKey(snapshotSourceProductName(row)),
      sourceKey: tab,
      rowIds: [row.cdcc_row_id, `cdcc-${snapshotCdccStableSourceRowId(row, tab, index)}`].filter(Boolean)
    }))),
    configs: state.cdccConfigs,
    assignments: state.cdccAssignments
  });
}

async function writeStateMutationAudit({
  beforeState = {},
  afterState = {},
  moduleNames = [],
  stateId = APP_STATE_ID,
  dbTarget = "main",
  auditClient = null,
  cdccBalanceRows = null
} = {}) {
  const context = activityAuditContext.getStore();
  if (!context || !["POST", "PUT", "PATCH", "DELETE"].includes(String(context.method || "").toUpperCase())) return;
  if (Number(context.statusCode || 200) >= 400) return;
  const auditRecords = [];
  const uniqueModules = [...new Set((Array.isArray(moduleNames) ? moduleNames : []).filter(Boolean))];
  const forecastSaved = context.pathname === "/api/cdcc" && uniqueModules.includes("cdccConfigs") &&
    uniqueModules.includes("cdccForecasts") &&
    JSON.stringify(beforeState.cdccForecasts || {}) !== JSON.stringify(afterState.cdccForecasts || {});
  const beforeCdccContext = activityCdccContextResolver(beforeState, cdccBalanceRows);
  const afterCdccContext = activityCdccContextResolver(afterState, cdccBalanceRows);
  for (const moduleName of uniqueModules) {
    const beforeValue = beforeState?.[moduleName];
    const afterValue = afterState?.[moduleName];
    if (JSON.stringify(beforeValue) === JSON.stringify(afterValue)) continue;
    const beforeSummary = activityModuleSummary(moduleName, beforeValue);
    const afterSummary = activityModuleSummary(moduleName, afterValue);
    const diff = activityModuleDiff(moduleName, beforeValue, afterValue);
    if (CDCC_ACTIVITY_MODULES.has(moduleName)) {
      diff.collections.forEach(collection => {
        collection.added.forEach(item => { item.context = afterCdccContext(moduleName, item); });
        collection.removed.forEach(item => { item.context = beforeCdccContext(moduleName, item); });
        collection.updated.forEach(item => {
          item.beforeContext = beforeCdccContext(moduleName, { id: item.id, value: item.before });
          item.afterContext = afterCdccContext(moduleName, { id: item.id, value: item.after });
        });
      });
    }
    const action = activityActionForMutation(moduleName, beforeSummary, afterSummary, context);
    const moduleGroup = activityModuleGroup(moduleName, context);
    const auditRecord = {
      dbTarget,
      stateId,
      action,
      moduleName,
      entityType: "state_module",
      summary: activitySummaryForMutation(moduleGroup, action, beforeSummary, afterSummary, diff),
      beforeData: {
        state: beforeSummary,
        removed: diff.collections.flatMap(collection => collection.removed.map(item => ({ collection: collection.collection, ...item }))),
        updated: diff.collections.flatMap(collection => collection.updated.map(item => ({
          collection: collection.collection,
          id: item.id,
          label: item.label,
          changedFields: item.changedFields,
          ...(item.beforeContext ? { context: item.beforeContext } : {}),
          value: item.before
        })))
      },
      afterData: {
        state: afterSummary,
        added: diff.collections.flatMap(collection => collection.added.map(item => ({ collection: collection.collection, ...item }))),
        updated: diff.collections.flatMap(collection => collection.updated.map(item => ({
          collection: collection.collection,
          id: item.id,
          label: item.label,
          changedFields: item.changedFields,
          ...(item.afterContext ? { context: item.afterContext } : {}),
          value: item.after
        }))),
        truncated: diff.collections.some(collection => collection.truncated),
        request: { ...activityPayloadDetails(context.payload || {}), stateId },
        ...(action === "sync_anomaly" ? {
          classification: {
            type: "system_sync_error",
            userInitiatedDelete: false,
            note: "Số dòng giảm trong request đồng bộ không có ý định xóa tường minh."
          }
        } : {})
      },
      state: beforeState
    };
    const operation = cdccActivityOperation({
      ...auditRecord,
      requestPath: context.pathname,
      requestMethod: context.method,
      forecastSaved
    });
    if (operation) {
      auditRecord.afterData.operation = operation;
      auditRecord.summary = `CDCC: ${operation.label}`;
    }
    auditRecords.push(auditRecord);
  }
  const forecastRecord = forecastSaved && auditRecords.find(record => record.moduleName === "cdccForecasts");
  const configRecord = forecastRecord && auditRecords.find(record => record.moduleName === "cdccConfigs");
  if (configRecord) {
    // One successful save, one activity row. Preserve the supporting config
    // diff only in technical details; do not mix it into the forecast entries/count.
    forecastRecord.beforeData.technicalChanges = { cdccConfigs: configRecord.beforeData };
    forecastRecord.afterData.technicalChanges = { cdccConfigs: configRecord.afterData };
  }
  for (const record of auditRecords) {
    if (record !== configRecord) await writeActivityAudit({ ...record, auditClient });
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonPayload(req) {
  const body = await readBody(req);
  const payload = body ? JSON.parse(body) : {};
  const auditContext = activityAuditContext.getStore();
  if (auditContext) auditContext.payload = payload;
  return payload;
}

function hasValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function toNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const text = String(value || "").replace(/\./g, "").replace(/,/g, ".").replace(/[^\d.-]/g, "");
  const number = Number(text);
  return Number.isFinite(number) ? number : 0;
}

function rowValueExactEntry(row = {}, aliases = []) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return { found: false, value: "" };
  const normalizedAliases = aliases.map(normalizeProductText).filter(Boolean);
  const entry = Object.entries(row).find(([key]) => normalizedAliases.includes(normalizeProductText(key)));
  return entry ? { found: true, value: entry[1] } : { found: false, value: "" };
}

function businessSaleRecordTotal(row = {}) {
  return (Array.isArray(row.sales_records) ? row.sales_records : [])
    .reduce((sum, record) => sum + toNumber(record.quantity || record.sold_quantity || record.qty), 0);
}

function dealerRawDeliveredQuantity(row = {}) {
  const rawRow = row.raw_source_row && typeof row.raw_source_row === "object" && !Array.isArray(row.raw_source_row)
    ? row.raw_source_row
    : null;
  if (!rawRow) return null;
  const entry = rowValueExactEntry(rawRow, ["SL đã giao", "Số lượng đã giao", "Số lượng đã bán", "SLĐB"]);
  return entry.found ? entry.value : null;
}

function dealerSalesBaselineQuantity(row = {}, salesTotal = businessSaleRecordTotal(row)) {
  if (hasValue(row.sales_baseline_quantity)) {
    return Math.max(0, toNumber(row.sales_baseline_quantity));
  }
  const rawDelivered = dealerRawDeliveredQuantity(row);
  if (rawDelivered !== null) {
    return hasValue(rawDelivered) ? Math.max(0, toNumber(rawDelivered)) : 0;
  }
  const currentDelivered = hasValue(row.delivered_quantity)
    ? toNumber(row.delivered_quantity)
    : (hasValue(row.sldb) ? toNumber(row.sldb) : 0);
  const saleRecords = Array.isArray(row.sales_records) ? row.sales_records : [];
  return saleRecords.length
    ? Math.max(0, currentDelivered - salesTotal)
    : Math.max(0, currentDelivered);
}

function repairDealerBusinessRow(row = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  const next = { ...row };
  const saleRecords = Array.isArray(next.sales_records) ? next.sales_records : [];
  const salesTotal = businessSaleRecordTotal(next);
  const hasSalesBaseline = hasValue(next.sales_baseline_quantity);
  const tracksSalesRecords = saleRecords.length > 0 || hasSalesBaseline;
  const rawDelivered = tracksSalesRecords ? null : dealerRawDeliveredQuantity(next);
  const salesBaseline = tracksSalesRecords ? dealerSalesBaselineQuantity(next, salesTotal) : null;
  const delivered = tracksSalesRecords
    ? salesBaseline + salesTotal
    : rawDelivered !== null
      ? (hasValue(rawDelivered) ? toNumber(rawDelivered) : "")
      : hasValue(next.delivered_quantity)
        ? toNumber(next.delivered_quantity)
        : (hasValue(next.sldb) ? toNumber(next.sldb) : "");
  if (tracksSalesRecords) next.sales_baseline_quantity = salesBaseline;
  next.delivered_quantity = delivered;
  next.sldb = delivered;
  if (tracksSalesRecords && (hasValue(next.quantity) || hasValue(next.sltt))) {
    const target = toNumber(hasValue(next.quantity) ? next.quantity : next.sltt);
    const remaining = Math.max(0, target - toNumber(delivered));
    next.remaining_quantity = remaining;
    next.slcl = remaining;
  }
  return next;
}

function movedTenderWinningPrice(row = {}) {
  return [
    row.tender_unit_price,
    row.unit_price,
    row.winning_price_at_move,
    row.bid_unit_price,
    row.winning_price,
    row.price
  ].find(hasValue) ?? "";
}

function repairMovedTenderBusinessRow(row = {}, tabName = "") {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  if (!["executing", "npp"].includes(tabName) || String(row.moved_from_tab || "") !== "tenders") return row;
  if (hasValue(row.unit_price) || hasValue(row.tender_unit_price)) return row;
  const unitPrice = movedTenderWinningPrice(row);
  if (!hasValue(unitPrice)) return row;
  return {
    ...row,
    unit_price: unitPrice,
    tender_unit_price: unitPrice,
    winning_price_recovered_from_move_snapshot: true
  };
}

function normalizeBusinessPlanPayload(payload = {}) {
  const source = payload.businessPlan && typeof payload.businessPlan === "object" ? payload.businessPlan : payload;
  return Object.fromEntries(BUSINESS_RECORD_KEYS.map(key => [
    key,
    Array.isArray(source?.[key])
      ? source[key].map(row => key === "dealers"
        ? repairDealerBusinessRow(row)
        : ["tenders", "upcoming", "planned"].includes(key)
          ? repairTenderBusinessAmount(row)
          : repairMovedTenderBusinessRow(row, key))
      : []
  ]));
}

function businessPlanDate(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  let match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (match) return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  match = text.match(/^(\d{1,2})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(\d{2,4})$/);
  if (match) {
    const year = Number(match[3].length === 2 ? `20${match[3]}` : match[3]);
    return new Date(year, Number(match[2]) - 1, Number(match[1]));
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function businessPlanIsWithinMonths(value, months) {
  const date = businessPlanDate(value);
  if (!date) return false;
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const diffMonths =
    (date.getFullYear() - start.getFullYear()) * 12 +
    (date.getMonth() - start.getMonth()) +
    (date.getDate() - start.getDate()) / 30;
  return diffMonths >= 0 && diffMonths <= months;
}

function businessPlanEndDate(row = {}) {
  return row.official_end_date || row.actual_end_date || row.expected_end_date || row.planned_end_date ||
    row.end_date || row.valid_until || row.contract_end_date || row.expiry_date || row.ngay_ket_thuc || "";
}

function businessPlanVietnamDateKey(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(value);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function businessPlanVietnamToday(value = new Date()) {
  const [year, month, day] = businessPlanVietnamDateKey(value).split("-").map(Number);
  return new Date(year, month - 1, day);
}

function businessPlanRowIsExpired(row = {}, today = businessPlanVietnamToday()) {
  const endDate = businessPlanDate(businessPlanEndDate(row));
  if (endDate) {
    const end = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
    const current = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    return end < current;
  }

  return [
    row.status,
    row.execution_status,
    row.sales_status,
    row.contract_status
  ].some(value => normalizeProductText(value) === "het hieu luc");
}

function businessPlanStartDate(row = {}) {
  return row.official_start_date || row.actual_start_date || row.expected_start_date || row.planned_start_date ||
    row.start_date || row.sign_date || row.transaction_date || row.created_at || row.imported_at || "";
}

function businessPlanExecutionMetrics(row = {}) {
  const target = toNumber(row.sltt || row.quantity || row.contract_quantity || row.committed_quantity);
  const delivered = toNumber(row.sldb || row.delivered_quantity || row.sold_quantity);
  const importedRemaining = row.slcl || row.remaining_quantity || row.remaining_qty;
  const remaining = hasValue(importedRemaining) && !String(importedRemaining).trim().startsWith("=")
    ? Math.max(toNumber(importedRemaining), 0)
    : Math.max(target - delivered, 0);
  return { target, delivered, remaining };
}

function businessPlanProgressRatio(row = {}, metrics = businessPlanExecutionMetrics(row)) {
  if (!metrics.target || metrics.target <= 0) return null;
  if (metrics.remaining <= 0) return 1;
  const startDate = businessPlanDate(businessPlanStartDate(row));
  const endDate = businessPlanDate(businessPlanEndDate(row));
  if (!startDate || !endDate || endDate <= startDate) return null;
  const today = new Date();
  const start = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
  const end = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
  const current = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const elapsedRatio = Math.max(0, Math.min(1, (current - start) / (end - start)));
  if (elapsedRatio <= 0) return metrics.delivered > 0 ? 1 : 0;
  return Math.max(0, metrics.delivered / metrics.target) / elapsedRatio;
}

function businessPlanNeedsPush(row = {}) {
  const text = normalizeProductText([
    row.progress,
    row.execution_progress,
    row.sales_progress,
    row.status,
    row.tender_status
  ].filter(Boolean).join(" "));
  if (text.includes("chu y") || text.includes("rat cham") || text.includes("chua dat") || text.includes("chua ban")) return true;
  const metrics = businessPlanExecutionMetrics(row);
  if (metrics.target <= 0 || metrics.remaining <= 0) return false;
  if (metrics.delivered <= 0) return true;
  const progressRatio = businessPlanProgressRatio(row, metrics);
  return progressRatio !== null && Number.isFinite(progressRatio) && progressRatio <= 0.8;
}

function businessPlanAreaKey(row = {}) {
  return normalizeProductText(row.customer || row.area || row.customer_name || row.npp_name || row.dealer_name || row.dia_ban || "");
}

function businessTenderTotalAmount(row = {}) {
  const quantity = row.bid_quantity ?? row.expected_quantity ?? row.quantity ?? row.sltt;
  const unitPrice = row.unit_price ?? row.tender_unit_price ?? row.bid_unit_price ?? row.price;
  if (hasValue(quantity) && hasValue(unitPrice)) return toNumber(quantity) * toNumber(unitPrice);
  return hasValue(row.bid_amount) ? toNumber(row.bid_amount) : 0;
}

function repairTenderBusinessAmount(row = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  const quantity = row.bid_quantity ?? row.expected_quantity ?? row.quantity ?? row.sltt;
  const unitPrice = row.unit_price ?? row.tender_unit_price ?? row.bid_unit_price ?? row.price;
  if (!hasValue(quantity) || !hasValue(unitPrice)) return row;
  return { ...row, bid_amount: businessTenderTotalAmount(row) };
}

function summarizeBusinessPlanPayload(payload = {}, user = null) {
  const plan = salesAccess.readablePlan(normalizeBusinessPlanPayload(payload), user);
  const executionRows = [...plan.executing, ...plan.npp];
  const executionTotals = executionRows.reduce((sum, row) => {
    const metrics = businessPlanExecutionMetrics(row);
    sum.target += metrics.target;
    sum.delivered += metrics.delivered;
    sum.remaining += metrics.remaining;
    return sum;
  }, { target: 0, delivered: 0, remaining: 0 });
  const areasToPush = new Set(
    executionRows
      .filter(businessPlanNeedsPush)
      .map(businessPlanAreaKey)
      .filter(Boolean)
  );
  const tenderQuantity = plan.tenders.reduce((sum, row) => (
    sum + toNumber(row.bid_quantity ?? row.expected_quantity ?? row.quantity ?? row.sltt)
  ), 0);
  const upcomingQuantity = plan.upcoming.reduce((sum, row) => (
    sum + toNumber(row.bid_quantity ?? row.expected_quantity ?? row.quantity ?? row.sltt)
  ), 0);

  return {
    sales: {
      target: executionTotals.target,
      delivered: executionTotals.delivered,
      remaining: executionTotals.remaining,
      endingSoon: executionRows.filter(row => businessPlanIsWithinMonths(businessPlanEndDate(row), 2)).length,
      upcomingTenderCount: plan.upcoming.length,
      areasToPush: areasToPush.size
    },
    tender: {
      tenderQuantity,
      tenderAmount: plan.tenders.reduce((sum, row) => sum + businessTenderTotalAmount(row), 0),
      upcomingQuantity,
      upcomingAmount: plan.upcoming.reduce((sum, row) => sum + businessTenderTotalAmount(row), 0),
      plannedQuantity: (plan.planned || []).reduce((sum, row) => sum + toNumber(row.bid_quantity ?? row.expected_quantity ?? row.quantity ?? row.sltt), 0),
      plannedAmount: (plan.planned || []).reduce((sum, row) => sum + businessTenderTotalAmount(row), 0)
    },
    tabs: Object.fromEntries(BUSINESS_RECORD_KEYS.map(key => [key, { rows: plan[key].length }]))
  };
}

function normalizeBusinessTabName(value = "") {
  const tabName = String(value || "").trim();
  return BUSINESS_RECORD_KEYS.includes(tabName) ? tabName : "executing";
}

function businessTabRowId(row = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return "";
  return String(row.id || row.row_id || row.key || row.source_id || "").trim();
}

function comparableBusinessPlanMutationRow(row = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  return Object.fromEntries(
    Object.entries(row).filter(([key, value]) => key !== "__field_lookup" && value !== undefined)
  );
}

function businessPlanRowConflictError(tabName, rowId, currentRow = null) {
  const error = new Error(
    "Dữ liệu dòng bán hàng đã thay đổi so với bản đang mở. Vui lòng kiểm tra dữ liệu mới nhất rồi lưu lại."
  );
  error.statusCode = 409;
  error.code = "BUSINESS_ROW_CONFLICT";
  error.tab = tabName;
  error.rowId = rowId;
  error.currentRow = currentRow;
  return error;
}

const BUSINESS_DIRECT_CREATE_BLOCKED_TABS = new Set(["executing", "npp"]);
const BUSINESS_TENDER_CREATE_SOURCE_TABS = new Set(["tenders", "upcoming", "planned"]);

function businessRowCreatedFromTenderFlow(row = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  return BUSINESS_TENDER_CREATE_SOURCE_TABS.has(String(row.moved_from_tab || "").trim());
}

function assertBusinessDirectCreateSafe(tabName, currentRows = [], nextRows = []) {
  if (!BUSINESS_DIRECT_CREATE_BLOCKED_TABS.has(tabName)) return;
  const currentIds = new Set((Array.isArray(currentRows) ? currentRows : [])
    .map(businessTabRowId)
    .filter(Boolean));
  const forbiddenRows = (Array.isArray(nextRows) ? nextRows : [])
    .filter(row => {
      const rowId = businessTabRowId(row);
      return rowId && !currentIds.has(rowId) && !businessRowCreatedFromTenderFlow(row);
    });
  if (!forbiddenRows.length) return;
  const error = new Error(
    `Không thể thêm dòng mới trực tiếp vào ${tabName}. Hãy tạo từ Dự thầu hoặc Sắp dự thầu rồi chuyển lên.`
  );
  error.statusCode = 409;
  error.tab = tabName;
  error.blockedRows = forbiddenRows.length;
  throw error;
}

function assertAiApprovalSaleRecordsPreserved(tabName, currentRows = [], nextRows = []) {
  const removed = findRemovedAiApprovalSaleRecords(currentRows, nextRows, {
    rowId: salesApprovalBusinessRowId
  });

  if (!removed.length) return;
  const error = new Error(
    "Dòng bán do AI tạo phải được hoàn tác trong Hộp chờ duyệt, không thể xóa trực tiếp."
  );
  error.statusCode = 409;
  error.tab = tabName;
  error.approvalIds = [...new Set(removed.map(item => item.approvalId).filter(Boolean))];
  error.protectedSaleRecordIds = [...new Set(removed.map(item => item.recordId).filter(Boolean))];
  throw error;
}

function assertBusinessTabWriteSafe(tabName, currentRows = [], nextRows = [], options = {}) {
  tenderPlanning.assertStatuses(tabName, nextRows);
  assertAiApprovalSaleRecordsPreserved(tabName, currentRows, nextRows);
  if (options.allowDestructiveWrite === true) return;
  const current = Array.isArray(currentRows) ? currentRows : [];
  const next = Array.isArray(nextRows) ? nextRows : [];
  assertBusinessDirectCreateSafe(tabName, current, next);
  const currentCount = current.length;
  const nextCount = next.length;
  if (currentCount < 5) return;

  const severeShrink = nextCount === 0 || nextCount < Math.max(3, Math.floor(currentCount * 0.5));
  if (!severeShrink) return;

  const nextIds = new Set(next.map(businessTabRowId).filter(Boolean));
  const removedKnownRows = current
    .map(businessTabRowId)
    .filter(Boolean)
    .filter(id => !nextIds.has(id)).length;
  const error = new Error(
    `Refusing to replace business tab ${tabName} from ${currentCount} rows to ${nextCount} rows.`
  );
  error.statusCode = 409;
  error.currentRows = currentCount;
  error.nextRows = nextCount;
  error.removedRows = removedKnownRows;
  error.tab = tabName;
  throw error;
}

async function writeBusinessPlanTabState(tabName = "executing", rows = [], stateId = APP_STATE_ID, dbTarget = "main", options = {}) {
  const tab = normalizeBusinessTabName(tabName);
  const normalizedRows = normalizeBusinessPlanPayload({ businessPlan: { [tab]: Array.isArray(rows) ? rows : [] } })[tab];
  const state = await readState(stateId, dbTarget);
  const currentPlan = normalizeBusinessPlanPayload(state.businessPlan);
  assertBusinessTabWriteSafe(tab, currentPlan[tab], normalizedRows, options);
  const rename = tab === "npp" ? prepareNppGroupRename({ ...state, businessPlan: currentPlan }, normalizedRows, {
    idOf: salesApprovalBusinessRowId, user: options.user
  }) : { nextRows: normalizedRows, patch: {} };
  return patchState({
    businessPlan: { ...currentPlan, [tab]: rename.nextRows },
    businessPlanUpdatedAt: {
      ...(state.businessPlanUpdatedAt || {}),
      [tab]: new Date().toISOString()
    },
    ...rename.patch
  }, {
    preserveNonEmpty: false,
    stampEntityWrites: true,
    requireFresh: true,
    baseUpdatedAt: state.updatedAt || ""
  }, stateId, dbTarget);
}

function prepareBusinessPlanRowMutation(
  state = {},
  tabName = "executing",
  rowId = "",
  nextRow = {},
  baseRow = {}
) {
  const tab = normalizeBusinessTabName(tabName);
  const plan = normalizeBusinessPlanPayload(state.businessPlan);
  const requestedRowId = String(rowId || salesApprovalBusinessRowId(baseRow) || salesApprovalBusinessRowId(nextRow)).trim();
  if (!requestedRowId) throw salesApprovalError("Dòng bán hàng chưa có mã định danh.", 400);

  const currentIndex = plan[tab].findIndex(row => salesApprovalBusinessRowId(row) === requestedRowId);
  const currentRow = currentIndex >= 0 ? plan[tab][currentIndex] : null;
  if (!currentRow) throw businessPlanRowConflictError(tab, requestedRowId, null);

  const normalizedBaseRow = normalizeBusinessPlanPayload({ [tab]: [baseRow] })[tab][0] || {};
  // QLDB/NPP display rows recalculate progress, quantity aliases and combined
  // notes. Those projections can differ without a server write. Use the server
  // row version for these tabs, as stage moves do; keep strict legacy fallback.
  const versionFields = ["updated_at", "updatedAt"];
  const hasRowVersion = ["executing", "npp"].includes(tab) && versionFields.some(key => currentRow[key]);
  const rowChanged = hasRowVersion
    ? versionFields.some(key => String(currentRow[key] || "") !== String(normalizedBaseRow[key] || ""))
    : !isDeepStrictEqual(
      comparableBusinessPlanMutationRow(currentRow),
      comparableBusinessPlanMutationRow(normalizedBaseRow)
    );
  if (rowChanged) {
    throw businessPlanRowConflictError(tab, requestedRowId, currentRow);
  }

  const updatedAt = serverUpdateTime(currentRow);
  const normalizedNextRow = normalizeBusinessPlanPayload({
    [tab]: [{ ...nextRow, updated_at: updatedAt, ...("updatedAt" in currentRow || "updatedAt" in nextRow ? { updatedAt } : {}) }]
  })[tab][0] || {};
  const nextRows = plan[tab].map((row, index) => index === currentIndex ? normalizedNextRow : row);
  assertBusinessTabWriteSafe(tab, plan[tab], nextRows);
  return { tab, plan, currentRow, nextRow: normalizedNextRow, nextRows, requestedRowId, updatedAt };
}

function prepareBusinessPlanRowWrite(state, mutation, user, mode) {
  const { tab, plan, currentRow, nextRow, requestedRowId } = mutation;
  let peerIds = [];
  if (tab === "npp" && nppGroupIdentityChanged(currentRow, nextRow)) {
    const rename = prepareNppGroupRename({ ...state, businessPlan: plan }, mutation.nextRows, {
      idOf: salesApprovalBusinessRowId, user, editedRowId: requestedRowId, mode
    });
    peerIds = rename.nextRows.filter((row, index) => row !== mutation.nextRows[index])
      .map(salesApprovalBusinessRowId).filter(id => id !== requestedRowId);
    mutation.nextRows = rename.nextRows.map((row, index) => {
      const proposed = mutation.nextRows[index];
      return row !== proposed && salesApprovalBusinessRowId(row) !== requestedRowId
        ? stampEntityUpdate(proposed, row, "businessPlan") : row;
    });
    mutation.nppPatch = rename.patch;
    mutation.nppGroupKeys = [...new Set([...rename.renamedKeys, nppGroupKey(currentRow), nppGroupKey(nextRow)])];
    mutation.updatedAt = serverUpdateTime({ updatedAt: state.updatedAt }, Date.parse(mutation.updatedAt));
  }
  mutation.nextRows = prepareEntityWrite(state, { businessPlan: { [tab]: mutation.nextRows } }, false).businessPlan[tab];
  mutation.nextRow = mutation.nextRows.find(row => salesApprovalBusinessRowId(row) === requestedRowId);
  if (peerIds.length) {
    const peers = new Set(peerIds);
    mutation.updatedRows = mutation.nextRows.filter(row => peers.has(salesApprovalBusinessRowId(row)));
  }
  mutation.user = user;
}

async function writeBusinessPlanRowState(
  tabName = "executing",
  rowId = "",
  nextRow = {},
  baseRow = {},
  stateId = APP_STATE_ID,
  dbTarget = "main",
  options = {}
) {
  const state = await readState(stateId, dbTarget);
  const user = options.userSource && assertBusinessPlanWritableByUser(options.userSource(state));
  const mutation = prepareBusinessPlanRowMutation(state, tabName, rowId, nextRow, baseRow);
  if (user) salesAccess.assertRowChange(user, mutation.tab, mutation.currentRow, mutation.nextRow);
  prepareBusinessPlanRowWrite(state, mutation, user, options.nppCompanyChange);
  const writtenState = await patchState({
    businessPlan: {
      ...mutation.plan,
      [mutation.tab]: mutation.nextRows
    },
    businessPlanUpdatedAt: {
      ...(state.businessPlanUpdatedAt || {}),
      [mutation.tab]: mutation.updatedAt
    },
    ...mutation.nppPatch
  }, { preserveNonEmpty: false, stampEntityWrites: false }, stateId, dbTarget);
  mutation.nextRows = writtenState.businessPlan[mutation.tab];
  mutation.nextRow = mutation.nextRows.find(row => salesApprovalBusinessRowId(row) === mutation.requestedRowId);
  return { state: writtenState, ...mutation };
}

function prepareBusinessStageMove(state = {}, payload = {}, user = {}) {
  const sourceTab = String(payload.sourceTab || "");
  const targetTab = String(payload.targetTab || "");
  const returningToTender = ["executing", "npp"].includes(sourceTab) && targetTab === "tenders";
  salesAccess.assertTab(user, sourceTab);
  salesAccess.assertTab(user, targetTab);
  if (!TENDER_ARCHIVE_ROLES.has(businessPlanRole(user))) {
    throw salesApprovalError("Bạn không có quyền chuyển trạng thái dòng Thầu.", 403);
  }
  const allowedTarget = sourceTab !== targetTab && (
    ["upcoming", "planned"].includes(sourceTab) ? ["tenders", "upcoming", "planned"].includes(targetTab)
      : (sourceTab === "tenders" && ["upcoming", "planned", "executing", "npp"].includes(targetTab)) || returningToTender);
  if (!allowedTarget ||
      !Array.isArray(payload.rows) || !payload.rows.length || payload.rows.length > 5000) {
    throw salesApprovalError("Danh sách dòng hoặc tab chuyển trạng thái không hợp lệ.", 400);
  }
  const plan = state.businessPlan || {};
  const sourceRows = plan[sourceTab] || [];
  const targetRows = plan[targetTab] || [];
  const ids = new Set();
  const targetIds = new Set();
  const additions = [];
  const movedRows = [];
  // A transfer confirmation is not permission to read/edit the destination.
  const receiptFor = row => ["executing", "npp"].includes(targetTab) && user.role === "admin_xddm" && !salesAccess.canWriteRow(user, targetTab, row)
    ? { id: businessTabRowId(row), moved_from_tab: row.moved_from_tab, moved_from_id: row.moved_from_id, move_receipt_only: true }
    : row;
  for (const item of payload.rows) {
    const id = businessTabRowId(item?.baseRow);
    const targetId = businessTabRowId(item?.targetRow);
    if (!id || !targetId || id === targetId || ids.has(id) || targetIds.has(targetId) ||
        item.targetRow.moved_from_tab !== sourceTab || item.targetRow.moved_from_id !== id) {
      throw salesApprovalError("Mã dòng chuyển bị thiếu, trùng hoặc sai nguồn.", 400);
    }
    ids.add(id);
    targetIds.add(targetId);
    const current = sourceRows.find(row => businessTabRowId(row) === id);
    const existing = targetRows.find(row => businessTabRowId(row) === targetId);
    // Retrying the same request after a lost response must not create a second deal.
    if (!current && existing?.moved_from_tab === sourceTab && existing.moved_from_id === id) {
      const receipt = existing.stage_move_receipt;
      const ownTransfer = (["executing", "npp"].includes(targetTab) || returningToTender) && receipt?.actor === String(user.username || "").trim().toLowerCase() &&
        receipt.sourceTab === sourceTab && receipt.sourceId === id && receipt.targetTab === targetTab && receipt.targetId === targetId;
      if (!ownTransfer) salesAccess.assertRow(user, returningToTender ? sourceTab : targetTab, existing);
      movedRows.push(existing);
      continue;
    }
    if (!current) throw businessPlanRowConflictError(sourceTab, id, null);
    // Returning from Sales is authorized by the persisted source deal, never
    // by a client-supplied owner or access to the destination tender tab.
    salesAccess.assertRow(user, sourceTab, current);
    const normalize = row => comparableBusinessPlanMutationRow(normalizeBusinessPlanPayload({ [sourceTab]: [row] })[sourceTab][0]);
    const versionFields = ["updated_at", "updatedAt"];
    const sourceChanged = versionFields.some(key => current[key])
      ? versionFields.some(key => String(current[key] || "") !== String(item.baseRow[key] || ""))
      : !isDeepStrictEqual(normalize(current), normalize(item.baseRow));
    if (sourceChanged) {
      throw businessPlanRowConflictError(sourceTab, id, current);
    }
    if (BUSINESS_RECORD_KEYS.some(tab => (plan[tab] || []).some(row => businessTabRowId(row) === targetId)) ||
        BUSINESS_RECORD_KEYS.some(tab => (plan[tab] || []).some(row => row.moved_from_tab === sourceTab && row.moved_from_id === id))) {
      throw salesApprovalError("Dòng này đã được chuyển trạng thái. Vui lòng tải lại để kiểm tra.", 409);
    }
    const row = { ...(returningToTender ? current : {}), ...item.targetRow,
      region: current.region || "", raw_source_row: current.raw_source_row || current };
    // A stage change must not erase or rewrite recorded sales. Preserve these
    // from the server, including when the returned tender moves to Sales again.
    for (const field of ["sales_records", "recent_sales_entries", "delivered_quantity", "sldb", "sold_qty"]) {
      if (Object.prototype.hasOwnProperty.call(current, field)) row[field] = current[field];
      else delete row[field];
    }
    if (returningToTender) {
      row.source_lineage_ids = [...new Set([...(current.source_lineage_ids || []), id, current.moved_from_id].filter(Boolean))];
    }
    // Ignore any receipt supplied by the browser; issue it only after the
    // persisted tender's assignment has passed the authorization check below.
    delete row.stage_move_receipt;
    delete row.npp_pair_assignment;
    delete row.move_receipt_only;
    if (returningToTender || (user.role === "admin_xddm" && salesAccess.SALES_TABS.has(targetTab))) {
      if (!returningToTender) salesAccess.assertRow(user, targetTab, current);
      // Carry the assigned staff from the persisted tender, never from a client
      // supplied assignee. The destination regional rule takes precedence below.
      for (const field of ["assigned_username", "assignedUsername", "assigned_to", "assigned_at", "assigned_by"]) {
        if (field in current) row[field] = current[field];
        else delete row[field];
      }
    }
    if (["executing", "npp"].includes(targetTab) || returningToTender) row.stage_move_receipt = {
      actor: String(user.username || "").trim().toLowerCase(), sourceTab, sourceId: id, targetTab, targetId
    };
    if (["tenders", "upcoming", "planned"].includes(targetTab)) {
      row.tender_source_refs = [...(current.tender_source_refs || []), { tab: sourceTab, rowId: id }];
    }
    if (targetTab === "planned") row.status = "Dự kiến thầu";
    else if (sourceTab === "planned") row.status = targetTab === "tenders" ? "Đang dự thầu" : "Sắp dự thầu";
    tenderPlanning.assertStatuses(targetTab, [row]);
    additions.push(row);
    movedRows.push(row);
  }
  if (!additions.length) {
    return { sourceTab, targetTab, movedRows: movedRows.map(receiptFor), patch: {} };
  }
  if (targetTab === "npp") {
    // Source ownership authorizes the transfer; destination regional rules
    // determine the assignee, without inheriting another region through the pair.
    const inherited = businessAssignments.inheritNppAssignments(additions, targetRows, user, { fromAuthorizedTender: true, state });
    additions.splice(0, additions.length, ...inherited);
  }
  for (const row of additions) {
    // A staff stage move cannot claim another person's tender. Transferring
    // into NPP does not grant editing rights over unrelated regional deals.
    if (user.role === "admin_xddm" && salesAccess.SALES_TABS.has(targetTab)) {
      salesAccess.assertRow(user, targetTab, sourceRows.find(item => businessTabRowId(item) === row.moved_from_id));
      // Destination regional ownership is applied by prepareEntityWrite below.
    }
  }
  const removedIds = new Set(additions.map(row => row.moved_from_id));
  const nextSourceRows = sourceRows.filter(row => !removedIds.has(businessTabRowId(row)));
  assertAiApprovalSaleRecordsPreserved(sourceTab, sourceRows, nextSourceRows);
  const patch = prepareEntityWrite(state, { businessPlan: {
    ...plan, [sourceTab]: nextSourceRows, [targetTab]: [...additions, ...targetRows]
  } });
  const updatedAt = serverUpdateTime({ updatedAt: state.updatedAt });
  patch.businessPlanUpdatedAt = { ...(state.businessPlanUpdatedAt || {}), [sourceTab]: updatedAt, [targetTab]: updatedAt };
  patch.updatedAt = updatedAt;
  return { sourceTab, targetTab, patch,
    movedRows: movedRows.map(row => receiptFor(patch.businessPlan[targetTab].find(saved => businessTabRowId(saved) === businessTabRowId(row)))) };
}

async function writeBusinessStageMove(payload, userSource, stateId = APP_STATE_ID, dbTarget = "main") {
  const before = await readState(stateId, dbTarget);
  const mutation = prepareBusinessStageMove(before, payload, userSource(before));
  const state = Object.keys(mutation.patch).length
    ? await patchState(mutation.patch, { preserveNonEmpty: false, stampEntityWrites: false }, stateId, dbTarget)
    : before;
  return { ...mutation, state, movedRows: mutation.movedRows.map(row => row.move_receipt_only ? row :
    state.businessPlan[mutation.targetTab].find(saved => businessTabRowId(saved) === businessTabRowId(row)) || row) };
}

function prepareBusinessCdccInclusionMutation(state = {}, payload = {}, user = {}) {
  const tab = String(payload.tab || "");
  if (tab !== "dealers" && !TENDER_ARCHIVE_TABS.has(tab)) throw salesApprovalError("Chỉ đổi trạng thái CDCC của Đại lý hoặc Thầu.", 400);
  const roles = tab === "dealers" ? SALES_RECORD_DELETE_ROLES : TENDER_ARCHIVE_ROLES;
  if (!roles.has(businessPlanRole(user))) throw salesApprovalError("Bạn không có quyền đẩy/bỏ CDCC ở tab này.", 403);
  if (typeof payload.include !== "boolean" || !Array.isArray(payload.rows) || !payload.rows.length || payload.rows.length > 5000) {
    throw salesApprovalError("Thiếu trạng thái hoặc danh sách dòng CDCC hợp lệ.", 400);
  }
  const plan = state.businessPlan || {};
  const currentRows = Array.isArray(plan[tab]) ? plan[tab] : [];
  const byId = new Map(currentRows.map(row => [businessTabRowId(row), row]));
  const requests = new Map();
  for (const request of payload.rows) {
    const id = String(request?.rowId || "").trim();
    if (!id || requests.has(id)) throw salesApprovalError("Mã dòng CDCC bị thiếu hoặc trùng.", 400);
    const current = byId.get(id);
    if (!current) throw businessPlanRowConflictError(tab, id, null);
    if (tab === "dealers" && businessPlanRole(user) === "admin_bhcdcc" &&
      String(current.assigned_username || current.assignedUsername || current.assigned_to || "").trim().toLowerCase() !== String(user.username || "").trim().toLowerCase()) {
      throw salesApprovalError("Bạn chỉ được đẩy/bỏ CDCC của deal đại lý được phân quyền cho mình.", 403);
    }
    const alreadySaved = current.include_in_cdcc === payload.include && current.cdcc_inclusion_overridden === true;
    // Cached rows supply only a version/precondition, never replacement business data.
    if (!alreadySaved && (["updated_at", "updatedAt"].some(key => String(request[key] || "") !== String(current[key] || "")) ||
      request.include_in_cdcc !== (current.include_in_cdcc === true) ||
      request.cdcc_inclusion_overridden !== (current.cdcc_inclusion_overridden === true))) {
      throw businessPlanRowConflictError(tab, id, current);
    }
    requests.set(id, request);
  }
  const nextRows = currentRows.map(row => {
    if (!requests.has(businessTabRowId(row)) || (row.include_in_cdcc === payload.include && row.cdcc_inclusion_overridden === true)) return row;
    return { ...row, include_in_cdcc: payload.include, cdcc_inclusion_overridden: true };
  });
  if (nextRows.every((row, index) => row === currentRows[index])) {
    return { tab, patch: {}, updatedRows: currentRows.filter(row => requests.has(businessTabRowId(row))) };
  }
  let patch = { businessPlan: { ...plan, [tab]: nextRows } };
  // Update existing source-linked proposals too, preserving manual/grouped rows.
  const selectedSources = currentRows.flatMap((row, index) => requests.has(businessTabRowId(row))
    ? [{ sourceType: tab === "planned" && row.planning_legacy_source_tab === "upcoming" ? "upcoming" : tab, sourceId: snapshotCdccStableSourceRowId(row, tab, index), origins: snapshotCdccSourceOriginIdSet(row, tab, index) }] : []);
  const matches = row => !row.is_manual_row && !row.is_grouped_row &&
    selectedSources.some(source => [tab, source.sourceType].includes(String(row.source_type || row.sourceKey || "")) &&
      ((row.source_row_ids || []).includes(source.sourceId) || snapshotSetsIntersect(snapshotCdccConfigOriginIdSet(row), source.origins)));
  const configs = { ...(state.cdccConfigs || {}) };
  let configsChanged = false;
  for (const [key, config] of Object.entries(configs)) {
    if (!config || typeof config !== "object") continue;
    const proposals = (config.proposal_rows || []).map(row => matches(row)
      ? { ...row, include_in_cdcc: payload.include, review_status: payload.include ? "Đưa vào CDCC" : "Không đưa vào" } : row);
    let rows = (config.rows || []).filter(row => payload.include || !matches(row));
    if (payload.include) {
      rows = rows.map(row => matches(row) ? { ...row, include_in_cdcc: true, review_status: "Đưa vào CDCC" } : row);
      for (const proposal of proposals.filter(matches)) {
        if (!rows.some(row => row.cdcc_row_id === proposal.cdcc_row_id)) rows.push({ ...proposal });
      }
    }
    if (!isDeepStrictEqual(proposals, config.proposal_rows || []) || !isDeepStrictEqual(rows, config.rows || [])) {
      configs[key] = { ...config, proposal_rows: proposals, rows };
      configsChanged = true;
    }
  }
  if (configsChanged) patch.cdccConfigs = configs;
  if (!payload.include) patch = { ...patch, ...buildCdccSourceLifecycleCleanup({ ...state, ...patch }).patch };
  patch = prepareEntityWrite(state, patch);
  const updatedRows = patch.businessPlan[tab].filter(row => requests.has(businessTabRowId(row)));
  const updatedAt = serverUpdateTime({ updated_at: updatedRows.reduce((latest, row) =>
    Date.parse(row.updated_at) > Date.parse(latest || "1970-01-01") ? row.updated_at : latest, state.updatedAt || "") });
  patch.businessPlanUpdatedAt = { ...(state.businessPlanUpdatedAt || {}), [tab]: updatedAt };
  patch.updatedAt = updatedAt;
  const removedKeys = key => Object.hasOwn(patch, key)
    ? Object.keys(state[key] || {}).filter(id => !Object.hasOwn(patch[key], id)) : [];
  return { tab, patch, updatedRows,
    removedForecastKeys: removedKeys("cdccForecasts"), removedForecastMetaKeys: removedKeys("cdccForecastMeta") };
}

async function writeBusinessCdccInclusionState(payload, userSource, stateId = APP_STATE_ID, dbTarget = "main") {
  const before = await readState(stateId, dbTarget);
  const mutation = prepareBusinessCdccInclusionMutation(before, payload, userSource(before));
  const state = Object.keys(mutation.patch).length
    ? await patchState(mutation.patch, { preserveNonEmpty: false, stampEntityWrites: false, cdccLifecycleCleanup: false }, stateId, dbTarget)
    : before;
  return { ...mutation, state };
}

function businessSaleRecordBaseSnapshot(row = {}) {
  // UI-derived status, progress, notes and quantity aliases are not revisions.
  // Compare the sales inputs, then apply only the sale delta to the latest row.
  return {
    id: salesApprovalBusinessRowId(row),
    productName: salesApprovalProductName(row),
    quantity: toNumber(hasValue(row.quantity) ? row.quantity : row.sltt),
    delivered: toNumber(hasValue(row.delivered_quantity) ? row.delivered_quantity : row.sldb),
    salesBaseline: hasValue(row.sales_baseline_quantity) ? toNumber(row.sales_baseline_quantity) : null,
    salesRecords: Array.isArray(row.sales_records) ? row.sales_records : []
  };
}

function prepareBusinessSaleRecordStateMutation(state = {}, payload = {}, user = {}) {
  const tab = normalizeBusinessTabName(payload.tab || payload.businessPlanTab || "");
  let row = payload.row && typeof payload.row === "object" && !Array.isArray(payload.row) ? payload.row : {};
  const baseRow = payload.baseRow && typeof payload.baseRow === "object" && !Array.isArray(payload.baseRow)
    ? payload.baseRow
    : {};
  const rowId = String(
    payload.rowId || salesApprovalBusinessRowId(baseRow) || salesApprovalBusinessRowId(row)
  ).trim();
  const requestedAction = String(payload.action || "").trim().toLowerCase();
  const requestedStockMutations = Array.isArray(payload.stockMutations)
    ? payload.stockMutations.slice(0, 10)
    : [];
  const requestedStockAdjustments = Array.isArray(payload.stockAdjustments)
    ? payload.stockAdjustments.slice(0, 10)
    : requestedStockMutations.map(requestedMutation => ({
        rowId: requestedMutation?.rowId ||
          salesApprovalInventoryRowId(requestedMutation?.baseRow || {}) ||
          salesApprovalInventoryRowId(requestedMutation?.row || {}),
        quantityDelta: toNumber(requestedMutation?.row?.quantity) -
          toNumber(requestedMutation?.baseRow?.quantity)
      }));

  assertBusinessPlanWritableByUser(user);

  if (!["executing", "npp", "dealers"].includes(tab)) {
    throw salesApprovalError("Tab này không hỗ trợ ghi nhận bán hàng.", 400);
  }
  const plan = normalizeBusinessPlanPayload(state.businessPlan);
  const currentRow = plan[tab].find(item => salesApprovalBusinessRowId(item) === rowId);
  if (!currentRow) throw businessPlanRowConflictError(tab, rowId, null);
  salesAccess.assertRow(user, tab, currentRow);
  const deleteId = requestedAction === "delete" ? String(payload.saleRecordId || "").trim() : "";
  if (deleteId) {
    assertSalesRecordDeleter(user, tab);
    const expectedSale = payload.baseSaleRecord;
    if (!expectedSale || String(expectedSale.id || "").trim() !== deleteId) {
      throw salesApprovalError("Thiếu thông tin lần bán cần xóa.", 400);
    }
    const currentSales = Array.isArray(currentRow.sales_records) ? currentRow.sales_records : [];
    const currentSale = currentSales.find(item => String(item?.id || "").trim() === deleteId);
    if (!currentSale) {
      // The first request may have committed even if its response was lost.
      // A repeat only returns current values; stock is never restored twice.
      const inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
      const stockRow = inventoryPurchase.stock.find(item => salesApprovalInventoryRowId(item) === String(expectedSale.stock_row_id || ""));
      return { action: "delete", tab, nextRow: currentRow, businessPlan: plan,
        businessPlanUpdatedAt: state.businessPlanUpdatedAt || {}, inventoryPurchase,
        inventoryChanged: false, stockMutations: stockRow ? [{ nextRow: stockRow }] : [],
        deletedSaleRecordId: deleteId, alreadyDeleted: true, noOp: true, updatedAt: state.updatedAt };
    }
    if (!isDeepStrictEqual(currentSale, expectedSale)) throw businessPlanRowConflictError(tab, rowId, currentRow);
    // Remove exactly the confirmed sale from the latest row, preserving any
    // other sales added/deleted by another session since this page was opened.
    row = { ...currentRow, sales_records: currentSales.filter(item => String(item?.id || "").trim() !== deleteId) };
  }
  const normalizedBaseRow = deleteId ? currentRow : normalizeBusinessPlanPayload({ [tab]: [baseRow] })[tab][0] || {};
  if (!isDeepStrictEqual(businessSaleRecordBaseSnapshot(currentRow), businessSaleRecordBaseSnapshot(normalizedBaseRow))) {
    throw businessPlanRowConflictError(tab, rowId, currentRow);
  }
  const baseSaleRecords = Array.isArray(currentRow.sales_records) ? currentRow.sales_records : [];
  const nextSaleRecords = Array.isArray(row.sales_records) ? row.sales_records : [];
  const baseSaleRecordIds = new Set(baseSaleRecords.map(item => String(item?.id || "").trim()).filter(Boolean));
  const nextSaleRecordIds = new Set(nextSaleRecords.map(item => String(item?.id || "").trim()).filter(Boolean));
  const addedSaleRecordIds = [...nextSaleRecordIds].filter(id => !baseSaleRecordIds.has(id));
  const removedSaleRecordIds = [...baseSaleRecordIds].filter(id => !nextSaleRecordIds.has(id));
  const action = nextSaleRecords.length === baseSaleRecords.length + 1 &&
      addedSaleRecordIds.length === 1 && removedSaleRecordIds.length === 0
    ? "create"
    : nextSaleRecords.length === baseSaleRecords.length - 1 &&
        removedSaleRecordIds.length === 1 && addedSaleRecordIds.length === 0
      ? "delete"
      : "";
  if (!action || (requestedAction && requestedAction !== action)) {
    throw salesApprovalError("Thay đổi lần bán không hợp lệ hoặc không khớp thao tác yêu cầu.", 400);
  }
  if (action === "delete") assertSalesRecordDeleter(user, tab);
  // A create/delete operation cannot also rewrite a previous sale.
  const retainedBaseRecords = baseSaleRecords.filter(item => !removedSaleRecordIds.includes(String(item?.id || "").trim()));
  const retainedNextRecords = nextSaleRecords.filter(item => !addedSaleRecordIds.includes(String(item?.id || "").trim()));
  if (baseSaleRecordIds.size !== baseSaleRecords.filter(item => String(item?.id || "").trim()).length ||
      nextSaleRecordIds.size !== nextSaleRecords.filter(item => String(item?.id || "").trim()).length ||
      !isDeepStrictEqual(retainedBaseRecords, retainedNextRecords)) {
    throw salesApprovalError("Lần ghi nhận này không được thay đổi các lần bán đã có.", 400);
  }
  let inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
  const stockMutations = [];
  const changedSaleRecordId = action === "create" ? addedSaleRecordIds[0] : removedSaleRecordIds[0];
  const changedSaleRecord = (action === "create" ? nextSaleRecords : baseSaleRecords)
    .find(item => String(item?.id || "").trim() === changedSaleRecordId);
  const changedSaleQuantity = toNumber(
    changedSaleRecord?.quantity || changedSaleRecord?.sold_quantity || changedSaleRecord?.qty
  );
  if (!(changedSaleQuantity > 0)) {
    throw salesApprovalError("Số lượng của lần bán cần thay đổi không hợp lệ.", 400);
  }
  const saleStockRowId = String(changedSaleRecord?.stock_row_id || "").trim();
  if (tab === "npp" && action === "create" && (saleStockRowId || requestedStockAdjustments.length)) {
    throw salesApprovalError("Ghi bán NPP chỉ ghi nhận giao bệnh viện, không trừ tồn kho công ty. Hãy tải lại trang để ghi bán.", 400);
  }
  const expectedStockDelta = action === "create" ? -changedSaleQuantity : changedSaleQuantity;

  if (requestedStockAdjustments.length > 1) {
    throw salesApprovalError("Một lần bán chỉ được điều chỉnh một dòng tồn kho.", 400);
  }
  if (requestedStockAdjustments.length) {
    const requestedAdjustment = requestedStockAdjustments[0] || {};
    const requestedStockRowId = String(requestedAdjustment.rowId || "").trim();
    const requestedDelta = Number(requestedAdjustment.quantityDelta);
    if (
      !saleStockRowId ||
      requestedStockRowId !== saleStockRowId ||
      !Number.isFinite(requestedDelta) ||
      Math.abs(requestedDelta - expectedStockDelta) > 1e-9
    ) {
      throw salesApprovalError("Điều chỉnh tồn kho không khớp với lần bán.", 400);
    }
  }

  if (saleStockRowId) {
    const currentStockRows = inventoryPurchase.stock;
    const currentStockIndex = currentStockRows.findIndex(item => (
      salesApprovalInventoryRowId(item) === saleStockRowId
    ));
    const currentStockRow = currentStockIndex >= 0 ? currentStockRows[currentStockIndex] : null;
    if (!currentStockRow) throw inventoryRowConflictError("stock", saleStockRowId, null);
    const nextStockQuantity = toNumber(currentStockRow.quantity) + expectedStockDelta;
    if (nextStockQuantity < 0) {
      throw salesApprovalError(
        "Lô tồn kho hiện tại không đủ số lượng để ghi nhận lần bán này.",
        409,
        { code: "INVENTORY_STOCK_QUANTITY_INSUFFICIENT", currentRow: currentStockRow }
      );
    }
    const stockUpdatedAt = serverUpdateTime(currentStockRow);
    const nextStockRow = compactInventoryRow({
      ...currentStockRow,
      quantity: nextStockQuantity,
      updated_at: stockUpdatedAt,
      ...("updatedAt" in currentStockRow ? { updatedAt: stockUpdatedAt } : {})
    });
    const nextStockRows = currentStockRows.map((item, index) => (
      index === currentStockIndex ? nextStockRow : item
    ));
    assertInventorySaleRecordWriter(user, currentStockRows, nextStockRows);
    inventoryPurchase = {
      ...inventoryPurchase,
      stock: nextStockRows
    };
    stockMutations.push({
      tab: "stock",
      inventoryPurchase,
      currentRow: currentStockRow,
      nextRow: nextStockRow,
      nextRows: nextStockRows,
      requestedRowId: saleStockRowId,
      updatedAt: stockUpdatedAt
    });
  } else if (requestedStockAdjustments.length) {
    throw salesApprovalError("Lần bán này không có dòng tồn kho để điều chỉnh.", 400);
  }

  const updatedAt = serverUpdateTime(currentRow);
  const snapshot = businessSaleRecordBaseSnapshot(currentRow);
  const delivered = Math.max(0, snapshot.delivered + (action === "create" ? changedSaleQuantity : -changedSaleQuantity));
  const remaining = Math.max(0, snapshot.quantity - delivered);
  const nextRow = normalizeBusinessPlanPayload({ [tab]: [{
    ...currentRow,
    ...(tab === "dealers" ? { sales_baseline_quantity: dealerSalesBaselineQuantity(currentRow) } : {}),
    // Stamp only the new delivery. Existing revenue history stays byte-for-byte
    // intact, and the client cannot turn a new delivery into a legacy sale.
    sales_records: tab === "npp" && action === "create"
      ? nextSaleRecords.map(record => String(record?.id || "").trim() === changedSaleRecordId
        ? { ...record, reporting_basis: NPP_HOSPITAL_DELIVERY_BASIS } : record)
      : nextSaleRecords,
    delivered_quantity: delivered,
    sold_quantity: delivered,
    sold_qty: delivered,
    sldb: delivered,
    remaining_quantity: remaining,
    slcl: remaining,
    updated_at: updatedAt,
    ...("updatedAt" in currentRow ? { updatedAt } : {})
  }] })[tab][0];
  const nextRows = plan[tab].map(item => salesApprovalBusinessRowId(item) === rowId ? nextRow : item);
  assertBusinessTabWriteSafe(tab, plan[tab], nextRows);
  const businessPlan = { ...plan, [tab]: nextRows };
  return {
    action, tab, businessPlan,
    ...(action === "delete" ? { deletedSaleRecordId: changedSaleRecordId } : {}),
    businessPlanUpdatedAt: { ...(state.businessPlanUpdatedAt || {}), [tab]: updatedAt },
    inventoryPurchase,
    inventoryChanged: stockMutations.length > 0,
    nextRow,
    stockMutations,
    updatedAt
  };
}

async function writeBusinessSaleRecordState(
  payload = {},
  userSource = {},
  stateId = APP_STATE_ID,
  dbTarget = "main"
) {
  const beforeState = await readState(stateId, dbTarget);
  const user = typeof userSource === "function" ? userSource(beforeState) : userSource;
  const mutation = prepareBusinessSaleRecordStateMutation(beforeState, payload, user);
  if (mutation.noOp) return { ...mutation, state: beforeState };
  const writtenState = await patchState({
    businessPlan: mutation.businessPlan,
    businessPlanUpdatedAt: mutation.businessPlanUpdatedAt,
    ...(mutation.inventoryChanged ? { inventoryPurchase: mutation.inventoryPurchase } : {})
  }, {
    preserveNonEmpty: false,
    stampEntityWrites: false,
    cdccLifecycleCleanup: false
  }, stateId, dbTarget);
  return { ...mutation, state: writtenState };
}

function compactBusinessPlanRowForCdccSnapshot(row = {}, options = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  const { raw_source_row, sales_records, recent_sales_entries, ...rest } = row;
  // Rebuild from authoritative sales history on each new snapshot revision.
  // Never reuse a display copy that may have come back from an older client.
  if (options.sourceTab === "executing") rest.recent_sales_entries = recentBusinessSalesEntries(row);
  // Compact dealer rows carry the delivered total. A baseline without its
  // individual sales would make the client recalculate from incomplete data.
  if (options.sourceTab === "dealers" && !options.includeSalesRecords) delete rest.sales_baseline_quantity;
  if (options.includeSalesRecords) {
    return {
      ...rest,
      sales_records: Array.isArray(sales_records) ? sales_records : []
    };
  }
  return rest;
}

function compactBusinessPlanForCdccSnapshot(businessPlan = {}, options = {}) {
  return Object.fromEntries(BUSINESS_RECORD_KEYS.map(key => [
    key,
    Array.isArray(businessPlan?.[key])
      ? businessPlan[key].map(row => compactBusinessPlanRowForCdccSnapshot(row, { ...options, sourceTab: key }))
      : []
  ]));
}

function normalizeInventoryPayload(payload = {}) {
  const source = payload.inventoryPurchase && typeof payload.inventoryPurchase === "object" ? payload.inventoryPurchase : payload;
  return {
    stock: Array.isArray(source?.stock) ? source.stock.map(compactInventoryRow) : [],
    purchasePlan: Array.isArray(source?.purchasePlan) ? source.purchasePlan.map(compactInventoryRow) : []
  };
}

function normalizeArchivePayload(payload = {}) {
  const source = payload.archive && typeof payload.archive === "object" && !Array.isArray(payload.archive)
    ? payload.archive
    : payload;
  return Object.fromEntries(ARCHIVE_RECORD_KEYS.map(key => [
    key,
    Array.isArray(source?.[key]) ? source[key] : []
  ]));
}

const SALES_APPROVAL_TABS = new Set(["executing", "npp", "dealers"]);
const TENDER_ARCHIVE_TABS = new Set(["tenders", "upcoming", "planned"]);
const SALES_APPROVAL_REVIEW_ROLES = new Set(["admin"]);
const SALES_APPROVAL_ROLLBACK_ROLES = new Set(["admin"]);
const SALES_RECORD_DELETE_ROLES = new Set(["admin", "manager", "admin_bhcdcc"]);
const TENDER_ARCHIVE_ROLES = new Set(["admin", "manager", "admin_xddm", "manager_xddm"]);
const INVENTORY_RECORD_DELETE_ROLES = new Set(["admin", "manager", "admin_ptsp"]);
const INVENTORY_MODULE_WRITE_ROLES = new Set(["admin", "manager", "admin_ptsp"]);
const PRODUCT_MODULE_WRITE_ROLES = new Set(["admin", "manager", "admin_ptsp"]);
const INVENTORY_SALES_STOCK_ROLE = "admin_bhcdcc";
const INVENTORY_SALES_MUTABLE_FIELDS = new Set(["quantity", "updated_at", "updatedAt"]);
const SALES_APPROVAL_DRAFT_BLOCKING_ERRORS = new Set([
  "Tab deal không hỗ trợ ghi nhận bán hàng AI.",
  "Ngày bán không hợp lệ.",
  "Số lượng bán phải lớn hơn 0."
]);

function normalizeSalesApprovals(value = []) {
  return (Array.isArray(value) ? value : [])
    .filter(item => item && typeof item === "object" && !Array.isArray(item))
    .map(item => ({
      ...item,
      events: Array.isArray(item.events) ? item.events : []
    }));
}

function salesApprovalError(message, statusCode = 400, details = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  Object.assign(error, details);
  return error;
}

function salesApprovalUserFromRequest(req = {}, state = {}) {
  const token = bearerTokenFromRequest(req);
  const user = verifyAuthSessionToken(token, state.authUsers);
  if (!user) throw salesApprovalError("Phiên đăng nhập không hợp lệ hoặc đã hết hạn.", 401);
  req.currentAuthUser = user;
  return user;
}

function assertProductWriter(user = {}) {
  if (!PRODUCT_MODULE_WRITE_ROLES.has(String(user.role || "").trim().toLowerCase())) {
    throw salesApprovalError("Bạn không có quyền chỉnh sửa module Sản phẩm.", 403);
  }
  return user;
}

function assertActivityAdmin(req = {}, state = {}) {
  const user = salesApprovalUserFromRequest(req, state);
  if (String(user.role || "").trim().toLowerCase() !== "admin") {
    throw salesApprovalError("Chỉ tài khoản Admin được xem nhật ký hoạt động.", 403);
  }
  return user;
}

function assertNotesAdmin(user = {}) {
  if (String(user.role || "").trim().toLowerCase() !== "admin") {
    throw salesApprovalError("Chỉ tài khoản Admin được thêm, điều chỉnh hoặc quản lý ghi chú.", 403);
  }
  return user;
}

function notePayloadFields(payload = {}) {
  const title = String(payload.title || "").trim();
  const content = String(payload.content || "").trim();
  if (!title) throw salesApprovalError("Vui lòng nhập tiêu đề ghi chú.", 422);
  if (!content) throw salesApprovalError("Vui lòng nhập nội dung ghi chú.", 422);
  if (title.length > 200) throw salesApprovalError("Tiêu đề ghi chú không được vượt quá 200 ký tự.", 422);
  if (content.length > 20000) throw salesApprovalError("Nội dung ghi chú không được vượt quá 20.000 ký tự.", 422);
  return { title, content };
}

const CDCC_VIEW_ROLES = new Set([
  "admin",
  "admin_cdcc",
  "manager",
  "viewer",
  "admin_xddm",
  "manager_xddm",
  "admin_bhcdcc",
  "admin_ptsp"
]);
const CDCC_MUTATION_ROLES = new Set(["admin", "admin_cdcc", "manager", "admin_bhcdcc"]);
const CDCC_ASSIGNMENT_MANAGER_ROLES = new Set(["admin", "admin_cdcc", "manager"]);
const CDCC_ASSIGNMENT_TARGET_ROLE = "admin_bhcdcc";

function cdccUserFromRequest(req = {}, state = {}) {
  if (!(Array.isArray(state.authUsers) && state.authUsers.length)) {
    return { username: "legacy-admin", role: "admin", displayName: "Legacy Admin" };
  }
  return salesApprovalUserFromRequest(req, state);
}

function cdccUserRole(user = {}) {
  return String(user.role || "").trim().toLowerCase();
}

function assertCdccViewUser(user = {}) {
  if (!CDCC_VIEW_ROLES.has(cdccUserRole(user))) {
    throw salesApprovalError("Bạn không có quyền xem module CDCC.", 403);
  }
  return user;
}

function assertCdccMutationUser(user = {}) {
  if (!CDCC_MUTATION_ROLES.has(cdccUserRole(user))) {
    throw salesApprovalError("Bạn không có quyền chỉnh sửa module CDCC.", 403);
  }
  return user;
}

function assertCdccAssignmentManager(user = {}) {
  if (!CDCC_ASSIGNMENT_MANAGER_ROLES.has(cdccUserRole(user))) {
    throw salesApprovalError("Chỉ Admin, Admin CDCC hoặc Manager được phân quyền dòng CDCC.", 403);
  }
  return user;
}

function cdccUserIsAssignmentRestricted(user = {}) {
  return cdccUserRole(user) === CDCC_ASSIGNMENT_TARGET_ROLE;
}

const BUSINESS_SUMMARY_VIEW_ROLES = new Set([
  "admin",
  "manager",
  "viewer",
  "admin_xddm",
  "manager_xddm",
  "admin_bhcdcc"
]);

function assertBusinessSummaryUser(user = {}) {
  const role = String(user.role || "").trim().toLowerCase();
  if (!BUSINESS_SUMMARY_VIEW_ROLES.has(role)) {
    throw salesApprovalError("Bạn không có quyền xem tổng hợp số liệu kinh doanh.", 403);
  }
  return user;
}

function businessPlanUserFromRequest(req = {}, state = {}) {
  if (!(Array.isArray(state.authUsers) && state.authUsers.length)) {
    return { username: "legacy-admin", role: "admin", displayName: "Legacy Admin" };
  }
  return salesApprovalUserFromRequest(req, state);
}

function businessPlanRole(user = {}) {
  return String(user?.role || "").trim().toLowerCase();
}

function assertBusinessPlanTabReadableByUser(tabName = "executing", user = null) {
  const tab = normalizeBusinessTabName(tabName);
  if (businessPlanRole(user) === "admin_ptsp" && tab !== "dealers") {
    throw salesApprovalError("Tài khoản Admin PTSP chỉ được xem phần Đại lý trong module Bán hàng.", 403);
  }
  return tab;
}

function businessPlanReadableByUser(businessPlan = {}, user = null) {
  const normalized = salesAccess.readablePlan(normalizeBusinessPlanPayload(businessPlan), user);
  if (businessPlanRole(user) !== "admin_ptsp") return normalized;
  return Object.fromEntries(BUSINESS_RECORD_KEYS.map(tab => [
    tab,
    tab === "dealers" ? normalized.dealers : []
  ]));
}

function businessNppLayersForUser(state, user) {
  const { npp } = salesAccess.readablePlan({ npp: state.businessPlan.npp }, user);
  return { nppGroupQuantities: readableNppQuantities(state, npp), nppWritableGroups: writableNppGroups(state, npp, user) };
}

function assertBusinessPlanWritableByUser(user = null) {
  if (businessPlanRole(user) === "admin_ptsp") {
    throw salesApprovalError("Tài khoản Admin PTSP chỉ có quyền xem phần Đại lý.", 403);
  }
  return user;
}

function xddmUserFromRequest(req = {}, state = {}, options = {}) {
  const token = bearerTokenFromRequest(req);
  const user = verifyAuthSessionToken(token, state.authUsers);
  if (!user && options.optional !== true) {
    const error = new Error("Phiên đăng nhập không hợp lệ hoặc đã hết hạn.");
    error.statusCode = 401;
    throw error;
  }
  return user || null;
}

const XDDM_WRITE_ROLES = new Set(["admin", "manager_xddm", "admin_xddm"]);
const XDDM_VIEW_ROLES = new Set([...XDDM_WRITE_ROLES, "manager", "admin_bhcdcc"]);
const XDDM_ASSIGNMENT_RESTRICTED_ROLE = "admin_xddm";

function xddmUserRole(user = {}) {
  return String(user.role || "").trim().toLowerCase();
}

function xddmUserCanApproveActions(user = {}) {
  return ["admin", "manager_xddm"].includes(xddmUserRole(user));
}

function assertXddmViewUser(user = {}) {
  if (!XDDM_VIEW_ROLES.has(xddmUserRole(user))) {
    const error = new Error("Bạn không có quyền xem module XDDM.");
    error.statusCode = 403;
    throw error;
  }
  return user;
}

function assertXddmWriteUser(user = {}) {
  if (!XDDM_WRITE_ROLES.has(xddmUserRole(user))) {
    throw salesApprovalError("Bạn chỉ có quyền xem XDDM, không được điều chỉnh dữ liệu hoặc phân công.", 403);
  }
  return user;
}

function assertXddmAssignmentTargets(previousDemo = {}, nextDemo = {}, authUsers = []) {
  const previous = new Map(normalizeXddmDemoPayload(previousDemo).masterHospitals
    .map(hospital => [String(hospital.id || ""), xddmDashboardAssignedUsername(hospital)]));
  for (const hospital of normalizeXddmDemoPayload(nextDemo).masterHospitals) {
    const username = xddmDashboardAssignedUsername(hospital);
    if (!username || previous.get(String(hospital.id || "")) === username) continue;
    const target = authUsers.find(user => String(user.username || "").trim().toLowerCase() === username);
    if (!["manager_xddm", "admin_xddm"].includes(xddmUserRole(target || {}))) {
      throw salesApprovalError("XDDM chỉ được phân công cho tài khoản Manager XDDM hoặc Admin XDDM.", 400);
    }
  }
}

function xddmUserIsAssignmentRestricted(user = {}) {
  return xddmUserRole(user) === XDDM_ASSIGNMENT_RESTRICTED_ROLE;
}

function xddmViewerCacheKey(user = {}) {
  return `${xddmUserRole(user) || "unknown"}:${String(user.username || "").trim().toLowerCase() || "anonymous"}`;
}

function xddmDashboardAssignedUsername(hospital = {}) {
  return String(hospital.assigned_username || hospital.assignedUsername || hospital.assigned_to || "")
    .trim()
    .toLowerCase();
}

function xddmDemoScopedForUser(value = {}, user = {}) {
  const demo = normalizeXddmDemoPayload(value);
  if (!xddmUserIsAssignmentRestricted(user)) return demo;

  const username = String(user.username || "").trim().toLowerCase();
  const masterHospitals = demo.masterHospitals.filter(master => (
    username && xddmDashboardAssignedUsername(master) === username
  ));
  if (!masterHospitals.length) {
    return {
      ...demo,
      hospitals: [],
      centralTenders: [],
      masterHospitals: []
    };
  }

  const sourceDirectlyLinked = sourceHospital => masterHospitals.some(master => (
    xddmSourceHospitalDirectlyLinkedToMaster(sourceHospital, master)
  ));
  const catalogLinked = catalog => masterHospitals.some(master => (
    xddmCatalogLinkedToMaster(catalog, master)
  ));
  const hospitals = demo.hospitals.filter(sourceDirectlyLinked);
  const centralTenders = demo.centralTenders.flatMap(sourceHospital => {
    const catalogs = xddmCatalogsForHospital(sourceHospital);
    const visibleCatalogs = sourceDirectlyLinked(sourceHospital)
      ? catalogs
      : catalogs.filter(catalogLinked);
    return visibleCatalogs.length ? [{ ...sourceHospital, catalogs: visibleCatalogs }] : [];
  });

  return {
    ...demo,
    hospitals,
    centralTenders,
    masterHospitals
  };
}

function xddmNotificationTargetsUser(notification = {}, user = {}) {
  const role = String(user.role || "").trim().toLowerCase();
  const username = String(user.username || "").trim().toLowerCase();
  const targetRole = String(notification.targetRole || "").trim().toLowerCase();
  const targetUsername = String(notification.targetUsername || "").trim().toLowerCase();
  return targetRole === role && (!targetUsername || targetUsername === username);
}

function assertXddmNotificationUser(user = {}) {
  const role = String(user.role || "").trim().toLowerCase();
  if (!["manager_xddm", "admin_xddm"].includes(role)) {
    const error = new Error("Chỉ Manager XDDM và Admin XDDM được xem, xử lý thông báo XDDM.");
    error.statusCode = 403;
    throw error;
  }
  return user;
}

function assertSalesApprovalReviewer(user = {}, options = {}) {
  const role = String(user.role || "").trim().toLowerCase();
  const roles = options.rollback ? SALES_APPROVAL_ROLLBACK_ROLES : SALES_APPROVAL_REVIEW_ROLES;
  if (!roles.has(role)) {
    throw salesApprovalError(
      options.rollback
        ? "Chỉ tài khoản Admin mới có quyền hoàn tác ghi nhận bán hàng AI."
        : "Chỉ tài khoản Admin mới có quyền xem và duyệt ghi nhận bán hàng AI.",
      403
    );
  }
  return user;
}

function assertSalesRecordDeleter(user = {}, tab = "") {
  if (salesAccess.SALES_TABS.has(tab)) { salesAccess.assertTab(user, tab); return user; }
  const role = String(user.role || "").trim().toLowerCase();
  if (!SALES_RECORD_DELETE_ROLES.has(role)) {
    throw salesApprovalError(
      "Tài khoản này không có quyền xóa ghi nhận bán hàng.",
      403
    );
  }
  return user;
}

function assertBusinessArchiveWriter(user = {}, tabName = "") {
  const tab = String(tabName || "").trim();
  if (SALES_APPROVAL_TABS.has(tab)) return assertSalesRecordDeleter(user, tab);
  if (TENDER_ARCHIVE_TABS.has(tab) && TENDER_ARCHIVE_ROLES.has(businessPlanRole(user))) return user;
  throw salesApprovalError("Tài khoản này không có quyền lưu trữ dữ liệu Bán hàng/Thầu.", 403);
}

function assertInventoryRecordDeleter(user = {}) {
  const role = String(user.role || "").trim().toLowerCase();
  if (!INVENTORY_RECORD_DELETE_ROLES.has(role)) {
    throw salesApprovalError(
      "Tài khoản này không có quyền xóa dòng tồn kho.",
      403
    );
  }
  return user;
}

function assertInventoryModuleWriter(user = {}) {
  const role = String(user.role || "").trim().toLowerCase();
  if (!INVENTORY_MODULE_WRITE_ROLES.has(role)) {
    throw salesApprovalError(
      "Tài khoản này không có quyền ghi đè dữ liệu tồn kho.",
      403,
      { code: "INVENTORY_MODULE_WRITE_FORBIDDEN" }
    );
  }
  return user;
}

function inventoryRemovedRowIds(currentRows = [], nextRows = []) {
  const current = Array.isArray(currentRows) ? currentRows : [];
  const nextIds = new Set((Array.isArray(nextRows) ? nextRows : [])
    .map(row => salesApprovalInventoryRowId(row))
    .filter(Boolean));
  return current
    .map(row => salesApprovalInventoryRowId(row))
    .filter(rowId => rowId && !nextIds.has(rowId));
}

function assertInventoryDestructiveWriteIntent(currentRows = [], nextRows = [], options = {}) {
  const removedRowIds = inventoryRemovedRowIds(currentRows, nextRows);
  if (!removedRowIds.length || options.allowDestructiveWrite === true) return;
  const error = salesApprovalError(
    "Hệ thống đã chặn đồng bộ làm thiếu dòng vì request không xác nhận thao tác xóa chủ động.",
    409,
    { code: "INVENTORY_DESTRUCTIVE_WRITE_REQUIRES_INTENT" }
  );
  error.removedRows = removedRowIds.slice(0, 100);
  error.tab = options.tab || "";
  throw error;
}

function assertInventoryModuleWriteSafe(currentInventory = {}, nextInventory = {}, options = {}) {
  const current = normalizeInventoryPayload(currentInventory || {});
  const next = normalizeInventoryPayload(nextInventory || {});
  ["stock", "purchasePlan"].forEach(tab => {
    assertInventoryDestructiveWriteIntent(current[tab], next[tab], {
      allowDestructiveWrite: options.allowDestructiveWrite === true,
      tab
    });
  });
  assertInventoryStockAppendOnly(current.stock, next.stock);
}

function inventoryStockAdjustmentDisabledError() {
  return salesApprovalError(
    "Đã tắt điều chỉnh lô tồn kho. Số lượng của lô hiện có chỉ thay đổi qua ghi nhận bán hàng hoặc hoàn tác lần bán. Import chỉ được thêm lô mới.",
    403,
    { code: "INVENTORY_STOCK_ADJUSTMENT_DISABLED" }
  );
}

// Manual/bulk inventory writes may create lots, but must retain every existing
// lot verbatim. Neither a fresh timestamp nor a replace flag authorizes edits.
// Actual sales use the validated sale-record transaction below instead.
function assertInventoryStockAppendOnly(currentRows = [], nextRows = []) {
  const nextById = new Map();
  for (const row of nextRows) {
    const id = salesApprovalInventoryRowId(row);
    if (!id || nextById.has(id)) throw inventoryStockAdjustmentDisabledError();
    nextById.set(id, row);
  }
  const seen = new Set();
  for (const current of currentRows) {
    const id = salesApprovalInventoryRowId(current);
    if (!id || seen.has(id) || !nextById.has(id) || !isDeepStrictEqual(
      comparableInventoryMutationRow(current), comparableInventoryMutationRow(nextById.get(id))
    )) throw inventoryStockAdjustmentDisabledError();
    seen.add(id);
  }
}

function inventorySalesComparableRow(row = {}) {
  return Object.fromEntries(
    Object.entries(compactInventoryRow(row)).filter(([key]) => !INVENTORY_SALES_MUTABLE_FIELDS.has(key))
  );
}

function assertInventorySalesStockWrite(currentRows = [], nextRows = []) {
  const current = Array.isArray(currentRows) ? currentRows.map(compactInventoryRow) : [];
  const next = Array.isArray(nextRows) ? nextRows.map(compactInventoryRow) : [];
  const currentById = new Map();
  const nextById = new Map();

  for (const row of current) {
    const rowId = salesApprovalInventoryRowId(row);
    if (!rowId || currentById.has(rowId)) {
      throw salesApprovalError(
        "Không thể cập nhật tồn kho khi dữ liệu hiện tại thiếu mã dòng duy nhất.",
        409,
        { code: "INVENTORY_STOCK_ID_CONFLICT" }
      );
    }
    currentById.set(rowId, row);
  }

  for (const row of next) {
    const rowId = salesApprovalInventoryRowId(row);
    if (!rowId || nextById.has(rowId)) {
      throw salesApprovalError(
        "Không thể cập nhật tồn kho khi dữ liệu gửi lên thiếu mã dòng duy nhất.",
        403,
        { code: "INVENTORY_STOCK_STRUCTURE_FORBIDDEN" }
      );
    }
    nextById.set(rowId, row);
  }

  if (currentById.size !== nextById.size || [...currentById.keys()].some(rowId => !nextById.has(rowId))) {
    throw salesApprovalError(
      "Tài khoản bán hàng không được thêm hoặc xóa dòng tồn kho.",
      403,
      { code: "INVENTORY_STOCK_STRUCTURE_FORBIDDEN" }
    );
  }

  for (const [rowId, nextRow] of nextById.entries()) {
    const currentRow = currentById.get(rowId);
    const quantity = Number(nextRow.quantity);
    if (!Number.isFinite(quantity) || quantity < 0) {
      throw salesApprovalError(
        "Số lượng tồn kho cập nhật không hợp lệ.",
        400,
        { code: "INVENTORY_STOCK_QUANTITY_INVALID" }
      );
    }
    if (!isDeepStrictEqual(inventorySalesComparableRow(currentRow), inventorySalesComparableRow(nextRow))) {
      throw salesApprovalError(
        "Tài khoản bán hàng chỉ được cập nhật số lượng của dòng tồn kho hiện có.",
        403,
        { code: "INVENTORY_STOCK_FIELDS_FORBIDDEN" }
      );
    }
  }
}

function assertInventorySaleRecordWriter(user = {}, currentRows = [], nextRows = []) {
  const role = String(user.role || "").trim().toLowerCase();
  if (!INVENTORY_MODULE_WRITE_ROLES.has(role) && role !== INVENTORY_SALES_STOCK_ROLE && !["admin_xddm", "manager_xddm"].includes(role)) {
    throw salesApprovalError("Tài khoản này không có quyền ghi nhận bán từ tồn kho.", 403,
      { code: "INVENTORY_TAB_WRITE_FORBIDDEN" });
  }
  assertInventorySalesStockWrite(currentRows, nextRows);
  return user;
}

function assertInventoryTabWriter(user = {}, tabName = "stock", currentRows = [], nextRows = [], options = {}) {
  const role = String(user.role || "").trim().toLowerCase();
  if (INVENTORY_MODULE_WRITE_ROLES.has(role)) {
    assertInventoryDestructiveWriteIntent(currentRows, nextRows, {
      allowDestructiveWrite: options.allowDestructiveWrite === true,
      tab: normalizeInventoryTabName(tabName)
    });
    return user;
  }
  if (role === INVENTORY_SALES_STOCK_ROLE && normalizeInventoryTabName(tabName) === "stock") {
    throw inventoryStockAdjustmentDisabledError();
  }
  throw salesApprovalError(
    "Tài khoản này không có quyền chỉnh sửa tab tồn kho này.",
    403,
    { code: "INVENTORY_TAB_WRITE_FORBIDDEN" }
  );
}

function withSalesApprovalMutationLock(stateId, dbTarget, callback) {
  const key = `${dbTarget || "main"}::${stateId || APP_STATE_ID}`;
  const previous = salesApprovalMutationQueues.get(key) || Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(callback);
  salesApprovalMutationQueues.set(key, current);
  return current.finally(() => {
    if (salesApprovalMutationQueues.get(key) === current) {
      salesApprovalMutationQueues.delete(key);
    }
  });
}

function salesApprovalBusinessRowId(row = {}) {
  const explicit = businessTabRowId(row);
  if (explicit) return explicit;
  if (row.source_sheet && row.source_row) {
    return normalizeText(`${row.source_sheet} ${row.source_row} ${row.sourceKey || row.source_type || ""}`);
  }
  return normalizeText([
    row.source_sheet,
    row.source_row,
    row.product_name || row.product,
    row.transaction_date || row.sign_date || row.start_date || row.created_at,
    row.area || row.customer || row.dealer
  ].filter(Boolean).join(" "));
}

function salesApprovalInventoryRowId(row = {}) {
  const explicit = String(row.id || row.row_id || row.key || row.source_id || "").trim();
  if (explicit) return explicit;
  if (row.source_sheet && row.source_row) {
    return normalizeText(`${row.source_sheet} ${row.source_row}`);
  }
  return normalizeText([
    row.product_code,
    row.product_name,
    row.warehouse || row.warehouse_info,
    row.batch_number || row.batch || row.lot,
    row.expiry_date
  ].filter(Boolean).join(" "));
}

function salesApprovalProductName(row = {}) {
  return String(row.product_name || row.product || row.productName || "").replace(/\s+/g, " ").trim();
}

function salesApprovalPrimaryProductName(value = "") {
  return String(value || "")
    .split(/\s*;\s*/)[0]
    .replace(/\s+/g, " ")
    .trim();
}

function salesApprovalProductMatches(left = "", right = "") {
  const normalizedLeft = normalizeProductText(salesApprovalPrimaryProductName(left));
  const normalizedRight = normalizeProductText(salesApprovalPrimaryProductName(right));
  if (!normalizedLeft || !normalizedRight) return false;
  if (normalizedLeft === normalizedRight) return true;
  return normalizedLeft.replace(/\s+/g, "") === normalizedRight.replace(/\s+/g, "");
}

function salesApprovalDateValue(value = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  let match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (match) {
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (
      date.getFullYear() === Number(match[1]) &&
      date.getMonth() === Number(match[2]) - 1 &&
      date.getDate() === Number(match[3])
    ) {
      return `${match[1]}-${String(match[2]).padStart(2, "0")}-${String(match[3]).padStart(2, "0")}`;
    }
    return "";
  }
  match = text.match(/^(\d{1,2})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(\d{2,4})$/);
  if (!match) return "";
  const year = Number(match[3].length === 2 ? `20${match[3]}` : match[3]);
  const month = Number(match[2]);
  const day = Number(match[1]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return "";
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function salesApprovalFingerprint(value) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(sanitizeAgentPayload(value)))
    .digest("hex");
}

function salesApprovalBusinessFingerprint(row = {}) {
  return salesApprovalFingerprint({
    id: salesApprovalBusinessRowId(row),
    productName: salesApprovalProductName(row),
    target: row.quantity ?? row.sltt ?? row.contract_quantity ?? "",
    delivered: row.delivered_quantity ?? row.sldb ?? row.sold_quantity ?? "",
    remaining: row.remaining_quantity ?? row.slcl ?? row.remaining_qty ?? "",
    salesRecords: Array.isArray(row.sales_records) ? row.sales_records : []
  });
}

function salesApprovalInventoryFingerprint(row = null) {
  if (!row) return "";
  return salesApprovalFingerprint({
    id: salesApprovalInventoryRowId(row),
    productName: row.product_name || row.product || "",
    quantity: row.quantity ?? row.stock_quantity ?? "",
    batch: row.batch_number || row.batch || row.lot || "",
    expiryDate: row.expiry_date || "",
    warehouse: row.warehouse || row.warehouse_info || ""
  });
}

function salesApprovalBusinessSnapshot(row = {}, tab = "") {
  return {
    tab,
    rowId: salesApprovalBusinessRowId(row),
    productName: salesApprovalProductName(row),
    customer: salesApprovalBusinessCustomer(row, tab),
    targetQuantity: toNumber(row.quantity || row.sltt || row.contract_quantity),
    deliveredQuantity: toNumber(row.delivered_quantity || row.sldb || row.sold_quantity),
    remainingQuantity: toNumber(row.remaining_quantity || row.slcl || row.remaining_qty)
  };
}

function salesApprovalInventorySnapshot(row = null) {
  if (!row) return null;
  return {
    rowId: salesApprovalInventoryRowId(row),
    productName: String(row.product_name || row.product || "").trim(),
    availableQuantity: Math.max(0, toNumber(row.quantity || row.stock_quantity)),
    batchNumber: String(row.batch_number || row.batch || row.lot || "").trim(),
    expiryDate: String(row.expiry_date || "").trim(),
    warehouse: String(row.warehouse || row.warehouse_info || "").trim()
  };
}

function salesApprovalLookupText(value = "") {
  return normalizeProductText(value).replace(/\s+/g, " ").trim();
}

function salesApprovalCustomerLooksLikeCompany(value = "") {
  return /^(?:cong ty|cty|company|tnhh|cong ty co phan|ctcp|tap doan)\b/
    .test(salesApprovalLookupText(value));
}

function salesApprovalTextMentionsCompany(value = "") {
  return /\b(?:cong ty|cty|company|tnhh|ctcp|tap doan)\b/
    .test(salesApprovalLookupText(value));
}

function salesApprovalEffectiveTab(tabName = "", customerName = "", sourceText = "") {
  const requestedTab = String(tabName || "").trim();
  if (
    salesApprovalCustomerLooksLikeCompany(customerName) ||
    salesApprovalTextMentionsCompany(sourceText)
  ) return "npp";
  return requestedTab;
}

function salesApprovalLotCode(value = "") {
  return String(value || "")
    .normalize("NFKC")
    .trim()
    .toLocaleUpperCase("vi")
    .replace(/[\s._/-]+/g, "");
}

function salesApprovalStockRowsByHint(stockRows = [], hint = {}) {
  const productName = String(hint.productName || "").trim();
  const normalizedLotCode = salesApprovalLotCode(hint.lotCode);
  const normalizedExpiryDate = salesApprovalDateValue(hint.expiryDate);
  return (Array.isArray(stockRows) ? stockRows : [])
    .filter(row => !productName || salesApprovalProductMatches(
      productName,
      row.product_name || row.product
    ))
    .filter(row => !normalizedLotCode || salesApprovalLotCode(
      row.batch_number || row.batch || row.lot
    ) === normalizedLotCode)
    .filter(row => !normalizedExpiryDate || salesApprovalDateValue(
      row.expiry_date
    ) === normalizedExpiryDate);
}

function salesApprovalBusinessCustomerValues(row = {}, tab = "") {
  const nppValues = tab === "npp"
    ? [row.unit, row.partner, row.npp, row.npp_name]
    : [];
  return [...new Set([
    ...nppValues,
    row.customer,
    row.customer_name,
    row.hospital,
    row.hospital_name,
    row.area,
    row.dealer,
    row.dealer_name,
    row.npp,
    row.npp_name
  ]
    .map(value => String(value || "").replace(/\s+/g, " ").trim())
    .filter(Boolean))];
}

function salesApprovalBusinessCustomer(row = {}, tab = "") {
  return salesApprovalBusinessCustomerValues(row, tab)[0] || "";
}

function salesApprovalBusinessCustomerMatches(row = {}, expected = "", tab = "") {
  return salesApprovalBusinessCustomerValues(row, tab)
    .some(value => salesApprovalLookupMatch(value, expected));
}

function salesApprovalBusinessManager(row = {}) {
  return String(
    row.staff_name ||
    row.manager ||
    row.manager_name ||
    row.salesperson ||
    row.sales_person ||
    row.owner ||
    ""
  ).replace(/\s+/g, " ").trim();
}

function salesApprovalLookupMatch(value = "", expected = "") {
  const haystack = salesApprovalLookupText(value);
  const needle = salesApprovalLookupText(expected);
  if (!needle) return true;
  return Boolean(haystack && (haystack === needle || haystack.includes(needle) || needle.includes(haystack)));
}

function salesApprovalLookupScore(row = {}, query = "", tab = "") {
  const terms = salesApprovalLookupText(query)
    .split(/\s+/)
    .map(term => term.trim())
    .filter(term => term.length >= 2);
  if (!terms.length) return 0;
  const text = salesApprovalLookupText([
    salesApprovalProductName(row),
    ...salesApprovalBusinessCustomerValues(row, tab),
    salesApprovalBusinessManager(row),
    row.contract_number,
    row.tender_number,
    row.so_qdtt,
    row.batch_number,
    row.lot
  ].filter(Boolean).join(" "));
  return terms.reduce((score, term) => score + (text.includes(term) ? 1 : 0), 0);
}

function salesApprovalValidation(state = {}, input = {}, options = {}) {
  const errors = [];
  const warnings = [];
  const rowId = String(input.rowId || input.targetRowId || input.target?.rowId || "").trim();
  const hintedCustomerName = String(
    input.customerName ||
    input.customer_name ||
    input.customer ||
    input.targetHint?.customerName ||
    ""
  ).trim();
  const requestedTab = salesApprovalEffectiveTab(
    input.tab || input.target?.tab || "",
    hintedCustomerName,
    input.targetQuery || input.query || input.source?.message || input.message || ""
  );
  const unresolvedTarget = !rowId;
  const requestedTabSupported = !requestedTab || SALES_APPROVAL_TABS.has(requestedTab);
  const tab = requestedTab && requestedTabSupported
    ? normalizeBusinessTabName(requestedTab)
    : unresolvedTarget
      ? ""
      : "executing";
  const soldDate = salesApprovalDateValue(input.soldDate || input.sold_date || input.proposed?.soldDate || "");
  const quantity = toNumber(input.quantity || input.soldQuantity || input.sold_quantity || input.proposed?.quantity);
  const requestedStockRowId = String(
    input.stockRowId ||
    input.stock_row_id ||
    input.proposed?.stockRowId ||
    ""
  ).trim();
  const hintedProductName = String(
    input.productName ||
    input.product_name ||
    input.targetHint?.productName ||
    ""
  ).trim();
  const hintedLotCode = String(
    input.lotCode ||
    input.lot_code ||
    input.batchNumber ||
    input.batch_number ||
    input.targetHint?.lotCode ||
    input.proposed?.requestedLotCode ||
    ""
  ).trim();
  const hintedExpiryDate = String(
    input.expiryDate ||
    input.expiry_date ||
    input.targetHint?.expiryDate ||
    input.proposed?.requestedExpiryDate ||
    ""
  ).trim();
  const businessPlan = normalizeBusinessPlanPayload(state.businessPlan);
  const rows = Array.isArray(businessPlan[tab]) ? businessPlan[tab] : [];
  const row = rows.find(item => salesApprovalBusinessRowId(item) === rowId) || null;
  const inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
  const stockRows = inventoryPurchase.stock || [];
  const hintedStockRows = !requestedStockRowId && hintedLotCode
    ? salesApprovalStockRowsByHint(stockRows, {
      productName: row ? salesApprovalProductName(row) : hintedProductName,
      lotCode: hintedLotCode,
      expiryDate: hintedExpiryDate
    })
    : [];
  const stockRowId = requestedStockRowId || (
    hintedStockRows.length === 1
      ? salesApprovalInventoryRowId(hintedStockRows[0])
      : ""
  );
  const stockRow = stockRowId
    ? stockRows.find(item => salesApprovalInventoryRowId(item) === stockRowId) || null
    : null;

  if (!requestedTabSupported || (!unresolvedTarget && !SALES_APPROVAL_TABS.has(tab))) {
    errors.push("Tab deal không hỗ trợ ghi nhận bán hàng AI.");
  }
  if (unresolvedTarget) errors.push("Chưa chọn deal cần ghi nhận.");
  if (rowId && !row) errors.push("Không tìm thấy deal cần ghi nhận.");
  if (!soldDate) errors.push("Ngày bán không hợp lệ.");
  if (!(quantity > 0)) errors.push("Số lượng bán phải lớn hơn 0.");

  const productName = row ? salesApprovalProductName(row) : "";
  if (row && !productName) errors.push("Deal chưa có tên sản phẩm.");
  const targetQuantity = row ? toNumber(row.quantity || row.sltt || row.contract_quantity) : 0;
  const deliveredQuantity = row ? toNumber(row.delivered_quantity || row.sldb || row.sold_quantity) : 0;
  if (row && targetQuantity > 0 && deliveredQuantity + quantity > targetQuantity) {
    errors.push("Số lượng ghi nhận sẽ vượt số lượng trúng thầu/kế hoạch còn lại.");
  }

  const matchingStockRows = productName
    ? stockRows.filter(item => salesApprovalProductMatches(productName, item.product_name || item.product))
    : [];
  if (unresolvedTarget && options.allowUnresolvedTarget === true) {
    if (stockRowId) {
      warnings.push("Lô tồn kho sẽ được kiểm tra lại sau khi người duyệt chọn deal.");
    }
  } else {
    if (!stockRowId && matchingStockRows.length) errors.push("Vui lòng chọn lô trừ tồn.");
    if (stockRowId && !stockRow) errors.push("Không tìm thấy lô tồn kho đã chọn.");
    if (stockRow && !salesApprovalProductMatches(productName, stockRow.product_name || stockRow.product)) {
      errors.push("Lô trừ tồn không khớp với sản phẩm của deal.");
    }
    if (stockRow && Math.max(0, toNumber(stockRow.quantity || stockRow.stock_quantity)) < quantity) {
      errors.push("Lô tồn kho đã chọn không đủ số lượng.");
    }
    if (!stockRowId && !matchingStockRows.length) {
      warnings.push("Không có lô tồn kho phù hợp; khi duyệt sẽ chỉ cập nhật deal, không trừ tồn.");
    }
  }

  const draftBlockingErrors = options.allowDraftIssues === true
    ? errors.filter(error => SALES_APPROVAL_DRAFT_BLOCKING_ERRORS.has(error))
    : unresolvedTarget && options.allowUnresolvedTarget === true
      ? errors.filter(error => error !== "Chưa chọn deal cần ghi nhận.")
      : errors;
  return {
    valid: errors.length === 0,
    draftable: draftBlockingErrors.length === 0,
    errors,
    warnings,
    checkedAt: new Date().toISOString(),
    tab,
    rowId,
    unresolvedTarget,
    soldDate,
    quantity,
    stockRowId,
    requestedLotCode: hintedLotCode,
    requestedExpiryDate: hintedExpiryDate,
    stockResolutionStatus: requestedStockRowId
      ? "selected"
      : hintedStockRows.length === 1
        ? "auto_exact"
        : hintedLotCode && hintedStockRows.length > 1
          ? "multiple_exact"
          : hintedLotCode
            ? "not_found"
            : "not_requested",
    row,
    stockRow,
    businessPlan,
    inventoryPurchase
  };
}

function salesApprovalPublicRecord(item = {}) {
  return sanitizeAgentPayload(item);
}

function salesApprovalConsistencyForState(state = {}, approval = {}) {
  const tab = normalizeBusinessTabName(approval.target?.tab || "");
  const rowId = String(approval.target?.rowId || "");
  const businessPlan = normalizeBusinessPlanPayload(state.businessPlan);
  const activeDeal = (businessPlan[tab] || [])
    .find(item => salesApprovalBusinessRowId(item) === rowId) || null;
  const archivedDeal = normalizeArchivePayload(state.archive).sales
    .find(entry =>
      String(entry.source_tab || "") === tab &&
      archivedBusinessRecordId(entry) === rowId
    )?.record || null;
  const deal = activeDeal || archivedDeal;
  const stockRowId = String(
    approval.proposed?.stockRowId ||
    approval.applied?.beforeStock?.rowId ||
    ""
  );
  const inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
  const stockLot = stockRowId
    ? inventoryPurchase.stock.find(item => salesApprovalInventoryRowId(item) === stockRowId) || null
    : null;
  return inspectSalesApprovalConsistency({ approval, deal, stockLot });
}

function salesApprovalResolutionCandidates(state = {}, approval = {}, limit = 100) {
  if (!approval.needsTargetResolution && approval.target?.rowId) return [];
  const hint = approval.targetHint || {};
  const hintedTab = SALES_APPROVAL_TABS.has(String(hint.tab || ""))
    ? String(hint.tab)
    : "";
  const productName = String(hint.productName || "").trim();
  const customerName = String(hint.customerName || "").trim();
  const managerName = String(hint.managerName || "").trim();
  const query = String(hint.query || approval.source?.message || "").trim();
  const businessPlan = normalizeBusinessPlanPayload(state.businessPlan);
  const candidates = [];

  const tabs = hintedTab ? [hintedTab] : [...SALES_APPROVAL_TABS];
  tabs.forEach(tab => {
    (businessPlan[tab] || []).forEach(row => {
      const snapshot = salesApprovalBusinessSnapshot(row, tab);
      const customer = salesApprovalBusinessCustomer(row, tab);
      const manager = salesApprovalBusinessManager(row);
      const productMatches = productName
        ? salesApprovalLookupMatch(snapshot.productName, productName)
        : false;
      const customerMatches = customerName
        ? salesApprovalBusinessCustomerMatches(row, customerName, tab)
        : false;
      const managerMatches = tab !== "npp" && managerName
        ? salesApprovalLookupMatch(manager, managerName)
        : false;
      const queryScore = salesApprovalLookupScore(row, query, tab);
      const score =
        (productMatches ? 100 : 0) +
        (customerMatches ? 30 : 0) +
        (managerMatches ? 15 : 0) +
        queryScore;
      candidates.push({
        ...snapshot,
        customer,
        manager,
        score
      });
    });
  });

  const productCandidates = productName
    ? candidates.filter(candidate => salesApprovalLookupMatch(candidate.productName, productName))
    : [];
  const pool = productCandidates.length
    ? productCandidates
    : candidates.filter(candidate => candidate.score > 0);
  return pool
    .sort((left, right) =>
      right.score - left.score ||
      right.remainingQuantity - left.remainingQuantity ||
      left.customer.localeCompare(right.customer, "vi")
    )
    .slice(0, Math.min(Math.max(Number(limit) || 100, 1), 200));
}

function salesApprovalResolutionStockCandidates(state = {}, approval = {}, limit = 100) {
  const hintedProductName = String(approval.targetHint?.productName || "").trim();
  const hintedLotCode = String(
    approval.targetHint?.lotCode ||
    approval.proposed?.requestedLotCode ||
    ""
  ).trim();
  const hintedExpiryDate = String(
    approval.targetHint?.expiryDate ||
    approval.proposed?.requestedExpiryDate ||
    ""
  ).trim();
  const resolvedProductName = String(approval.current?.deal?.productName || "").trim();
  const candidateProductNames = approval.needsTargetResolution
    ? salesApprovalResolutionCandidates(state, approval, limit)
      .map(candidate => String(candidate.productName || "").trim())
      .filter(Boolean)
    : [];
  const productNames = [...new Set([
    resolvedProductName,
    hintedProductName,
    ...candidateProductNames
  ].filter(Boolean))];
  if (!productNames.length) return [];

  const inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
  const productStockRows = (inventoryPurchase.stock || [])
    .filter(row => productNames.some(productName =>
      salesApprovalProductMatches(productName, row.product_name || row.product)
    ));
  const stockRows = hintedLotCode
    ? salesApprovalStockRowsByHint(productStockRows, {
      lotCode: hintedLotCode,
      expiryDate: hintedExpiryDate
    })
    : productStockRows;
  return stockRows
    .map(row => salesApprovalInventorySnapshot(row))
    .filter(Boolean)
    .sort((left, right) =>
      right.availableQuantity - left.availableQuantity ||
      left.productName.localeCompare(right.productName, "vi")
    )
    .slice(0, Math.min(Math.max(Number(limit) || 100, 1), 200));
}

function salesApprovalPublicRecordWithConsistency(state = {}, approval = {}) {
  const pending = String(approval.status || "") === "pending_review";
  return salesApprovalPublicRecord({
    ...approval,
    targetCandidates: pending
      ? salesApprovalResolutionCandidates(state, approval)
      : [],
    stockCandidates: pending
      ? salesApprovalResolutionStockCandidates(state, approval)
      : [],
    consistency: salesApprovalConsistencyForState(state, approval)
  });
}

function salesApprovalEvent(action, actor, note = "", details = {}) {
  return {
    action,
    actor: String(actor || "").trim(),
    at: new Date().toISOString(),
    note: String(note || "").trim(),
    ...sanitizeAgentPayload(details)
  };
}

function archiveActorLabel(user = {}) {
  return String(user.displayName || user.display || user.username || "").trim();
}

function archiveNoteEntry(note = {}, user = {}, now = new Date().toISOString()) {
  return {
    id: `archive-notes-${crypto.randomUUID()}`,
    module: "notes",
    source_module: "notes",
    source_row_id: String(note.id || "").trim(),
    title: String(note.title || "").trim(),
    archived_at: now,
    archived_by: archiveActorLabel(user),
    record: note
  };
}

function archivedNoteLocation(archive = {}, archiveId = "") {
  const requestedArchiveId = String(archiveId || "").trim();
  const rows = Array.isArray(archive?.notes) ? archive.notes : [];
  const index = rows.findIndex(entry => String(entry?.id || "").trim() === requestedArchiveId);
  return index >= 0 ? { index, entry: rows[index] } : null;
}

function prepareNoteArchive(state = {}, noteId = "", user = {}) {
  const requestedNoteId = String(noteId || "").trim();
  if (!requestedNoteId) throw salesApprovalError("Chưa chọn ghi chú cần xóa.", 422);
  const notes = normalizeNotes(state.notes);
  const noteIndex = notes.findIndex(note => note.id === requestedNoteId);
  if (noteIndex < 0) throw salesApprovalError("Không tìm thấy ghi chú cần xóa.", 404);

  const note = notes[noteIndex];
  const now = new Date().toISOString();
  const archive = normalizeArchivePayload(state.archive);
  const archiveEntry = archiveNoteEntry(note, user, now);
  archive.notes = [...archive.notes, archiveEntry];
  notes.splice(noteIndex, 1);
  return { note, archiveEntry, notes, archive, updatedAt: now };
}

function prepareArchivedNoteRestore(state = {}, archiveId = "") {
  const requestedArchiveId = String(archiveId || "").trim();
  if (!requestedArchiveId) throw salesApprovalError("Chưa chọn ghi chú cần khôi phục.", 422);
  const archive = normalizeArchivePayload(state.archive);
  const location = archivedNoteLocation(archive, requestedArchiveId);
  if (!location) throw salesApprovalError("Ghi chú lưu trữ không còn tồn tại.", 404);

  const restoredNotes = normalizeNotes([location.entry?.record]);
  if (!restoredNotes.length) throw salesApprovalError("Ghi chú lưu trữ không có dữ liệu hợp lệ.", 422);
  const restoredNote = restoredNotes[0];
  const notes = normalizeNotes(state.notes);
  if (notes.some(note => note.id === restoredNote.id)) {
    throw salesApprovalError("Ghi chú đã tồn tại trong module Ghi chú; chưa khôi phục để tránh trùng dữ liệu.", 409);
  }

  notes.push(restoredNote);
  archive.notes = archive.notes.filter((_, index) => index !== location.index);
  return {
    restoredNote,
    restoredEntry: location.entry,
    notes,
    archive,
    updatedAt: new Date().toISOString()
  };
}

function prepareArchivedNotePermanentDeletion(state = {}, archiveId = "") {
  const requestedArchiveId = String(archiveId || "").trim();
  if (!requestedArchiveId) throw salesApprovalError("Chưa chọn ghi chú cần xóa vĩnh viễn.", 422);
  const archive = normalizeArchivePayload(state.archive);
  const location = archivedNoteLocation(archive, requestedArchiveId);
  if (!location) throw salesApprovalError("Ghi chú lưu trữ không còn tồn tại.", 404);
  archive.notes = archive.notes.filter((_, index) => index !== location.index);
  return {
    deletedEntry: location.entry,
    archive,
    updatedAt: new Date().toISOString()
  };
}

function archivedBusinessRecordId(entry = {}) {
  return String(entry.source_row_id || entry.record?.id || entry.record?.row_id || "").trim();
}

function archiveBusinessEntry(row = {}, tab = "", user = {}, now = new Date().toISOString()) {
  const sourceRowId = salesApprovalBusinessRowId(row);
  const saleRecords = Array.isArray(row.sales_records) ? row.sales_records : [];
  const archiveCollection = SALES_APPROVAL_TABS.has(tab) ? "sales" : "tenders";
  const sourceModule = archiveCollection === "sales" ? "sales" : "tenders";
  return {
    id: `archive-${archiveCollection}-${crypto.randomUUID()}`,
    module: sourceModule,
    source_module: sourceModule,
    source_tab: tab,
    source_row_id: sourceRowId,
    product_name: salesApprovalProductName(row),
    archived_at: now,
    archived_by: archiveActorLabel(user),
    sale_record_count: saleRecords.length,
    sold_quantity: businessSaleRecordTotal(row),
    record: row
  };
}

function businessArchiveCollectionForTab(tab = "") {
  const normalized = String(tab || "").trim();
  if (SALES_APPROVAL_TABS.has(normalized)) return "sales";
  if (TENDER_ARCHIVE_TABS.has(normalized)) return "tenders";
  return "";
}

function archivedBusinessEntryLocation(archive = {}, archiveId = "") {
  const requestedArchiveId = String(archiveId || "").trim();
  for (const collection of ["sales", "tenders"]) {
    const rows = Array.isArray(archive?.[collection]) ? archive[collection] : [];
    const index = rows.findIndex(entry => String(entry.id || "").trim() === requestedArchiveId);
    if (index >= 0) return { collection, index, entry: rows[index] };
  }
  return null;
}

function archiveApprovalTargets(approvals = [], archivedEntries = [], actor = "", now = new Date().toISOString()) {
  const archiveBySaleRecordId = new Map();
  archivedEntries.forEach(entry => {
    (Array.isArray(entry.record?.sales_records) ? entry.record.sales_records : []).forEach(record => {
      const recordId = String(record.id || record.record_id || record.sale_record_id || "").trim();
      if (recordId) archiveBySaleRecordId.set(recordId, entry);
    });
  });
  let changed = false;
  const nextApprovals = approvals.map(approval => {
    if (String(approval.status || "") !== "approved") return approval;
    const saleRecordId = String(approval.applied?.saleRecordId || "").trim();
    const entry = archiveBySaleRecordId.get(saleRecordId);
    if (!entry) return approval;
    changed = true;
    return {
      ...approval,
      target: {
        ...(approval.target || {}),
        tab: entry.source_tab,
        rowId: entry.source_row_id,
        archived: true,
        archiveRecordId: entry.id
      },
      events: [
        ...(Array.isArray(approval.events) ? approval.events : []),
        salesApprovalEvent("deal_archived", actor, "Chuyển deal sang Lưu trữ; giữ nguyên giao dịch bán và tồn kho.", {
          saleRecordId,
          archiveRecordId: entry.id
        })
      ],
      updatedAt: now
    };
  });
  return { approvals: nextApprovals, changed };
}

function restoreArchiveApprovalTargets(approvals = [], entry = {}, actor = "", now = new Date().toISOString()) {
  const saleRecordIds = new Set((Array.isArray(entry.record?.sales_records) ? entry.record.sales_records : [])
    .map(record => String(record.id || record.record_id || record.sale_record_id || "").trim())
    .filter(Boolean));
  let changed = false;
  const nextApprovals = approvals.map(approval => {
    const saleRecordId = String(approval.applied?.saleRecordId || "").trim();
    if (!saleRecordIds.has(saleRecordId)) return approval;
    changed = true;
    const target = { ...(approval.target || {}), tab: entry.source_tab, rowId: entry.source_row_id };
    delete target.archived;
    delete target.archiveRecordId;
    return {
      ...approval,
      target,
      events: [
        ...(Array.isArray(approval.events) ? approval.events : []),
        salesApprovalEvent("deal_restored_from_archive", actor, "Khôi phục deal từ Lưu trữ; không thay đổi tồn kho.", {
          saleRecordId,
          archiveRecordId: entry.id
        })
      ],
      updatedAt: now
    };
  });
  return { approvals: nextApprovals, changed };
}

function prepareBusinessRowsArchive(state = {}, tabName = "", rowIds = [], user = {}) {
  const tab = String(tabName || "").trim();
  const archiveCollection = businessArchiveCollectionForTab(tab);
  if (!archiveCollection) throw salesApprovalError("Tab Bán hàng/Thầu cần lưu trữ không hợp lệ.", 422);
  const requestedIds = [...new Set((Array.isArray(rowIds) ? rowIds : [])
    .map(value => String(value || "").trim())
    .filter(Boolean))];
  if (!requestedIds.length) throw salesApprovalError("Chưa chọn deal cần lưu trữ.", 422);

  const businessPlan = normalizeBusinessPlanPayload(state.businessPlan);
  const requestedIdSet = new Set(requestedIds);
  const rows = Array.isArray(businessPlan[tab]) ? businessPlan[tab] : [];
  const rowsToArchive = rows.filter(row => requestedIdSet.has(salesApprovalBusinessRowId(row)));
  const foundIds = new Set(rowsToArchive.map(salesApprovalBusinessRowId).filter(Boolean));
  const missingIds = requestedIds.filter(rowId => !foundIds.has(rowId));
  if (missingIds.length) {
    throw salesApprovalError(
      "Một số deal đã thay đổi hoặc không còn tồn tại. Vui lòng tải lại dữ liệu rồi thử lại.",
      409,
      { missingRowIds: missingIds }
    );
  }

  const now = new Date().toISOString();
  const actor = archiveActorLabel(user);
  const archive = normalizeArchivePayload(state.archive);
  const archivedEntries = rowsToArchive.map(row => archiveBusinessEntry(row, tab, user, now));
  archive[archiveCollection] = [...archive[archiveCollection], ...archivedEntries];
  businessPlan[tab] = rows.filter(row => !requestedIdSet.has(salesApprovalBusinessRowId(row)));
  const approvalMutation = archiveCollection === "sales"
    ? archiveApprovalTargets(
      normalizeSalesApprovals(state.salesApprovals),
      archivedEntries,
      actor,
      now
    )
    : { approvals: normalizeSalesApprovals(state.salesApprovals), changed: false };

  return {
    tab,
    archiveCollection,
    archivedRowIds: requestedIds,
    archivedEntries,
    archivedSaleRecordIds: archivedEntries.flatMap(entry =>
      (Array.isArray(entry.record?.sales_records) ? entry.record.sales_records : [])
        .map(record => String(record.id || record.record_id || record.sale_record_id || "").trim())
        .filter(Boolean)
    ),
    businessPlan,
    archive,
    salesApprovals: approvalMutation.approvals,
    approvalsChanged: approvalMutation.changed,
    updatedAt: now
  };
}

function prepareArchivedBusinessRestore(state = {}, archiveId = "", user = {}) {
  const requestedArchiveId = String(archiveId || "").trim();
  if (!requestedArchiveId) throw salesApprovalError("Chưa chọn dòng cần khôi phục.", 422);
  const archive = normalizeArchivePayload(state.archive);
  const location = archivedBusinessEntryLocation(archive, requestedArchiveId);
  if (!location) throw salesApprovalError("Dòng lưu trữ không còn tồn tại.", 404);
  const { collection: archiveCollection, index: entryIndex, entry } = location;
  const tab = entry.source_tab === "upcoming" && tenderPlanning.isPlanned(entry.record)
    ? "planned" : String(entry.source_tab || "").trim();
  if (businessArchiveCollectionForTab(tab) !== archiveCollection || !entry.record || typeof entry.record !== "object") {
    throw salesApprovalError("Dòng lưu trữ không có nguồn Bán hàng/Thầu hợp lệ.", 422);
  }

  const businessPlan = normalizeBusinessPlanPayload(state.businessPlan);
  const rowId = archivedBusinessRecordId(entry);
  if (!rowId) throw salesApprovalError("Dòng lưu trữ thiếu mã nguồn nên chưa thể khôi phục.", 422);
  if ((businessPlan[tab] || []).some(row => salesApprovalBusinessRowId(row) === rowId)) {
    throw salesApprovalError("Dòng đã tồn tại trong module Bán hàng/Thầu; chưa khôi phục để tránh trùng dữ liệu.", 409);
  }

  const restoredRow = tab === "planned" && entry.source_tab === "upcoming"
    ? tenderPlanning.migratePlan({ upcoming: [entry.record] }, salesApprovalBusinessRowId).planned[0] : entry.record;
  businessPlan[tab] = [...(businessPlan[tab] || []), restoredRow];
  archive[archiveCollection] = archive[archiveCollection].filter((_, index) => index !== entryIndex);
  const now = new Date().toISOString();
  const actor = archiveActorLabel(user);
  const approvalMutation = archiveCollection === "sales"
    ? restoreArchiveApprovalTargets(
      normalizeSalesApprovals(state.salesApprovals),
      entry,
      actor,
      now
    )
    : { approvals: normalizeSalesApprovals(state.salesApprovals), changed: false };
  return {
    tab,
    archiveCollection,
    restoredRowId: rowId,
    restoredEntry: entry,
    businessPlan,
    archive,
    salesApprovals: approvalMutation.approvals,
    approvalsChanged: approvalMutation.changed,
    updatedAt: now
  };
}

function prepareArchivedBusinessPermanentDeletion(state = {}, archiveId = "") {
  const requestedArchiveId = String(archiveId || "").trim();
  if (!requestedArchiveId) throw salesApprovalError("Chưa chọn dòng cần xóa vĩnh viễn.", 422);
  const archive = normalizeArchivePayload(state.archive);
  const location = archivedBusinessEntryLocation(archive, requestedArchiveId);
  if (!location) throw salesApprovalError("Dòng lưu trữ không còn tồn tại.", 404);
  const { collection: archiveCollection, index: entryIndex, entry: deletedEntry } = location;

  const deletedSaleRecordIds = (Array.isArray(deletedEntry.record?.sales_records) ? deletedEntry.record.sales_records : [])
    .map(record => String(record.id || record.record_id || record.sale_record_id || "").trim())
    .filter(Boolean);
  const deletedSaleRecordIdSet = new Set(deletedSaleRecordIds);
  const approvals = normalizeSalesApprovals(state.salesApprovals);
  const deletedApprovalIds = archiveCollection === "sales" ? approvals
    .filter(approval => {
      const saleRecordId = String(approval.applied?.saleRecordId || "").trim();
      const approvalArchiveId = String(approval.target?.archiveRecordId || "").trim();
      return deletedSaleRecordIdSet.has(saleRecordId) || approvalArchiveId === requestedArchiveId;
    })
    .map(approval => String(approval.id || "").trim())
    .filter(Boolean) : [];
  const deletedApprovalIdSet = new Set(deletedApprovalIds);

  archive[archiveCollection] = archive[archiveCollection].filter((_, index) => index !== entryIndex);
  return {
    archiveCollection,
    deletedEntry,
    deletedSaleRecordIds,
    deletedApprovalIds,
    archive,
    salesApprovals: approvals.filter(approval => !deletedApprovalIdSet.has(String(approval.id || "").trim())),
    approvalsChanged: deletedApprovalIds.length > 0,
    updatedAt: new Date().toISOString()
  };
}

function archivedInventoryRecordId(entry = {}) {
  return String(entry.source_row_id || inventoryArchiveRowId(entry.record || {}, entry.source_tab)).trim();
}

async function businessSaleRecordLotStatuses(state, row, stateId, dbTarget) {
  const records = Array.isArray(row?.sales_records) ? row.sales_records : [];
  const linkedIds = new Set(records.map(record => String(record?.stock_row_id || "").trim()).filter(Boolean));
  if (!linkedIds.size) return {};

  const activeIds = new Set(normalizeInventoryPayload(state.inventoryPurchase).stock.map(salesApprovalInventoryRowId));
  const archivedIds = new Set(normalizeArchivePayload(state.archive).inventory.map(archivedInventoryRecordId));
  const deletedIds = new Set(state.permanentlyDeletedStockRowIds || []);
  const statuses = new Map();
  const unverifiedIds = [];
  for (const rowId of linkedIds) {
    if (activeIds.has(rowId)) continue;
    if (archivedIds.has(rowId)) statuses.set(rowId, "archived");
    else if (deletedIds.has(rowId)) statuses.set(rowId, "deleted");
    else unverifiedIds.push(rowId);
  }

  // Older deletes recorded the stock row ID in the activity log only.

  return Object.fromEntries(statuses);
}

function inventoryArchiveCollectionForTab(tabName = "stock") {
  return normalizeInventoryTabName(tabName) === "purchasePlan" ? "purchasePlan" : "inventory";
}

function inventoryArchiveRowId(row = {}, tabName = "stock") {
  const explicit = String(row.id || row.row_id || row.key || row.source_id || "").trim();
  if (explicit) return explicit;
  if (row.source_sheet && row.source_row) return normalizeText(`${row.source_sheet} ${row.source_row}`);
  if (normalizeInventoryTabName(tabName) === "purchasePlan") {
    return normalizeText([
      row.product_name || row.product,
      row.supplier,
      row.note || "",
      row.plan_note || ""
    ].join(" "));
  }
  return salesApprovalInventoryRowId(row);
}

function archivedInventoryEntryLocation(archive = {}, archiveId = "", requestedTab = "") {
  const requestedArchiveId = String(archiveId || "").trim();
  const requestedCollection = requestedTab ? inventoryArchiveCollectionForTab(requestedTab) : "";
  const collections = requestedCollection ? [requestedCollection] : ["inventory", "purchasePlan"];
  for (const collection of collections) {
    const rows = Array.isArray(archive?.[collection]) ? archive[collection] : [];
    const index = rows.findIndex(entry => String(entry.id || "").trim() === requestedArchiveId);
    if (index >= 0) return { collection, index, entry: rows[index] };
  }
  return null;
}

function inventoryPhysicalLotIdentity(row = {}) {
  const productName = normalizeProductText(salesApprovalProductName(row));
  const warehouse = normalizeProductText(row.warehouse || row.warehouse_info || row.storage_location || "");
  const batchNumber = normalizeProductText(row.batch_number || row.batch || row.lot_number || row.lot || "");
  const expiryDate = salesApprovalDateValue(row.expiry_date || row.expiry || row.hsd || "");
  if (!productName || !batchNumber) return "";
  return [productName, warehouse, batchNumber, expiryDate].join("::");
}

function archiveInventoryEntry(row = {}, user = {}, now = new Date().toISOString(), tabName = "stock") {
  const tab = normalizeInventoryTabName(tabName);
  const archiveCollection = inventoryArchiveCollectionForTab(tab);
  return {
    id: `archive-${archiveCollection}-${crypto.randomUUID()}`,
    module: archiveCollection,
    source_module: "inventoryPurchase",
    source_tab: tab,
    source_row_id: inventoryArchiveRowId(row, tab),
    product_name: salesApprovalProductName(row),
    archived_at: now,
    archived_by: archiveActorLabel(user),
    record: row
  };
}

function prepareInventoryRowsArchive(state = {}, rowIds = [], user = {}, tabName = "stock") {
  const tab = normalizeInventoryTabName(tabName);
  const archiveCollection = inventoryArchiveCollectionForTab(tab);
  const requestedIds = [...new Set((Array.isArray(rowIds) ? rowIds : [])
    .map(value => String(value || "").trim())
    .filter(Boolean))];
  if (!requestedIds.length) throw salesApprovalError("Chưa chọn dòng tồn kho/mua hàng cần lưu trữ.", 422);

  const inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
  const requestedIdSet = new Set(requestedIds);
  const rowIdCounts = new Map();
  inventoryPurchase[tab].forEach(row => {
    const rowId = inventoryArchiveRowId(row, tab);
    if (requestedIdSet.has(rowId)) rowIdCounts.set(rowId, (rowIdCounts.get(rowId) || 0) + 1);
  });
  const ambiguousIds = requestedIds.filter(rowId => (rowIdCounts.get(rowId) || 0) > 1);
  if (ambiguousIds.length) {
    throw salesApprovalError(
      "Một số dòng tồn kho/mua hàng bị trùng mã nguồn nên chưa thể lưu trữ an toàn. Vui lòng điều chỉnh ID hoặc import lại dữ liệu.",
      409,
      { ambiguousRowIds: ambiguousIds }
    );
  }
  const rowsToArchive = inventoryPurchase[tab].filter(row => requestedIdSet.has(inventoryArchiveRowId(row, tab)));
  const foundIds = new Set(rowsToArchive.map(row => inventoryArchiveRowId(row, tab)).filter(Boolean));
  const missingIds = requestedIds.filter(rowId => !foundIds.has(rowId));
  if (missingIds.length) {
    throw salesApprovalError(
      "Một số dòng tồn kho/mua hàng đã thay đổi hoặc không còn tồn tại. Vui lòng tải lại dữ liệu rồi thử lại.",
      409,
      { missingRowIds: missingIds }
    );
  }

  const now = new Date().toISOString();
  const archive = normalizeArchivePayload(state.archive);
  const archivedEntries = rowsToArchive.map(row => archiveInventoryEntry(row, user, now, tab));
  archive[archiveCollection] = [...archive[archiveCollection], ...archivedEntries];
  inventoryPurchase[tab] = inventoryPurchase[tab].filter(row => !requestedIdSet.has(inventoryArchiveRowId(row, tab)));
  return {
    tab,
    archiveCollection,
    archivedRowIds: requestedIds,
    archivedEntries,
    inventoryPurchase,
    archive,
    updatedAt: now
  };
}

function prepareArchivedInventoryRestore(state = {}, archiveId = "", requestedTab = "") {
  const requestedArchiveId = String(archiveId || "").trim();
  if (!requestedArchiveId) throw salesApprovalError("Chưa chọn dòng tồn kho cần khôi phục.", 422);
  const archive = normalizeArchivePayload(state.archive);
  const location = archivedInventoryEntryLocation(archive, requestedArchiveId, requestedTab);
  if (!location) throw salesApprovalError("Dòng tồn kho/mua hàng lưu trữ không còn tồn tại.", 404);
  const { collection: archiveCollection, index: entryIndex, entry: restoredEntry } = location;
  if (!restoredEntry.record || typeof restoredEntry.record !== "object" || Array.isArray(restoredEntry.record)) {
    throw salesApprovalError("Dòng lưu trữ không có dữ liệu tồn kho/mua hàng hợp lệ.", 422);
  }
  const tab = normalizeInventoryTabName(restoredEntry.source_tab || (archiveCollection === "purchasePlan" ? "purchasePlan" : "stock"));
  if (inventoryArchiveCollectionForTab(tab) !== archiveCollection) {
    throw salesApprovalError("Dòng lưu trữ không khớp nguồn tồn kho/mua hàng.", 422);
  }

  const inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
  const rowId = archivedInventoryRecordId(restoredEntry);
  if (!rowId) throw salesApprovalError("Dòng lưu trữ thiếu mã nguồn nên chưa thể khôi phục.", 422);
  if (inventoryPurchase[tab].some(row => inventoryArchiveRowId(row, tab) === rowId)) {
    throw salesApprovalError("Dòng tồn kho/mua hàng đã tồn tại; chưa khôi phục để tránh trùng dữ liệu.", 409);
  }
  const physicalLotIdentity = tab === "stock" ? inventoryPhysicalLotIdentity(restoredEntry.record) : "";
  if (physicalLotIdentity && inventoryPurchase.stock.some(row => inventoryPhysicalLotIdentity(row) === physicalLotIdentity)) {
    throw salesApprovalError("Lô tồn kho cùng sản phẩm, kho, số lô và hạn dùng đã tồn tại; chưa khôi phục để tránh nhân đôi tồn.", 409);
  }

  inventoryPurchase[tab] = [...inventoryPurchase[tab], restoredEntry.record];
  archive[archiveCollection] = archive[archiveCollection].filter((_, index) => index !== entryIndex);
  return {
    tab,
    archiveCollection,
    restoredEntry,
    restoredRowId: rowId,
    inventoryPurchase,
    archive,
    updatedAt: new Date().toISOString()
  };
}

function prepareArchivedInventoryPermanentDeletion(state = {}, archiveId = "", requestedTab = "") {
  const requestedArchiveId = String(archiveId || "").trim();
  if (!requestedArchiveId) throw salesApprovalError("Chưa chọn dòng tồn kho cần xóa vĩnh viễn.", 422);
  const archive = normalizeArchivePayload(state.archive);
  const location = archivedInventoryEntryLocation(archive, requestedArchiveId, requestedTab);
  if (!location) throw salesApprovalError("Dòng tồn kho/mua hàng lưu trữ không còn tồn tại.", 404);
  const { collection: archiveCollection, index: entryIndex, entry: deletedEntry } = location;
  const tab = normalizeInventoryTabName(deletedEntry.source_tab || (archiveCollection === "purchasePlan" ? "purchasePlan" : "stock"));
  archive[archiveCollection] = archive[archiveCollection].filter((_, index) => index !== entryIndex);
  return {
    tab,
    archiveCollection,
    deletedEntry,
    archive,
    updatedAt: new Date().toISOString()
  };
}

function prepareBusinessRowsDeletion(state = {}, tabName = "", rowIds = [], user = {}) {
  const requestedTab = String(tabName || "").trim();
  if (!BUSINESS_RECORD_KEYS.includes(requestedTab)) {
    throw salesApprovalError("Tab bán hàng cần xóa không hợp lệ.", 422);
  }
  const tab = requestedTab;
  const requestedIds = [...new Set((Array.isArray(rowIds) ? rowIds : [])
    .map(value => String(value || "").trim())
    .filter(Boolean))];
  if (!requestedIds.length) {
    throw salesApprovalError("Chưa chọn deal cần xóa.", 422);
  }

  const businessPlan = normalizeBusinessPlanPayload(state.businessPlan);
  const rows = Array.isArray(businessPlan[tab]) ? businessPlan[tab] : [];
  const requestedIdSet = new Set(requestedIds);
  const rowsToDelete = rows.filter(row => requestedIdSet.has(salesApprovalBusinessRowId(row)));
  const foundIds = new Set(rowsToDelete.map(salesApprovalBusinessRowId).filter(Boolean));
  const missingIds = requestedIds.filter(rowId => !foundIds.has(rowId));
  if (missingIds.length) {
    throw salesApprovalError(
      "Một số deal đã thay đổi hoặc không còn tồn tại. Vui lòng tải lại dữ liệu rồi thử lại.",
      409,
      { missingRowIds: missingIds }
    );
  }

  const inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
  const approvals = normalizeSalesApprovals(state.salesApprovals);
  const stockRestorations = new Map();
  const stockRecoverySnapshots = new Map();
  const approvalIndexes = new Set();
  const deletedSaleRecordIds = [];

  rowsToDelete.forEach(row => {
    const saleRecords = Array.isArray(row.sales_records) ? row.sales_records : [];
    saleRecords.forEach(record => {
      const recordId = String(record.id || record.record_id || record.sale_record_id || "").trim();
      const quantity = Math.max(0, toNumber(record.quantity || record.sold_quantity || record.qty));
      const stockRowId = String(record.stock_row_id || "").trim();
      const approvalId = String(record.approval_request_id || "").trim();
      if (recordId) deletedSaleRecordIds.push(recordId);
      if (stockRowId && quantity > 0) {
        stockRestorations.set(stockRowId, (stockRestorations.get(stockRowId) || 0) + quantity);
      }
      if (String(record.source || "").trim() !== "ai_approval" || !approvalId) return;
      const approvalIndex = approvals.findIndex(item => String(item.id || "").trim() === approvalId);
      if (approvalIndex < 0) {
        throw salesApprovalError(
          "Không tìm thấy lịch sử duyệt AI của deal. Chưa xóa để tránh lệch dữ liệu bán hàng.",
          409,
          { approvalId, saleRecordId: recordId }
        );
      }
      const approval = approvals[approvalIndex];
      const appliedRecordId = String(approval.applied?.saleRecordId || "").trim();
      if (String(approval.status || "") !== "approved" || !appliedRecordId || appliedRecordId !== recordId) {
        throw salesApprovalError(
          "Ghi nhận bán hàng không còn khớp với lịch sử duyệt AI. Chưa xóa để tránh lệch dữ liệu.",
          409,
          { approvalId, saleRecordId: recordId }
        );
      }
      const beforeStock = approval.applied?.beforeStock;
      if (stockRowId && beforeStock && String(beforeStock.rowId || "").trim() === stockRowId) {
        const currentSnapshot = stockRecoverySnapshots.get(stockRowId);
        if (
          !currentSnapshot ||
          toNumber(beforeStock.availableQuantity) > toNumber(currentSnapshot.availableQuantity)
        ) {
          stockRecoverySnapshots.set(stockRowId, {
            ...beforeStock,
            productName: String(beforeStock.productName || salesApprovalProductName(row) || "").trim()
          });
        }
      }
      approvalIndexes.add(approvalIndex);
    });
  });

  const now = new Date().toISOString();
  const restoredStockRowIds = [];
  const recoveredStockRowIds = [];
  const inventoryWarnings = [];
  stockRestorations.forEach((quantity, stockRowId) => {
    const stockIndex = inventoryPurchase.stock
      .findIndex(item => salesApprovalInventoryRowId(item) === stockRowId);
    if (stockIndex >= 0) {
      const stockRow = inventoryPurchase.stock[stockIndex];
      inventoryPurchase.stock[stockIndex] = {
        ...stockRow,
        quantity: Math.max(0, toNumber(stockRow.quantity || stockRow.stock_quantity)) + quantity,
        updated_at: stockRow.updated_at
      };
      restoredStockRowIds.push(stockRowId);
      return;
    }

    const snapshot = stockRecoverySnapshots.get(stockRowId);
    if (snapshot) {
      inventoryPurchase.stock.push({
        id: stockRowId,
        product_name: String(snapshot.productName || "").trim(),
        quantity: Math.max(0, toNumber(snapshot.availableQuantity)),
        batch_number: String(snapshot.batchNumber || "").trim(),
        expiry_date: String(snapshot.expiryDate || "").trim(),
        warehouse: String(snapshot.warehouse || "").trim(),
        recovery_source: "ai_approval_before_stock",
        recovered_at: now,
        updated_at: now
      });
      recoveredStockRowIds.push(stockRowId);
      return;
    }

    inventoryWarnings.push({
      stockRowId,
      quantity,
      message: `Không còn lô tồn kho ${stockRowId}; deal đã xóa nhưng chưa thể cộng trả ${quantity}.`
    });
  });

  const actor = String(user.displayName || user.display || user.username || "").trim();
  approvalIndexes.forEach(approvalIndex => {
    const approval = approvals[approvalIndex];
    if (String(approval.status || "") !== "approved") return;
    const saleRecordId = String(approval.applied?.saleRecordId || "").trim();
    const quantity = Math.max(0, toNumber(approval.proposed?.quantity));
    const stockRowId = String(
      approval.proposed?.stockRowId || approval.applied?.beforeStock?.rowId || ""
    ).trim();
    const inventoryWarning = inventoryWarnings.find(item => item.stockRowId === stockRowId);
    approvals[approvalIndex] = {
      ...approval,
      status: "rolled_back",
      rolledBackBy: actor,
      rolledBackAt: now,
      rollbackNote: "Xóa cùng deal từ màn Bán hàng.",
      ...(inventoryWarning ? {
        reconciliation: {
          type: "deal_deleted_missing_stock",
          stockRowId,
          quantity: inventoryWarning.quantity,
          notedAt: now,
          notedBy: actor
        }
      } : {}),
      events: [
        ...approval.events,
        salesApprovalEvent("deal_deleted", actor, "Xóa cùng deal từ màn Bán hàng.", {
          saleRecordId,
          quantity,
          stockRecovery: inventoryWarning
            ? "missing"
            : (recoveredStockRowIds.includes(stockRowId) ? "recreated_from_snapshot" : "restored")
        })
      ]
    };
  });

  businessPlan[tab] = rows.filter(row => !requestedIdSet.has(salesApprovalBusinessRowId(row)));
  return {
    tab,
    deletedRowIds: requestedIds,
    deletedSaleRecordIds,
    businessPlan,
    inventoryPurchase,
    salesApprovals: approvals,
    inventoryChanged: restoredStockRowIds.length > 0 || recoveredStockRowIds.length > 0,
    approvalsChanged: approvalIndexes.size > 0,
    restoredStockRowIds,
    recoveredStockRowIds,
    inventoryWarnings,
    updatedAt: now
  };
}

function applyApprovedSalesRecord(state = {}, approval = {}, reviewer = {}, overrides = {}) {
  const input = {
    tab: overrides.tab ?? overrides.targetTab ?? approval.target?.tab,
    rowId: overrides.rowId ?? overrides.targetRowId ?? approval.target?.rowId,
    soldDate: overrides.soldDate ?? approval.proposed?.soldDate,
    quantity: overrides.quantity ?? approval.proposed?.quantity,
    stockRowId: overrides.stockRowId ?? approval.proposed?.stockRowId
  };
  const validation = salesApprovalValidation(state, input);
  if (!validation.valid) {
    throw salesApprovalError("Bản nháp không còn hợp lệ để duyệt.", 409, {
      validation: { errors: validation.errors, warnings: validation.warnings }
    });
  }
  if (
    approval.base?.businessFingerprint &&
    salesApprovalBusinessFingerprint(validation.row) !== String(approval.base.businessFingerprint)
  ) {
    throw salesApprovalError("Deal đã thay đổi sau khi AI tạo bản nháp. Vui lòng trả lại để AI tạo đề xuất mới.", 409);
  }
  if (
    approval.base?.inventoryFingerprint &&
    salesApprovalInventoryFingerprint(validation.stockRow) !== String(approval.base.inventoryFingerprint)
  ) {
    throw salesApprovalError("Lô tồn kho đã thay đổi sau khi AI tạo bản nháp. Vui lòng kiểm tra lại.", 409);
  }

  const now = new Date().toISOString();
  const saleRecordId = `sale-ai-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const beforeDeal = salesApprovalBusinessSnapshot(validation.row, validation.tab);
  const beforeStock = salesApprovalInventorySnapshot(validation.stockRow);
  const currentDelivered = toNumber(validation.row.delivered_quantity || validation.row.sldb || validation.row.sold_quantity);
  const nextDelivered = currentDelivered + validation.quantity;
  const targetQuantity = toNumber(validation.row.quantity || validation.row.sltt || validation.row.contract_quantity);
  const reviewerLabel = String(reviewer.displayName || reviewer.display || reviewer.username || "").trim();
  const aiActor = String(approval.createdBy || approval.ai?.actor || "ai:sales").trim();
  const saleRecord = {
    id: saleRecordId,
    sold_date: validation.soldDate,
    quantity: validation.quantity,
    stock_row_id: validation.stockRowId,
    stock_lot_label: beforeStock
      ? [beforeStock.warehouse, beforeStock.batchNumber ? `Lô ${beforeStock.batchNumber}` : "", beforeStock.expiryDate ? `HSD ${beforeStock.expiryDate}` : ""].filter(Boolean).join(" · ")
      : "",
    stock_batch_number: beforeStock?.batchNumber || "",
    stock_expiry_date: beforeStock?.expiryDate || "",
    stock_warehouse: beforeStock?.warehouse || "",
    note: String(overrides.note ?? approval.proposed?.note ?? "").trim(),
    created_at: now,
    user: "AI",
    recorded_by: "AI",
    ai_actor: aiActor,
    approved_by: reviewerLabel,
    source: "ai_approval",
    approval_request_id: approval.id
  };
  const nextRow = {
    ...validation.row,
    ...(validation.tab === "dealers"
      ? { sales_baseline_quantity: dealerSalesBaselineQuantity(validation.row) }
      : {}),
    sales_records: [
      ...(Array.isArray(validation.row.sales_records) ? validation.row.sales_records : []),
      saleRecord
    ],
    quantity: targetQuantity,
    sltt: targetQuantity,
    delivered_quantity: nextDelivered,
    sold_quantity: nextDelivered,
    sold_qty: nextDelivered,
    sldb: nextDelivered,
    remaining_quantity: Math.max(0, targetQuantity - nextDelivered),
    slcl: Math.max(0, targetQuantity - nextDelivered),
    updated_at: validation.row.updated_at
  };
  const rows = validation.businessPlan[validation.tab] || [];
  validation.businessPlan[validation.tab] = rows.map(item =>
    salesApprovalBusinessRowId(item) === validation.rowId ? nextRow : item
  );

  let nextStockRow = null;
  if (validation.stockRow) {
    nextStockRow = {
      ...validation.stockRow,
      quantity: Math.max(0, toNumber(validation.stockRow.quantity || validation.stockRow.stock_quantity) - validation.quantity),
      updated_at: validation.stockRow.updated_at
    };
    validation.inventoryPurchase.stock = validation.inventoryPurchase.stock.map(item =>
      salesApprovalInventoryRowId(item) === validation.stockRowId ? nextStockRow : item
    );
  }

  return {
    businessPlan: validation.businessPlan,
    inventoryPurchase: validation.inventoryPurchase,
    saleRecord,
    beforeDeal,
    afterDeal: salesApprovalBusinessSnapshot(nextRow, validation.tab),
    beforeStock,
    afterStock: salesApprovalInventorySnapshot(nextStockRow),
    validation
  };
}

function normalizeInventoryTabName(value = "") {
  return String(value || "").trim() === "purchasePlan" ? "purchasePlan" : "stock";
}

function compactInventoryRow(row = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  const { raw_source_row, ...rest } = row;
  return rest;
}

function normalizeImportLogsPayload(payload = {}) {
  const source = payload.settingsImportLogs && typeof payload.settingsImportLogs === "object" ? payload.settingsImportLogs : payload;
  return {
    history: Array.isArray(source?.history) ? source.history : [],
    errors: Array.isArray(source?.errors) ? source.errors : []
  };
}

function normalizeCdccPayload(payload = {}) {
  const normalizedForecasts = normalizeCdccForecastMapForState(
    filterAdminCdccForecastMap(payload.cdccForecasts),
    payload,
    { adminOnly: true }
  );
  const normalizedForecastMeta = normalizeCdccForecastMapForState(
    payload.cdccForecastMeta && typeof payload.cdccForecastMeta === "object" ? payload.cdccForecastMeta : {},
    payload
  );
  return {
    cdccConfigs: payload.cdccConfigs && typeof payload.cdccConfigs === "object" ? payload.cdccConfigs : {},
    cdccForecasts: normalizedForecasts,
    cdccForecastMeta: normalizedForecastMeta,
    cdccSalesHistory: payload.cdccSalesHistory && typeof payload.cdccSalesHistory === "object" ? payload.cdccSalesHistory : {},
    cdccAssignments: normalizeCdccAssignments(payload.cdccAssignments),
    cdccYears: Array.isArray(payload.cdccYears) ? payload.cdccYears : DEFAULT_STATE.cdccYears
  };
}

function normalizeCdccAssignments(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([rawKey, rawRecord]) => {
    const key = String(rawKey || "").trim();
    const record = rawRecord && typeof rawRecord === "object" && !Array.isArray(rawRecord) ? rawRecord : {};
    const assignedUsername = String(
      record.assignedUsername || record.assigned_username || record.username || ""
    ).trim();
    if (!key || !assignedUsername) return [];
    return [[key, {
      productKey: String(record.productKey || record.product_key || key).trim() || key,
      productName: String(record.productName || record.product_name || "").trim(),
      assignedUsername,
      ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
      assignedAt: String(record.assignedAt || record.assigned_at || "").trim(),
      assignedBy: String(record.assignedBy || record.assigned_by || "").trim()
    }]];
  }));
}

function snapshotProductKey(value = "") {
  return normalizeProductText(value).replace(/\s+/g, " ").trim();
}

function snapshotProductDisplayName(product = {}) {
  return String(product.standard_name || product.brand_name || product.raw_product_name || product.product_name || product.name || "").trim();
}

function snapshotProductImportKey(product = {}) {
  const explicitId = String(product.product_id || product.product_code || "").trim();
  const generatedId = /^(DANH_SACH_SP|TT_CAC_SP)-\d+$/i.test(explicitId);
  if (explicitId && !generatedId) return normalizeText(`id ${explicitId}`);
  const contentKey = [
    snapshotProductDisplayName(product),
    product.active_ingredient,
    product.strength,
    product.tender_dosage_form || product.license_dosage_form || product.dosage_form,
    product.visa_number,
    product.manufacturer
  ].filter(value => String(value || "").trim()).join(" ");
  if (contentKey) return normalizeText(`content ${contentKey}`);
  return normalizeText([
    "row",
    product.source_sheet,
    product.source_row,
    product.id
  ].filter(Boolean).join(" "));
}

function snapshotProductAliases(product = {}) {
  return [
    snapshotProductDisplayName(product),
    product.product_name,
    product.standard_name,
    product.brand_name,
    product.raw_product_name,
    product.product_id,
    product.product_code,
    product.code,
    ...(Array.isArray(product.aliases) ? product.aliases : [])
  ].filter(Boolean);
}

function snapshotProductCatalogExactKey(value = "") {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("vi");
}

function snapshotProductCatalogDisplayName(product = {}) {
  return String(product.brand_name || product.standard_name || product.raw_product_name || product.product_name || "").trim();
}

function snapshotSourceProductName(row = {}) {
  return String(row.product_name || row.product || row.product_code || row.product_id || "")
    .replace(/\s+/g, " ")
    .trim();
}

function snapshotSourceProductNameIsImportMarker(value = "") {
  return /^\(?\d{1,3}\)?$/.test(String(value || "").trim());
}

function snapshotPurchasePlanHasIncomingQuantity(row = {}) {
  if (toNumber(row.incoming_quantity) > 0) return true;
  return Object.values(snapshotPurchaseIncomingByMonth(row)).some(quantity => toNumber(quantity) > 0);
}

function snapshotProductCatalogRows(state = {}, businessPlan = {}, inventoryPurchase = {}) {
  const products = Array.isArray(state.products) ? state.products : [];
  const masterProducts = products.filter(product => !productIsSourceGenerated(product) && !productIsSourceSuppression(product));
  const existingNames = new Set(
    masterProducts
      .map(snapshotProductCatalogDisplayName)
      .map(snapshotProductCatalogExactKey)
      .filter(Boolean)
  );
  const suppressedKeys = new Set(
    products
      .filter(productIsSourceSuppression)
      .map(product => snapshotProductKey(product.source_product_key || product.suppressed_product_name || product.raw_product_name || product.product_name))
      .filter(Boolean)
  );
  const sourceNames = [];
  const addSourceName = row => {
    const name = snapshotSourceProductName(row);
    if (!name || snapshotSourceProductNameIsImportMarker(name)) return;
    sourceNames.push(name);
  };

  BUSINESS_RECORD_KEYS.forEach(key => {
    (Array.isArray(businessPlan[key]) ? businessPlan[key] : []).forEach(addSourceName);
  });
  (Array.isArray(inventoryPurchase.stock) ? inventoryPurchase.stock : []).forEach(addSourceName);
  (Array.isArray(inventoryPurchase.purchasePlan) ? inventoryPurchase.purchasePlan : [])
    .filter(snapshotPurchasePlanHasIncomingQuantity)
    .forEach(addSourceName);

  const seenSourceNames = new Set();
  const sourceProducts = sourceNames.map(name => {
    const exactKey = snapshotProductCatalogExactKey(name);
    const matchKey = snapshotProductKey(name);
    if (!exactKey || existingNames.has(exactKey) || suppressedKeys.has(matchKey) || seenSourceNames.has(exactKey)) return null;
    seenSourceNames.add(exactKey);
    return {
      id: businessSourceProductId(name),
      brand_name: name,
      product_name: name,
      product_group: "other",
      source_generated: true,
      source_module: "source"
    };
  }).filter(Boolean);

  return [...masterProducts, ...sourceProducts];
}

const SNAPSHOT_INVENTORY_EXPIRY_STATUS_BANDS = [
  { label: "Đỏ", className: "red", minDays: 0, maxDaysExclusive: 180 },
  { label: "Vàng", className: "yellow", minDays: 180, maxDaysExclusive: 360 },
  { label: "Cam", className: "orange", minDays: 360, maxDaysExclusive: 540 },
  { label: "Xanh", className: "green", minDays: 540, maxDaysExclusive: Infinity }
];
const SNAPSHOT_INVENTORY_EXPIRY_MISSING_STATUS = { label: "Chưa có HSD", className: "gray" };

function snapshotInventoryExpiryStatusForStockRow(row = {}) {
  const expiryDate = businessPlanDate(row.expiry_date);
  if (!expiryDate) return SNAPSHOT_INVENTORY_EXPIRY_MISSING_STATUS;
  const target = new Date(expiryDate.getFullYear(), expiryDate.getMonth(), expiryDate.getDate());
  const days = Math.round((target - businessPlanVietnamToday()) / (1000 * 60 * 60 * 24));
  const daysLeft = Math.max(days, 0);
  return SNAPSHOT_INVENTORY_EXPIRY_STATUS_BANDS.find(status => (
    daysLeft >= status.minDays && daysLeft < status.maxDaysExclusive
  )) || SNAPSHOT_INVENTORY_EXPIRY_STATUS_BANDS[SNAPSHOT_INVENTORY_EXPIRY_STATUS_BANDS.length - 1];
}

function createSnapshotInventoryExpiryStatusSummary() {
  return {
    statuses: SNAPSHOT_INVENTORY_EXPIRY_STATUS_BANDS.map(status => ({
      label: status.label,
      className: status.className,
      lotCount: 0,
      quantity: 0
    })),
    missingHsd: {
      label: SNAPSHOT_INVENTORY_EXPIRY_MISSING_STATUS.label,
      className: SNAPSHOT_INVENTORY_EXPIRY_MISSING_STATUS.className,
      lotCount: 0,
      quantity: 0
    },
    totalLots: 0,
    totalQuantity: 0
  };
}

function snapshotAddInventoryExpiryStatus(summary, stockRow = {}) {
  const status = snapshotInventoryExpiryStatusForStockRow(stockRow);
  const target = summary.statuses.find(item => item.label === status.label) || summary.missingHsd;
  target.lotCount += 1;
  target.quantity += Math.max(0, toNumber(stockRow.quantity || stockRow.stock_quantity || stockRow.qty));
  summary.totalLots += 1;
  summary.totalQuantity += Math.max(0, toNumber(stockRow.quantity || stockRow.stock_quantity || stockRow.qty));
  return status;
}

function currentMonthKey(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0")
  ].join("-");
}

function currentVietnamMonthKey(date = new Date()) {
  return businessPlanVietnamDateKey(date).slice(0, 7);
}

function cdccAddMonths(monthKey, offset = 0) {
  const safeMonthKey = /^\d{4}-\d{2}$/.test(String(monthKey || "")) ? monthKey : currentVietnamMonthKey();
  const [year, month] = safeMonthKey.split("-").map(Number);
  const monthIndex = year * 12 + month - 1 + offset;
  const nextYear = Math.floor(monthIndex / 12);
  const nextMonth = (monthIndex % 12) + 1;
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}`;
}

function defaultCdccPeriodEnd(date = new Date()) {
  return `${date.getFullYear()}-12`;
}

function cdccMonthRange(startMonth = currentMonthKey(), endMonth = defaultCdccPeriodEnd()) {
  const start = /^\d{4}-\d{2}$/.test(startMonth) ? startMonth : currentMonthKey();
  const end = /^\d{4}-\d{2}$/.test(endMonth) ? endMonth : start;
  const [startYear, startMonthIndex] = start.split("-").map(Number);
  const [endYear, endMonthIndex] = end.split("-").map(Number);
  const firstIndex = Math.min(startYear * 12 + startMonthIndex - 1, endYear * 12 + endMonthIndex - 1);
  const lastIndex = Math.max(startYear * 12 + startMonthIndex - 1, endYear * 12 + endMonthIndex - 1);
  const months = [];
  for (let index = firstIndex; index <= lastIndex && months.length < 36; index += 1) {
    const year = Math.floor(index / 12);
    const month = (index % 12) + 1;
    months.push(`${year}-${String(month).padStart(2, "0")}`);
  }
  return months;
}

function snapshotMonthKey(value = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  let match = text.match(/^(20\d{2})[-/.](\d{1,2})(?:[-/.]\d{1,2})?/);
  if (match) return `${match[1]}-${match[2].padStart(2, "0")}`;
  match = text.match(/^(?:T\s*)?(\d{1,2})\s*[/.-]\s*(20\d{2})$/i);
  if (match) return `${match[2]}-${match[1].padStart(2, "0")}`;
  match = text.match(/^(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(20\d{2})$/);
  return match ? `${match[3]}-${match[2].padStart(2, "0")}` : "";
}

function parseCdccDetailForecastKey(key = "") {
  const parts = String(key || "").split("::");
  if (parts.length < 5) return null;
  const forecastOwner = parts[parts.length - 1] === "admin" ? "admin" : "qldb";
  if (parts[1] === "product-rolling") {
    const monthParts = forecastOwner === "admin" ? parts.slice(3, -1) : parts.slice(3);
    return {
      productKey: parts[0],
      rowId: parts[2],
      monthKey: monthParts.join("::"),
      forecastOwner
    };
  }
  const monthParts = forecastOwner === "admin" ? parts.slice(4, -1) : parts.slice(4);
  return {
    productKey: parts[0],
    rowId: parts[3],
    monthKey: monthParts.join("::"),
    forecastOwner
  };
}

function snapshotBusinessRemaining(row = {}) {
  const remaining = row.remaining_quantity ?? row.slcl ?? row.remaining_qty;
  if (hasValue(remaining) && !String(remaining).trim().startsWith("=")) return Math.max(toNumber(remaining), 0);
  const target = toNumber(row.quantity || row.sltt || row.contract_quantity || row.committed_quantity || row.bid_quantity || row.expected_quantity);
  const delivered = toNumber(row.delivered_quantity || row.sold_quantity || row.sldb);
  return target > 0 ? Math.max(target - delivered, 0) : 0;
}

function snapshotPurchaseIncomingByMonth(row = {}) {
  if (row.incoming_by_month && typeof row.incoming_by_month === "object" && !Array.isArray(row.incoming_by_month)) {
    const entries = Object.entries(row.incoming_by_month)
      .map(([monthKey, quantity]) => [snapshotMonthKey(monthKey), toNumber(quantity)])
      .filter(([monthKey, quantity]) => monthKey && quantity > 0);
    if (entries.length) return Object.fromEntries(entries);
  }

  const rawMonthValues = [
    ...Array.from({ length: 8 }, (_, index) => row[`incoming_month_${index + 1}`]),
    ...(Array.isArray(row.incoming_months) ? row.incoming_months : []),
    row.incoming_month,
    row.expected_date,
    row.arrival_date,
    row.receipt_date
  ];
  const monthKeys = [...new Set(rawMonthValues.map(snapshotMonthKey).filter(Boolean))].slice(0, 8);
  const fallbackQuantity = toNumber(row.incoming_quantity || row.quantity || row.qty);
  return Object.fromEntries(monthKeys.map((monthKey, index) => {
    const explicitQuantity = toNumber(row[`incoming_month_quantity_${index + 1}`]);
    return [monthKey, explicitQuantity > 0 ? explicitQuantity : (index === 0 ? fallbackQuantity : 0)];
  }).filter(([, quantity]) => quantity > 0));
}

function snapshotPurchaseAssumedIncomingByMonth(row = {}) {
  const assumedRow = Object.fromEntries(Object.entries(row)
    .filter(([key]) => key.startsWith("assumed_incoming_"))
    .map(([key, value]) => [key.replace(/^assumed_/, ""), value]));
  return snapshotPurchaseIncomingByMonth(assumedRow);
}

function snapshotAddActualSales(row = {}, sourceRow = {}, selectedMonthKeys = new Set(), options = {}) {
  if (!row || !sourceRow) return;
  if (!row._actualSalesRecordKeys) row._actualSalesRecordKeys = new Set();
  (Array.isArray(sourceRow.sales_records) ? sourceRow.sales_records : []).forEach(record => {
    if (!record || typeof record !== "object") return;
    const monthKey = options.monthKey ?? snapshotMonthKey(options.stockDeducted === false ? record.sold_date : record.sold_date || record.date || record.created_at);
    if (!monthKey || (selectedMonthKeys.size && !selectedMonthKeys.has(monthKey))) return;
    const quantity = toNumber(record.quantity || record.sold_quantity || record.qty);
    if (quantity <= 0) return;
    const recordKey = String(record.id || [
      sourceRow.id || sourceRow.cdcc_row_id || "",
      monthKey,
      quantity,
      record.created_at || "",
      record.note || ""
    ].join("::"));
    if (row._actualSalesRecordKeys.has(recordKey)) return;
    row._actualSalesRecordKeys.add(recordKey);
    if (!options.stockOnly) row.actual_sales_by_month[monthKey] = toNumber(row.actual_sales_by_month[monthKey]) + quantity;
    if (options.stockOnly ? Boolean(record.stock_row_id) : options.stockDeducted !== false) {
      row.stock_restoration_by_month[monthKey] = toNumber(row.stock_restoration_by_month[monthKey]) + quantity;
    }
  });
}

function createSnapshotBalanceRow({ key, productName, product = {}, fromProductMaster = false }) {
  const aliases = snapshotProductAliases({ ...product, product_name: productName });
  const strictKeys = [...new Set(aliases.map(snapshotProductKey).filter(Boolean))];
  const normalizedName = snapshotProductKey(productName);
  const primarySupplier = String(product.supplier || "").replace(/\s+/g, " ").trim();
  return {
    key,
    product_id: product.product_id || product.product_code || product.id || key,
    product_code: product.product_code || product.code || "",
    product_name: productName,
    aliases,
    strictKeys,
    searchNames: [...new Set([
      ...aliases,
      normalizedName,
      normalizedName ? `master-${normalizedName}` : "",
      normalizedName ? `source-${normalizedName}` : "",
      normalizedName ? `source-product-${normalizedName}` : "",
      normalizedName ? `master-source-product-${normalizedName}` : "",
      normalizedName ? businessSourceProductId(productName) : "",
      normalizedName ? `master-${businessSourceProductId(productName)}` : ""
    ].filter(Boolean))],
    searchKeys: strictKeys,
    supplier: primarySupplier,
    suppliers: primarySupplier ? [primarySupplier] : [],
    total_stock: 0,
    total_stock_from_inventory: 0,
    usable_stock: 0,
    stock: 0,
    incoming_quantity: 0,
    incoming: 0,
    incoming_by_month: {},
    incomingByMonth: {},
    assumed_incoming_by_month: {},
    actual_sales_by_month: {},
    stock_restoration_by_month: {},
    sales_demand: 0,
    npp_demand: 0,
    agency_demand: 0,
    qldb_forecast_demand: 0,
    admin_forecast_demand: 0,
    forecastDemand: 0,
    forecastDemandReady: false,
    confirmed_demand: 0,
    bidding_demand: 0,
    upcoming_bidding_demand: 0,
    tenderDemand: 0,
    upcomingDemand: 0,
    projected_demand: 0,
    totalDemand: 0,
    purchase_gap: 0,
    balance: 0,
    planning_balance: 0,
    hard_balance: 0,
    matched_inventory_rows_count: 0,
    matched_business_rows_count: 0,
    matched_business_rows: [],
    inventory_expiry_status_summary: createSnapshotInventoryExpiryStatusSummary(),
    nearExpiryLots: 0,
    unitMismatch: false,
    unitLabels: [],
    fromProductMaster,
    fromBusinessSourceProduct: !fromProductMaster
  };
}

function snapshotAddCdccSupplier(row = {}, ...values) {
  const suppliers = new Set(Array.isArray(row.suppliers) ? row.suppliers : []);
  values.flat().forEach(value => {
    const supplier = String(value || "").replace(/\s+/g, " ").trim();
    if (supplier) suppliers.add(supplier);
  });
  row.suppliers = [...suppliers].sort((left, right) => left.localeCompare(right, "vi"));
  row.supplier = row.suppliers.join(" · ");
  return row.suppliers;
}

function snapshotForecastProductAliasesForRow(row = {}) {
  const aliases = new Set();
  const add = value => {
    const key = String(value || "").trim();
    if (key) aliases.add(key);
  };
  add(row.key);
  add(row.product_id);
  add(row.product_code);
  [
    row.product_name,
    ...(Array.isArray(row.searchNames) ? row.searchNames : []),
    ...(Array.isArray(row.strictKeys) ? row.strictKeys : [])
  ].filter(Boolean).forEach(name => {
    const normalizedName = snapshotProductKey(name);
    if (!normalizedName) return;
    add(normalizedName);
    add(`master-${normalizedName}`);
    add(`source-${normalizedName}`);
    add(`source-product-${normalizedName}`);
    add(`master-source-product-${normalizedName}`);
    add(businessSourceProductId(name));
    add(`master-${businessSourceProductId(name)}`);
  });
  return aliases;
}

function snapshotForecastCanonicalKeyMap(rows = []) {
  const map = new Map();
  rows.forEach(row => {
    if (!row?.key) return;
    snapshotForecastProductAliasesForRow(row).forEach(alias => {
      if (!map.has(alias)) map.set(alias, row.key);
    });
  });
  return map;
}

function snapshotCdccStableSourceRowId(row = {}, tabName = "", index = 0) {
  const actualTab = String(tabName || row.sourceKey || row.source_type || "unknown").trim();
  const sourceKey = actualTab === "planned" && row.planning_legacy_source_tab === "upcoming" ? "upcoming" : actualTab;
  const rawRow = row.raw_source_row && typeof row.raw_source_row === "object" && !Array.isArray(row.raw_source_row)
    ? row.raw_source_row
    : {};
  const sourceSheet = row.source_sheet || row.source || rawRow.__source_sheet || "";
  const sourceRow = row.source_row || (!(row.id || row.row_id) ? rawRow.__source_row : "") || "";
  if (sourceSheet && sourceRow) {
    return normalizeProductText(`${sourceKey} ${sourceSheet} row ${sourceRow}`);
  }
  const stableBusinessId = businessTabRowId(row);
  if (stableBusinessId) {
    return normalizeProductText(`${sourceKey} business row ${stableBusinessId}`);
  }
  return normalizeProductText([
    sourceKey,
    sourceSheet,
    snapshotSourceProductName(row),
    row.customer || row.area || row.dealer || row.supplier || "",
    row.transaction_date || row.sign_date || row.start_date || row.created_at || "",
    row.end_date || row.valid_until || "",
    index
  ].join(" "));
}

function snapshotCdccSourceOriginIdSet(row = {}, tabName = "", index = 0) {
  const rawRow = row.raw_source_row && typeof row.raw_source_row === "object" && !Array.isArray(row.raw_source_row)
    ? row.raw_source_row
    : {};
  return new Set([
    ...(Array.isArray(row.source_lineage_ids) ? row.source_lineage_ids : []),
    row.id,
    row.moved_from_id,
    row.raw_id,
    row.import_key,
    rawRow.id,
    rawRow.moved_from_id,
    rawRow.raw_id,
    rawRow.import_key,
    snapshotCdccStableSourceRowId(row, tabName, index)
  ].map(value => String(value || "").trim()).filter(Boolean));
}

function snapshotCdccConfigOriginIdSet(row = {}) {
  return new Set([
    ...(Array.isArray(row.source_origin_ids) ? row.source_origin_ids : []),
    row.source_business_id,
    row.source_moved_from_id
  ].map(value => String(value || "").trim()).filter(Boolean));
}

function snapshotSetsIntersect(left = new Set(), right = new Set()) {
  if (!left.size || !right.size) return false;
  return [...left].some(value => right.has(value));
}

function snapshotCdccCanonicalProductKey(canonicalKeyMap = new Map(), ...values) {
  for (const value of values.flat()) {
    const rawValue = String(value || "").trim();
    if (!rawValue) continue;
    const normalizedValue = snapshotProductKey(rawValue);
    const candidates = [
      rawValue,
      normalizedValue,
      `source-${normalizedValue}`,
      `master-${normalizedValue}`,
      businessSourceProductId(rawValue),
      `master-${businessSourceProductId(rawValue)}`
    ];
    const match = candidates.find(candidate => canonicalKeyMap.has(candidate));
    if (match) return canonicalKeyMap.get(match);
  }
  return "";
}

function snapshotCdccBusinessRowEligibleForForecast(row = {}, tabName = "") {
  if (tabName === "dealers" && row.include_in_cdcc === false && row.cdcc_inclusion_overridden === true) return false;
  if (["executing", "npp", "dealers"].includes(tabName)) return !businessPlanRowIsExpired(row);
  if (["tenders", "upcoming", "planned"].includes(tabName)) return row.include_in_cdcc === true;
  return false;
}

function snapshotCdccForecastValidityIndex(state = {}, rows = []) {
  const canonicalKeyMap = snapshotForecastCanonicalKeyMap(rows);
  const activeProductKeys = new Set(rows.map(row => row?.key).filter(Boolean));
  const validRowIdsByProduct = new Map();
  const liveSourceIdsByProduct = new Map();
  const liveOriginIdsByProduct = new Map();
  const setFor = (map, productKey) => {
    if (!map.has(productKey)) map.set(productKey, new Set());
    return map.get(productKey);
  };
  const businessPlan = normalizeBusinessPlanPayload(state.businessPlan);

  BUSINESS_RECORD_KEYS.forEach(tabName => {
    (businessPlan[tabName] || []).forEach((row, index) => {
      if (!snapshotCdccBusinessRowEligibleForForecast(row, tabName)) return;
      const productKey = snapshotCdccCanonicalProductKey(canonicalKeyMap, snapshotSourceProductName(row));
      if (!productKey) return;
      const sourceId = snapshotCdccStableSourceRowId(row, tabName, index);
      if (!sourceId) return;
      setFor(liveSourceIdsByProduct, productKey).add(sourceId);
      setFor(validRowIdsByProduct, productKey).add(`cdcc-${sourceId}`);
      snapshotCdccSourceOriginIdSet(row, tabName, index).forEach(originId => {
        setFor(liveOriginIdsByProduct, productKey).add(originId);
      });
    });
  });

  const cdccConfigs = state.cdccConfigs && typeof state.cdccConfigs === "object" && !Array.isArray(state.cdccConfigs)
    ? state.cdccConfigs
    : {};
  Object.values(cdccConfigs).forEach(config => {
    if (!config || typeof config !== "object" || Array.isArray(config)) return;
    const productKey = snapshotCdccCanonicalProductKey(
      canonicalKeyMap,
      config.product_key,
      config.product_id,
      String(config.config_key || "").split("::")[0]
    );
    if (!productKey) return;
    const liveSourceIds = liveSourceIdsByProduct.get(productKey) || new Set();
    const liveOriginIds = liveOriginIdsByProduct.get(productKey) || new Set();
    [...(config.proposal_rows || []), ...(config.rows || [])].forEach(configRow => {
      if (!configRow || typeof configRow !== "object" || Array.isArray(configRow)) return;
      const rowId = String(configRow.cdcc_row_id || configRow.id || "").trim();
      if (!rowId) return;
      const sourceType = String(configRow.source_type || configRow.sourceKey || "").toLowerCase();
      const sourceIds = new Set((Array.isArray(configRow.source_row_ids) ? configRow.source_row_ids : [])
        .map(value => String(value || "").trim()).filter(Boolean));
      const configOrigins = snapshotCdccConfigOriginIdSet(configRow);
      const isManual = configRow.is_manual_row === true || sourceType === "manual";
      const isGrouped = configRow.is_grouped_row === true || ["grouped", "merged"].includes(sourceType);
      const sourceLinked = snapshotSetsIntersect(sourceIds, liveSourceIds) ||
        snapshotSetsIntersect(configOrigins, liveOriginIds);
      const groupSourcesAllLive = sourceIds.size > 0 && [...sourceIds].every(sourceId => liveSourceIds.has(sourceId));
      if (isManual || (isGrouped ? groupSourcesAllLive : sourceLinked)) {
        setFor(validRowIdsByProduct, productKey).add(rowId);
      }
    });
  });

  return {
    canonicalKeyMap,
    activeProductKeys,
    validRowIdsByProduct,
    liveSourceIdsByProduct,
    liveOriginIdsByProduct
  };
}

function snapshotCdccForecastEntryIsValid(parsed = null, validityIndex = null) {
  if (!parsed?.productKey || !parsed.rowId || !validityIndex) return false;
  const productKey = validityIndex.canonicalKeyMap.get(parsed.productKey) || "";
  if (!productKey || !validityIndex.activeProductKeys.has(productKey)) return false;
  if (parsed.rowId === "__product_total__") return true;
  return validityIndex.validRowIdsByProduct.get(productKey)?.has(parsed.rowId) === true;
}

function snapshotForecastTotalsByProduct(state = {}, rows = [], options = {}) {
  const forecastMap = state.cdccForecasts && typeof state.cdccForecasts === "object" ? state.cdccForecasts : {};
  const validityIndex = options.validityIndex || snapshotCdccForecastValidityIndex(state, rows);
  const canonicalKeyMap = validityIndex.canonicalKeyMap;
  const selectedMonthKeys = new Set(cdccMonthRange(options.periodStart, options.periodEnd));
  const qldbTotals = new Map();
  const qldbByMonth = new Map();
  const adminGrouped = new Map();
  const adminDetailByMonth = new Map();
  const adminDetailProducts = new Set();
  const addMonthlyValue = (map, productKey, monthKey, amount) => {
    if (!map.has(productKey)) map.set(productKey, {});
    const productMonths = map.get(productKey);
    productMonths[monthKey] = toNumber(productMonths[monthKey]) + amount;
  };
  const monthGroupFor = (productKey, monthKey) => {
    if (!adminGrouped.has(productKey)) adminGrouped.set(productKey, new Map());
    const productGroup = adminGrouped.get(productKey);
    if (!productGroup.has(monthKey)) {
      productGroup.set(monthKey, { detail: 0, product: 0, hasDetail: false });
    }
    return productGroup.get(monthKey);
  };

  Object.entries(forecastMap).forEach(([key, value]) => {
    const parsed = parseCdccDetailForecastKey(key);
    if (!parsed?.productKey || !selectedMonthKeys.has(parsed.monthKey)) return;
    if (!snapshotCdccForecastEntryIsValid(parsed, validityIndex)) return;
    const productKey = canonicalKeyMap.get(parsed.productKey) || parsed.productKey;
    if (parsed.forecastOwner === "admin" && parsed.rowId !== "__product_total__") {
      adminDetailProducts.add(productKey);
    }
    const amount = toNumber(value);
    if (amount <= 0) return;
    if (parsed.forecastOwner === "admin") {
      const monthGroup = monthGroupFor(productKey, parsed.monthKey);
      if (parsed.rowId === "__product_total__") {
        monthGroup.product += amount;
      } else {
        monthGroup.detail += amount;
        monthGroup.hasDetail = true;
        addMonthlyValue(adminDetailByMonth, productKey, parsed.monthKey, amount);
      }
      return;
    }
    qldbTotals.set(productKey, (qldbTotals.get(productKey) || 0) + amount);
    if (parsed.rowId !== "__product_total__") {
      addMonthlyValue(qldbByMonth, productKey, parsed.monthKey, amount);
    }
  });

  const adminTotals = new Map();
  adminGrouped.forEach((monthGroups, productKey) => {
    const total = [...monthGroups.values()].reduce((sum, monthGroup) => {
      return sum + (monthGroup.hasDetail ? monthGroup.detail : monthGroup.product);
    }, 0);
    if (total > 0) adminTotals.set(productKey, total);
  });

  return {
    qldbTotals,
    qldbByMonth,
    adminTotals,
    adminDetailByMonth,
    adminDetailProducts,
    selectedMonthKeys
  };
}

function snapshotMonthlyBalanceRows(row = {}, months = [], forecastData = {}) {
  const adminByMonth = forecastData.adminDetailByMonth?.get(row.key) || {};
  const qldbByMonth = forecastData.qldbByMonth?.get(row.key) || {};
  const usesAdminForecast = forecastData.adminDetailProducts?.has(row.key) || false;
  const demandByMonth = usesAdminForecast ? adminByMonth : qldbByMonth;
  const actualByMonth = row.actual_sales_by_month || {};
  const recordedActualSales = months.reduce(
    (sum, monthKey) => sum + Math.max(0, toNumber(row.stock_restoration_by_month ? row.stock_restoration_by_month[monthKey] : actualByMonth[monthKey])),
    0
  );
  let openingStock = toNumber(row.usable_stock) + recordedActualSales;

  return months.map(monthKey => {
    const demand = toNumber(demandByMonth[monthKey]);
    const actualSales = toNumber(actualByMonth[monthKey]);
    const incoming = toNumber(row.incoming_by_month?.[monthKey]);
    const assumedIncoming = toNumber(row.assumed_incoming_by_month?.[monthKey]);
    const incomingQuantity = incoming > 0 ? incoming : assumedIncoming;
    const outgoingQuantity = actualSales > 0 ? actualSales : demand;
    const closingStock = openingStock + incomingQuantity - outgoingQuantity;
    openingStock = closingStock;
    return {
      monthKey,
      demand,
      actualSales,
      stockRestoration: toNumber(row.stock_restoration_by_month ? row.stock_restoration_by_month[monthKey] : actualSales),
      incoming,
      assumedIncoming,
      incomingQuantity,
      incomingSource: incoming > 0 ? "confirmed" : "assumed",
      outgoingQuantity,
      outgoingSource: actualSales > 0 ? "actual" : "forecast",
      closingStock
    };
  });
}

function cdccBusinessTechnicalIdentity(row = {}, tabName = "") {
  const rawRow = row.raw_source_row && typeof row.raw_source_row === "object" && !Array.isArray(row.raw_source_row)
    ? row.raw_source_row
    : {};
  const prefix = normalizeProductText(tabName || row.sourceKey || row.source_type || "business");
  const movedFromId = String(row.moved_from_id || "").trim();
  if (movedFromId) return `${prefix}:moved:${movedFromId}`;

  const sourceSheet = String(row.source_sheet || rawRow.__source_sheet || "").trim();
  const sourceRow = String(row.source_row || rawRow.__source_row || "").trim();
  if (sourceSheet && sourceRow) {
    return `${prefix}:source:${normalizeProductText(sourceSheet)}:${sourceRow}`;
  }

  const rawId = String(row.raw_id || rawRow.raw_id || rawRow.id || "").trim();
  if (rawId) return `${prefix}:raw:${rawId}`;
  const rowId = String(row.id || "").trim();
  return rowId ? `${prefix}:id:${rowId}` : "";
}

function dedupeCdccBusinessTechnicalRows(rows = [], tabName = "") {
  const uniqueRows = new Map();
  const rowsWithoutIdentity = [];
  (Array.isArray(rows) ? rows : []).forEach(row => {
    const identity = cdccBusinessTechnicalIdentity(row, tabName);
    if (!identity) {
      rowsWithoutIdentity.push(row);
      return;
    }
    // A retry of the same source is idempotent. Separate deals with different
    // source lineage are deliberately retained, even if their visible values match.
    uniqueRows.set(identity, row);
  });
  return [...uniqueRows.values(), ...rowsWithoutIdentity];
}

function buildCdccSnapshotBalanceRows(state = {}) {
  const normalized = normalizedStatePayload(state);
  const inventoryPurchase = normalizeInventoryPayload(normalized.inventoryPurchase);
  const businessPlan = normalizeBusinessPlanPayload(normalized.businessPlan);
  const rollingStartMonth = currentVietnamMonthKey();
  const rollingMonths = Array.from({ length: 8 }, (_, index) => cdccAddMonths(rollingStartMonth, index));
  const rowsByKey = new Map();
  const strictIndex = new Map();
  const addStrictIndexEntry = (name, row) => {
    const key = snapshotProductKey(name);
    if (key && !strictIndex.has(key)) strictIndex.set(key, row);
  };
  const seedRow = (productName, product = {}, options = {}) => {
    const displayName = String(productName || snapshotProductDisplayName(product) || "").trim();
    const baseKey = snapshotProductKey(displayName || product.product_code || product.product_id || product.id);
    if (!baseKey) return null;
    const isSourceProduct = productIsSourceGenerated(product);
    const key = options.fromProductMaster && !isSourceProduct
      ? `master-${product.id || snapshotProductImportKey(product) || options.index || baseKey}`
      : `source-${baseKey}`;
    const row = createSnapshotBalanceRow({
      key,
      productName: displayName || product.product_code || product.product_id || key,
      product,
      fromProductMaster: Boolean(options.fromProductMaster && !isSourceProduct)
    });
    rowsByKey.set(key, row);
    addStrictIndexEntry(displayName, row);
    return row;
  };
  const resolveRow = (sourceRow, options = {}) => {
    const displayName = snapshotSourceProductName(sourceRow);
    const existing = strictIndex.get(snapshotProductKey(displayName));
    if (existing) return existing;
    if (options.createIfMissing === false) return null;
    return seedRow(displayName, sourceRow);
  };

  snapshotProductCatalogRows(normalized, businessPlan, inventoryPurchase).forEach((product, index) => {
    const name = snapshotProductDisplayName(product);
    if (name) seedRow(name, product, { fromProductMaster: true, index });
  });

  inventoryPurchase.stock.forEach(stockRow => {
    const row = resolveRow(stockRow);
    if (!row) return;
    const quantity = toNumber(stockRow.quantity || stockRow.stock_quantity || stockRow.qty);
    row.total_stock += quantity;
    row.total_stock_from_inventory += quantity;
    row.usable_stock += quantity;
    row.stock = row.usable_stock;
    row.matched_inventory_rows_count += 1;
    const expiryStatus = snapshotAddInventoryExpiryStatus(row.inventory_expiry_status_summary, stockRow);
    if (["Đỏ", "Vàng", "Cam"].includes(expiryStatus.label)) row.nearExpiryLots += 1;
  });

  inventoryPurchase.purchasePlan.forEach(purchaseRow => {
    const row = resolveRow(purchaseRow, { createIfMissing: snapshotPurchasePlanHasIncomingQuantity(purchaseRow) });
    if (!row) return;
    const incoming = toNumber(purchaseRow.incoming_quantity || purchaseRow.quantity || purchaseRow.qty);
    row.incoming_quantity += incoming;
    row.incoming += incoming;
    Object.entries(snapshotPurchaseIncomingByMonth(purchaseRow)).forEach(([monthKey, quantity]) => {
      row.incoming_by_month[monthKey] = toNumber(row.incoming_by_month[monthKey]) + quantity;
      row.incomingByMonth[monthKey] = row.incoming_by_month[monthKey];
    });
    Object.entries(snapshotPurchaseAssumedIncomingByMonth(purchaseRow)).forEach(([monthKey, quantity]) => {
      row.assumed_incoming_by_month[monthKey] = toNumber(row.assumed_incoming_by_month[monthKey]) + quantity;
    });
  });

  const addBusinessDemand = (tabName, fieldName, sourceRows = [], options = {}) => {
    dedupeCdccBusinessTechnicalRows(sourceRows, tabName).forEach(sourceRow => {
      if (options.requireInclude && sourceRow.include_in_cdcc !== true) return;
      if (options.excludeExpired && businessPlanRowIsExpired(sourceRow)) {
        // Expiry ends future QLDB demand, not the sales/stock history already
        // recorded. Keep it in the monthly copy without reopening the deal.
        if (tabName === "executing" && businessSaleRecordTotal(sourceRow) > 0) {
          const row = resolveRow(sourceRow, { createIfMissing: true });
          if (row) snapshotAddActualSales(row, sourceRow);
        }
        return;
      }
      const row = resolveRow(sourceRow, { createIfMissing: options.createIfMissing === true });
      if (!row) return;
      // Removing a dealer from planning never reverses its completed sales/stock movements.
      if (tabName === "dealers" && sourceRow.include_in_cdcc === false && sourceRow.cdcc_inclusion_overridden === true) {
        snapshotAddActualSales(row, sourceRow);
        return;
      }
      const quantity = options.quantityField
        ? toNumber(sourceRow[options.quantityField] || sourceRow.expected_quantity || sourceRow.quantity || sourceRow.sltt)
        : snapshotBusinessRemaining(sourceRow);
      row[fieldName] += quantity;
      row.matched_business_rows_count += 1;
      if (tabName !== "npp") snapshotAddActualSales(row, sourceRow);
    });
  };
  addBusinessDemand("executing", "sales_demand", businessPlan.executing, { excludeExpired: true });
  addBusinessDemand("npp", "npp_demand", businessPlan.npp, { excludeExpired: true });
  addBusinessDemand("dealers", "agency_demand", businessPlan.dealers, { excludeExpired: true });
  addBusinessDemand("tenders", "bidding_demand", businessPlan.tenders, { requireInclude: true, quantityField: "bid_quantity", createIfMissing: true });
  addBusinessDemand("upcoming", "upcoming_bidding_demand", businessPlan.upcoming, { requireInclude: true, quantityField: "bid_quantity", createIfMissing: true });
  addBusinessDemand("planned", "upcoming_bidding_demand", businessPlan.planned, { requireInclude: true, quantityField: "bid_quantity", createIfMissing: true });

  // Archived sales are completed stock movements, not future demand. Keep
  // their actual sold quantities in CDCC without putting the archived deal
  // back into confirmed/projected demand.
  normalizeArchivePayload(normalized.archive).sales.forEach(entry => {
    const sourceRow = entry?.record;
    if (!sourceRow || entry.source_tab === "npp" || businessSaleRecordTotal(sourceRow) <= 0) return;
    const row = resolveRow(sourceRow, { createIfMissing: true });
    if (!row) return;
    snapshotAddActualSales(row, sourceRow, new Set(), { stockOnly: entry.source_tab === "npp" });
  });

  // Original NPP sales and new pickups match Ghi nhận KD. Historical re-entry
  // is excluded; expired/archived deals cannot erase or multiply a sale.
  for (const sale of nppCompanySales(normalized)) {
    const row = resolveRow(sale, { createIfMissing: true });
    if (row) snapshotAddActualSales(row, { sales_records: [sale] }, new Set(), {
      monthKey: sale.reporting_month, stockDeducted: Boolean(sale.stock_row_id)
    });
  }

  const rows = [...rowsByKey.values()];
  const forecastValidityIndex = snapshotCdccForecastValidityIndex(normalized, rows);
  const forecastTotals = snapshotForecastTotalsByProduct(normalized, rows, {
    periodStart: normalized.cdccDetailPeriodStart || currentMonthKey(),
    periodEnd: normalized.cdccDetailPeriodEnd || defaultCdccPeriodEnd(),
    validityIndex: forecastValidityIndex
  });
  const rollingForecasts = snapshotForecastTotalsByProduct(normalized, rows, {
    periodStart: rollingMonths[0],
    periodEnd: rollingMonths[rollingMonths.length - 1],
    validityIndex: forecastValidityIndex
  });

  return rows.map(row => {
    snapshotAddCdccSupplier(row);
    row.qldb_forecast_demand = forecastTotals.qldbTotals.get(row.key) || 0;
    row.admin_forecast_demand = forecastTotals.adminTotals.get(row.key) || 0;
    row.confirmed_demand = row.sales_demand + row.npp_demand + row.agency_demand;
    const forecastDemand = Math.max(row.qldb_forecast_demand, row.admin_forecast_demand);
    const hasForecastDemand = forecastDemand > 0;
    const businessDemand = hasForecastDemand ? Math.max(row.confirmed_demand, forecastDemand) : 0;
    row.forecastDemand = forecastDemand;
    row.forecastDemandReady = hasForecastDemand;
    row.qldbForecastDemand = row.qldb_forecast_demand;
    row.adminForecastDemand = row.admin_forecast_demand;
    row.contractDemand = row.confirmed_demand;
    row.tenderDemand = row.bidding_demand;
    row.upcomingDemand = row.upcoming_bidding_demand;
    row.projected_demand = businessDemand + row.bidding_demand + row.upcoming_bidding_demand;
    row.totalDemand = row.projected_demand;
    row.purchase_gap = row.projected_demand - row.usable_stock - row.incoming_quantity;
    row.balance = -row.purchase_gap;
    row.planning_balance = row.balance;
    row.hard_balance = row.usable_stock + row.incoming_quantity - businessDemand;
    row.monthly_balance_rows = snapshotMonthlyBalanceRows(row, rollingMonths, rollingForecasts);
    row.inventory_expiry_status_summary.statuses = row.inventory_expiry_status_summary.statuses
      .filter(status => status.lotCount > 0);
    row.actualSalesByMonth = row.actual_sales_by_month;
    row.stockRestorationByMonth = row.stock_restoration_by_month;
    delete row.actual_sales_by_month;
    delete row._actualSalesRecordKeys;
    delete row.stock_restoration_by_month;
    return row;
  }).sort((a, b) => String(a.product_name || "").localeCompare(String(b.product_name || ""), "vi"));
}

function cdccSnapshotNppQuantities(state, visibleNppRows, user) {
  // Pair stock includes the user's sales deals even when CDCC hides an expired contract.
  const stockDeals = salesAccess.readablePlan(state.businessPlan, user).npp || [];
  return cdccNppSalesQuantities(state, visibleNppRows, stockDeals);
}

function buildCdccSnapshotPayload(state = {}, options = {}) {
  const view = String(options.view || "").toLowerCase() === "dashboard" ? "dashboard" : "full";
  const cacheKey = cdccSnapshotPayloadCacheKey(state, { ...options, view });
  if (cdccSnapshotPayloadCache.has(cacheKey)) return cdccSnapshotPayloadCache.get(cacheKey);
  const normalized = normalizedStatePayload(state);
  const user = options.user || { username: "legacy-admin", role: "admin" };
  const balanceRows = applyCdccAssignmentsToRows(
    buildCdccSnapshotBalanceRows(normalized),
    normalized.cdccAssignments
  );
  const dashboardBalanceRows = cdccBalanceRowsVisibleToUser(balanceRows, user, normalized.cdccAssignments);
  const scopeIdentity = cdccSnapshotIdentityForRows(dashboardBalanceRows);
  const restricted = cdccUserIsAssignmentRestricted(user);
  const cdccPayload = buildCdccPayloadForUser(normalized, user, dashboardBalanceRows);
  const dashboardKpis = buildCdccDashboardSnapshotKpis(normalized, dashboardBalanceRows, {
    scopeIdentity: restricted ? scopeIdentity : null
  });
  const basePayload = {
    snapshotVersion: 1,
    snapshotView: view,
    source: "app_state",
    forecastOnly: true,
    balanceRowsReady: true,
    balanceRowsMode: "forecast-v2-monthly",
    balanceRowsSafeForDashboard: true,
    balanceRows: dashboardBalanceRows,
    dashboardKpisReady: true,
    dashboardKpis,
    cdccForecastMeta: filterCdccDashboardMetaMap(cdccPayload.cdccForecastMeta),
    sourceUpdatedAt: {
      products: normalized.updatedAt || "",
      businessPlan: normalized.updatedAt || "",
      inventoryPurchase: normalized.updatedAt || "",
      cdcc: normalized.updatedAt || ""
    },
    updatedAt: normalized.updatedAt || ""
  };
  if (view === "dashboard") return rememberCdccSnapshotPayload(cacheKey, basePayload);
  const businessPlan = normalizeBusinessPlanPayload(normalized.businessPlan);
  const inventoryPurchase = normalizeInventoryPayload(normalized.inventoryPurchase);
  return rememberCdccSnapshotPayload(cacheKey, {
    ...basePayload,
    nppGroupQuantities: cdccSnapshotNppQuantities(normalized, businessPlan.npp.filter(row => !restricted || cdccSnapshotRowMatchesTarget(row, scopeIdentity)), user),
    products: restricted
      ? (Array.isArray(normalized.products) ? normalized.products : [])
        .filter(row => cdccSnapshotRowMatchesTarget(row, scopeIdentity))
      : (Array.isArray(normalized.products) ? normalized.products : []),
    businessPlan: compactBusinessPlanForCdccSnapshot(restricted
      ? Object.fromEntries(BUSINESS_RECORD_KEYS.map(key => [
          key,
          (Array.isArray(businessPlan[key]) ? businessPlan[key] : [])
            .filter(row => cdccSnapshotRowMatchesTarget(row, scopeIdentity))
        ]))
      : businessPlan),
    inventoryPurchase: restricted ? {
      stock: inventoryPurchase.stock.filter(row => cdccSnapshotRowMatchesTarget(row, scopeIdentity)),
      purchasePlan: inventoryPurchase.purchasePlan.filter(row => cdccSnapshotRowMatchesTarget(row, scopeIdentity))
    } : inventoryPurchase,
    ...cdccPayload
  });
}

function buildCdccDashboardSnapshotKpis(normalized = {}, balanceRows = [], options = {}) {
  const businessPlan = normalizeBusinessPlanPayload(normalized.businessPlan);
  const upcomingRows = Array.isArray(businessPlan.upcoming) ? businessPlan.upcoming : [];
  const scopedUpcomingRows = options.scopeIdentity instanceof Set
    ? upcomingRows.filter(row => cdccSnapshotRowMatchesTarget(row, options.scopeIdentity))
    : upcomingRows;
  return {
    trackedProducts: balanceRows.length,
    shortage: balanceRows.filter(row => toNumber(row.planning_balance) < 0).length,
    highStock: balanceRows.filter(row => toNumber(row.planning_balance) > 0 && toNumber(row.projected_demand) > 0).length,
    upcomingTenderCount: scopedUpcomingRows.length,
    nearExpiry: balanceRows.reduce((sum, row) => sum + toNumber(row.nearExpiryLots), 0)
  };
}

function cdccSnapshotIdentityValues(row = {}) {
  return [
    row.key,
    row.product_id,
    row.product_code,
    row.product_name,
    ...(Array.isArray(row.strictKeys) ? row.strictKeys : []),
    ...(Array.isArray(row.searchNames) ? row.searchNames : [])
  ].filter(value => String(value || "").trim());
}

function cdccSnapshotIdentitySet(values = []) {
  const set = new Set();
  values.forEach(value => {
    const text = String(value || "").trim();
    if (!text) return;
    set.add(text);
    set.add(snapshotProductKey(text));
    set.add(snapshotProductKey(text.replace(/^(?:master-source-product|source-product|master-product|master|source)-/i, "")));
  });
  return set;
}

function cdccSnapshotSetsIntersect(a = new Set(), b = new Set()) {
  for (const value of a) {
    if (b.has(value)) return true;
  }
  return false;
}

function findCdccSnapshotBalanceRow(balanceRows = [], productKey = "") {
  let decodedKey = String(productKey || "").trim();
  try {
    decodedKey = decodeURIComponent(decodedKey).replace(/\+/g, " ");
  } catch {}
  const requested = cdccSnapshotIdentitySet([
    productKey,
    decodedKey,
    decodedKey.replace(/^(?:master-source-product|source-product|master-product|master|source)-/i, "")
  ]);
  return balanceRows.find(row => cdccSnapshotSetsIntersect(requested, cdccSnapshotIdentitySet(cdccSnapshotIdentityValues(row)))) || null;
}

function cdccSnapshotRowMatchesTarget(row = {}, targetIdentity = new Set()) {
  const values = [
    row.product_name,
    row.product,
    row.product_code,
    row.product_id,
    row.standard_name,
    row.brand_name,
    row.raw_product_name,
    row.name,
    ...(Array.isArray(row.aliases) ? row.aliases : [])
  ];
  return cdccSnapshotSetsIntersect(cdccSnapshotIdentitySet(values), targetIdentity);
}

function filterCdccSnapshotMapForTarget(map = {}, targetIdentity = new Set()) {
  if (!map || typeof map !== "object") return {};
  return Object.fromEntries(Object.entries(map).filter(([key]) => {
    const balanceStatus = parseCdccBalanceStatusMetaKey(key);
    if (balanceStatus?.productKey) {
      return cdccSnapshotSetsIntersect(cdccSnapshotIdentitySet([balanceStatus.productKey]), targetIdentity);
    }
    const productNote = parseCdccProductNoteMetaKey(key);
    if (productNote?.productKey) {
      return cdccSnapshotSetsIntersect(cdccSnapshotIdentitySet([productNote.productKey]), targetIdentity);
    }
    const parsed = parseCdccDetailForecastKey(key);
    if (!parsed?.productKey) return false;
    return cdccSnapshotSetsIntersect(cdccSnapshotIdentitySet([parsed.productKey]), targetIdentity);
  }));
}

function cdccAssignmentForRow(row = {}, assignments = {}) {
  const normalizedAssignments = normalizeCdccAssignments(assignments);
  const direct = normalizedAssignments[String(row.key || "").trim()];
  if (direct) return direct;
  const rowIdentity = cdccSnapshotIdentitySet(cdccSnapshotIdentityValues(row));
  return Object.values(normalizedAssignments).find(record =>
    cdccSnapshotSetsIntersect(
      cdccSnapshotIdentitySet([record.productKey, record.productName]),
      rowIdentity
    )
  ) || null;
}

function applyCdccAssignmentToRow(row = {}, assignments = {}) {
  const assignment = cdccAssignmentForRow(row, assignments);
  return {
    ...row,
    assigned_username: assignment?.assignedUsername || "",
    assigned_at: assignment?.assignedAt || "",
    assigned_by: assignment?.assignedBy || ""
  };
}

function applyCdccAssignmentsToRows(rows = [], assignments = {}) {
  return (Array.isArray(rows) ? rows : []).map(row => applyCdccAssignmentToRow(row, assignments));
}

function cdccBalanceRowVisibleToUser(row = {}, user = {}, assignments = {}) {
  if (!cdccUserIsAssignmentRestricted(user)) return true;
  const assignedUsername = String(
    row.assigned_username || cdccAssignmentForRow(row, assignments)?.assignedUsername || ""
  ).trim().toLowerCase();
  return Boolean(assignedUsername && assignedUsername === String(user.username || "").trim().toLowerCase());
}

function cdccBalanceRowsVisibleToUser(rows = [], user = {}, assignments = {}) {
  return (Array.isArray(rows) ? rows : [])
    .filter(row => cdccBalanceRowVisibleToUser(row, user, assignments));
}

function cdccSnapshotIdentityForRows(rows = []) {
  return cdccSnapshotIdentitySet((Array.isArray(rows) ? rows : [])
    .flatMap(row => cdccSnapshotIdentityValues(row)));
}

function filterCdccGenericMapForTarget(map = {}, targetIdentity = new Set()) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  return Object.fromEntries(Object.entries(map).filter(([key, value]) => {
    const record = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const values = [
      key,
      record.productKey,
      record.product_key,
      record.productId,
      record.product_id,
      record.productCode,
      record.product_code,
      record.productName,
      record.product_name,
      record.config_key
    ];
    return cdccSnapshotSetsIntersect(cdccSnapshotIdentitySet(values), targetIdentity);
  }));
}

function cdccAssignmentsForRows(assignments = {}, rows = []) {
  const rowKeys = new Set((Array.isArray(rows) ? rows : []).map(row => String(row.key || "").trim()).filter(Boolean));
  return Object.fromEntries(Object.entries(normalizeCdccAssignments(assignments))
    .filter(([key]) => rowKeys.has(key)));
}

function buildCdccPayloadForUser(state = {}, user = {}, visibleRows = null) {
  const payload = normalizeCdccPayload(state);
  const rows = Array.isArray(visibleRows)
    ? visibleRows
    : cdccBalanceRowsVisibleToUser(
        applyCdccAssignmentsToRows(buildCdccSnapshotBalanceRows(state), state.cdccAssignments),
        user,
        state.cdccAssignments
      );
  if (!cdccUserIsAssignmentRestricted(user)) {
    return { ...payload, cdccAssignments: normalizeCdccAssignments(state.cdccAssignments) };
  }
  const targetIdentity = cdccSnapshotIdentityForRows(rows);
  return {
    ...payload,
    cdccConfigs: filterCdccGenericMapForTarget(payload.cdccConfigs, targetIdentity),
    cdccForecasts: filterCdccSnapshotMapForTarget(payload.cdccForecasts, targetIdentity),
    cdccForecastMeta: filterCdccSnapshotMapForTarget(payload.cdccForecastMeta, targetIdentity),
    cdccSalesHistory: filterCdccGenericMapForTarget(payload.cdccSalesHistory, targetIdentity),
    cdccAssignments: cdccAssignmentsForRows(state.cdccAssignments, rows)
  };
}

function buildCdccDetailSnapshotPayload(state = {}, options = {}) {
  const productKey = String(options.productKey || "").trim();
  if (!productKey) return null;
  const normalized = normalizedStatePayload(state);
  const user = options.user || { username: "legacy-admin", role: "admin" };
  const balanceRows = applyCdccAssignmentsToRows(
    options.balanceRows || buildCdccSnapshotBalanceRows(normalized),
    normalized.cdccAssignments
  );
  const targetRow = findCdccSnapshotBalanceRow(balanceRows, productKey);
  if (!targetRow || !cdccBalanceRowVisibleToUser(targetRow, user, normalized.cdccAssignments)) return null;
  const targetIdentity = cdccSnapshotIdentitySet(cdccSnapshotIdentityValues(targetRow));
  const businessPlan = normalizeBusinessPlanPayload(normalized.businessPlan);
  const inventoryPurchase = normalizeInventoryPayload(normalized.inventoryPurchase);
  const cdccPayload = normalizeCdccPayload(normalized);

  return {
    snapshotVersion: 1,
    snapshotView: "detail",
    detailSnapshot: true,
    detailProductKey: productKey,
    source: "app_state",
    forecastOnly: true,
    balanceRowsReady: true,
    balanceRowsMode: "forecast-v1",
    balanceRowsSafeForDashboard: false,
    balanceRows: [targetRow],
    nppGroupQuantities: cdccSnapshotNppQuantities(normalized, businessPlan.npp.filter(row => !businessPlanRowIsExpired(row) && cdccSnapshotRowMatchesTarget(row, targetIdentity)), user),
    products: (Array.isArray(normalized.products) ? normalized.products : [])
      .filter(row => cdccSnapshotRowMatchesTarget(row, targetIdentity)),
    businessPlan: compactBusinessPlanForCdccSnapshot(
      Object.fromEntries(BUSINESS_RECORD_KEYS.map(key => [
        key,
        (Array.isArray(businessPlan[key]) ? businessPlan[key] : [])
          .filter(row => !["executing", "npp", "dealers"].includes(key) || !businessPlanRowIsExpired(row))
          .filter(row => cdccSnapshotRowMatchesTarget(row, targetIdentity))
      ])),
      { includeSalesRecords: true }
    ),
    inventoryPurchase: {
      stock: inventoryPurchase.stock.filter(row => cdccSnapshotRowMatchesTarget(row, targetIdentity)),
      purchasePlan: inventoryPurchase.purchasePlan.filter(row => cdccSnapshotRowMatchesTarget(row, targetIdentity))
    },
    cdccConfigs: filterCdccGenericMapForTarget(cdccPayload.cdccConfigs, targetIdentity),
    cdccForecasts: filterCdccSnapshotMapForTarget(cdccPayload.cdccForecasts, targetIdentity),
    cdccForecastMeta: filterCdccSnapshotMapForTarget(cdccPayload.cdccForecastMeta, targetIdentity),
    cdccSalesHistory: filterCdccGenericMapForTarget(cdccPayload.cdccSalesHistory, targetIdentity),
    cdccAssignments: cdccAssignmentsForRows(normalized.cdccAssignments, [targetRow]),
    cdccYears: cdccPayload.cdccYears,
    sourceUpdatedAt: {
      products: normalized.updatedAt || "",
      businessPlan: normalized.updatedAt || "",
      inventoryPurchase: normalized.updatedAt || "",
      cdcc: normalized.updatedAt || ""
    },
    updatedAt: normalized.updatedAt || ""
  };
}

function filterAdminCdccForecastMap(map = {}) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  return Object.fromEntries(
    Object.entries(map).filter(([key]) => String(key || "").endsWith("::admin"))
  );
}

function productDisplayName(product = {}) {
  return String(product.standard_name || product.brand_name || product.raw_product_name || product.product_name || "").replace(/\s+/g, " ").trim();
}

function productIsSourceGenerated(product = {}) {
  return product?.source_generated === true ||
    product?.source_module === "business" ||
    product?.source_module === "source" ||
    product?.source_module === "inventory" ||
    String(product?.id || "").startsWith("source-product-");
}

function productIsSourceSuppression(product = {}) {
  return product?.source_suppressed === true ||
    product?.source_module === "business_suppression" ||
    String(product?.id || "").startsWith("source-suppressed-");
}

function businessSourceProductId(name = "") {
  const cleanName = String(name || "").replace(/\s+/g, " ").trim();
  let hash = 2166136261;
  for (let index = 0; index < cleanName.length; index += 1) {
    hash ^= cleanName.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `source-product-${(hash >>> 0).toString(36)}`;
}

function businessSourceProductNames(state = {}) {
  const names = [];
  BUSINESS_RECORD_KEYS.forEach(key => {
    (state.businessPlan?.[key] || []).forEach(row => {
      const name = String(row?.product_name || "").replace(/\s+/g, " ").trim();
      if (name && !/^\(?\d{1,3}\)?$/.test(name)) names.push(name);
    });
  });
  return names;
}

function sourceProductNameIsImportMarker(name = "") {
  return /^\(?\d{1,3}\)?$/.test(String(name || "").trim());
}

function normalizeSourceProductName(name = "") {
  const cleanName = String(name || "").replace(/\s+/g, " ").trim();
  return cleanName && !sourceProductNameIsImportMarker(cleanName) ? cleanName : "";
}

function sourceProductExactKey(value = "") {
  return normalizeProductText(value).replace(/\s+/g, " ").trim();
}

function sourceProductHasIncomingQuantity(row = {}) {
  if (toNumber(row?.incoming_quantity) > 0) return true;
  const incomingByMonth = row?.incoming_by_month || row?.incomingByMonth;
  if (incomingByMonth && typeof incomingByMonth === "object" && !Array.isArray(incomingByMonth)) {
    return Object.values(incomingByMonth).some(quantity => toNumber(quantity) > 0);
  }
  return false;
}

function buildProductSourceSummary(state = {}, options = {}) {
  const cacheKey = productSourceSummaryCacheKey(state, options);
  if (productSourceSummaryCache.has(cacheKey)) return productSourceSummaryCache.get(cacheKey);
  const normalized = normalizedStatePayload(state);
  const inventoryPurchase = normalizeInventoryPayload(normalized.inventoryPurchase);
  const entryMap = new Map();
  const addEntry = (name = "", tabName = "") => {
    const cleanName = normalizeSourceProductName(name);
    const key = sourceProductExactKey(cleanName);
    if (!key || !tabName) return;
    if (!entryMap.has(key)) entryMap.set(key, { name: cleanName, sourceTabs: [], updated_at: normalized.updatedAt || "" });
    const entry = entryMap.get(key);
    if (!entry.sourceTabs.includes(tabName)) entry.sourceTabs.push(tabName);
  };

  const businessPlan = normalizeBusinessPlanPayload(normalized.businessPlan);
  BUSINESS_RECORD_KEYS.forEach(tabName => {
    (businessPlan[tabName] || []).forEach(row => addEntry(row?.product_name, tabName));
  });
  (inventoryPurchase.stock || []).forEach(row => addEntry(row?.product_name || row?.product, "stock"));
  (inventoryPurchase.purchasePlan || []).forEach(row => {
    if (sourceProductHasIncomingQuantity(row)) addEntry(row?.product_name || row?.product, "purchasePlan");
  });

  const entries = [...entryMap.values()].sort((a, b) => a.name.localeCompare(b.name, "vi"));
  return rememberProductSourceSummary(cacheKey, {
    source: "app_state",
    sourceSummaryVersion: 1,
    entries,
    counts: {
      entries: entries.length,
      businessRows: BUSINESS_RECORD_KEYS.reduce((sum, key) => sum + (businessPlan[key] || []).length, 0),
      stockRows: (inventoryPurchase.stock || []).length,
      purchasePlanRows: (inventoryPurchase.purchasePlan || []).length
    },
    updatedAt: normalized.updatedAt || ""
  });
}

function addCdccSourceForecastAliases(aliasMap, name = "") {
  const cleanName = String(name || "").replace(/\s+/g, " ").trim();
  const normalizedName = normalizeProductText(cleanName);
  if (!normalizedName) return;
  const canonicalKey = `source-${normalizedName}`;
  [
    canonicalKey,
    businessSourceProductId(cleanName),
    `master-${businessSourceProductId(cleanName)}`,
    `source-product-${normalizedName}`,
    `master-source-product-${normalizedName}`,
    `master-${normalizedName}`
  ].forEach(alias => {
    if (alias && !aliasMap.has(alias)) aliasMap.set(alias, canonicalKey);
  });
}

function cdccSourceForecastAliasMap(state = {}) {
  const aliasMap = new Map();
  (Array.isArray(state.products) ? state.products : [])
    .filter(productIsSourceGenerated)
    .forEach(product => addCdccSourceForecastAliases(aliasMap, productDisplayName(product)));
  businessSourceProductNames(state).forEach(name => addCdccSourceForecastAliases(aliasMap, name));
  return aliasMap;
}

const CDCC_BALANCE_STATUS_META_PREFIX = "cdccBalanceStatus::";
const CDCC_PRODUCT_NOTE_META_PREFIX = "cdccProductNote::";
const CDCC_MANUAL_PRODUCT_STATUSES = Object.freeze({
  unknown: { value: "unknown", label: "Chưa xác định" },
  stable: { value: "stable", label: "Ổn" },
  monitoring: { value: "monitoring", label: "Cần theo dõi" },
  abnormal: { value: "abnormal", label: "Bất thường" }
});

function parseCdccBalanceStatusMetaKey(key = "") {
  const rawKey = String(key || "");
  if (!rawKey.startsWith(CDCC_BALANCE_STATUS_META_PREFIX)) return null;
  const parts = rawKey
    .slice(CDCC_BALANCE_STATUS_META_PREFIX.length)
    .replace(/^:+/, "")
    .split("::");
  return {
    periodStart: parts[0] || "",
    productKey: parts.slice(1).join("::") || ""
  };
}

function parseCdccProductNoteMetaKey(key = "") {
  const rawKey = String(key || "");
  if (!rawKey.startsWith(CDCC_PRODUCT_NOTE_META_PREFIX)) return null;
  const parts = rawKey.split("::");
  return {
    productKey: parts.slice(1).join("::").replace(/^:+/, "") || ""
  };
}

function cdccBalanceStatusMetaKey(periodStart = "", productKey = "") {
  return ["cdccBalanceStatus", periodStart || "", productKey || ""].join("::");
}

function cdccProductNoteMetaKey(productKey = "") {
  return ["cdccProductNote", productKey || ""].join("::");
}

function cdccProductMetaRecordsForTarget(map = {}, targetIdentity = new Set()) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return [];
  return Object.entries(map).filter(([key, record]) => {
    const parsed = parseCdccProductNoteMetaKey(key);
    if (!parsed?.productKey || !record || typeof record !== "object" || Array.isArray(record)) return false;
    return cdccSnapshotSetsIntersect(
      cdccSnapshotIdentitySet([parsed.productKey, record.productKey, record.productName]),
      targetIdentity
    );
  });
}

function cdccProductMetaRecordForTarget(map = {}, targetIdentity = new Set(), canonicalKey = "") {
  const records = cdccProductMetaRecordsForTarget(map, targetIdentity);
  const canonical = records.find(([key]) => key === canonicalKey);
  const ordered = canonical
    ? [...records.filter(([key]) => key !== canonicalKey), canonical]
    : records;
  const merged = Object.assign({}, ...ordered.map(([, record]) => record));

  const newestNote = records
    .filter(([, record]) => Object.prototype.hasOwnProperty.call(record, "note"))
    .sort((a, b) => Date.parse(a[1].updatedAt || 0) - Date.parse(b[1].updatedAt || 0))
    .at(-1)?.[1];
  const newestStatus = records
    .filter(([, record]) => Object.prototype.hasOwnProperty.call(record, "manualStatus"))
    .sort((a, b) => Date.parse(a[1].manualStatusUpdatedAt || 0) - Date.parse(b[1].manualStatusUpdatedAt || 0))
    .at(-1)?.[1];
  if (newestNote) {
    merged.note = String(newestNote.note || "");
    merged.updatedAt = String(newestNote.updatedAt || "");
  }
  if (newestStatus) {
    merged.manualStatus = String(newestStatus.manualStatus || "");
    merged.manualStatusLabel = String(newestStatus.manualStatusLabel || "");
    merged.manualStatusUpdatedAt = String(newestStatus.manualStatusUpdatedAt || "");
    merged.manualStatusUpdatedBy = String(newestStatus.manualStatusUpdatedBy || "");
  }
  return { record: merged, keys: records.map(([key]) => key) };
}

function prepareCdccProductMeta(state, payload, req) {
  const requestedProductKey = String(payload.productKey || payload.product_key || "").trim();
  const changeType = String(payload.changeType || payload.change_type || "").trim().toLowerCase();
  if (!requestedProductKey || !["note", "status"].includes(changeType)) {
    throw salesApprovalError("Invalid CDCC product metadata request.", 400);
  }
  const user = assertCdccMutationUser(cdccUserFromRequest(req, withSystemAuthUsers(state)));
  const balanceRows = buildCdccSnapshotBalanceRows(state);
  const targetProduct = findCdccSnapshotBalanceRow(balanceRows, requestedProductKey);
  if (!targetProduct?.key) throw salesApprovalError("CDCC product no longer exists.", 404);
  if (!cdccBalanceRowVisibleToUser(targetProduct, user, state.cdccAssignments)) {
    throw salesApprovalError("Bạn không có quyền chỉnh sửa dòng CDCC này.", 403);
  }
  const productKey = String(targetProduct.key).trim();
  const key = cdccProductNoteMetaKey(productKey);
  const targetIdentity = cdccSnapshotIdentitySet(cdccSnapshotIdentityValues(targetProduct));
  const rawMeta = state.cdccForecastMeta || {};
  const normalizedMeta = normalizeCdccForecastMapForState(rawMeta, state);
  const existing = cdccProductMetaRecordForTarget({ ...rawMeta, ...normalizedMeta }, targetIdentity, key);
  const changedAt = serverUpdateTime(existing.record);
  const next = { ...existing.record, productKey,
    productName: String(targetProduct.product_name || existing.record.productName || "") };
  if (changeType === "note") {
    next.note = String(payload.note ?? "");
    next.updatedAt = changedAt;
  } else {
    const requestedStatus = String(payload.manualStatus || payload.status || "").trim().toLowerCase();
    const status = CDCC_MANUAL_PRODUCT_STATUSES[requestedStatus];
    if (!status) throw salesApprovalError("Invalid CDCC product status.", 400);
    next.manualStatus = status.value;
    next.manualStatusLabel = status.label;
    next.manualStatusUpdatedAt = changedAt;
    next.manualStatusUpdatedBy = String(user.username || "");
  }
  // Canonicalize only this product. Unrelated metadata/forecasts remain exact,
  // including legacy keys that this user did not edit.
  const removedKeys = existing.keys.filter(existingKey => existingKey !== key && Object.hasOwn(rawMeta, existingKey));
  const nextMeta = { ...rawMeta, [key]: next };
  removedKeys.forEach(existingKey => { delete nextMeta[existingKey]; });
  const patch = prepareEntityWrite(state, { cdccForecastMeta: nextMeta });
  const changed = !isDeepStrictEqual(rawMeta, patch.cdccForecastMeta);
  if (changed) patch.updatedAt = serverUpdateTime(state);
  return { key, productKey, changeType, user, balanceRows, removedKeys,
    record: patch.cdccForecastMeta[key], changed, patch };
}

function cdccProductMetaReceipt(state, mutation) {
  // Notes/status do not change stock, forecasts or demand. Reuse the balances
  // calculated from the same locked state, also used to enrich the audit.
  const detailSnapshot = buildCdccDetailSnapshotPayload(state, {
    productKey: mutation.productKey, user: mutation.user, balanceRows: mutation.balanceRows
  });
  const record = detailSnapshot?.cdccForecastMeta?.[mutation.key];
  if (!record || String(record.productKey || "") !== mutation.productKey ||
      !isDeepStrictEqual(record, mutation.record)) {
    throw salesApprovalError("CDCC presentation layer did not receive the saved product metadata.", 500);
  }
  return { ok: true, persisted: true, changeType: mutation.changeType, key: mutation.key,
    record, detailSnapshot, updatedAt: state.updatedAt || "", changed: mutation.changed };
}

function filterCdccDashboardMetaMap(map = {}) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  return Object.fromEntries(Object.entries(map).filter(([key]) =>
    Boolean(parseCdccBalanceStatusMetaKey(key) || parseCdccProductNoteMetaKey(key))
  ));
}

function normalizeCdccBalanceStatusRecord(record = {}) {
  const status = record?.status && typeof record.status === "object" ? record.status : {};
  return {
    productKey: String(record?.productKey || ""),
    productName: String(record?.productName || ""),
    periodStart: String(record?.periodStart || ""),
    balancedAt: String(record?.balancedAt || new Date().toISOString()),
    status: {
      type: String(status.type || ""),
      label: String(status.label || "Dư hàng"),
      className: String(status.className || "blue")
    }
  };
}

function normalizeCdccForecastMapForState(map = {}, state = {}, options = {}) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  const aliasMap = cdccSourceForecastAliasMap(state);
  if (!aliasMap.size) return options.adminOnly ? filterAdminCdccForecastMap(map) : { ...map };
  const normalized = {};
  const priorities = new Map();
  Object.entries(map).forEach(([key, value]) => {
    const rawKey = String(key || "");
    if (!rawKey) return;
    if (options.adminOnly && !rawKey.endsWith("::admin")) return;
    const balanceStatus = parseCdccBalanceStatusMetaKey(rawKey);
    if (balanceStatus?.productKey) {
      const canonicalProductKey = aliasMap.get(balanceStatus.productKey) || balanceStatus.productKey;
      const nextKey = cdccBalanceStatusMetaKey(balanceStatus.periodStart, canonicalProductKey);
      normalized[nextKey] = value;
      priorities.set(nextKey, canonicalProductKey === balanceStatus.productKey ? 1 : 0);
      return;
    }
    const productNote = parseCdccProductNoteMetaKey(rawKey);
    if (productNote?.productKey) {
      const canonicalProductKey = aliasMap.get(productNote.productKey) || productNote.productKey;
      const nextKey = cdccProductNoteMetaKey(canonicalProductKey);
      normalized[nextKey] = value;
      priorities.set(nextKey, canonicalProductKey === productNote.productKey ? 1 : 0);
      return;
    }
    const parts = rawKey.split("::");
    if (!parts[0]) return;
    const canonicalProductKey = aliasMap.get(parts[0]) || parts[0];
    parts[0] = canonicalProductKey;
    const nextKey = parts.join("::");
    const priority = canonicalProductKey === String(key).split("::")[0] ? 1 : 0;
    const previousPriority = priorities.has(nextKey) ? priorities.get(nextKey) : -1;
    if (!Object.prototype.hasOwnProperty.call(normalized, nextKey) || priority >= previousPriority) {
      normalized[nextKey] = value;
      priorities.set(nextKey, priority);
    }
  });
  return normalized;
}

function cdccExpectedForecastWrite(payload = {}, state = {}) {
  if (payload?.__cdccPatchMode !== "forecast-only") return null;
  const expectedForecasts = payload.__cdccExpectedForecasts && typeof payload.__cdccExpectedForecasts === "object"
    ? normalizeCdccForecastMapForState(
      filterAdminCdccForecastMap(payload.__cdccExpectedForecasts),
      state,
      { adminOnly: true }
    )
    : null;
  const expectedManualStatuses = payload.__cdccExpectedManualStatuses && typeof payload.__cdccExpectedManualStatuses === "object"
    ? Object.fromEntries(Object.entries(normalizeCdccForecastMapForState(
      payload.__cdccExpectedManualStatuses,
      state
    )).filter(([key]) => Boolean(parseCdccProductNoteMetaKey(key))))
    : null;
  const deletedForecastKeys = Array.isArray(payload.__cdccDeletedForecastKeys)
    ? Object.keys(normalizeCdccForecastMapForState(
      Object.fromEntries(payload.__cdccDeletedForecastKeys
        .filter(key => String(key || "").endsWith("::admin"))
        .map(key => [key, true])),
      state,
      { adminOnly: true }
    ))
    : [];
  return { expectedForecasts, expectedManualStatuses, deletedForecastKeys };
}

function cdccForecastValuesMatch(expected, persisted) {
  if (typeof expected === "number" || typeof persisted === "number") {
    return Number.isFinite(Number(expected)) && Number(expected) === Number(persisted);
  }
  return JSON.stringify(expected) === JSON.stringify(persisted);
}

function assertCdccExpectedForecastWritePersisted(expectation = null, writtenState = {}) {
  if (!expectation) return { verified: false, forecastCount: 0, manualStatusCount: 0, deletedCount: 0 };
  const persistedCdcc = normalizeCdccPayload(writtenState);
  const persistedForecasts = persistedCdcc.cdccForecasts;
  const expectedEntries = expectation.expectedForecasts
    ? Object.entries(expectation.expectedForecasts)
    : [];
  const missingEntry = expectedEntries.find(([key, value]) =>
    !Object.prototype.hasOwnProperty.call(persistedForecasts, key) ||
    !cdccForecastValuesMatch(value, persistedForecasts[key])
  );
  const retainedDeletedKey = expectation.deletedForecastKeys.find(key =>
    Object.prototype.hasOwnProperty.call(persistedForecasts, key)
  );
  const expectedManualStatusEntries = expectation.expectedManualStatuses
    ? Object.entries(expectation.expectedManualStatuses)
    : [];
  const missingManualStatus = expectedManualStatusEntries.find(([key, status]) =>
    String(persistedCdcc.cdccForecastMeta?.[key]?.manualStatus || "") !== String(status || "")
  );
  if (missingEntry || retainedDeletedKey || missingManualStatus) {
    const error = new Error("Dữ liệu dự báo CDCC chưa được ghi đầy đủ. Vui lòng bấm lưu lại trước khi F5.");
    error.statusCode = 422;
    error.details = {
      forecastKey: missingEntry?.[0] || retainedDeletedKey || "",
      manualStatusKey: missingManualStatus?.[0] || ""
    };
    throw error;
  }
  return {
    verified: Boolean(
      expectation.expectedForecasts ||
      expectation.expectedManualStatuses ||
      expectation.deletedForecastKeys.length
    ),
    forecastCount: expectedEntries.length,
    manualStatusCount: expectedManualStatusEntries.length,
    deletedCount: expectation.deletedForecastKeys.length,
    persistedForecasts: Object.fromEntries(expectedEntries.map(([key]) => [
      key,
      persistedForecasts[key]
    ])),
    persistedManualStatuses: Object.fromEntries(expectedManualStatusEntries.map(([key]) => [
      key,
      persistedCdcc.cdccForecastMeta[key]
    ]))
  };
}

async function normalizeCdccWritePayload(payload = {}, stateId = APP_STATE_ID, dbTarget = "main") {
  const state = await readState(stateId, dbTarget);
  if (payload?.__cdccPatchMode !== "forecast-only") {
    const normalizedPayload = normalizeCdccPayload(payload);
    const currentCdcc = normalizeCdccPayload(state);
    normalizedPayload.cdccAssignments = currentCdcc.cdccAssignments;
    normalizedPayload.cdccForecastMeta = {
      ...filterCdccDashboardMetaMap(currentCdcc.cdccForecastMeta),
      ...normalizedPayload.cdccForecastMeta
    };
    const cleanup = buildCdccSourceLifecycleCleanup({ ...state, ...normalizedPayload });
    return { ...normalizedPayload, ...cleanup.patch };
  }
  const currentCdcc = normalizeCdccPayload(state);
  const incomingForecasts = payload.cdccForecasts && typeof payload.cdccForecasts === "object"
    ? normalizeCdccForecastMapForState(filterAdminCdccForecastMap(payload.cdccForecasts), state, { adminOnly: true })
    : null;
  const incomingForecastMeta = payload.cdccForecastMeta && typeof payload.cdccForecastMeta === "object"
    ? normalizeCdccForecastMapForState(payload.cdccForecastMeta, state)
    : null;
  const deletedForecastKeys = Array.isArray(payload.__cdccDeletedForecastKeys)
    ? Object.keys(normalizeCdccForecastMapForState(
      Object.fromEntries(payload.__cdccDeletedForecastKeys
        .filter(key => String(key || "").endsWith("::admin"))
        .map(key => [key, true])),
      state,
      { adminOnly: true }
    ))
    : [];
  const nextForecasts = { ...currentCdcc.cdccForecasts };
  deletedForecastKeys.forEach(key => {
    delete nextForecasts[key];
  });
  Object.assign(nextForecasts, incomingForecasts || {});
  const nextCdcc = {
    cdccConfigs: payload.cdccConfigs && typeof payload.cdccConfigs === "object"
      ? { ...currentCdcc.cdccConfigs, ...payload.cdccConfigs }
      : currentCdcc.cdccConfigs,
    cdccSalesHistory: currentCdcc.cdccSalesHistory,
    cdccForecasts: nextForecasts,
    cdccForecastMeta: incomingForecastMeta ? { ...currentCdcc.cdccForecastMeta, ...incomingForecastMeta } : currentCdcc.cdccForecastMeta,
    cdccAssignments: currentCdcc.cdccAssignments,
    cdccYears: Array.isArray(payload.cdccYears) ? payload.cdccYears : currentCdcc.cdccYears
  };
  const cleanup = buildCdccSourceLifecycleCleanup({ ...state, ...nextCdcc });
  return { ...nextCdcc, ...cleanup.patch };
}

function cdccMapEntryMatchesTarget(key = "", value = null, targetIdentity = new Set(), kind = "generic") {
  const map = { [key]: value };
  if (kind === "forecast") return Object.keys(filterCdccSnapshotMapForTarget(map, targetIdentity)).length === 1;
  return Object.keys(filterCdccGenericMapForTarget(map, targetIdentity)).length === 1;
}

function assertCdccIncomingMapScoped(map = null, targetIdentity = new Set(), kind = "generic") {
  if (!map || typeof map !== "object" || Array.isArray(map)) return;
  const deniedKey = Object.entries(map)
    .find(([key, value]) => !cdccMapEntryMatchesTarget(key, value, targetIdentity, kind))?.[0];
  if (deniedKey) {
    throw salesApprovalError(`Bạn không có quyền chỉnh sửa dòng CDCC ${deniedKey}.`, 403);
  }
}

function replaceCdccScopedMap(current = {}, next = {}, targetIdentity = new Set(), kind = "generic") {
  const retained = Object.fromEntries(Object.entries(current || {})
    .filter(([key, value]) => !cdccMapEntryMatchesTarget(key, value, targetIdentity, kind)));
  const scopedNext = Object.fromEntries(Object.entries(next || {})
    .filter(([key, value]) => cdccMapEntryMatchesTarget(key, value, targetIdentity, kind)));
  return { ...retained, ...scopedNext };
}

async function scopeCdccWritePatchForUser(payload = {}, patch = {}, user = {}, stateId = APP_STATE_ID, dbTarget = "main") {
  if (!cdccUserIsAssignmentRestricted(user)) return patch;
  const state = await readState(stateId, dbTarget);
  const allRows = applyCdccAssignmentsToRows(
    buildCdccSnapshotBalanceRows(state),
    state.cdccAssignments
  );
  const visibleRows = cdccBalanceRowsVisibleToUser(allRows, user, state.cdccAssignments);
  const targetIdentity = cdccSnapshotIdentityForRows(visibleRows);
  const current = normalizeCdccPayload(state);

  assertCdccIncomingMapScoped(payload.cdccConfigs, targetIdentity, "generic");
  assertCdccIncomingMapScoped(payload.cdccForecasts, targetIdentity, "forecast");
  assertCdccIncomingMapScoped(payload.__cdccExpectedForecasts, targetIdentity, "forecast");
  assertCdccIncomingMapScoped(payload.__cdccExpectedManualStatuses, targetIdentity, "forecast");
  assertCdccIncomingMapScoped(payload.cdccForecastMeta, targetIdentity, "forecast");
  if (Array.isArray(payload.__cdccDeletedForecastKeys)) {
    payload.__cdccDeletedForecastKeys.forEach(key => {
      if (!cdccMapEntryMatchesTarget(key, true, targetIdentity, "forecast")) {
        throw salesApprovalError(`Bạn không có quyền xóa forecast CDCC ${key}.`, 403);
      }
    });
  }

  return {
    ...patch,
    cdccConfigs: replaceCdccScopedMap(current.cdccConfigs, patch.cdccConfigs, targetIdentity, "generic"),
    cdccForecasts: replaceCdccScopedMap(current.cdccForecasts, patch.cdccForecasts, targetIdentity, "forecast"),
    cdccForecastMeta: replaceCdccScopedMap(current.cdccForecastMeta, patch.cdccForecastMeta, targetIdentity, "forecast"),
    cdccSalesHistory: current.cdccSalesHistory,
    cdccYears: current.cdccYears
  };
}

// Only browser assets and the three shared calculation modules are public.
const WEB_DIR = path.join(ROOT_DIR, "frontend");
function safeStaticPath(urlPath) {
  const key = urlPath.split("?")[0];
  if (/^\/shared\/(?:npp-stock-balance|xddm-product-rules|xddm-products-query)\.js$/.test(key)) {
    return path.join(ROOT_DIR, key);
  }
  if (!/^\/(?:favicon\.svg|api-config\.js|script\.js|style\.css|admin\/[a-z0-9-]+\.(?:css|js|html))$/.test(key)) return "";
  return path.join(WEB_DIR, key);
}

// Session signatures are local to a server run. This public ID is independent of the key.
const DEMO_BOOT_ID = crypto.randomUUID();
function serveStatic(req, res) {
  const filePath = safeStaticPath(req.url || "/");
  if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  if (filePath === path.join(WEB_DIR, "api-config.js")) {
    res.writeHead(200, { "Content-Type": MIME_TYPES[".js"], "Cache-Control": "no-store" });
    res.end("window.SUPPLYDEMO_BOOT_ID = " + JSON.stringify(DEMO_BOOT_ID) + ";\n" + fs.readFileSync(filePath, "utf8"));
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
}

async function handleApi(req, res) {
  setCors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return true;
  }

  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = requestUrl.pathname;
  const stateId = appStateIdForRequest(req, requestUrl);
  const dbTarget = databaseTargetForRequest(req, requestUrl);

  try {
    await authStore.initialize(stateId, dbTarget);
  } catch {
    sendJson(req, res, 503, { ok: false, error: "Kho tài khoản chưa sẵn sàng. Vui lòng liên hệ Admin." });
    return true;
  }
  // Local sample edition only. Use the seeded identity, never one supplied by a request.
  if (pathname === "/api/demo/open" && req.method === "POST") {
    if (stateId !== "demo" ||
        req.socket.localAddress !== "127.0.0.1" || req.socket.remoteAddress !== "127.0.0.1" ||
        req.headers.origin !== "http://" + req.headers.host || !allowedOrigins().includes(req.headers.origin) ||
        req.headers["x-supply-demo"] !== "open") {
      sendJson(req, res, 403, { ok: false, error: "Chỉ mở được từ bản mẫu trên máy này." });
      return true;
    }
    const state = await readTaskAuthState(stateId, dbTarget);
    const user = state.authUsers.find(u => u.id === "demo-user-admin" &&
      u.username === "demo.admin" && u.role === "admin" && u.active === true);
    if (!user) {
      sendJson(req, res, 403, { ok: false, error: "Tài khoản quản trị mẫu không khả dụng." });
      return true;
    }
    const session = createAuthSessionForUser(user);
    sendJson(req, res, 200, { ok: true, user: safeAuthUserForClient(user),
      sessionToken: session.token, sessionExpiresAt: session.expiresAt });
    return true;
  }
  const dealerPlanSave = pathname === "/api/business-plan/dealer-plan" && req.method === "POST";
  if (dealerPlanSave) req.dealerPlanTiming = require("./dealer-plan-timing").createDealerPlanTiming();
  if (pathname === "/api/crm/workspace" || pathname.startsWith("/api/crm/workspace/")) {
    res.setHeader("Cache-Control", "no-store");
    try {
      const user = salesApprovalUserFromRequest(req, await readTaskAuthState(stateId, dbTarget));
      crmWorkspace.assertUser(user);
      const products = [], store = crmWorkspaceStoreFor(dbTarget);
      if (pathname === "/api/crm/workspace" && req.method === "GET") {
        sendJson(req, res, 200, await store.snapshot(stateId, products, user, requestUrl.searchParams.get("ifRevision") || ""));
      } else if (/^\/api\/crm\/workspace\/(regions|people|retail|territories|territories-batch|archive|restore|permanent-delete)$/.test(pathname) && req.method === "POST") {
        const snapshot = await store.save(stateId, pathname.split("/").pop(), await readJsonPayload(req), products, user);
        broadcastStateUpdated("crm", snapshot.updatedAt);
        sendJson(req, res, 200, snapshot);
      } else throw salesApprovalError("Không tìm thấy thao tác Đánh giá triển khai.", 404);
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }
  if (/^\/api\/task-(drafts|handoffs)(\/|$)/.test(pathname)) {
    res.setHeader("Cache-Control", "no-store");
    try {
      const authState = await readTaskAuthState(stateId, dbTarget);
      const user = salesApprovalUserFromRequest(req, authState);
      taskDrafts.assertUser(user);
      const resolveSource = taskSourceAccess.createResolver({ readBusinessPlan: () => readTaskBusinessPlan(stateId, dbTarget), readCdccRows: () => readTaskCdccRows(stateId, dbTarget), rowId: salesApprovalBusinessRowId });
      if (pathname === "/api/task-drafts/session" && req.method === "GET") {
        sendJson(req, res, 200, { ok: true, user: safeAuthUserForClient(user),
          contexts: taskDrafts.CONTEXTS.filter(label => label !== "Công nợ" || user.role === "admin") });
      } else if (pathname === "/api/task-drafts/participants" && req.method === "GET") {
        taskDrafts.assertUser(user, true);
        sendJson(req, res, 200, { ok: true, accounts: taskDrafts.participantDirectory(authState.authUsers) });
      } else if (pathname === "/api/task-drafts/notifications" && req.method === "GET") {
        sendJson(req, res, 200, { ok: true, ...await taskDraftStore.notifications(stateId, user, resolveSource) });
      } else if (pathname === "/api/task-drafts/notifications/accept" && req.method === "POST") {
        sendJson(req, res, 200, { ok: true, ...await taskDraftStore.acceptNotifications(stateId, await readJsonPayload(req), user, resolveSource) });
      } else if (pathname === "/api/task-drafts/prepared" && req.method === "GET") {
        sendJson(req, res, 200, { ok: true, ...await taskDraftStore.prepared(stateId, user, requestUrl.searchParams.get("ifRevision") || "", resolveSource) });
      } else if (pathname === "/api/task-handoffs" && req.method === "POST") {
        const handoff = await taskDraftStore.createHandoff(stateId, await readJsonPayload(req), user, resolveSource);
        sendJson(req, res, 201, { ok: true, handoff });
      } else if (/^\/api\/task-handoffs\/[^/]+$/.test(pathname) && req.method === "GET") {
        sendJson(req, res, 200, { ok: true, handoff: await taskDraftStore.getHandoff(stateId, pathname.split("/").pop(), user, resolveSource) });
      } else if (pathname === "/api/task-drafts" && req.method === "GET") {
        sendJson(req, res, 200, { ok: true, drafts: await taskDraftStore.list(stateId, user, resolveSource) });
      } else if (pathname === "/api/task-drafts" && req.method === "POST") {
        sendJson(req, res, 200, { ok: true, draft: await taskDraftStore.save(stateId, await readJsonPayload(req), user, resolveSource, authState.authUsers) });
      } else if (/^\/api\/task-drafts\/[^/]+\/(archive|restore|permanent-delete)$/.test(pathname) && req.method === "POST") {
        const parts = pathname.split("/");
        const receipt = await taskDraftStore.lifecycle(stateId, parts[3], await readJsonPayload(req), user, parts[4]);
        sendJson(req, res, 200, { ok: true, ...receipt, snapshot: await taskDraftStore.prepared(stateId, user, "", resolveSource) });
      } else if (/^\/api\/task-drafts\/[^/]+\/actions$/.test(pathname) && req.method === "POST") {
        sendJson(req, res, 200, { ok: true, draft: await taskDraftStore.mutateActions(stateId, pathname.split("/")[3], await readJsonPayload(req), user, "edit", "", resolveSource) });
      } else if (/^\/api\/task-drafts\/[^/]+\/actions\/[^/]+\/(complete|delete)$/.test(pathname) && req.method === "POST") {
        const parts = pathname.split("/");
        sendJson(req, res, 200, { ok: true, draft: await taskDraftStore.mutateActions(stateId, parts[3], await readJsonPayload(req), user, parts[6], parts[5], resolveSource) });
      } else if (/^\/api\/task-drafts\/[^/]+\/result$/.test(pathname) && req.method === "POST") {
        sendJson(req, res, 200, { ok: true, draft: await taskDraftStore.updateResult(stateId, pathname.split("/")[3], await readJsonPayload(req), user, resolveSource) });
      } else if (/^\/api\/task-drafts\/[^/]+$/.test(pathname) && req.method === "GET") {
        sendJson(req, res, 200, { ok: true, draft: await taskDraftStore.get(stateId, pathname.split("/").pop(), user, resolveSource) });
      } else {
        throw salesApprovalError("Không tìm thấy thao tác bản nháp.", 404);
      }
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }
  if (pathname === "/api/receivables" || pathname.startsWith("/api/receivables/")) {
    res.setHeader("Cache-Control", "no-store");
    try {
      const authState = await readNotesModuleState(stateId, dbTarget);
      const user = salesApprovalUserFromRequest(req, authState);
      receivables.assertAdmin(user);
      const writeReceivables = change => receivablesStore.write(stateId, dbTarget, data => ({
        ...change(data), snapshot: receivables.snapshot(data)
      }));
      if (pathname === "/api/receivables/revision" && req.method === "GET") {
        sendJson(req, res, 200, { ok: true, ...await receivablesStore.metadata(stateId, dbTarget) });
      } else if (pathname === "/api/receivables" && req.method === "GET") {
        const data = await receivablesStore.read(stateId, dbTarget);
        sendJson(req, res, 200, { ok: true, ...receivables.snapshot(data) });
      } else if (/^\/api\/receivables\/imports\/history\/[a-zA-Z0-9-]+$/.test(pathname) && req.method === "GET") {
        const data = await receivablesStore.read(stateId, dbTarget);
        const detail = require("./receivables-history").importDetail(data, pathname.split("/").pop());
        sendJson(req, res, 200, { ok: true, detail });
      } else if (pathname === "/api/receivables/imports/preview" && req.method === "POST") {
        const payload = await readJsonPayload(req);
        const data = await receivablesStore.read(stateId, dbTarget);
        const { summary } = receivables.importPlan(data, payload);
        sendJson(req, res, 200, { ok: true, summary, revision: data.revision || 0 });
      } else if (pathname === "/api/receivables/imports" && req.method === "POST") {
        const payload = await readJsonPayload(req);
        const result = await writeReceivables(data => ({ summary: receivables.applyImport(data, payload, user, (data.revision || 0) - 1) }));
        sendJson(req, res, 200, { ok: true, ...result });
      } else if (/^\/api\/receivables\/hospitals\/[a-zA-Z0-9-]+$/.test(pathname) && req.method === "PATCH") {
        const payload = await readJsonPayload(req);
        const result = await writeReceivables(data => ({ record: receivables.updateHospital(data, pathname.split("/").pop(), payload, user) }));
        sendJson(req, res, 200, { ok: true, ...result });
      } else if (pathname === "/api/receivables/invoices/with-customer" && req.method === "POST") {
        const payload = await readJsonPayload(req);
        const result = await writeReceivables(data => receivables.createInvoiceForNewDealer(data, payload, user));
        sendJson(req, res, 201, { ok: true, ...result });
      } else if (/^\/api\/receivables\/archive\/(restore|permanent-delete)$/.test(pathname) && req.method === "POST") {
        const payload = await readJsonPayload(req);
        const result = await writeReceivables(data => ({ summary: receivables.archiveRows(data, payload, user, pathname.split("/").pop()) }));
        sendJson(req, res, 200, { ok: true, ...result });
      } else if (pathname === "/api/receivables/delete-rows" && req.method === "POST") {
        const payload = await readJsonPayload(req);
        const result = await writeReceivables(data => ({ summary: receivables.deleteRows(data, payload, user) }));
        sendJson(req, res, 200, { ok: true, ...result });
      } else {
        const match = pathname.match(/^\/api\/receivables\/(invoices|payments)(?:\/([a-zA-Z0-9-]+))?(?:\/(history))?$/);
        if (match && match[2] && match[3] && req.method === "GET") {
          const data = await receivablesStore.read(stateId, dbTarget);
          sendJson(req, res, 200, { ok: true, history: data.history.filter(event => event.collection === match[1] && event.recordId === match[2]) });
        } else if (match && !match[3] && ((!match[2] && req.method === "POST") || (match[2] && req.method === "PATCH"))) {
          const payload = await readJsonPayload(req);
          const result = await writeReceivables(data => ({ record: receivables.mutate(data, match[1], match[2] || "", payload, user) }));
          sendJson(req, res, match[2] ? 200 : 201, { ok: true, ...result });
        } else {
          sendJson(req, res, 404, { ok: false, error: "Không tìm thấy thao tác Công nợ." });
        }
      }
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }
  if (pathname === "/api/events" && req.method === "GET") {
    openEventStream(req, res);
    return true;
  }

  if (pathname === "/api/health" && req.method === "GET") {
    const payload = {
      ok: true,
      service: "supplydemo-control",
      storage: "file",
      databaseTarget: dbTarget,
      stateId,
      features: {
        aiSalesApprovals: aiSalesApprovalsEnabled(),
        taskPreparedVersion: 1
      },
      time: new Date().toISOString()
    };

    sendJson(req, res, 200, payload);
    return true;
  }

  // Client data routes require a live account, including legacy snapshot/module
  // routes. Login is exempt; health and independently authenticated routes return above.
  // Current account lookup revokes removed users and applies the latest role.
  // Dealer-plan POST authenticates against the locked current authUsers inside
  // its writer. Avoid a redundant account read before that check.
  if (pathname !== "/api/login" && !dealerPlanSave) {
    res.setHeader("Cache-Control", "no-store");
    try {
      const user = salesApprovalUserFromRequest(req, await readTaskAuthState(stateId, dbTarget));
      if ((pathname === "/api/accounts" || (pathname === "/api/auth-users" && req.method !== "GET")) && user.role !== "admin") {
        throw salesApprovalError("Chỉ Admin được quản lý tài khoản.", 403);
      }
    } catch (error) {
      sendApiError(req, res, error);
      return true;
    }
  }

  const activityDetailMatch = pathname.match(/^\/api\/activity-logs\/(\d+)$/);
  const activityDetailBatch = pathname === "/api/activity-logs/details";
  if ((activityDetailMatch || activityDetailBatch) && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      assertActivityAdmin(req, state);
      const requestedIds = activityDetailBatch ? String(requestUrl.searchParams.get("ids") || "").split(",") : [activityDetailMatch[1]];
      if (activityDetailBatch && (requestedIds.length > 12 || requestedIds.some(id =>
        !/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n
      ))) throw salesApprovalError("Chọn từ 1 đến 12 nhật ký hợp lệ để chuẩn bị chi tiết.", 400);
      const ids = [...new Set(requestedIds)];
      const rows = await readFileActivity(stateId, dbTarget);
      const byId = new Map(rows.map(row => [String(row.id), row]));
      const logs = ids.map(id => byId.get(id)).filter(Boolean).map(row => activityLogPayload(row));
      if (!activityDetailBatch && !logs.length) throw salesApprovalError("Không tìm thấy hoạt động.", 404);
      sendJson(req, res, 200, activityDetailBatch
        ? { ok: true, logs, missingIds: ids.filter(id => !byId.has(id)) }
        : { ok: true, log: logs[0] });
      return true;
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/activity-logs" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      assertActivityAdmin(req, state);
      const activityView = String(requestUrl.searchParams.get("view") || "").trim().toLowerCase();
      const snapshotView = activityView === "snapshot";
      const deltaView = activityView === "delta";
      const compactView = snapshotView || deltaView;
      const afterId = String(requestUrl.searchParams.get("afterId") || "0").trim();
      if (deltaView && !/^\d+$/.test(afterId)) throw salesApprovalError("Mốc đồng bộ hoạt động không hợp lệ.", 400);
      const requestedLimit = Number(requestUrl.searchParams.get("limit") || 50);
      const requestedOffset = Number(requestUrl.searchParams.get("offset") || 0);
      const limit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(1, Math.floor(requestedLimit))) : 50;
      const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0;
      sendJson(req, res, 200, taskActivity.filePayload(await readFileActivity(stateId, dbTarget), requestUrl.searchParams, activityLogPayload));
      return true;
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/sales-approvals" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = salesApprovalUserFromRequest(req, state);
      assertSalesApprovalReviewer(user);
      const status = String(requestUrl.searchParams.get("status") || "").trim();
      const approvals = normalizeSalesApprovals(state.salesApprovals)
        .filter(item => !status || String(item.status || "") === status)
        .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
      sendJson(req, res, 200, {
        ok: true,
        approvals: approvals.map(item => salesApprovalPublicRecordWithConsistency(state, item)),
        updatedAt: state.updatedAt || ""
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  const salesApprovalActionMatch = pathname.match(/^\/api\/sales-approvals\/([^/]+)\/(approve|return|reject|rollback|reconcile|delete-record)$/);
  if (salesApprovalActionMatch && req.method === "POST") {
    try {
      const approvalId = decodeURIComponent(salesApprovalActionMatch[1] || "");
      const action = salesApprovalActionMatch[2];
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = salesApprovalUserFromRequest(req, state);
        if (action !== "delete-record") {
          assertSalesApprovalReviewer(user, { rollback: action === "rollback" || action === "reconcile" });
        }
        if (["approve", "return", "reject"].includes(action) && !aiSalesApprovalsEnabled()) {
          throw aiSalesApprovalsDisabledError();
        }
        const approvals = normalizeSalesApprovals(state.salesApprovals);
        const approvalIndex = approvals.findIndex(item => String(item.id || "") === approvalId);
        if (approvalIndex < 0) throw salesApprovalError("Không tìm thấy bản nháp cần xử lý.", 404);
        const approval = approvals[approvalIndex];
        if (action === "delete-record") {
          const tab = normalizeBusinessTabName(approval.target?.tab || "");
          assertSalesRecordDeleter(user, tab);
          salesAccess.assertRow(user, tab, (state.businessPlan?.[tab] || []).find(row => salesApprovalBusinessRowId(row) === approval.target?.rowId));
        }
        const actor = String(user.displayName || user.display || user.username || "").trim();
        const note = action === "delete-record"
          ? "Xóa từ màn Ghi bán."
          : String(payload.note || payload.reason || "").trim();

        if (action === "return" || action === "reject") {
          if (String(approval.status || "") !== "pending_review") {
            throw salesApprovalError("Bản nháp này không còn ở trạng thái chờ duyệt.", 409);
          }
          if (!note) {
            throw salesApprovalError(
              action === "return" ? "Vui lòng nhập nội dung cần AI bổ sung." : "Vui lòng nhập lý do từ chối.",
              422
            );
          }
          const nextApproval = {
            ...approval,
            status: action === "return" ? "returned" : "rejected",
            reviewedBy: actor,
            reviewedAt: new Date().toISOString(),
            reviewNote: note,
            events: [
              ...approval.events,
              salesApprovalEvent(action === "return" ? "returned" : "rejected", actor, note)
            ]
          };
          approvals[approvalIndex] = nextApproval;
          const writtenState = await patchState(
            { salesApprovals: approvals },
            {
              preserveNonEmpty: false,
              requireFresh: true,
              baseUpdatedAt: state.updatedAt || ""
            },
            stateId,
            dbTarget
          );
          return { approval: nextApproval, user, updatedAt: writtenState.updatedAt || "", action };
        }

        if (action === "reconcile") {
          if (String(approval.status || "") !== "approved") {
            throw salesApprovalError("Chỉ có thể đối soát bản ghi AI đang ở trạng thái đã duyệt.", 409);
          }
          if (!note) {
            throw salesApprovalError("Vui lòng nhập lý do xác nhận dữ liệu cũ đã được hoàn tác.", 422);
          }
          const consistency = salesApprovalConsistencyForState(state, approval);
          if (!consistency.canReconcile) {
            throw salesApprovalError(
              "Deal hoặc tồn kho chưa khớp trạng thái trước giao dịch. Không thể tự đánh dấu hoàn tác.",
              409,
              { consistency }
            );
          }
          const now = new Date().toISOString();
          const nextApproval = {
            ...approval,
            status: "rolled_back",
            rolledBackBy: actor,
            rolledBackAt: now,
            rollbackNote: note,
            reconciliation: {
              type: "legacy_sale_record_deleted",
              confirmedBy: actor,
              confirmedAt: now,
              consistency
            },
            events: [
              ...approval.events,
              salesApprovalEvent("reconciled_rollback", actor, note, {
                saleRecordId: approval.applied?.saleRecordId || "",
                consistency
              })
            ]
          };
          approvals[approvalIndex] = nextApproval;
          const writtenState = await patchState(
            { salesApprovals: approvals },
            {
              preserveNonEmpty: false,
              requireFresh: true,
              baseUpdatedAt: state.updatedAt || ""
            },
            stateId,
            dbTarget
          );
          return { approval: nextApproval, user, updatedAt: writtenState.updatedAt || "", action };
        }

        if (action === "approve") {
          if (String(approval.status || "") !== "pending_review") {
            throw salesApprovalError("Bản nháp này không còn ở trạng thái chờ duyệt.", 409);
          }
          if (
            approval.duplicateCheck?.possibleDuplicate &&
            payload.confirmPossibleDuplicate !== true
          ) {
            throw salesApprovalError(
              "Cần xác nhận đây là lần bán mới vì bản nháp có giao dịch tương tự.",
              422,
              {
                duplicateCheck: salesApprovalPublicRecord(approval.duplicateCheck)
              }
            );
          }
          const applied = applyApprovedSalesRecord(state, approval, user, payload.overrides || payload);
          if (!applied.validation.stockRow && payload.confirmNoStock !== true) {
            throw salesApprovalError(
              "Không có lô tồn kho được chọn. Hãy xác nhận duyệt không trừ tồn kho.",
              422,
              {
                validation: {
                  errors: [],
                  warnings: applied.validation.warnings
                }
              }
            );
          }
          const nextApproval = {
            ...approval,
            status: "approved",
            target: {
              tab: applied.validation.tab,
              rowId: applied.validation.rowId,
              resolutionStatus: "resolved"
            },
            needsTargetResolution: false,
            current: {
              deal: applied.beforeDeal,
              stockLot: applied.beforeStock
            },
            base: {
              ...approval.base,
              businessFingerprint: salesApprovalBusinessFingerprint(applied.validation.row),
              inventoryFingerprint: salesApprovalInventoryFingerprint(applied.validation.stockRow)
            },
            proposed: {
              ...approval.proposed,
              soldDate: applied.validation.soldDate,
              quantity: applied.validation.quantity,
              stockRowId: applied.validation.stockRowId,
              note: String(payload.overrides?.note ?? payload.note ?? approval.proposed?.note ?? "").trim()
            },
            validation: {
              valid: true,
              errors: [],
              warnings: applied.validation.warnings,
              checkedAt: applied.validation.checkedAt
            },
            reviewedBy: actor,
            reviewedAt: new Date().toISOString(),
            reviewNote: note,
            applied: {
              saleRecordId: applied.saleRecord.id,
              beforeDeal: applied.beforeDeal,
              afterDeal: applied.afterDeal,
              beforeStock: applied.beforeStock,
              afterStock: applied.afterStock
            },
            events: [
              ...approval.events,
              salesApprovalEvent("approved", actor, note, {
                saleRecordId: applied.saleRecord.id,
                beforeDeal: applied.beforeDeal,
                afterDeal: applied.afterDeal,
                beforeStock: applied.beforeStock,
                afterStock: applied.afterStock
              })
            ]
          };
          approvals[approvalIndex] = nextApproval;
          const now = new Date().toISOString();
          const writtenState = await patchState(
            {
              businessPlan: applied.businessPlan,
              businessPlanUpdatedAt: {
                ...(state.businessPlanUpdatedAt || {}),
                [applied.validation.tab]: now
              },
              inventoryPurchase: applied.inventoryPurchase,
              salesApprovals: approvals
            },
            {
              preserveNonEmpty: false,
              requireFresh: true,
              baseUpdatedAt: state.updatedAt || ""
            },
            stateId,
            dbTarget
          );
          return { approval: nextApproval, user, updatedAt: writtenState.updatedAt || "", action };
        }

        if (String(approval.status || "") !== "approved") {
          throw salesApprovalError(
            action === "delete-record"
              ? "Chỉ có thể xóa ghi nhận bán hàng đã được duyệt."
              : "Chỉ có thể hoàn tác bản nháp đã được duyệt.",
            409
          );
        }
        if (
          action === "delete-record" &&
          String(payload.recordId || "").trim() !== String(approval.applied?.saleRecordId || "").trim()
        ) {
          throw salesApprovalError("Dòng ghi nhận bán hàng không còn khớp với dữ liệu đã duyệt.", 409);
        }
        const tab = normalizeBusinessTabName(approval.target?.tab || "");
        const rowId = String(approval.target?.rowId || "");
        const businessPlan = normalizeBusinessPlanPayload(state.businessPlan);
        const rows = businessPlan[tab] || [];
        const rowIndex = rows.findIndex(item => salesApprovalBusinessRowId(item) === rowId);
        if (rowIndex < 0) throw salesApprovalError("Không còn tìm thấy deal đã được cập nhật.", 409);
        const currentRow = rows[rowIndex];
        const saleRecordId = String(approval.applied?.saleRecordId || "");
        const saleRecords = Array.isArray(currentRow.sales_records) ? currentRow.sales_records : [];
        const saleRecord = saleRecords.find(item => String(item.id || "") === saleRecordId);
        if (!saleRecord) throw salesApprovalError("Dòng ghi nhận bán hàng đã bị thay đổi hoặc xóa.", 409);
        const quantity = toNumber(saleRecord.quantity || saleRecord.sold_quantity);
        const currentDelivered = toNumber(currentRow.delivered_quantity || currentRow.sldb || currentRow.sold_quantity);
        const nextDelivered = Math.max(0, currentDelivered - quantity);
        const targetQuantity = toNumber(currentRow.quantity || currentRow.sltt || currentRow.contract_quantity);
        const nextRow = {
          ...currentRow,
          sales_records: saleRecords.filter(item => String(item.id || "") !== saleRecordId),
          delivered_quantity: nextDelivered,
          sold_quantity: nextDelivered,
          sold_qty: nextDelivered,
          sldb: nextDelivered,
          remaining_quantity: Math.max(0, targetQuantity - nextDelivered),
          slcl: Math.max(0, targetQuantity - nextDelivered),
          updated_at: currentRow.updated_at
        };
        businessPlan[tab] = rows.map((item, index) => index === rowIndex ? nextRow : item);
        const inventoryPurchase = normalizeInventoryPayload(state.inventoryPurchase);
        const stockRowId = String(saleRecord.stock_row_id || approval.proposed?.stockRowId || "");
        if (stockRowId) {
          const stockIndex = inventoryPurchase.stock.findIndex(item => salesApprovalInventoryRowId(item) === stockRowId);
          if (stockIndex < 0) {
            throw salesApprovalError("Không còn tìm thấy lô tồn kho để hoàn lại số lượng.", 409);
          }
          const stockRow = inventoryPurchase.stock[stockIndex];
          inventoryPurchase.stock[stockIndex] = {
            ...stockRow,
            quantity: Math.max(0, toNumber(stockRow.quantity || stockRow.stock_quantity)) + quantity,
            updated_at: stockRow.updated_at
          };
        }
        const deletionFromSaleRecord = action === "delete-record";
        const nextApproval = {
          ...approval,
          status: "rolled_back",
          rolledBackBy: actor,
          rolledBackAt: new Date().toISOString(),
          rollbackNote: note,
          events: [
            ...approval.events,
            salesApprovalEvent(deletionFromSaleRecord ? "sale_record_deleted" : "rolled_back", actor, note, {
              saleRecordId,
              quantity
            })
          ]
        };
        approvals[approvalIndex] = nextApproval;
        const writtenState = await patchState(
          {
            businessPlan,
            businessPlanUpdatedAt: {
              ...(state.businessPlanUpdatedAt || {}),
              [tab]: new Date().toISOString()
            },
            inventoryPurchase,
            salesApprovals: approvals
          },
          {
            preserveNonEmpty: false,
            requireFresh: true,
            baseUpdatedAt: state.updatedAt || ""
          },
          stateId,
          dbTarget
        );
        return { approval: nextApproval, user, updatedAt: writtenState.updatedAt || "", action };
      });
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: mutation.action === "delete-record"
          ? "business_sale_record_deleted"
          : `sales_record_draft_${mutation.action}`,
        moduleName: "sales",
        affectedModules: ["approve", "rollback", "delete-record"].includes(mutation.action)
          ? ["sales", "inventoryPurchase"]
          : ["sales"],
        details: {
          approvalId: mutation.approval?.id || "",
          target: mutation.approval?.target || {},
          proposed: mutation.approval?.proposed || {},
          status: mutation.approval?.status || ""
        }
      });
      broadcastStateUpdated("salesApprovals", mutation.updatedAt);
      if (["approve", "rollback", "delete-record"].includes(mutation.action)) {
        broadcastStateUpdated("businessPlan", mutation.updatedAt);
        broadcastStateUpdated("inventoryPurchase", mutation.updatedAt);
      }
      sendJson(req, res, 200, {
        ok: true,
        approval: salesApprovalPublicRecord(mutation.approval),
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/business-plan/archive-rows" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeArchiveRows("businessPlan", { ...payload, request: req }, stateId, dbTarget));
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: mutation.archiveCollection === "sales" ? "business_deals_archived" : "business_tenders_archived",
        moduleName: mutation.archiveCollection === "sales" ? "sales" : "tenders",
        affectedModules: [mutation.archiveCollection === "sales" ? "sales" : "tenders", "archive"],
        productRecords: mutation.archivedEntries,
        details: {
          tab: mutation.tab,
          rowIds: mutation.archivedRowIds,
          saleRecordIds: mutation.archivedSaleRecordIds,
          archiveRecordIds: mutation.archivedEntries.map(entry => entry.id),
          inventoryChanged: false,
          approvalsChanged: mutation.approvalsChanged
        }
      });
      broadcastStateUpdated("businessPlan", mutation.updatedAt, { clientMutationId: payload.clientMutationId || "" });
      broadcastStateUpdated("archive", mutation.updatedAt);
      if (mutation.approvalsChanged) broadcastStateUpdated("salesApprovals", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        archiveReceiptVersion: 1,
        clientMutationId: payload.clientMutationId || "",
        businessPlanTab: mutation.tab,
        businessPlanSummary: summarizeBusinessPlanPayload(mutation.businessPlan, req.currentAuthUser),
        ...(payload.compact === true ? {} : {
          businessPlan: { [mutation.tab]: mutation.businessPlan[mutation.tab] },
          businessPlanPartialTabs: [mutation.tab], archive: mutation.archive
        }),
        archivedRowIds: mutation.archivedRowIds,
        archivedSaleRecordIds: mutation.archivedSaleRecordIds,
        inventoryChanged: false,
        approvalsChanged: mutation.approvalsChanged,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/inventory/archive-rows" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeArchiveRows("inventoryPurchase", { ...payload, request: req }, stateId, dbTarget));
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: mutation.tab === "purchasePlan" ? "purchase_plan_rows_archived" : "inventory_rows_archived",
        moduleName: "inventoryPurchase",
        affectedModules: ["inventoryPurchase", "archive"],
        productRecords: mutation.archivedEntries,
        details: {
          rowIds: mutation.archivedRowIds,
          tab: mutation.tab,
          archiveRecordIds: mutation.archivedEntries.map(entry => entry.id),
          inventoryChanged: true
        }
      });
      broadcastStateUpdated("inventoryPurchase", mutation.updatedAt, { clientMutationId: payload.clientMutationId || "" });
      broadcastStateUpdated("archive", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        archiveReceiptVersion: 1,
        clientMutationId: payload.clientMutationId || "",
        inventoryPurchaseTab: mutation.tab,
        ...(payload.compact === true ? {} : {
          inventoryPurchase: { [mutation.tab]: mutation.inventoryPurchase[mutation.tab] },
          inventoryPurchasePartialTabs: [mutation.tab], archive: mutation.archive
        }),
        archivedRowIds: mutation.archivedRowIds,
        inventoryChanged: true,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/archive/inventory/restore" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = salesApprovalUserFromRequest(req, state);
        assertInventoryRecordDeleter(user);
        const prepared = prepareArchivedInventoryRestore(
          state,
          payload.archiveId,
          payload.tab || payload.inventoryPurchaseTab || ""
        );
        const writtenState = await patchState(
          {
            inventoryPurchase: prepared.inventoryPurchase,
            archive: prepared.archive
          },
          {
            preserveNonEmpty: false,
            requireFresh: true,
            baseUpdatedAt: state.updatedAt || ""
          },
          stateId,
          dbTarget
        );
        return {
          ...committedMutationData(prepared, writtenState),
          user,
          updatedAt: writtenState.updatedAt || prepared.updatedAt
        };
      });
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: mutation.tab === "purchasePlan"
          ? "purchase_plan_row_restored_from_archive"
          : "inventory_row_restored_from_archive",
        moduleName: "archive",
        affectedModules: ["archive", "inventoryPurchase"],
        productRecords: [mutation.restoredEntry],
        details: {
          archiveRecordId: mutation.restoredEntry.id,
          tab: mutation.tab,
          rowId: mutation.restoredRowId,
          inventoryChanged: true
        }
      });
      broadcastStateUpdated("inventoryPurchase", mutation.updatedAt);
      broadcastStateUpdated("archive", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        inventoryPurchase: {
          [mutation.tab]: mutation.inventoryPurchase[mutation.tab]
        },
        inventoryPurchaseTab: mutation.tab,
        inventoryPurchasePartialTabs: [mutation.tab],
        archive: mutation.archive,
        restoredArchiveId: mutation.restoredEntry.id,
        restoredRowId: mutation.restoredRowId,
        inventoryChanged: true,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/archive/inventory/permanent-delete" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = salesApprovalUserFromRequest(req, state);
        assertArchivePermanentDeleter(user);
        assertInventoryRecordDeleter(user);
        const prepared = prepareArchivedInventoryPermanentDeletion(
          state,
          payload.archiveId,
          payload.tab || payload.inventoryPurchaseTab || ""
        );
        const patch = { archive: prepared.archive };
        const deletedRowId = archivedInventoryRecordId(prepared.deletedEntry);
        if (prepared.tab === "stock" && deletedRowId) {
          patch.permanentlyDeletedStockRowIds = [...new Set([
            ...(state.permanentlyDeletedStockRowIds || []), deletedRowId
          ])];
        }
        const writtenState = await patchState(
          patch,
          {
            preserveNonEmpty: false,
            requireFresh: true,
            baseUpdatedAt: state.updatedAt || ""
          },
          stateId,
          dbTarget
        );
        return {
          ...committedMutationData(prepared, writtenState),
          user,
          updatedAt: writtenState.updatedAt || prepared.updatedAt
        };
      });
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: mutation.tab === "purchasePlan"
          ? "archived_purchase_plan_row_permanently_deleted"
          : "archived_inventory_row_permanently_deleted",
        moduleName: "archive",
        productRecords: [mutation.deletedEntry],
        details: {
          archiveRecordId: mutation.deletedEntry.id,
          tab: mutation.tab,
          rowId: archivedInventoryRecordId(mutation.deletedEntry),
          inventoryChanged: false
        }
      });
      broadcastStateUpdated("archive", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        archive: mutation.archive,
        inventoryPurchaseTab: mutation.tab,
        permanentlyDeletedArchiveId: mutation.deletedEntry.id,
        inventoryChanged: false,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/archive/restore" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = salesApprovalUserFromRequest(req, state);
        const prepared = prepareArchivedBusinessRestore(state, payload.archiveId, user);
        assertBusinessArchiveWriter(user, prepared.tab);
        salesAccess.assertRow(user, prepared.tab, prepared.restoredEntry.record);
        const writtenState = await patchState(
          {
            businessPlan: prepared.businessPlan,
            businessPlanUpdatedAt: {
              ...(state.businessPlanUpdatedAt || {}),
              [prepared.tab]: prepared.updatedAt
            },
            archive: prepared.archive,
            salesApprovals: prepared.salesApprovals
          },
          {
            preserveNonEmpty: false,
            requireFresh: true,
            baseUpdatedAt: state.updatedAt || ""
          },
          stateId,
          dbTarget
        );
        return {
          ...committedMutationData(prepared, writtenState),
          user,
          updatedAt: writtenState.updatedAt || prepared.updatedAt
        };
      });
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: mutation.archiveCollection === "sales"
          ? "business_deal_restored_from_archive"
          : "business_tender_restored_from_archive",
        moduleName: "archive",
        affectedModules: ["archive", mutation.archiveCollection === "sales" ? "sales" : "tenders"],
        productRecords: [mutation.restoredEntry],
        details: {
          archiveRecordId: mutation.restoredEntry.id,
          tab: mutation.tab,
          rowId: mutation.restoredRowId,
          inventoryChanged: false,
          approvalsChanged: mutation.approvalsChanged
        }
      });
      broadcastStateUpdated("businessPlan", mutation.updatedAt);
      broadcastStateUpdated("archive", mutation.updatedAt);
      if (mutation.approvalsChanged) broadcastStateUpdated("salesApprovals", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        businessPlan: {
          [mutation.tab]: mutation.businessPlan[mutation.tab]
        },
        businessPlanSummary: summarizeBusinessPlanPayload(mutation.businessPlan, req.currentAuthUser),
        businessPlanTab: mutation.tab,
        businessPlanPartialTabs: [mutation.tab],
        archive: mutation.archive,
        restoredArchiveId: mutation.restoredEntry.id,
        restoredRowId: mutation.restoredRowId,
        inventoryChanged: false,
        approvalsChanged: mutation.approvalsChanged,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/archive/permanent-delete" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = salesApprovalUserFromRequest(req, state);
        assertArchivePermanentDeleter(user);
        const prepared = prepareArchivedBusinessPermanentDeletion(state, payload.archiveId);
        assertBusinessArchiveWriter(user, prepared.deletedEntry.source_tab);
        salesAccess.assertRow(user, prepared.deletedEntry.source_tab, prepared.deletedEntry.record);
        const writtenState = await patchState(
          {
            archive: prepared.archive,
            salesApprovals: prepared.salesApprovals
          },
          {
            preserveNonEmpty: false,
            requireFresh: true,
            baseUpdatedAt: state.updatedAt || ""
          },
          stateId,
          dbTarget
        );
        return {
          ...committedMutationData(prepared, writtenState),
          user,
          updatedAt: writtenState.updatedAt || prepared.updatedAt
        };
      });
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: mutation.archiveCollection === "sales"
          ? "archived_business_deal_permanently_deleted"
          : "archived_business_tender_permanently_deleted",
        moduleName: "archive",
        productRecords: [mutation.deletedEntry],
        details: {
          archiveRecordId: mutation.deletedEntry.id,
          tab: mutation.deletedEntry.source_tab,
          rowId: archivedBusinessRecordId(mutation.deletedEntry),
          saleRecordIds: mutation.deletedSaleRecordIds,
          deletedApprovalIds: mutation.deletedApprovalIds,
          inventoryChanged: false
        }
      });
      broadcastStateUpdated("archive", mutation.updatedAt);
      if (mutation.approvalsChanged) broadcastStateUpdated("salesApprovals", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        archive: mutation.archive,
        permanentlyDeletedArchiveId: mutation.deletedEntry.id,
        deletedSaleRecordIds: mutation.deletedSaleRecordIds,
        deletedApprovalIds: mutation.deletedApprovalIds,
        inventoryChanged: false,
        approvalsChanged: mutation.approvalsChanged,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/business-plan/delete-rows" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = salesApprovalUserFromRequest(req, state);
        assertSalesRecordDeleter(user);
        const requestedTab = normalizeBusinessTabName(payload.tab || payload.businessPlanTab || "");
        if (BUSINESS_RECORD_KEYS.includes(requestedTab)) {
          throw salesApprovalError(
            "Dòng Bán hàng/Thầu chỉ được chuyển vào Lưu trữ. Chỉ xóa vĩnh viễn từ module Lưu trữ.",
            409
          );
        }
        const prepared = prepareBusinessRowsDeletion(
          state,
          requestedTab,
          payload.rowIds,
          user
        );
        const writtenState = await patchState(
          {
            businessPlan: prepared.businessPlan,
            businessPlanUpdatedAt: {
              ...(state.businessPlanUpdatedAt || {}),
              [prepared.tab]: prepared.updatedAt
            },
            inventoryPurchase: prepared.inventoryPurchase,
            salesApprovals: prepared.salesApprovals
          },
          {
            preserveNonEmpty: false,
            requireFresh: true,
            baseUpdatedAt: state.updatedAt || ""
          },
          stateId,
          dbTarget
        );
        return {
          ...committedMutationData(prepared, writtenState),
          user,
          updatedAt: writtenState.updatedAt || prepared.updatedAt
        };
      });
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: "business_deals_deleted",
        moduleName: "tenders",
        affectedModules: mutation.inventoryChanged ? ["tenders", "inventoryPurchase"] : ["tenders"],
        details: {
          tab: mutation.tab,
          rowIds: mutation.deletedRowIds,
          saleRecordIds: mutation.deletedSaleRecordIds,
          inventoryRestored: mutation.inventoryChanged,
          restoredStockRowIds: mutation.restoredStockRowIds,
          recoveredStockRowIds: mutation.recoveredStockRowIds,
          inventoryWarnings: mutation.inventoryWarnings,
          approvalsRolledBack: mutation.approvalsChanged
        }
      });
      broadcastStateUpdated("businessPlan", mutation.updatedAt);
      if (mutation.inventoryChanged) broadcastStateUpdated("inventoryPurchase", mutation.updatedAt);
      if (mutation.approvalsChanged) broadcastStateUpdated("salesApprovals", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        businessPlan: {
          [mutation.tab]: mutation.businessPlan[mutation.tab]
        },
        businessPlanSummary: summarizeBusinessPlanPayload(mutation.businessPlan, req.currentAuthUser),
        businessPlanTab: mutation.tab,
        businessPlanPartialTabs: [mutation.tab],
        deletedRowIds: mutation.deletedRowIds,
        deletedSaleRecordIds: mutation.deletedSaleRecordIds,
        inventoryChanged: mutation.inventoryChanged,
        approvalsChanged: mutation.approvalsChanged,
        recoveredStockRowIds: mutation.recoveredStockRowIds,
        inventoryWarnings: mutation.inventoryWarnings,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/notes" && req.method === "GET") {
    try {
      const state = await readNotesModuleState(stateId, dbTarget);
      const user = salesApprovalUserFromRequest(req, state);
      const notes = normalizeNotes(state.notes)
        .sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
      const revision = notesRevision(notes);
      const ifRevision = String(requestUrl.searchParams.get("ifRevision") || "").trim();
      sendJson(req, res, 200, {
        ok: true,
        ...(ifRevision && ifRevision === revision ? { notModified: true } : { notes }),
        revision,
        canEdit: String(user.role || "").trim().toLowerCase() === "admin",
        updatedAt: state.updatedAt || ""
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/notes" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = assertNotesAdmin(salesApprovalUserFromRequest(req, state));
        const fields = notePayloadFields(payload);
        const now = new Date().toISOString();
        const note = {
          id: `note-${crypto.randomUUID()}`,
          ...fields,
          createdAt: now,
          updatedAt: now,
          createdBy: String(user.username || ""),
          updatedBy: String(user.username || "")
        };
        const notes = [...normalizeNotes(state.notes), note];
        const writtenState = await patchState(
          { notes },
          { preserveNonEmpty: false },
          stateId,
          dbTarget
        );
        return {
          note: writtenState.notes.find(item => item.id === note.id),
          revision: notesRevision(writtenState.notes),
          updatedAt: writtenState.updatedAt || now
        };
      });
      sendJson(req, res, 201, { ok: true, ...mutation, clientMutationId });
      broadcastStateUpdated("notes", mutation.updatedAt, {
        ...(clientMutationId ? { clientMutationId } : {})
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  const noteDetailMatch = pathname.match(/^\/api\/notes\/([^/]+)$/);
  if (noteDetailMatch && req.method === "PATCH") {
    try {
      const noteId = decodeURIComponent(noteDetailMatch[1] || "");
      const payload = await readJsonPayload(req);
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = assertNotesAdmin(salesApprovalUserFromRequest(req, state));
        const notes = normalizeNotes(state.notes);
        const noteIndex = notes.findIndex(note => note.id === noteId);
        if (noteIndex < 0) throw salesApprovalError("Không tìm thấy ghi chú cần điều chỉnh.", 404);
        const fields = notePayloadFields(payload);
        const now = new Date().toISOString();
        const note = {
          ...notes[noteIndex],
          ...fields,
          updatedAt: notes[noteIndex].updatedAt,
          updatedBy: String(user.username || "")
        };
        notes[noteIndex] = note;
        const writtenState = await patchState(
          { notes },
          { preserveNonEmpty: false },
          stateId,
          dbTarget
        );
        return {
          note: writtenState.notes.find(item => item.id === note.id),
          revision: notesRevision(writtenState.notes),
          updatedAt: writtenState.updatedAt || now
        };
      });
      sendJson(req, res, 200, { ok: true, ...mutation, clientMutationId });
      broadcastStateUpdated("notes", mutation.updatedAt, {
        ...(clientMutationId ? { clientMutationId } : {})
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (noteDetailMatch && req.method === "DELETE") {
    try {
      const noteId = decodeURIComponent(noteDetailMatch[1] || "");
      const clientMutationId = String(requestUrl.searchParams.get("clientMutationId") || "").trim().slice(0, 160);
      const compactResponse = requestUrl.searchParams.get("compact") === "1";
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = assertNotesAdmin(salesApprovalUserFromRequest(req, state));
        const prepared = prepareNoteArchive(state, noteId, user);
        const writtenState = await patchState(
          { notes: prepared.notes, archive: prepared.archive },
          {
            preserveNonEmpty: false,
            requireFresh: true,
            baseUpdatedAt: state.updatedAt || ""
          },
          stateId,
          dbTarget
        );
        return {
          ...committedMutationData(prepared, writtenState),
          user,
          updatedAt: writtenState.updatedAt || prepared.updatedAt
        };
      });
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: "note_archived",
        moduleName: "notes",
        productRecords: [mutation.note],
        affectedModules: ["notes", "archive"],
        details: {
          noteId: mutation.note.id,
          archiveRecordId: mutation.archiveEntry.id
        }
      });
      broadcastStateUpdated("notes", mutation.updatedAt, {
        ...(clientMutationId ? { clientMutationId } : {})
      });
      broadcastStateUpdated("archive", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        ...(!compactResponse ? { notes: mutation.notes, archive: mutation.archive } : {}),
        archivedNoteId: mutation.note.id,
        archiveEntry: mutation.archiveEntry,
        revision: notesRevision(mutation.notes),
        clientMutationId,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/archive/notes/restore" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = assertNotesAdmin(salesApprovalUserFromRequest(req, state));
        const prepared = prepareArchivedNoteRestore(state, payload.archiveId);
        const writtenState = await patchState(
          { notes: prepared.notes, archive: prepared.archive },
          {
            preserveNonEmpty: false,
            requireFresh: true,
            baseUpdatedAt: state.updatedAt || ""
          },
          stateId,
          dbTarget
        );
        return {
          ...committedMutationData(prepared, writtenState),
          user,
          updatedAt: writtenState.updatedAt || prepared.updatedAt
        };
      });
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: "note_restored_from_archive",
        moduleName: "archive",
        productRecords: [mutation.restoredNote],
        affectedModules: ["archive", "notes"],
        details: {
          noteId: mutation.restoredNote.id,
          archiveRecordId: mutation.restoredEntry.id
        }
      });
      broadcastStateUpdated("notes", mutation.updatedAt);
      broadcastStateUpdated("archive", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        notes: mutation.notes,
        archive: mutation.archive,
        restoredArchiveId: mutation.restoredEntry.id,
        restoredNote: mutation.restoredNote,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/archive/notes/permanent-delete" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = assertNotesAdmin(salesApprovalUserFromRequest(req, state));
        const prepared = prepareArchivedNotePermanentDeletion(state, payload.archiveId);
        const writtenState = await patchState(
          { archive: prepared.archive },
          {
            preserveNonEmpty: false,
            requireFresh: true,
            baseUpdatedAt: state.updatedAt || ""
          },
          stateId,
          dbTarget
        );
        return {
          ...committedMutationData(prepared, writtenState),
          user,
          updatedAt: writtenState.updatedAt || prepared.updatedAt
        };
      });
      await writeAgentAccessAudit({
        dbTarget,
        stateId,
        actor: String(mutation.user?.username || "unknown"),
        action: "archived_note_permanently_deleted",
        moduleName: "archive",
        productRecords: [mutation.deletedEntry],
        affectedModules: ["archive"],
        details: {
          noteId: mutation.deletedEntry.source_row_id || mutation.deletedEntry.record?.id || "",
          archiveRecordId: mutation.deletedEntry.id
        }
      });
      broadcastStateUpdated("archive", mutation.updatedAt);
      sendJson(req, res, 200, {
        ok: true,
        archive: mutation.archive,
        permanentlyDeletedArchiveId: mutation.deletedEntry.id,
        updatedAt: mutation.updatedAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/state" && req.method === "GET") {
    sendJson(req, res, 200, await readClientState(req, stateId, dbTarget));
    return true;
  }

  if (pathname === "/api/products/source-summary" && req.method === "GET") {
    const state = await readState(stateId, dbTarget);
    sendJson(req, res, 200, buildProductSourceSummary(state, { stateId, dbTarget }));
    return true;
  }

  if (pathname === "/api/products" && req.method === "GET") {
    const state = await readState(stateId, dbTarget);
    sendJson(req, res, 200, { products: state.products, updatedAt: state.updatedAt || "" });
    return true;
  }

  if (pathname === "/api/business-summary" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = salesApprovalUserFromRequest(req, state);
      assertBusinessSummaryUser(user);
      sendJson(req, res, 200, buildBusinessSummary(scopeBusinessPayload(state, user), {
        month: requestUrl.searchParams.get("month") || "",
        day: requestUrl.searchParams.get("day") || "",
        basis: requestUrl.searchParams.get("basis") || "sold"
      }));
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/business-plan/prepared" && req.method === "GET") {
    try {
      const payload = await businessPreparedLayer.read(req, {
        stateId, dbTarget, ifRevision: requestUrl.searchParams.get("ifRevision") || ""
      });
      sendJson(req, res, 200, payload);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/business-plan/tab" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = businessPlanUserFromRequest(req, state);
      const tab = assertBusinessPlanTabReadableByUser(requestUrl.searchParams.get("tab") || "", user);
      const businessPlan = businessPlanReadableByUser(state.businessPlan, user);
      const rows = businessPlan[tab] || [];
      const saleRecordRowId = requestUrl.searchParams.get("saleRecordRowId");
      const lotStatuses = saleRecordRowId && SALES_APPROVAL_TABS.has(tab)
        ? await businessSaleRecordLotStatuses(state, rows.find(row => salesApprovalBusinessRowId(row) === saleRecordRowId), stateId, dbTarget)
        : null;
      sendJson(req, res, 200, {
        businessPlan: { [tab]: rows },
        ...(lotStatuses ? { saleRecordLotStatuses: lotStatuses } : {}),
        businessPlanSummary: summarizeBusinessPlanPayload(businessPlan, req.currentAuthUser),
        businessPlanTab: tab,
        businessPlanPartialTabs: [tab],
        updatedAt: state.updatedAt || ""
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/business-plan" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = businessPlanUserFromRequest(req, state);
      const businessPlan = businessPlanReadableByUser(state.businessPlan, user);
      sendJson(req, res, 200, {
        businessPlan,
        businessPlanSummary: summarizeBusinessPlanPayload(businessPlan, req.currentAuthUser),
        updatedAt: state.updatedAt || ""
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/archive" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      salesApprovalUserFromRequest(req, state);
      sendJson(req, res, 200, {
        archive: normalizeArchivePayload(state.archive),
        updatedAt: state.updatedAt || ""
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/inventory/stock-history" && req.method === "GET") {
    try {
      sendJson(req, res, 200, await readStockHistory(req, {
        stateId, dbTarget, rowId: requestUrl.searchParams.get("rowId") || ""
      }));
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/inventory/prepared" && req.method === "GET") {
    try {
      sendJson(req, res, 200, await inventoryPreparedLayer.read(req, {
        stateId, dbTarget, ifRevision: requestUrl.searchParams.get("ifRevision") || ""
      }));
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/inventory/tab" && req.method === "GET") {
    const tab = normalizeInventoryTabName(requestUrl.searchParams.get("tab") || "");
    sendJson(req, res, 200, await readInventoryTabState(tab, stateId, dbTarget));
    return true;
  }

  if (pathname === "/api/inventory" && req.method === "GET") {
    sendJson(req, res, 200, await readInventoryState(stateId, dbTarget));
    return true;
  }

  if (pathname === "/api/settings/import-logs" && req.method === "GET") {
    const state = await readState(stateId, dbTarget);
    sendJson(req, res, 200, { settingsImportLogs: state.settingsImportLogs, updatedAt: state.updatedAt || "" });
    return true;
  }

  if (pathname === "/api/cdcc" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = assertCdccViewUser(cdccUserFromRequest(req, state));
      sendJson(req, res, 200, {
        ...buildCdccPayloadForUser(state, user),
        updatedAt: state.updatedAt || ""
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/cdcc/detail-snapshot" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = assertCdccViewUser(cdccUserFromRequest(req, state));
      const payload = buildCdccDetailSnapshotPayload(state, {
        productKey: requestUrl.searchParams.get("product") || "",
        user
      });
      if (!payload) {
        sendJson(req, res, 404, { error: "CDCC detail product not found.", updatedAt: state.updatedAt || "" });
        return true;
      }
      sendJson(req, res, 200, payload);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/cdcc/snapshot" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = assertCdccViewUser(cdccUserFromRequest(req, state));
      const view = String(requestUrl.searchParams.get("view") || "").trim().toLowerCase();
      sendJson(req, res, 200, buildCdccSnapshotPayload(state, { view, stateId, dbTarget, user }));
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/cdcc/features" && req.method === "GET") {
    const state = await readState(stateId, dbTarget);
    sendJson(req, res, 200, { forecastOnly: true, updatedAt: state.updatedAt || "" });
    return true;
  }

  if (pathname === "/api/accounts") {
    try {
      const authorize = (request, state) => accountManagement.assertAdmin(salesApprovalUserFromRequest(request, state));
      if (req.method === "GET") {
        const state = await authStore.snapshot(stateId, dbTarget);
        sendJson(req, res, 200, accountManagement.snapshot(state, authorize(req, state), AUTH_SESSION_SECRET));
      } else if (req.method === "POST") {
        const payload = await readJsonPayload(req);
        const mutation = await authStore.replace(state => accountManagement.command(payload, state, AUTH_SESSION_SECRET), req, stateId, dbTarget,
          { authorize, validate: accountManagement.validate });
        await writeStateMutationAudit({ beforeState: { authUsers: mutation.beforeUsers }, afterState: { authUsers: mutation.users },
          moduleNames: ["authUsers"], stateId, dbTarget });
        const state = { authUsers: mutation.users, authDeletedUsernames: mutation.authDeletedUsernames };
        // Authorization was checked under the write lock. A successful self
        // reset has already revoked this request's token; still acknowledge it.
        const actor = authorize(req, { authUsers: mutation.beforeUsers });
        const requireRelogin = payload.action === "change_password" &&
          String(payload.username || "").trim().toLowerCase() === actor.username;
        sendJson(req, res, 200, { ...accountManagement.snapshot(state, actor, AUTH_SESSION_SECRET), requireRelogin });
        broadcastStateUpdated("authUsers", mutation.updatedAt);
      } else sendJson(req, res, 405, { error: "Phương thức không được hỗ trợ." });
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/auth-users" && req.method === "GET") {
    const state = await readState(stateId, dbTarget);
    sendJson(req, res, 200, { authUsers: safeAuthUsersForClient(state.authUsers), updatedAt: state.updatedAt || "" });
    return true;
  }

  if (pathname === "/api/xddm/products" && req.method === "GET") {
    const state = await readState(stateId, dbTarget);
    const xddmDemo = normalizeXddmDemoPayload(state.xddmDemo);
    const view = String(requestUrl.searchParams.get("view") || "").trim().toLowerCase();
    if (view === "summary") {
      const queryOptions = {
        offset: requestUrl.searchParams.get("offset"),
        limit: requestUrl.searchParams.get("limit"),
        search: requestUrl.searchParams.get("search"),
        productType: requestUrl.searchParams.get("productType"),
        activeIngredient: requestUrl.searchParams.get("activeIngredient"),
        tt40Group: requestUrl.searchParams.get("tt40Group")
      };
      const cacheKey = xddmProductsPayloadCacheKey(state, {
        ...queryOptions,
        view,
        stateId,
        dbTarget
      });
      const cachedPayload = xddmProductsPayloadCache.get(cacheKey);
      const payload = cachedPayload || (() => {
        const summaryPage = buildXddmProductsSummary(xddmDemo.customProducts, queryOptions);
        return rememberXddmProductsPayload(cacheKey, {
          products: summaryPage.rows,
          summaryPage,
          updatedAt: state.updatedAt || ""
        });
      })();
      sendJson(req, res, 200, payload);
      return true;
    }
    if (view === "lookup") {
      const cacheKey = xddmProductsPayloadCacheKey(state, { view, stateId, dbTarget });
      const payload = xddmProductsPayloadCache.get(cacheKey) || rememberXddmProductsPayload(cacheKey, {
        products: buildXddmProductsLookup(xddmDemo.customProducts),
        lookupOnly: true,
        updatedAt: state.updatedAt || ""
      });
      sendJson(req, res, 200, payload);
      return true;
    }
    sendJson(req, res, 200, {
      products: xddmDemo.customProducts,
      updatedAt: state.updatedAt || ""
    });
    return true;
  }

  if (pathname === "/api/xddm/products" && req.method === "POST") {
    try {
      const state = await readState(stateId, dbTarget);
      assertXddmWriteUser(xddmUserFromRequest(req, state));
      const payload = await readJsonPayload(req);
      const product = normalizeXddmCustomProduct(payload.product || payload);
      if (!product.brand_name) {
        const error = new Error("Nhập tên biệt dược trước khi lưu.");
        error.statusCode = 400;
        throw error;
      }
      const xddmDemo = normalizeXddmDemoPayload(state.xddmDemo);
      const productKey = sourceProductExactKey(product.brand_name);
      const existingNames = xddmDemo.customProducts
        .map(item => item.brand_name || item.standard_name || item.product_name);
      if (existingNames.some(name => sourceProductExactKey(name) === productKey)) {
        const error = new Error(`${product.brand_name} đã có trong Danh mục SP cơ sở.`);
        error.statusCode = 409;
        throw error;
      }
      const nextDemo = {
        ...xddmDemo,
        customProducts: [...xddmDemo.customProducts, product]
      };
      const writtenState = await patchState({ xddmDemo: nextDemo }, { preserveNonEmpty: false }, stateId, dbTarget);
      const writtenDemo = normalizeXddmDemoPayload(writtenState.xddmDemo);
      sendJson(req, res, 200, {
        product,
        products: writtenDemo.customProducts,
        updatedAt: writtenState.updatedAt || ""
      });
      broadcastStateUpdated("xddm", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/xddm/products" && req.method === "PUT") {
    try {
      const state = await readState(stateId, dbTarget);
      assertXddmWriteUser(xddmUserFromRequest(req, state));
      const payload = await readJsonPayload(req);
      const requestedProduct = payload.product && typeof payload.product === "object" ? payload.product : payload;
      const productId = String(requestedProduct.id || "").trim();
      if (!productId) {
        const error = new Error("Thiếu ID sản phẩm cần điều chỉnh.");
        error.statusCode = 400;
        throw error;
      }
      const xddmDemo = normalizeXddmDemoPayload(state.xddmDemo);
      const currentIndex = xddmDemo.customProducts.findIndex(item => String(item.id || "").trim() === productId);
      if (currentIndex < 0) {
        const error = new Error("Không tìm thấy sản phẩm XDDM cần điều chỉnh.");
        error.statusCode = 404;
        throw error;
      }
      const currentProduct = xddmDemo.customProducts[currentIndex];
      const product = normalizeXddmCustomProduct({
        ...currentProduct,
        ...requestedProduct,
        id: productId,
        createdAt: currentProduct.createdAt
      });
      if (!product.brand_name) {
        const error = new Error("Tên biệt dược không được để trống.");
        error.statusCode = 400;
        throw error;
      }
      const productKey = sourceProductExactKey(product.brand_name);
      const duplicate = xddmDemo.customProducts.some((item, index) =>
        index !== currentIndex &&
        sourceProductExactKey(item.brand_name || item.standard_name || item.product_name) === productKey
      );
      if (duplicate) {
        const error = new Error(`${product.brand_name} đã có trong Danh mục SP cơ sở.`);
        error.statusCode = 409;
        throw error;
      }
      const nextProducts = xddmDemo.customProducts.map((item, index) => index === currentIndex ? product : item);
      const syncResult = syncXddmBaseProductIntoDemo(xddmDemo, currentProduct, product);
      const writtenState = await patchState({
        xddmDemo: {
          ...syncResult.xddmDemo,
          customProducts: nextProducts
        }
      }, { preserveNonEmpty: false }, stateId, dbTarget);
      const writtenDemo = normalizeXddmDemoPayload(writtenState.xddmDemo);
      sendJson(req, res, 200, {
        product,
        products: writtenDemo.customProducts,
        syncedRowsCount: syncResult.stats.rows,
        syncedCatalogsCount: syncResult.stats.catalogs,
        syncedHospitalsCount: syncResult.stats.hospitals,
        updatedAt: writtenState.updatedAt || ""
      });
      broadcastStateUpdated("xddm", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/xddm/products" && req.method === "DELETE") {
    try {
      const state = await readState(stateId, dbTarget);
      assertXddmWriteUser(xddmUserFromRequest(req, state));
      const payload = await readJsonPayload(req);
      const productIds = new Set((Array.isArray(payload.productIds) ? payload.productIds : [])
        .map(value => String(value || "").trim())
        .filter(Boolean));
      if (!productIds.size) {
        const error = new Error("Chọn ít nhất một sản phẩm XDDM để xóa.");
        error.statusCode = 400;
        throw error;
      }
      const xddmDemo = normalizeXddmDemoPayload(state.xddmDemo);
      const remainingProducts = xddmDemo.customProducts.filter(product => !productIds.has(String(product.id || "").trim()));
      if (remainingProducts.length === xddmDemo.customProducts.length) {
        const error = new Error("Không tìm thấy sản phẩm XDDM đã chọn.");
        error.statusCode = 404;
        throw error;
      }
      const writtenState = await patchState({
        xddmDemo: {
          ...xddmDemo,
          customProducts: remainingProducts
        }
      }, { preserveNonEmpty: false }, stateId, dbTarget);
      const writtenDemo = normalizeXddmDemoPayload(writtenState.xddmDemo);
      sendJson(req, res, 200, {
        products: writtenDemo.customProducts,
        deletedCount: xddmDemo.customProducts.length - remainingProducts.length,
        updatedAt: writtenState.updatedAt || ""
      });
      broadcastStateUpdated("xddm", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/xddm/notifications" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = assertXddmNotificationUser(xddmUserFromRequest(req, state));
      const notifications = normalizeXddmNotifications(state.xddmNotifications)
        .filter(item => xddmNotificationTargetsUser(item, user))
        .filter(item => !item.readAt)
        .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
      sendJson(req, res, 200, {
        notifications,
        unreadCount: notifications.length,
        updatedAt: state.updatedAt || ""
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/xddm/notifications/read" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const state = await readState(stateId, dbTarget);
      const user = assertXddmNotificationUser(xddmUserFromRequest(req, state));
      const requestedIds = new Set((Array.isArray(payload.ids) ? payload.ids : [payload.id])
        .map(id => String(id || "").trim())
        .filter(Boolean));
      if (payload.all !== true && !requestedIds.size) {
        const error = new Error("Chọn ít nhất một thông báo cần xử lý.");
        error.statusCode = 400;
        throw error;
      }
      const readAt = new Date().toISOString();
      const currentNotifications = normalizeXddmNotifications(state.xddmNotifications);
      const selectedNotifications = currentNotifications.filter(item => {
        const targeted = xddmNotificationTargetsUser(item, user);
        const selected = payload.all === true || requestedIds.has(item.id);
        return targeted && selected && !item.readAt;
      });
      const readNotifications = currentNotifications.map(item => (
        selectedNotifications.some(selected => selected.id === item.id)
          ? { ...item, readAt }
          : item
      ));
      const existingApprovalIds = new Set(currentNotifications
        .filter(item => item.type === "action_approved")
        .map(item => item.originalNotificationId)
        .filter(Boolean));
      const approvalNotifications = String(user.role || "").trim().toLowerCase() === "manager_xddm"
        ? selectedNotifications
            .filter(item => ["action_created", "action_completed"].includes(item.type))
            .filter(item => item.actorUsername && !existingApprovalIds.has(item.id))
            .map(item => ({
              id: `xddm-notification-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
              type: "action_approved",
              targetRole: "admin_xddm",
              targetUsername: item.actorUsername,
              actorUsername: String(user.username || "").trim(),
              actorDisplayName: String(user.displayName || user.display || user.username || "").trim(),
              listType: item.listType,
              hospitalId: item.hospitalId,
              hospitalName: item.hospitalName,
              catalogId: item.catalogId,
              catalogName: item.catalogName,
              actionId: item.actionId,
              actionText: item.actionText,
              originalNotificationId: item.id,
              createdAt: readAt,
              approvedAt: readAt,
              readAt: ""
            }))
        : [];
      const approvedActions = String(user.role || "").trim().toLowerCase() === "manager_xddm"
        ? xddmApproveCompletedActions(state.xddmDemo, selectedNotifications, user, readAt)
        : { xddmDemo: state.xddmDemo, changedCount: 0 };
      const nextNotifications = [
        ...readNotifications,
        ...approvalNotifications
      ].slice(-500);
      const statePatch = { xddmNotifications: nextNotifications };
      if (approvedActions.changedCount) statePatch.xddmDemo = approvedActions.xddmDemo;
      const writtenState = await patchState(
        statePatch,
        { preserveNonEmpty: false },
        stateId,
        dbTarget
      );
      const notifications = normalizeXddmNotifications(writtenState.xddmNotifications)
        .filter(item => xddmNotificationTargetsUser(item, user))
        .filter(item => !item.readAt)
        .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
      sendJson(req, res, 200, {
        notifications,
        unreadCount: notifications.length,
        notificationsCreated: approvalNotifications.length,
        actionsApproved: approvedActions.changedCount,
        updatedAt: writtenState.updatedAt || ""
      });
      if (approvedActions.changedCount) broadcastStateUpdated("xddm", writtenState.updatedAt);
      broadcastStateUpdated("xddmNotifications", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/xddm" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = assertXddmViewUser(xddmUserFromRequest(req, state));
      const view = String(requestUrl.searchParams.get("view") || "").trim().toLowerCase();
      if (view === "product-summary") {
        const cacheKey = xddmSummaryPayloadCacheKey(state, {
          stateId, dbTarget, viewerKey: xddmViewerCacheKey(user), scope: "product-summary"
        });
        let payload = xddmSummaryPayloadCache.get(cacheKey);
        if (!payload) {
          const rows = buildXddmProductSummary(xddmDemoScopedForUser(state.xddmDemo, user), { catalogsForHospital: xddmCatalogsForHospital });
          payload = rememberXddmSummaryPayload(cacheKey, {
            rows, revision: crypto.createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
            assignmentScoped: xddmUserIsAssignmentRestricted(user)
          });
        }
        sendJson(req, res, 200, requestUrl.searchParams.get("revision") === payload.revision
          ? { notModified: true, revision: payload.revision, assignmentScoped: payload.assignmentScoped }
          : payload);
        return true;
      }
      const creatorAwareDemo = xddmDemoWithActionCreatorsFromNotifications(
        state.xddmDemo,
        state.xddmNotifications,
        state.authUsers
      );
      const xddmDemo = xddmDemoScopedForUser(creatorAwareDemo, user);
      const listType = String(requestUrl.searchParams.get("listType") || requestUrl.searchParams.get("list") || "").trim();
      const targetKey = xddmListKey(listType);
      const hospitalId = String(requestUrl.searchParams.get("hospitalId") || "").trim();
      if (hospitalId) {
        const hospital = xddmDemo[targetKey].find(item => String(item.id || "") === hospitalId);
        if (!hospital) {
          sendJson(req, res, 404, { error: "XDDM hospital not found.", updatedAt: state.updatedAt || "" });
          return true;
        }
        sendJson(req, res, 200, {
          hospital,
          relatedXddmDemo: targetKey === "masterHospitals"
            ? xddmRelatedSummaryForMaster(hospital, xddmDemo)
            : undefined,
          listType: xddmListTypeForKey(targetKey),
          assignmentScoped: xddmUserIsAssignmentRestricted(user),
          updatedAt: state.updatedAt || "",
          databaseTarget: dbTarget,
          stateId
        });
        return true;
      }
      const summaryOnly = view === "summary";
      if (summaryOnly) {
        const summaryScope = String(requestUrl.searchParams.get("scope") || "").trim().toLowerCase();
        const listScoped = summaryScope === "list";
        const safeListType = xddmListTypeForKey(targetKey);
        const cacheKey = xddmSummaryPayloadCacheKey(state, {
          stateId,
          dbTarget,
          viewerKey: xddmViewerCacheKey(user),
          scope: listScoped ? "list" : "all",
          listType: listScoped ? safeListType : ""
        });
        const cachedPayload = xddmSummaryPayloadCache.get(cacheKey);
        const payload = cachedPayload || rememberXddmSummaryPayload(cacheKey, {
            ...(listScoped
              ? summarizeXddmDemoListPayload(xddmDemo, safeListType)
              : { xddmDemo: summarizeXddmDemoPayload(xddmDemo) }),
            summaryOnly: true,
            assignmentScoped: xddmUserIsAssignmentRestricted(user),
            updatedAt: state.updatedAt || "",
            databaseTarget: dbTarget,
            stateId
          });
        const paged = requestUrl.searchParams.has("limit") || requestUrl.searchParams.get("paged") === "1";
        sendJson(req, res, 200, paged
          ? paginateXddmSummaryPayload(payload, {
              listType,
              offset: requestUrl.searchParams.get("offset"),
              limit: requestUrl.searchParams.get("limit"),
              region: requestUrl.searchParams.get("region"),
              hospital: requestUrl.searchParams.get("hospital"),
              status: requestUrl.searchParams.get("status"),
              closeStatus: requestUrl.searchParams.get("closeStatus"),
              actionStatus: requestUrl.searchParams.get("actionStatus"),
              actionCreatedDateMode: requestUrl.searchParams.get("actionCreatedDateMode"),
              actionCreatedDate: requestUrl.searchParams.get("actionCreatedDate"),
              hospitalTenderStatus: requestUrl.searchParams.get("hospitalTenderStatus"),
              centralTenderStatus: requestUrl.searchParams.get("centralTenderStatus")
            })
          : payload);
        return true;
      }
      sendJson(req, res, 200, {
        xddmDemo,
        summaryOnly: false,
        assignmentScoped: xddmUserIsAssignmentRestricted(user),
        updatedAt: state.updatedAt || "",
        databaseTarget: dbTarget,
        stateId
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/login" && req.method === "POST") {
    let attempt;
    try {
      const ip = loginProtection.clientIp(req, LOGIN_PROXY_HOPS);
      const auditContext = activityAuditContext.getStore();
      if (auditContext) auditContext.loginIp = ip;
      await loginThrottle.traffic(ip, stateId, dbTarget);
      const payload = await loginProtection.readLoginPayload(req);
      const username = String(payload.username || "").trim().toLowerCase();
      const password = payload.password;
      attempt = await loginThrottle.attempt(username, ip, stateId, dbTarget);
      let state = await readTaskAuthState(stateId, dbTarget);
      const candidate = state.authUsers.find(item => String(item.username || "").toLowerCase() === username);
      const verified = await passwordAuth.verifyPassword(password, candidate?.passwordHash);
      // Hash verification is asynchronous. A reset/removal during that work
      // must not authenticate the older password or revive an older role.
      state = await readTaskAuthState(stateId, dbTarget);
      const user = verified && candidate.active !== false && state.authUsers.find(item => String(item.username || "").toLowerCase() === username &&
        item.active !== false && item.passwordHash === candidate.passwordHash && item.sessionVersion === candidate.sessionVersion);
      if (!user) {
        attempt = null; // An invalid credential keeps its consumed budget.
        sendJson(req, res, 401, { ok: false, error: "Sai tài khoản hoặc mật khẩu." });
        await writeActivityAudit({
          dbTarget,
          stateId,
          actorUsername: username || "unknown",
          action: "login_failed",
          moduleName: "authentication",
          entityType: "auth_session",
          entityId: username || "unknown",
          summary: "Đăng nhập thất bại",
          afterData: { result: "invalid_credentials" },
          state
        });
        return true;
      }
      const session = createAuthSessionForUser(user);
      await attempt.refund();
      attempt = null;
      sendJson(req, res, 200, {
        ok: true,
        user: safeAuthUserForClient(user),
        sessionToken: session.token,
        sessionExpiresAt: session.expiresAt,
        authUsers: safeAuthUsersForClient(state.authUsers)
      });
      await writeActivityAudit({
        dbTarget,
        stateId,
        actorUsername: username,
        action: "login_success",
        moduleName: "authentication",
        entityType: "auth_session",
        entityId: username,
        summary: "Đăng nhập thành công",
        afterData: {
          role: String(user.role || ""),
          displayName: String(user.displayName || user.display || user.username || "")
        },
        state
      });
    } catch (error) {
      if (attempt) await attempt.refund().catch(() => {});
      // A blocked request may not have read its body yet. Close after the error
      // response and drain safely; never retain a large/unread login payload.
      if (!req.complete || [408, 413, 429].includes(error.statusCode)) {
        res.setHeader("Connection", "close"); req.resume();
      }
      if (error.statusCode === 429) res.setHeader("Retry-After", String(error.retryAfterSeconds));
      sendJson(req, res, error.statusCode || 503, { ok: false,
        error: error.statusCode ? error.message : "Chưa thể đăng nhập. Vui lòng thử lại sau.",
        code: error.code, retryAfterSeconds: error.retryAfterSeconds });
    }
    return true;
  }

  if (pathname === "/api/session/refresh" && req.method === "POST") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = verifyAuthSessionToken(bearerTokenFromRequest(req), state.authUsers);
      if (!user) {
        const error = new Error("Phiên đăng nhập không hợp lệ hoặc đã hết hạn.");
        error.statusCode = 401;
        throw error;
      }
      const storedUser = state.authUsers.find(item => String(item.username || "").toLowerCase() === String(user.username).toLowerCase());
      const session = createAuthSessionForUser(storedUser);
      sendJson(req, res, 200, {
        ok: true,
        user,
        sessionToken: session.token,
        sessionExpiresAt: session.expiresAt
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/auth-users" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      if (!Array.isArray(payload.authUsers)) throw salesApprovalError("Danh sách tài khoản không hợp lệ.", 400);
      const mutation = await authStore.replace(payload.authUsers, req, stateId, dbTarget, {
        baseUpdatedAt: writeBaseUpdatedAt(payload), assertFresh: assertFreshWrite, validate: accountManagement.validate,
        authorize(request, state) {
          const user = salesApprovalUserFromRequest(request, state);
          return accountManagement.assertAdmin(user);
        }
      });
      await writeStateMutationAudit({ beforeState: { authUsers: mutation.beforeUsers }, afterState: { authUsers: mutation.users },
        moduleNames: ["authUsers"], stateId, dbTarget });
      sendJson(req, res, 200, { updatedAt: mutation.updatedAt });
      broadcastStateUpdated("authUsers", mutation.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/products" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const products = Array.isArray(payload.products) ? payload.products : (Array.isArray(payload) ? payload : []);
      const state = await readState(stateId, dbTarget);
      assertProductWriter(salesApprovalUserFromRequest(req, state));
      const currentProducts = Array.isArray(state.products) ? state.products : [];
      if (!products.length && currentProducts.length && payload.allowEmptyProductsWrite !== true) {
        sendJson(req, res, 200, {
          products: currentProducts,
          skippedEmptyProductsWrite: true,
          updatedAt: state.updatedAt || ""
        });
        return true;
      }
      const writtenState = await patchState({ products }, { preserveNonEmpty: false }, stateId, dbTarget);
      sendJson(req, res, 200, { updatedAt: writtenState.updatedAt, entityTimes: entityTimeReceipt(writtenState, { products }) });
      broadcastStateUpdated("products", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/business-plan" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const businessPlan = normalizeBusinessPlanPayload(payload);
      const allowDestructiveWrite = payload.allowDestructiveBusinessPlanReplace === true;
      const { user, writtenState } = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = assertBusinessPlanWritableByUser(businessPlanUserFromRequest(req, state));
        const currentPlan = normalizeBusinessPlanPayload(state.businessPlan);
        for (const tab of BUSINESS_RECORD_KEYS) {
          salesAccess.assertRowsChange(user, tab, currentPlan[tab], businessPlan[tab], salesApprovalBusinessRowId);
          assertBusinessTabWriteSafe(tab, currentPlan[tab], businessPlan[tab], { allowDestructiveWrite });
        }
        const rename = prepareNppGroupRename({ ...state, businessPlan: currentPlan }, businessPlan.npp, {
          idOf: salesApprovalBusinessRowId, user
        });
        const businessPlanUpdatedAt = { ...state.businessPlanUpdatedAt };
        const updatedAt = new Date().toISOString();
        for (const tab of BUSINESS_RECORD_KEYS) businessPlanUpdatedAt[tab] = updatedAt;
        const writtenState = await patchState({
          businessPlan: { ...businessPlan, npp: rename.nextRows },
          businessPlanUpdatedAt,
          ...rename.patch
        }, { preserveNonEmpty: false, stampEntityWrites: true, requireFresh: true,
          baseUpdatedAt: state.updatedAt || "" }, stateId, dbTarget);
        return { user, writtenState };
      });
      sendJson(req, res, 200, {
        businessPlan: writtenState.businessPlan,
        businessPlanSummary: summarizeBusinessPlanPayload(writtenState.businessPlan, user),
        ...businessNppLayersForUser(writtenState, user),
        updatedAt: writtenState.updatedAt
      });
      broadcastStateUpdated("businessPlan", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/business-plan/region-assignment/preview" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const state = withSystemAuthUsers(await readState(stateId, dbTarget));
      sendJson(req, res, 200, businessRegions.preview(state, payload, salesApprovalUserFromRequest(req, state), salesApprovalBusinessRowId));
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }
  if (pathname === "/api/business-plan/region-assignment" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () => writeBusinessRegions(payload, req, stateId, dbTarget));
      sendJson(req, res, 200, { ...mutation, clientMutationId });
      if (mutation.changed) broadcastStateUpdated("businessPlan", mutation.updatedAt, { ...(clientMutationId ? { clientMutationId } : {}) });
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/business-plan/assignment" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeBusinessAssignment(payload, req, stateId, dbTarget));
      sendJson(req, res, 200, { ...mutation, clientMutationId });
      if (mutation.changed) broadcastStateUpdated("businessPlan", mutation.updatedAt, {
        businessPlanTab: mutation.businessPlanTab, ...(clientMutationId ? { clientMutationId } : {})
      });
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/business-plan/dealer-plan" && req.method === "POST") {
    const timing = req.dealerPlanTiming;
    try {
      const payload = await timing.measure("body", () => readJsonPayload(req));
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const queueReady = timing.startQueue();
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () => {
        queueReady();
        return writeDealerPlan(payload, req, stateId, dbTarget);
      });
      timing.finish(res, 200);
      sendJson(req, res, 200, { ...mutation, clientMutationId });
      if (mutation.changed) broadcastStateUpdated("businessPlan", mutation.updatedAt, {
        businessPlanTab: mutation.businessPlanTab, ...(clientMutationId ? { clientMutationId } : {})
      });
    } catch (error) { timing.finish(res, error.statusCode || 400); sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/business-plan/npp-group-quantity" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeNppGroupQuantity(payload, req, stateId, dbTarget));
      sendJson(req, res, 200, { ...mutation, clientMutationId });
      if (mutation.changed) broadcastStateUpdated("businessPlan", mutation.updatedAt, {
        businessPlanTab: "npp", ...(clientMutationId ? { clientMutationId } : {})
      });
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/archive/npp-pickups" && req.method === "GET") {
    try {
      const state = await readState(stateId, dbTarget);
      const user = salesApprovalUserFromRequest(req, withSystemAuthUsers(state));
      sendJson(req, res, 200, { rows: require("./npp-pickups").archivedPickups(state, user), updatedAt: state.updatedAt || "" });
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/business-plan/npp-pickup" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeNppPickup(payload, req, stateId, dbTarget));
      sendJson(req, res, 200, { ...mutation, clientMutationId });
      if (mutation.changed && ["archive", "restore", "delete", "permanent-delete"].includes(payload.action)) broadcastStateUpdated("archive", mutation.updatedAt);
      if (mutation.changed) broadcastStateUpdated(mutation.inventoryChanged ? "state" : "businessPlan", mutation.updatedAt, {
        businessPlanTab: "npp", inventoryChanged: mutation.inventoryChanged, ...(clientMutationId ? { clientMutationId } : {})
      });
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/business-plan/tab" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const tab = normalizeBusinessTabName(payload.tab || payload.businessPlanTab || "");
      const source = payload.businessPlan && typeof payload.businessPlan === "object" ? payload.businessPlan : {};
      const rows = Array.isArray(payload.rows) ? payload.rows : (Array.isArray(source[tab]) ? source[tab] : []);
      const allowDestructiveWrite = payload.allowDestructiveTabReplace === true || payload.allowBusinessTabShrink === true;
      const { user, writtenState } = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const currentState = await readState(stateId, dbTarget);
        const user = assertBusinessPlanWritableByUser(businessPlanUserFromRequest(req, currentState));
        salesAccess.assertTab(user, tab);
        salesAccess.assertRowsChange(user, tab, normalizeBusinessPlanPayload(currentState.businessPlan)[tab], normalizeBusinessPlanPayload({ [tab]: rows })[tab], salesApprovalBusinessRowId);
        const writtenState = await writeBusinessPlanTabState(tab, rows, stateId, dbTarget, { allowDestructiveWrite, user });
        return { user, writtenState };
      });
      const businessPlan = normalizeBusinessPlanPayload(writtenState.businessPlan);
      sendJson(req, res, 200, {
        businessPlan: {
          [tab]: Array.isArray(businessPlan[tab]) ? businessPlan[tab] : []
        },
        businessPlanSummary: summarizeBusinessPlanPayload(businessPlan, user),
        ...(tab === "npp" ? businessNppLayersForUser(writtenState, user) : {}),
        businessPlanTab: tab,
        businessPlanPartialTabs: [tab],
        updatedAt: writtenState.updatedAt
      });
      broadcastStateUpdated("businessPlan", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/business-plan/sale-record" && ["POST", "PATCH"].includes(req.method)) {
    try {
      const payload = await readJsonPayload(req);
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () => (
        writeBusinessSaleRecordState(
          payload,
          state => businessPlanUserFromRequest(req, state),
          stateId,
          dbTarget
        )
      ));
      sendJson(req, res, 200, {
        ok: true,
        businessPlanTab: mutation.tab,
        businessPlanPartialTabs: [mutation.tab],
        updatedRow: mutation.nextRow,
        updatedStockRows: mutation.stockMutations.map(item => item.nextRow),
        inventoryChanged: mutation.inventoryChanged,
        deletedSaleRecordId: mutation.deletedSaleRecordId,
        alreadyDeleted: mutation.alreadyDeleted === true,
        updatedAt: mutation.state.updatedAt,
        clientMutationId
      });
      if (!mutation.noOp) broadcastStateUpdated("state", mutation.state.updatedAt, {
        ...(clientMutationId ? { clientMutationId } : {}),
        businessPlanTab: mutation.tab,
        inventoryChanged: mutation.inventoryChanged
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (["/api/business-plan/move", "/api/business-plan/move-to-sales"].includes(pathname) && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeBusinessStageMove(payload, state => businessPlanUserFromRequest(req, state), stateId, dbTarget));
      sendJson(req, res, 200, { persisted: true, sourceTab: mutation.sourceTab, targetTab: mutation.targetTab,
        movedRows: mutation.movedRows, updatedAt: mutation.state.updatedAt,
        businessPlanSummary: summarizeBusinessPlanPayload(mutation.state.businessPlan, req.currentAuthUser) });
      if (Object.keys(mutation.patch).length) broadcastStateUpdated("businessPlan", mutation.state.updatedAt);
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/business-plan/cdcc-inclusion" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeBusinessCdccInclusionState(payload, state => businessPlanUserFromRequest(req, state), stateId, dbTarget));
      sendJson(req, res, 200, { ok: true, persisted: true, tab: mutation.tab, include: payload.include,
        updatedRows: mutation.updatedRows, updatedAt: mutation.state.updatedAt,
        removedForecastKeys: mutation.removedForecastKeys || [], removedForecastMetaKeys: mutation.removedForecastMetaKeys || [],
        clientMutationId: String(payload.clientMutationId || "") });
      if (Object.keys(mutation.patch).length) broadcastStateUpdated("businessPlan", mutation.state.updatedAt, {
        clientMutationId: String(payload.clientMutationId || "")
      });
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (["/api/business-plan/rows/create", "/api/inventory/rows/create"].includes(pathname) && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const moduleName = pathname.includes("business-plan") ? "businessPlan" : "inventoryPurchase";
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeManualRows(moduleName, { ...payload, req }, stateId, dbTarget));
      sendJson(req, res, 200, { ...mutation, moduleName, clientMutationId });
      if (mutation.changed) broadcastStateUpdated(moduleName, mutation.updatedAt, { clientMutationId });
    } catch (error) { sendApiError(req, res, error); }
    return true;
  }

  if (pathname === "/api/business-plan/tab/row" && ["POST", "PATCH"].includes(req.method)) {
    try {
      const payload = await readJsonPayload(req);
      const tab = normalizeBusinessTabName(payload.tab || payload.businessPlanTab || "");
      const row = payload.row && typeof payload.row === "object" && !Array.isArray(payload.row) ? payload.row : {};
      const baseRow = payload.baseRow && typeof payload.baseRow === "object" && !Array.isArray(payload.baseRow)
        ? payload.baseRow
        : {};
      const nppCompanyChange = payload.nppCompanyChange ?? "";
      if (!["", "rename-group", "move-deal"].includes(nppCompanyChange) || (nppCompanyChange && tab !== "npp")) {
        throw salesApprovalError("Phạm vi đổi tên NPP không hợp lệ.", 400);
      }
      const rowId = String(payload.rowId || salesApprovalBusinessRowId(baseRow) || salesApprovalBusinessRowId(row)).trim();
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeBusinessPlanRowState(tab, rowId, row, baseRow, stateId, dbTarget, {
          userSource: state => businessPlanUserFromRequest(req, withSystemAuthUsers(state)),
          nppCompanyChange
        }));
      const businessPlan = normalizeBusinessPlanPayload(mutation.state.businessPlan);
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const nppReceipt = {};
      if (mutation.nppGroupKeys) {
        const { nppGroupQuantities, nppWritableGroups } = businessNppLayersForUser(mutation.state, mutation.user);
        const byKey = new Map(nppGroupQuantities.map(record => [record.groupKey, record]));
        nppReceipt.nppGroupUpdates = mutation.nppGroupKeys.map(groupKey => ({
          groupKey, record: byKey.get(groupKey) || null, writable: nppWritableGroups.includes(groupKey)
        }));
        nppReceipt.updatedRows = (mutation.updatedRows || [])
          .filter(row => salesAccess.canReadRow(mutation.user, tab, row));
      }
      sendJson(req, res, 200, {
        ...(payload.compact === true ? {} : { businessPlan: {
          [tab]: Array.isArray(businessPlan[tab]) ? businessPlan[tab] : []
        }, businessPlanSummary: summarizeBusinessPlanPayload(businessPlan, req.currentAuthUser) }),
        persisted: true,
        clientMutationId,
        businessPlanTab: tab,
        businessPlanPartialTabs: [tab],
        updatedRow: mutation.nextRow,
        ...nppReceipt,
        updatedAt: mutation.state.updatedAt
      });
      broadcastStateUpdated("businessPlan", mutation.state.updatedAt, { clientMutationId });
      if (mutation.nppPatch?.archive) broadcastStateUpdated("archive", mutation.state.updatedAt, { clientMutationId });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/inventory" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const inventoryPurchase = normalizeInventoryPayload(payload);
      const auditIntent = String(payload.auditIntent || payload.mutationIntent || "").trim().toLowerCase();
      const allowDestructiveWrite = payload.allowDestructiveInventoryReplace === true &&
        ["delete", "replace"].includes(auditIntent);
      const writtenState = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = cdccUserFromRequest(req, state);
        assertInventoryModuleWriter(user);
        assertInventoryModuleWriteSafe(state.inventoryPurchase, inventoryPurchase, { allowDestructiveWrite });
        const current = normalizeInventoryPayload(state.inventoryPurchase);
        for (const tab of ["stock", "purchasePlan"]) {
          assertInventoryBaseRows(tab, current[tab], payload.baseInventoryPurchase?.[tab]);
          inventoryPurchase[tab] = stampInventoryChangedRows(current[tab], inventoryPurchase[tab]);
        }
        return writeInventoryState(inventoryPurchase, state.updatedAt || "", stateId, dbTarget, payload.baseInventoryPurchase);
      });
      sendJson(req, res, 200, { updatedAt: writtenState.updatedAt, inventoryPurchase: writtenState.inventoryPurchase });
      broadcastStateUpdated("inventoryPurchase", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/inventory/tab" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const tab = normalizeInventoryTabName(payload.tab || payload.inventoryPurchaseTab || "");
      const source = payload.inventoryPurchase && typeof payload.inventoryPurchase === "object" ? payload.inventoryPurchase : {};
      const rows = Array.isArray(payload.rows) ? payload.rows : (Array.isArray(source[tab]) ? source[tab] : []);
      const auditIntent = String(payload.auditIntent || payload.mutationIntent || "").trim().toLowerCase();
      const allowDestructiveWrite = payload.allowDestructiveTabReplace === true && auditIntent === "delete";
      const writtenState = await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const state = await readState(stateId, dbTarget);
        const user = cdccUserFromRequest(req, state);
        return writeInventoryTabState(tab, rows, stateId, dbTarget, { user, allowDestructiveWrite, baseRows: payload.baseRows });
      });
      sendJson(req, res, 200, {
        inventoryPurchaseTab: tab,
        inventoryPurchase: { [tab]: writtenState.inventoryPurchase[tab] },
        updatedAt: writtenState.updatedAt
      });
      broadcastStateUpdated("inventoryPurchase", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/inventory/tab/row" && ["POST", "PATCH"].includes(req.method)) {
    try {
      const payload = await readJsonPayload(req);
      const tab = normalizeInventoryTabName(payload.tab || payload.inventoryPurchaseTab || "");
      const row = payload.row && typeof payload.row === "object" && !Array.isArray(payload.row) ? payload.row : {};
      const baseRow = payload.baseRow && typeof payload.baseRow === "object" && !Array.isArray(payload.baseRow)
        ? payload.baseRow
        : {};
      const rowId = String(
        payload.rowId || salesApprovalInventoryRowId(baseRow) || salesApprovalInventoryRowId(row)
      ).trim();
      const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
      const mutation = await withSalesApprovalMutationLock(stateId, dbTarget, () =>
        writeInventoryRowState(tab, rowId, row, baseRow, stateId, dbTarget, {
          userSource: state => cdccUserFromRequest(req, withSystemAuthUsers(state))
        }));
      sendJson(req, res, 200, {
        inventoryPurchaseTab: tab,
        inventoryPurchasePartialTabs: [tab],
        updatedRow: mutation.nextRow,
        updatedAt: mutation.state.updatedAt,
        clientMutationId
      });
      broadcastStateUpdated("inventoryPurchase", mutation.state.updatedAt, {
        ...(clientMutationId ? { clientMutationId } : {}),
        inventoryPurchaseTab: tab
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/settings/import-logs" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const settingsImportLogs = normalizeImportLogsPayload(payload);
      const writtenState = await patchState({ settingsImportLogs }, { preserveNonEmpty: false }, stateId, dbTarget);
      sendJson(req, res, 200, { updatedAt: writtenState.updatedAt });
      broadcastStateUpdated("settingsImportLogs", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/xddm/action" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const currentState = await readState(stateId, dbTarget);
      const actor = assertXddmWriteUser(xddmUserFromRequest(req, currentState));
      const operation = String(payload.operation || "complete").trim().toLowerCase();
      if (operation !== "complete") {
        throw salesApprovalError("Thao tác hành động XDDM không hợp lệ.", 400);
      }
      const listType = String(payload.listType || "").trim();
      const targetKey = xddmListKey(listType);
      const hospitalId = String(payload.hospitalId || "").trim();
      const catalogId = String(payload.catalogId || "").trim();
      const actionId = String(payload.actionId || "").trim();
      if (!hospitalId || !catalogId || !actionId) {
        throw salesApprovalError("Thiếu thông tin hành động XDDM cần hoàn thành.", 400);
      }

      const currentDemo = xddmDemoWithActionCreatorsFromNotifications(
        currentState.xddmDemo,
        currentState.xddmNotifications,
        currentState.authUsers
      );
      const visibleDemo = xddmDemoScopedForUser(currentDemo, actor);
      const visibleHospital = visibleDemo[targetKey]
        .find(hospital => String(hospital.id || "").trim() === hospitalId);
      if (!visibleHospital) {
        throw salesApprovalError("Bạn không có quyền hoàn thành hành động này.", 403);
      }
      const visibleCatalog = xddmCatalogsForHospital(visibleHospital)
        .find(catalog => xddmCatalogId(catalog) === catalogId);
      if (!visibleCatalog) {
        throw salesApprovalError("Bạn không có quyền hoàn thành hành động thuộc gói thầu này.", 403);
      }
      const visibleAction = xddmCatalogPlannedActionsSummary(visibleCatalog)
        .find(action => String(action.id || "").trim() === actionId);
      if (!visibleAction) {
        throw salesApprovalError("Hành động này không còn tồn tại hoặc đã được thay đổi.", 404);
      }
      if (!xddmUserCanMutatePlannedAction(visibleAction, actor)) {
        throw salesApprovalError(
          "Admin XDDM chỉ được xem hành động của Manager XDDM; bạn chỉ có thể hoàn thành hành động do chính tài khoản mình tạo.",
          403
        );
      }

      const now = new Date().toISOString();
      const canApprove = xddmUserCanApproveActions(actor);
      let actionFound = false;
      let actionChanged = false;
      let wasAwaitingApproval = false;
      let actionText = "";
      const xddmDemo = {
        ...currentDemo,
        [targetKey]: currentDemo[targetKey].map(hospital => {
          if (String(hospital.id || "").trim() !== hospitalId) return hospital;
          if (!Array.isArray(hospital.catalogs)) return hospital;
          const catalogs = hospital.catalogs.map(catalog => {
            if (String(catalog.id || "").trim() !== catalogId) return catalog;
            const sourceActions = xddmCatalogPlannedActionSource(catalog);
            let catalogChanged = false;
            const plannedActions = sourceActions.map(action => {
              if (String(action?.id || "").trim() !== actionId) return action;
              actionFound = true;
              actionText = String(action?.text || action?.action || action?.label || "").trim();
              const awaitingApproval = xddmActionAwaitingCompletionApproval(action);
              const alreadyApproved = action?.completed === true &&
                (action?.completionApproved === true || action?.completionApprovalRequired !== true);
              wasAwaitingApproval = awaitingApproval;
              if (alreadyApproved || (awaitingApproval && !canApprove)) return action;
              actionChanged = true;
              catalogChanged = true;
              return {
                ...action,
                completed: true,
                completedAt: String(action?.completedAt || "").trim() || now,
                completionApprovalRequired: true,
                completionApproved: canApprove,
                completionApprovedAt: canApprove ? now : "",
                completionApprovedBy: canApprove ? String(actor.username || "").trim() : ""
              };
            });
            return catalogChanged
              ? {
                  ...catalog,
                  plannedAction: plannedActions
                    .map(action => String(action?.text || action?.action || action?.label || "").trim())
                    .filter(Boolean)
                    .join("\n"),
                  plannedActions,
                  updatedAt: catalog.updatedAt
                }
              : catalog;
          });
          return actionChanged ? { ...hospital, catalogs, updatedAt: hospital.updatedAt } : hospital;
        })
      };
      if (!actionFound) {
        throw salesApprovalError("Hành động này không còn tồn tại hoặc đã được thay đổi.", 404);
      }
      if (!actionChanged) {
        throw salesApprovalError(
          wasAwaitingApproval
            ? "Hành động đã được gửi và đang chờ Manager XDDM duyệt."
            : "Hành động này đã hoàn thành.",
          409
        );
      }

      const nextHospital = xddmDemo[targetKey]
        .find(hospital => String(hospital.id || "").trim() === hospitalId) || {};
      const previousHospital = currentDemo[targetKey]
        .find(hospital => String(hospital.id || "").trim() === hospitalId) || {};
      const createdNotifications = xddmActionNotificationsForHospital(
        previousHospital,
        nextHospital,
        { actor, listType }
      );
      const currentNotifications = normalizeXddmNotifications(currentState.xddmNotifications);
      const completionNotifications = canApprove && wasAwaitingApproval
        ? currentNotifications.filter(notification => (
            !notification.readAt &&
            notification.type === "action_completed" &&
            notification.targetRole === "manager_xddm" &&
            notification.listType === xddmListTypeForKey(targetKey) &&
            notification.hospitalId === hospitalId &&
            notification.catalogId === catalogId &&
            (notification.actionId
              ? notification.actionId === actionId
              : normalizeText(notification.actionText) === normalizeText(actionText))
          ))
        : [];
      const completionNotificationIds = new Set(completionNotifications.map(item => item.id));
      const existingApprovalIds = new Set(currentNotifications
        .filter(item => item.type === "action_approved")
        .map(item => item.originalNotificationId)
        .filter(Boolean));
      const approvalNotifications = completionNotifications
        .filter(item => item.actorUsername && !existingApprovalIds.has(item.id))
        .map(item => ({
          id: `xddm-notification-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
          type: "action_approved",
          targetRole: "admin_xddm",
          targetUsername: item.actorUsername,
          actorUsername: String(actor.username || "").trim(),
          actorDisplayName: String(actor.displayName || actor.display || actor.username || "").trim(),
          listType: item.listType,
          hospitalId: item.hospitalId,
          hospitalName: item.hospitalName,
          catalogId: item.catalogId,
          catalogName: item.catalogName,
          actionId: item.actionId,
          actionText: item.actionText,
          originalNotificationId: item.id,
          createdAt: now,
          approvedAt: now,
          readAt: ""
        }));
      const nextNotifications = [
        ...currentNotifications.map(notification => (
          completionNotificationIds.has(notification.id)
            ? { ...notification, readAt: now }
            : notification
        )),
        ...createdNotifications,
        ...approvalNotifications
      ].slice(-500);
      const statePatch = { xddmDemo };
      if (createdNotifications.length || completionNotifications.length || approvalNotifications.length) {
        statePatch.xddmNotifications = nextNotifications;
      }
      const writtenState = await patchState(
        statePatch,
        { preserveNonEmpty: false },
        stateId,
        dbTarget
      );
      const scopedWrittenDemo = xddmDemoScopedForUser(writtenState.xddmDemo, actor);
      const writtenHospital = scopedWrittenDemo[targetKey]
        .find(hospital => String(hospital.id || "").trim() === hospitalId) || null;
      sendJson(req, res, 200, {
        hospital: writtenHospital,
        listType: xddmListTypeForKey(targetKey),
        status: canApprove ? "approved" : "awaiting_approval",
        notificationsCreated: createdNotifications.length + approvalNotifications.length,
        updatedAt: writtenState.updatedAt || ""
      });
      broadcastStateUpdated("xddm", writtenState.updatedAt);
      if (createdNotifications.length || completionNotifications.length || approvalNotifications.length) {
        broadcastStateUpdated("xddmNotifications", writtenState.updatedAt);
      }
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/xddm/duplicate-catalog" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const currentState = await readState(stateId, dbTarget);
      const actor = assertXddmWriteUser(xddmUserFromRequest(req, currentState));
      const requestedListType = String(payload.listType || "").trim();
      const requestedKey = xddmListKey(requestedListType);
      const requestedHospitalId = String(payload.hospitalId || "").trim();
      const visibleBefore = xddmDemoScopedForUser(currentState.xddmDemo, actor);
      if (!visibleBefore[requestedKey].some(hospital => String(hospital.id || "").trim() === requestedHospitalId)) {
        throw salesApprovalError("Bạn không có quyền nhân bản gói thầu này.", 403);
      }
      const duplicateResult = duplicateXddmCatalogInDemo(currentState.xddmDemo, payload);
      const writtenState = await patchState(
        { xddmDemo: duplicateResult.xddmDemo },
        { preserveNonEmpty: false },
        stateId,
        dbTarget
      );
      const writtenDemo = normalizeXddmDemoPayload(writtenState.xddmDemo);
      const targetKey = xddmListKey(duplicateResult.listType);
      const hospitalId = String(duplicateResult.hospital?.id || "").trim();
      const catalogId = xddmCatalogId(duplicateResult.catalog);
      const scopedWrittenDemo = xddmDemoScopedForUser(writtenDemo, actor);
      const writtenHospital = scopedWrittenDemo[targetKey].find(hospital => String(hospital.id || "") === hospitalId) || null;
      if (!writtenHospital) throw salesApprovalError("Bạn không còn quyền xem gói thầu vừa nhân bản.", 403);
      const writtenCatalog = xddmCatalogsForHospital(writtenHospital)
        .find(catalog => xddmCatalogId(catalog) === catalogId) || duplicateResult.catalog;
      sendJson(req, res, 200, {
        xddmDemo: summarizeXddmDemoPayload(scopedWrittenDemo),
        hospital: writtenHospital,
        catalog: writtenCatalog,
        listType: xddmListTypeForKey(targetKey),
        summaryOnly: true,
        assignmentScoped: xddmUserIsAssignmentRestricted(actor),
        updatedAt: writtenState.updatedAt || ""
      });
      broadcastStateUpdated("xddm", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/xddm" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      // Serialize read/check/write: two employees must not fill the same empty result.
      await withSalesApprovalMutationLock(stateId, dbTarget, async () => {
        const clientMutationId = String(payload.clientMutationId || "").trim().slice(0, 160);
        const currentState = await readState(stateId, dbTarget);
        const actor = assertXddmWriteUser(xddmUserFromRequest(req, currentState));
        const deleteHospitalIds = Array.isArray(payload.deleteHospitalIds) ? payload.deleteHospitalIds : [];
        const listType = String(payload.listType || payload.xddmListType || payload.xddmHospital?.xddmListType || "").trim();
        const targetKey = xddmListKey(listType);
        const requestedCatalogPatch = payload.xddmCatalogPatch &&
          typeof payload.xddmCatalogPatch === "object" &&
          !Array.isArray(payload.xddmCatalogPatch)
          ? payload.xddmCatalogPatch
          : null;
        const isCatalogPatchMutation = Boolean(requestedCatalogPatch);
        let catalogPatchFields = [];
        const currentDemo = xddmDemoWithActionCreatorsFromNotifications(
          currentState.xddmDemo,
          currentState.xddmNotifications,
          currentState.authUsers
        );
        const visibleBefore = xddmDemoScopedForUser(currentDemo, actor);
        if (deleteHospitalIds.length) {
          const allowedIds = new Set(visibleBefore[targetKey].map(hospital => String(hospital.id || "").trim()));
          const forbiddenDelete = deleteHospitalIds.some(id => !allowedIds.has(String(id || "").trim()));
          if (forbiddenDelete) throw salesApprovalError("Bạn không có quyền xóa một hoặc nhiều dòng XDDM đã chọn.", 403);
          const deleteIds = new Set(deleteHospitalIds.map(id => String(id || "").trim()));
          currentDemo[targetKey]
            .filter(hospital => deleteIds.has(String(hospital.id || "").trim()))
            .forEach(hospital => assertXddmPlannedActionMutationAllowed(
              hospital,
              { ...hospital, catalogs: [] },
              actor
            ));
        }
        const requestedHospitalId = String(payload.xddmHospital?.id || payload.hospitalId || "").trim();
        const previousHospital = requestedHospitalId
          ? currentDemo[targetKey].find(hospital => String(hospital.id || "").trim() === requestedHospitalId) || {}
          : {};
        let requestedHospital = payload.xddmHospital && typeof payload.xddmHospital === "object"
          ? payload.xddmHospital
          : null;
        if (isCatalogPatchMutation) {
          const requestedCatalogId = String(payload.catalogId || "").trim();
          if (!requestedHospitalId || !requestedCatalogId) {
            throw salesApprovalError("Thiếu thông tin gói thầu XDDM cần điều chỉnh.", 400);
          }
          const visibleHospital = visibleBefore[targetKey]
            .find(hospital => String(hospital.id || "").trim() === requestedHospitalId);
          if (!visibleHospital) throw salesApprovalError("Bạn không có quyền điều chỉnh dòng XDDM này.", 403);
          if (!xddmCatalogsForHospital(visibleHospital).some(catalog => xddmCatalogId(catalog) === requestedCatalogId)) {
            throw salesApprovalError("Bạn không có quyền điều chỉnh gói thầu XDDM này.", 403);
          }
          const allowedCatalogPatchFields = [
            "buildRows", "partnerRows", "expectedRows", "capabilityRows", "participantAssignments",
            "name",
            "note",
            "status",
            "statusDescription",
            "plannedAction",
            "plannedActions",
            "expectedBuildDate",
            "officialBuildDate",
            "updatedAt"
          ];
          const safeCatalogPatch = Object.fromEntries(allowedCatalogPatchFields
            .filter(field => Object.prototype.hasOwnProperty.call(requestedCatalogPatch, field))
            .map(field => [field, requestedCatalogPatch[field]]));
          catalogPatchFields = Object.keys(safeCatalogPatch);
          let catalogFound = false;
          const catalogs = xddmCatalogsForHospital(previousHospital).map(catalog => {
            if (xddmCatalogId(catalog) !== requestedCatalogId) return catalog;
            catalogFound = true;
            const updatedCatalog = { ...catalog, ...safeCatalogPatch, id: requestedCatalogId };
            // An explicitly submitted empty table is a removal, not an unloaded summary.
            for (const rowsKey of XDDM_ROW_KEYS) {
              if (!Array.isArray(safeCatalogPatch[rowsKey])) continue;
              updatedCatalog[`${rowsKey}Count`] = safeCatalogPatch[rowsKey].length;
              updatedCatalog.summaryOnly = false;
            }
            return updatedCatalog;
          });
          if (!catalogFound) throw salesApprovalError("Danh mục/gói thầu đang chỉnh không còn tồn tại.", 404);
          requestedHospital = {
            ...previousHospital,
            catalogs,
            updatedAt: previousHospital.updatedAt
          };
        }
        if (xddmUserIsAssignmentRestricted(actor) && !deleteHospitalIds.length && !requestedHospital) {
          throw salesApprovalError("Tài khoản Admin XDDM không có quyền ghi đè toàn bộ dữ liệu XDDM.", 403);
        }
        if (
          requestedHospital &&
          requestedHospitalId &&
          !isCatalogPatchMutation &&
          xddmUserIsAssignmentRestricted(actor) &&
          Object.keys(previousHospital).length
        ) {
          const visibleHospital = visibleBefore[targetKey]
            .find(hospital => String(hospital.id || "").trim() === requestedHospitalId);
          if (!visibleHospital) throw salesApprovalError("Bạn không có quyền điều chỉnh dòng XDDM này.", 403);
          const visibleCatalogIds = new Set(xddmCatalogsForHospital(visibleHospital).map(xddmCatalogId));
          const hiddenCatalogs = xddmCatalogsForHospital(previousHospital)
            .filter(catalog => !visibleCatalogIds.has(xddmCatalogId(catalog)));
          const hiddenCatalogIds = new Set(hiddenCatalogs.map(xddmCatalogId));
          if (xddmCatalogsForHospital(requestedHospital).some(catalog => hiddenCatalogIds.has(xddmCatalogId(catalog)))) {
            throw salesApprovalError("Bạn không có quyền điều chỉnh một hoặc nhiều gói thầu này.", 403);
          }
          requestedHospital = {
            ...requestedHospital,
            catalogs: [...xddmCatalogsForHospital(requestedHospital), ...hiddenCatalogs]
          };
        }
        let xddmDemo = deleteHospitalIds.length
          ? deleteXddmHospitalsFromDemo(currentDemo, deleteHospitalIds, listType)
          : requestedHospital
          ? mergeXddmHospitalIntoDemo(currentDemo, {
              ...requestedHospital,
              xddmListType: xddmListTypeForKey(targetKey)
            }, listType)
          : {
              ...normalizeXddmDemoPayload(payload.xddmDemo || payload),
              customProducts: Object.prototype.hasOwnProperty.call(payload.xddmDemo || payload, "customProducts")
                ? normalizeXddmDemoPayload(payload.xddmDemo || payload).customProducts
                : normalizeXddmDemoPayload(currentState.xddmDemo).customProducts
            };
        let nextHospital = requestedHospitalId
          ? normalizeXddmDemoPayload(xddmDemo)[targetKey]
              .find(hospital => String(hospital.id || "").trim() === requestedHospitalId) || {}
          : {};
        if (requestedHospitalId) {
          assertXddmPlannedActionMutationAllowed(previousHospital, nextHospital, actor);
          nextHospital = xddmApplyActionApprovalLifecycle(previousHospital, nextHospital, {
            actor,
            createdAt: new Date().toISOString()
          });
          xddmDemo = mergeXddmHospitalIntoDemo(xddmDemo, {
            ...nextHospital,
            xddmListType: xddmListTypeForKey(targetKey)
          }, listType);
          const visibleAfter = xddmDemoScopedForUser(xddmDemo, actor);
          if (!visibleAfter[targetKey].some(hospital => String(hospital.id || "").trim() === requestedHospitalId)) {
            throw salesApprovalError("Bạn không có quyền thêm hoặc điều chỉnh dòng XDDM này.", 403);
          }
        }
        const createdNotifications = requestedHospitalId
          ? xddmActionNotificationsForHospital(previousHospital, nextHospital, { actor, listType })
          : [];
        if (!requestedHospitalId && !deleteHospitalIds.length) {
          // Bulk saves/imports previously skipped ownership and approval handling.
          for (const key of ["hospitals", "centralTenders", "masterHospitals"]) {
            const beforeById = new Map(currentDemo[key].map(hospital => [String(hospital.id || ""), hospital]));
            const nextIds = new Set(xddmDemo[key].map(hospital => String(hospital.id || "")));
            for (const hospital of currentDemo[key]) {
              if (!nextIds.has(String(hospital.id || ""))) {
                assertXddmPlannedActionMutationAllowed(hospital, { ...hospital, catalogs: [] }, actor);
              }
            }
            xddmDemo[key] = xddmDemo[key].map(hospital => {
              const previous = beforeById.get(String(hospital.id || "")) || {};
              assertXddmPlannedActionMutationAllowed(previous, hospital, actor);
              const next = xddmApplyActionApprovalLifecycle(previous, hospital, { actor });
              createdNotifications.push(...xddmActionNotificationsForHospital(previous, next, {
                actor, listType: xddmListTypeForKey(key)
              }));
              return next;
            });
          }
        }
        assertXddmAssignmentTargets(currentDemo, xddmDemo, currentState.authUsers);
        assertXddmCrossTabProducts(currentDemo, xddmDemo);
        const statePatch = { xddmDemo };
        if (createdNotifications.length) {
          statePatch.xddmNotifications = [
            ...normalizeXddmNotifications(currentState.xddmNotifications),
            ...createdNotifications
          ].slice(-500);
        }
        const writtenState = await patchState(statePatch, { preserveNonEmpty: false }, stateId, dbTarget);
        const scopedWrittenDemo = xddmDemoScopedForUser(writtenState.xddmDemo, actor);
        const writtenHospitalId = requestedHospitalId;
        const writtenHospital = writtenHospitalId
          ? scopedWrittenDemo[targetKey].find(hospital => String(hospital.id || "") === writtenHospitalId) || null
          : null;
        const responsePayload = {
          ...(isCatalogPatchMutation ? { catalogPatchFields } : {}),
          hospital: writtenHospital,
          listType: xddmListTypeForKey(targetKey),
          summaryOnly: true,
          assignmentScoped: xddmUserIsAssignmentRestricted(actor),
          deletedHospitalIds: deleteHospitalIds,
          notificationsCreated: createdNotifications.length,
          updatedAt: writtenState.updatedAt || "",
          ...(clientMutationId ? { clientMutationId } : {})
        };
        if (payload.compactResponse !== true) {
          responsePayload.xddmDemo = summarizeXddmDemoPayload(scopedWrittenDemo);
        }
        sendJson(req, res, 200, responsePayload);
        broadcastStateUpdated("xddm", writtenState.updatedAt, {
          ...(clientMutationId ? { clientMutationId } : {})
        });
        if (createdNotifications.length) broadcastStateUpdated("xddmNotifications", writtenState.updatedAt);
      });
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/xddm" && req.method === "DELETE") {
    try {
      const payload = await readJsonPayload(req);
      const currentState = await readState(stateId, dbTarget);
      const actor = assertXddmWriteUser(xddmUserFromRequest(req, currentState));
      const listType = String(payload.listType || payload.xddmListType || "").trim();
      const targetKey = xddmListKey(listType);
      const requestedIds = Array.isArray(payload.hospitalIds) ? payload.hospitalIds : [];
      const currentDemo = xddmDemoWithActionCreatorsFromNotifications(
        currentState.xddmDemo,
        currentState.xddmNotifications,
        currentState.authUsers
      );
      const visibleBefore = xddmDemoScopedForUser(currentDemo, actor);
      const allowedIds = new Set(visibleBefore[targetKey].map(hospital => String(hospital.id || "").trim()));
      if (requestedIds.some(id => !allowedIds.has(String(id || "").trim()))) {
        throw salesApprovalError("Bạn không có quyền xóa một hoặc nhiều dòng XDDM đã chọn.", 403);
      }
      const deleteIds = new Set(requestedIds.map(id => String(id || "").trim()));
      currentDemo[targetKey]
        .filter(hospital => deleteIds.has(String(hospital.id || "").trim()))
        .forEach(hospital => assertXddmPlannedActionMutationAllowed(
          hospital,
          { ...hospital, catalogs: [] },
          actor
        ));
      const xddmDemo = deleteXddmHospitalsFromDemo(currentState.xddmDemo, payload.hospitalIds, listType);
      const writtenState = await patchState({ xddmDemo }, { preserveNonEmpty: false }, stateId, dbTarget);
      const scopedWrittenDemo = xddmDemoScopedForUser(writtenState.xddmDemo, actor);
      sendJson(req, res, 200, {
        xddmDemo: summarizeXddmDemoPayload(scopedWrittenDemo),
        listType: xddmListTypeForKey(targetKey),
        summaryOnly: true,
        assignmentScoped: xddmUserIsAssignmentRestricted(actor),
        deletedHospitalIds: Array.isArray(payload.hospitalIds) ? payload.hospitalIds : [],
        updatedAt: writtenState.updatedAt || ""
      });
      broadcastStateUpdated("xddm", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/cdcc/assignment" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const state = await readState(stateId, dbTarget);
      const user = assertCdccAssignmentManager(cdccUserFromRequest(req, state));
      const requestedProductKey = String(payload.productKey || payload.product_key || "").trim();
      if (!requestedProductKey) throw salesApprovalError("Thiếu mã dòng CDCC cần phân quyền.", 400);
      const targetRow = findCdccSnapshotBalanceRow(buildCdccSnapshotBalanceRows(state), requestedProductKey);
      if (!targetRow?.key) throw salesApprovalError("Dòng CDCC không còn tồn tại.", 404);

      const assignedUsername = String(payload.assignedUsername || payload.assigned_username || "").trim();
      if (assignedUsername) {
        const targetUser = (Array.isArray(state.authUsers) ? state.authUsers : []).find(item =>
          String(item.username || "").trim().toLowerCase() === assignedUsername.toLowerCase()
        );
        if (!targetUser || cdccUserRole(targetUser) !== CDCC_ASSIGNMENT_TARGET_ROLE) {
          throw salesApprovalError("CDCC chỉ được phân quyền cho tài khoản BHCDCC.", 400);
        }
      }

      const assignments = normalizeCdccAssignments(state.cdccAssignments);
      if (assignedUsername) {
        assignments[targetRow.key] = {
          ...assignments[targetRow.key],
          productKey: targetRow.key,
          productName: targetRow.product_name || "",
          assignedUsername,
          assignedAt: new Date().toISOString(),
          assignedBy: String(user.username || "").trim()
        };
      } else {
        delete assignments[targetRow.key];
      }
      const writtenState = await patchState({ cdccAssignments: assignments }, { preserveNonEmpty: false }, stateId, dbTarget);
      const record = normalizeCdccAssignments(writtenState.cdccAssignments)[targetRow.key] || null;
      sendJson(req, res, 200, {
        ok: true,
        productKey: targetRow.key,
        productName: targetRow.product_name || "",
        assignment: record,
        updatedAt: writtenState.updatedAt || ""
      });
      // patchState already records the assignment's exact before/after values.
      // A second access audit here would turn one user action into two log rows.
      broadcastStateUpdated("cdcc", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/cdcc" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const state = await readState(stateId, dbTarget);
      const user = assertCdccMutationUser(cdccUserFromRequest(req, state));
      const forecastExpectation = cdccExpectedForecastWrite(payload, state);
      const normalizedPatch = await normalizeCdccWritePayload(payload, stateId, dbTarget);
      const cdccPatch = await scopeCdccWritePatchForUser(payload, normalizedPatch, user, stateId, dbTarget);
      const writtenState = await patchState(cdccPatch, { preserveNonEmpty: false }, stateId, dbTarget);
      const forecastReceipt = assertCdccExpectedForecastWritePersisted(forecastExpectation, writtenState);
      const detailSnapshot = payload.__cdccReturnDetailProduct
        ? buildCdccDetailSnapshotPayload(writtenState, { productKey: String(payload.__cdccReturnDetailProduct), user })
        : null;
      sendJson(req, res, 200, {
        ok: true,
        persisted: true,
        forecastReceipt,
        ...(detailSnapshot ? { detailSnapshot } : {}),
        entityTimes: entityTimeReceipt(writtenState, payload),
        updatedAt: writtenState.updatedAt
      });
      broadcastStateUpdated("cdcc", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/cdcc/product-meta" && req.method === "POST") {
    const timing = require("./dealer-plan-timing").createMutationTiming({ eventName: "cdcc_product_meta_save_slow" });
    req.cdccMetaTiming = timing;
    try {
      const payload = await timing.measure("body", () => readJsonPayload(req));
      const queueReady = timing.startQueue();
      const receipt = await withSalesApprovalMutationLock(stateId, dbTarget, () => {
        queueReady();
        return writeCdccProductMeta(payload, req, stateId, dbTarget);
      });
      timing.finish(res, 200);
      sendJson(req, res, 200, receipt);
      if (receipt.changed) broadcastStateUpdated("cdcc", receipt.updatedAt);
    } catch (error) {
      timing.finish(res, error.statusCode || 400);
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/cdcc/balance-status" && req.method === "POST") {
    try {
      const payload = await readJsonPayload(req);
      const requestedKey = String(payload.key || payload.metaKey || "");
      const requestedKeyParts = parseCdccBalanceStatusMetaKey(requestedKey);
      const record = normalizeCdccBalanceStatusRecord(payload.record || {});
      const periodStart = requestedKeyParts?.periodStart || record.periodStart || new Date().toISOString().slice(0, 7);
      const requestedProductKey = requestedKeyParts?.productKey || record.productKey || record.productName || "";
      if (!requestedProductKey) {
        const error = new Error("Invalid CDCC balance status key.");
        error.statusCode = 400;
        throw error;
      }
      const state = await readState(stateId, dbTarget);
      const user = assertCdccMutationUser(cdccUserFromRequest(req, state));
      const targetProduct = findCdccSnapshotBalanceRow(buildCdccSnapshotBalanceRows(state), requestedProductKey);
      if (!targetProduct?.key) {
        const error = new Error("CDCC balance product no longer exists.");
        error.statusCode = 404;
        throw error;
      }
      if (!cdccBalanceRowVisibleToUser(targetProduct, user, state.cdccAssignments)) {
        throw salesApprovalError("Bạn không có quyền cân đối dòng CDCC này.", 403);
      }
      const productKey = targetProduct.key;
      record.productKey = productKey;
      record.productName = record.productName || targetProduct.product_name || "";
      record.periodStart = record.periodStart || periodStart;
      const key = cdccBalanceStatusMetaKey(periodStart, productKey);
      const currentCdcc = normalizeCdccPayload(state);
      const writtenState = await patchState({
        cdccForecastMeta: {
          ...currentCdcc.cdccForecastMeta,
          [key]: { ...currentCdcc.cdccForecastMeta[key], ...record }
        }
      }, { preserveNonEmpty: false }, stateId, dbTarget);
      const persistedRecord = normalizeCdccPayload(writtenState).cdccForecastMeta[key];
      if (!persistedRecord?.status) {
        const error = new Error("CDCC balance status was not persisted.");
        error.statusCode = 500;
        throw error;
      }
      const detailSnapshot = buildCdccDetailSnapshotPayload(writtenState, { productKey, user });
      const detailStatusRecord = detailSnapshot?.cdccForecastMeta?.[key];
      if (!detailSnapshot || !detailStatusRecord?.status) {
        const error = new Error("CDCC detail presentation layer did not receive the saved balance status.");
        error.statusCode = 500;
        throw error;
      }
      sendJson(req, res, 200, {
        ok: true,
        persisted: true,
        key,
        record: persistedRecord,
        detailSnapshot,
        updatedAt: writtenState.updatedAt || ""
      });
      broadcastStateUpdated("cdcc", writtenState.updatedAt);
    } catch (error) {
      sendApiError(req, res, error);
    }
    return true;
  }

  if (pathname === "/api/state" && req.method === "POST") {
    sendJson(req, res, 409, {
      ok: false,
      error: "Full-state writes are disabled. Use module endpoints."
    });
    return true;
  }

  return false;
}

const server = http.createServer((req, res) => {
  // Before routing: include protections on successful, denied and error responses.
  applySecurityHeaders(req, res);
  if (!allowedOrigins().includes("http://" + req.headers.host) ||
      (req.headers.origin && !allowedOrigins().includes(req.headers.origin))) {
    res.writeHead(403);
    res.end("Local demo only");
    return;
  }
  const requestUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  activityAuditContext.run({
    req,
    method: String(req.method || "GET").toUpperCase(),
    pathname: requestUrl.pathname,
    payload: null,
    statusCode: 0,
    startedAt: Date.now()
  }, async () => {
    try {
      if ((req.url || "").startsWith("/api/")) {
        const handled = await handleApi(req, res);
        if (!handled) sendJson(req, res, 404, { ok: false, error: "API route not found" });
        return;
      }
      const redirect = new Map([
        ["/", "/admin/index.html"], ["/admin", "/admin/index.html"],
        ["/admin/", "/admin/index.html"], ["/index.html", "/admin/index.html"],
        ["/login.html", "/admin/login.html"], ["/admin/cdcc-qldb.html", "/admin/cdcc-detail.html"],
        ["/admin/cdcc-dealer.html", "/admin/cdcc-detail.html"], ["/admin/cdcc-npp.html", "/admin/cdcc-detail.html"]
      ]).get(requestUrl.pathname);
      if (redirect) {
        res.writeHead(302, { Location: redirect + requestUrl.search, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      serveStatic(req, res);
    } catch (error) {
      console.error("Unhandled request error", error);
      if (!res.headersSent) {
        sendJson(req, res, 500, { ok: false, error: error.message || "Server error" });
      } else {
        res.end();
      }
    }
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Demo · http://127.0.0.1:${PORT}/admin/index.html`);
});
