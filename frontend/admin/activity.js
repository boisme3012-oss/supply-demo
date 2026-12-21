(() => {
  const state = {
    logs: [],
    filteredLogs: [],
    filteredSummary: { total: 0, today: 0, actors: 0, destructive: 0 },
    loaded: false,
    loading: false,
    displayLayerHydrated: false,
    displayRestorePromise: null,
    displayScope: "",
    displaySignature: "",
    displayFacets: { actors: [], years: [] },
    error: "",
    cacheError: "",
    searchTimer: 0,
    filterFrame: 0,
    filterSequence: 0,
    activeModule: "",
    requestSequence: 0,
    requestController: null,
    loadPromise: null,
    latestLogId: "0",
    historyComplete: false,
    syncTimer: 0,
    routeSequence: 0,
    activeDetailId: "",
    detailRequestSequence: 0,
    detailLayer: null,
    tableBodies: new Map(),
    activeTableBody: null,
    index: {
      byModule: new Map([["", []]]),
      metadata: new WeakMap(),
      summaryByModule: new Map(),
      rowHtml: new WeakMap(),
      actorSetsByModule: new Map(),
      logIds: new Set()
    },
    virtual: {
      frame: 0,
      byModule: new Map()
    }
  };

  const ACTIVITY_TABLE_COLUMN_COUNT = 7;
  const ACTIVITY_VIRTUAL_ROW_HEIGHT = 84;
  const ACTIVITY_VIRTUAL_BLOCK_SIZE = 12;
  const ACTIVITY_VIRTUAL_OVERSCAN = 8;
  const ACTIVITY_TAB_WARM_ROW_COUNT = 48;
  const ACTIVITY_BATCH_TIMEOUT_MS = 20000;
  const ACTIVITY_LAYER_SYNC_INTERVAL_MS = 10000;
  const ACTIVITY_DELTA_BATCH_LIMIT = 500;
  const ACTIVITY_DISPLAY_LAYER_CACHE_PREFIX = "supplyDemoLocal.activity.displayLayer.v7";
  // Audit history is append-only: keep the scoped copy across days and app
  // restarts. Freshness comes from the server delta, not a cache expiration.
  const ACTIVITY_LARGE_CACHE_DB_NAME = "supplyDemoLocal.largeCache.v1";
  const ACTIVITY_LARGE_CACHE_STORE_NAME = "kv";
  let activityDisplayLayerWritePromise = Promise.resolve(false);
  const ACTIVITY_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });

  function activityApiBaseUrl() { return window.location.origin; }

  function activityApiUrl(path = "") {
    const baseUrl = activityApiBaseUrl();
    if (!path) return baseUrl;
    return `${baseUrl}${String(path).startsWith("/") ? path : `/${path}`}`;
  }

  function activitySession() {
    try {
      const session = JSON.parse(window.localStorage.getItem("supplyDemoLocal.authSession.v1") || "{}");
      return session && typeof session === "object" && !Array.isArray(session) ? session : {};
    } catch {
      return {};
    }
  }

  function activityDisplayLayerScope() {
    const session = activitySession();
    return [
      String(activityApiBaseUrl() || window.location.origin || "local").toLowerCase(),
      String(session.username || "anonymous").toLowerCase(),
      String(session.role || "")
    ].join("|");
  }

  function activityDisplayLayerCacheKey() {
    return `${ACTIVITY_DISPLAY_LAYER_CACHE_PREFIX}:${activityDisplayLayerScope()}`;
  }

  function openActivityLargeCacheDb() {
    if (!window.indexedDB) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const request = window.indexedDB.open(ACTIVITY_LARGE_CACHE_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(ACTIVITY_LARGE_CACHE_STORE_NAME)) {
          db.createObjectStore(ACTIVITY_LARGE_CACHE_STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
    });
  }

  async function setActivityLargeCache(key, value) {
    const db = await openActivityLargeCacheDb();
    if (!db) return false;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(ACTIVITY_LARGE_CACHE_STORE_NAME, "readwrite");
      const store = transaction.objectStore(ACTIVITY_LARGE_CACHE_STORE_NAME);
      const request = store.get(key);
      request.onsuccess = () => {
        const previous = request.result;
        // A slower/older tab must not roll the durable cursor back. Compare
        // and write in one transaction so another tab cannot interleave them.
        if (previous?.version === value.version && previous?.scope === value.scope &&
            Array.isArray(previous?.payload?.logs) && /^\d+$/.test(String(previous?.cursor)) &&
            (BigInt(previous.cursor) > BigInt(value.cursor) ||
              (String(previous.cursor) === String(value.cursor) && previous.complete && !value.complete))) return;
        store.put(value, key);
      };
      transaction.oncomplete = () => {
        db.close();
        resolve(true);
      };
      transaction.onerror = transaction.onabort = () => {
        db.close();
        reject(transaction.error || new Error("IndexedDB write failed"));
      };
    });
  }

  async function getActivityLargeCache(key) {
    const db = await openActivityLargeCacheDb();
    if (!db) return null;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(ACTIVITY_LARGE_CACHE_STORE_NAME, "readonly");
      const request = transaction.objectStore(ACTIVITY_LARGE_CACHE_STORE_NAME).get(key);
      let value = null;
      request.onsuccess = () => { value = request.result || null; };
      request.onerror = () => reject(request.error || new Error("IndexedDB read failed"));
      transaction.oncomplete = () => { db.close(); resolve(value); };
      transaction.onerror = transaction.onabort = () => {
        db.close();
        reject(transaction.error || new Error("IndexedDB read failed"));
      };
    });
  }

  // Also filter old browser snapshots / responses from older backends, without
  // guessing that two nearby timestamps belong to the same request.
  function isCdccConfigSideEffect(log = {}) {
    return log.moduleName === "cdccConfigs" && log.entityType === "state_module" &&
      String(log.requestPath || "").split("?")[0] === "/api/cdcc" &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(log.requestMethod) &&
      Number(log.statusCode ?? 200) >= 200 && Number(log.statusCode ?? 200) < 300 &&
      !["sync_anomaly", "system_error"].includes(log.action);
  }

  function normalizedActivityDisplayPayload(payload = {}) {
    const logs = (Array.isArray(payload.logs) ? payload.logs : [])
      .filter(log => log && typeof log === "object" && !Array.isArray(log))
      .filter(log => !isCdccConfigSideEffect(log))
      .map(log => {
        const normalized = { ...log };
        delete normalized.beforeData;
        delete normalized.afterData;
        delete normalized.detailsLoaded;
        return normalized;
      });
    const actors = [...new Set((Array.isArray(payload.facets?.actors) ? payload.facets.actors : [])
      .map(value => String(value || "").trim())
      .filter(Boolean))]
      .sort((left, right) => left.localeCompare(right, "vi"));
    const years = [...new Set((Array.isArray(payload.facets?.years) ? payload.facets.years : [])
      .map(Number)
      .filter(Number.isFinite))]
      .sort((left, right) => right - left);
    return { logs, facets: { actors, years } };
  }

  function activityDisplayPayloadSignature(payload = {}) {
    return JSON.stringify(normalizedActivityDisplayPayload(payload));
  }

  function rememberActivityDisplayLayer(payload = null) {
    if (!state.loaded && !state.displayLayerHydrated) return Promise.resolve(false);
    const normalized = normalizedActivityDisplayPayload(payload || {
      logs: state.logs,
      facets: state.displayFacets
    });
    const scope = activityDisplayLayerScope();
    if (scope !== state.displayScope) return Promise.resolve(false);
    const cacheKey = activityDisplayLayerCacheKey();
    const cursor = state.latestLogId;
    const complete = state.historyComplete;
    activityDisplayLayerWritePromise = activityDisplayLayerWritePromise
      .catch(() => false)
      .then(() => scope !== activityDisplayLayerScope() ? false : setActivityLargeCache(cacheKey, {
        version: 1,
        scope,
        cachedAt: Date.now(),
        cursor,
        complete,
        payload: normalized
      }))
      .catch(error => {
        console.warn("Activity display layer cache skipped.", error);
        return false;
      })
      .then(saved => {
        if (scope === activityDisplayLayerScope()) {
          state.cacheError = saved ? "" : "Chưa lưu được bản sao trên máy; lần mở sau có thể cần tải lại nhật ký.";
          renderSummary();
        }
        return saved;
      });
    return activityDisplayLayerWritePromise;
  }

  function activityAuthFetchOptions(options = {}) {
    let token = "";
    try {
      token = String(window.localStorage.getItem("supplyDemoLocal.authSessionToken.v1") || "").trim();
    } catch {}
    if (!token) return options;
    const headers = new Headers(options.headers || {});
    if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
    return { ...options, headers };
  }

  const ACTION_GROUP_LABELS = {
    create: "Thêm",
    update: "Sửa",
    archive: "Lưu trữ",
    delete: "Xóa",
    view: "Xem",
    login: "Đăng nhập",
    error: "Lỗi hệ thống"
  };

  const ACTION_SUMMARIES = {
    create_or_sync: "Đã thêm hoặc đồng bộ tài khoản",
    cdcc_row_assigned: "Đã phân quyền dòng CDCC",
    cdcc_row_unassigned: "Đã bỏ phân quyền dòng CDCC",
    business_deals_archived: "Đã chuyển dữ liệu bán hàng vào lưu trữ",
    business_tenders_archived: "Đã chuyển dữ liệu Thầu/Dự kiến thầu vào lưu trữ",
    inventory_rows_archived: "Đã chuyển dữ liệu tồn kho vào lưu trữ",
    purchase_plan_rows_archived: "Đã chuyển dữ liệu mua hàng vào lưu trữ",
    inventory_row_restored_from_archive: "Đã khôi phục dòng tồn kho",
    purchase_plan_row_restored_from_archive: "Đã khôi phục dòng mua hàng",
    archived_inventory_row_permanently_deleted: "Đã xóa vĩnh viễn dòng tồn kho",
    archived_purchase_plan_row_permanently_deleted: "Đã xóa vĩnh viễn dòng mua hàng",
    business_deal_restored_from_archive: "Đã khôi phục dữ liệu bán hàng",
    business_tender_restored_from_archive: "Đã khôi phục dữ liệu Thầu/Dự kiến thầu",
    archived_business_deal_permanently_deleted: "Đã xóa vĩnh viễn dữ liệu bán hàng",
    archived_business_tender_permanently_deleted: "Đã xóa vĩnh viễn dữ liệu Thầu/Dự kiến thầu",
    business_deals_deleted: "Đã xóa dữ liệu dự thầu",
    sales_context_read: "Đã xem dữ liệu bán hàng",
    sales_record_draft_targets_read: "Đã xem dữ liệu phục vụ ghi nhận bán hàng",
    sales_record_draft_duplicate: "Đã phát hiện bản nháp ghi nhận bán hàng trùng lặp",
    sales_record_draft_created: "Đã tạo bản nháp ghi nhận bán hàng",
    sales_record_draft_approve: "Đã duyệt bản nháp ghi nhận bán hàng",
    sales_record_draft_rollback: "Đã hoàn tác ghi nhận bán hàng",
    sales_record_draft_return: "Đã trả lại bản nháp ghi nhận bán hàng",
    sales_record_draft_reject: "Đã từ chối bản nháp ghi nhận bán hàng",
    sales_record_draft_reconcile: "Đã đối soát ghi nhận bán hàng",
    business_sale_record_deleted: "Đã xóa lần ghi nhận bán hàng",
    sync_anomaly: "Phát hiện lỗi đồng bộ hệ thống; không xác định là thao tác xóa chủ động",
    system_error: "Lỗi hệ thống",
    login_success: "Đăng nhập thành công",
    login_failed: "Đăng nhập thất bại"
  };

  const ENTITY_TYPE_LABELS = {
    agent_data_access: "Thao tác dữ liệu",
    data_access: "Lượt xem dữ liệu",
    data_operation: "Dữ liệu nghiệp vụ",
    state_module: "Dữ liệu module",
    auth_user: "Tài khoản",
    authentication: "Đăng nhập",
    sales_approval: "Ghi nhận bán hàng"
  };

  const MODULE_LABELS = {
    products: "Sản phẩm",
    businessPlan: "Bán hàng & Thầu",
    sales: "Bán hàng",
    tenders: "Thầu & Dự kiến thầu",
    inventoryPurchase: "Tồn kho & Mua hàng",
    archive: "Lưu trữ",
    import: "Cài đặt hệ thống",
    settingsImportLogs: "Cài đặt hệ thống",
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
    tasks: "Giao việc KD",
    receivables: "Công nợ",
    notes: "Ghi chú",
    accounts: "Cài đặt hệ thống",
    salesApprovals: "Bán hàng AI",
    authUsers: "Cài đặt hệ thống",
    authentication: "Đăng nhập",
    settings: "Cài đặt hệ thống",
    unassigned: "Chưa phân loại",
    system: "Chưa phân loại"
  };

  const byId = id => document.getElementById(id);
  const escapeHtml = value => String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
  const moduleLabel = value => MODULE_LABELS[value] || "Chưa phân loại";
  const entityTypeLabel = value => ENTITY_TYPE_LABELS[value] || "Đối tượng hệ thống";
  const formatNumber = value => new Intl.NumberFormat("vi-VN").format(Number(value || 0));
  const formatTime = value => {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime())
      ? new Intl.DateTimeFormat("vi-VN", { dateStyle: "short", timeStyle: "medium" }).format(date)
      : "—";
  };
  const prettyJson = value => value && typeof value === "object" && Object.keys(value).length
    ? JSON.stringify(value, null, 2)
    : "Không có dữ liệu";

  function inferredActionGroup(action = "") {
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
    if (
      ["delete", "permanent_delete", "archived_inventory_row_permanently_deleted"].includes(normalized) ||
      normalized.includes("delete")
    ) return "delete";
    if (normalized !== "mark_read" && (normalized.endsWith("_read") || normalized.includes("_read_") || normalized.includes("_view"))) return "view";
    return "update";
  }

  function activityActionGroup(log = {}) {
    const group = String(log.actionGroup || "").trim().toLowerCase();
    return ACTION_GROUP_LABELS[group] ? group : inferredActionGroup(log.action);
  }

  function actionLabel(log = {}) {
    const taskLabels = { task_created: "Tạo việc", task_updated: "Sửa việc", task_actions_updated: "Sửa hành động",
      task_result_updated: "Cập nhật kết quả", task_completion_requested: "Báo hoàn thành",
      task_completion_approved: "Duyệt hoàn thành", task_action_deleted: "Xóa hành động", task_archived: "Lưu trữ việc", task_restored: "Khôi phục việc", task_permanently_deleted: "Xóa vĩnh viễn" };
    const debtLabels = { receivables_archive: "Lưu trữ hóa đơn", receivables_restore: "Khôi phục hóa đơn", "receivables_permanent-delete": "Xóa vĩnh viễn",
      "receivables_monthly-import": "Nhập Excel", "receivables_hospital-update": "Sửa bệnh viện", receivables_payment_created: "Ghi nhận thu", receivables_payment_updated: "Sửa khoản thu" };
    return (log.moduleName === "receivables" && debtLabels[log.action]) || (log.moduleName === "tasks" && taskLabels[log.action]) || cdccOperationLabel(log) || ACTION_GROUP_LABELS[activityActionGroup(log)] || "Sửa";
  }

  function cdccOperationLabel(log = {}) {
    if (!["cdcc", "cdccConfigs", "cdccForecasts", "cdccForecastMeta", "cdccSalesHistory", "cdccAssignments", "cdccYears"].includes(log.moduleName)) return "";
    if (["error", "login", "view"].includes(activityActionGroup(log))) return "";
    const label = typeof log.operation?.label === "string" ? log.operation.label : "";
    // Old cached operations are normalized too, while mixed/source-sync labels
    // and unrelated modules keep their original meaning.
    return ["Sửa dự đoán", "Lưu dự đoán"].includes(label) ? "Điều chỉnh CDCC" : label;
  }

  function activityBadgeClass(log = {}) {
    const label = cdccOperationLabel(log);
    const codes = Array.isArray(log.operation?.codes) ? log.operation.codes : [];
    // Empty -> value is also a forecast edit. Only unify the task badge;
    // preserve the recorded action group and the before/after detail data.
    if (label && (codes.includes("forecast") || (!codes.length && ["Sửa dự đoán", "Lưu dự đoán", "Điều chỉnh CDCC"].includes(label)))) return "update";
    return activityActionGroup(log);
  }

  function activityActorLabel(log = {}) {
    return activityActionGroup(log) === "error" ? "Hệ thống" : (log.actorUsername || "Không rõ");
  }

  function activitySummary(log = {}) {
    const operationLabel = cdccOperationLabel(log);
    if (operationLabel) return `CDCC: ${operationLabel}`;
    const action = String(log.action || "").trim().toLowerCase();
    if (ACTION_SUMMARIES[action]) return ACTION_SUMMARIES[action];
    const summary = String(log.summary || "").trim();
    const module = moduleLabel(log.moduleGroup || log.moduleName);
    if (summary && /[À-ỹĐđ]/u.test(summary)) {
      const rawModule = String(log.moduleGroup || log.moduleName || "").trim();
      if (rawModule && summary.toLowerCase().startsWith(`${rawModule.toLowerCase()}:`)) {
        return `${module}:${summary.slice(rawModule.length + 1)}`;
      }
      if (module !== "Chưa phân loại" && /^Chưa phân loại\s*:/i.test(summary)) {
        return `${module}:${summary.slice(summary.indexOf(":") + 1)}`;
      }
      return summary;
    }
    const defaults = {
      create: `Đã thêm dữ liệu · ${module}`,
      update: `Đã sửa dữ liệu · ${module}`,
      archive: `Đã chuyển dữ liệu vào Lưu trữ · ${module}`,
      delete: `Đã xóa dữ liệu · ${module}`,
      view: `Đã xem dữ liệu · ${module}`,
      login: action === "login_failed" ? "Đăng nhập thất bại" : "Đăng nhập thành công",
      error: `Lỗi đồng bộ hệ thống · ${module} · không phải thao tác xóa chủ động`
    };
    return defaults[activityActionGroup(log)] || `Đã sửa dữ liệu · ${module}`;
  }

  const ACTIVITY_FIELD_LABELS = {
    "debtInvoice": "Số hóa đơn",
    "debtDocument": "Số chứng từ",
    "debtSeries": "Ký hiệu hóa đơn",
    "debtInvoiceDate": "Ngày hóa đơn",
    "debtDueDate": "Hạn thanh toán",
    "debtDescription": "Diễn giải",
    "debtAmount": "Giá trị hóa đơn",
    "debtPaymentAmount": "Số tiền thu",
    "debtReturns": "Trả lại / Giảm giá",
    "debtDeductions": "CK thanh toán / Giảm trừ",
    "debtOpeningCollected": "Đã thu ban đầu",
    "debtOpeningDate": "Ngày chốt đã thu ban đầu",
    "debtImportedCollected": "Đã thu theo Excel",
    "debtImportedRemaining": "Còn phải thu theo Excel",
    "debtImportActive": "Còn công nợ theo Excel",
    "debtSalesperson": "Nhân viên bán hàng",
    "debtNote": "Ghi chú",
    "debtPeriod": "Kỳ thu",
    "debtPaymentDate": "Ngày thu thực tế",
    "debtReference": "Chứng từ đối chiếu",
    "debtVoided": "Đã hủy khoản thu",
    "debtChangeReason": "Lý do điều chỉnh",
    "debtCustomerCode": "Mã khách hàng",
    "debtCustomer": "Tên khách hàng",
    "debtChannel": "Kênh",
    "debtHospitalType": "Loại bệnh viện",
    "debtManager": "Người quản lí",
    "debtRegion": "Khu vực",
    "debtArea": "Địa bàn",
    "debtTaxCode": "Mã số thuế",
    "debtStatus": "Trạng thái hóa đơn",
    "debtFilename": "Tên file",
    "debtImportMonth": "Kỳ nhập Excel",
    "debtImportTotal": "Số hóa đơn",
    "debtImportRemaining": "Tổng còn phải thu",
    "debtImportSettled": "Hóa đơn tất toán do vắng trong file",
    "debt_situation": "Tình hình bệnh viện",
    "debt_hospitalAction": "Hướng xử lý của bệnh viện",
    "debt_companyAction": "Hướng xử lý của công ty",
    "debt_supplyConclusion": "Kết luận cung ứng",

    taskStatus: "Trạng thái công việc", taskName: "Tên công việc", taskGroup: "Nhóm công việc", taskPriority: "Ưu tiên",
    taskAction: "Hành động", taskResult: "Kết quả", taskCompletion: "Trạng thái hoàn thành",
    expectedResult: "Kết quả cần đạt", assigneeName: "Người phụ trách", dueDate: "Thời hạn",
    taskPerformers: "Người thực hiện", taskViewers: "Người xem",
    name: "Tên",
    hospitalName: "Tên bệnh viện",
    hospital_name: "Tên bệnh viện",
    productName: "Tên sản phẩm",
    product_name: "Tên sản phẩm",
    customerName: "Tên khách hàng",
    customer_name: "Tên khách hàng",
    username: "Tài khoản",
    role: "Quyền hạn",
    status: "Tình trạng",
    note: "Ghi chú",
    notes: "Ghi chú",
    title: "Tiêu đề",
    content: "Nội dung",
    createdBy: "Người tạo",
    updatedBy: "Người cập nhật",
    catalogNote: "Ghi chú gói thầu",
    description: "Mô tả",
    catalogs: "Danh mục / gói thầu",
    catalogName: "Tên gói thầu",
    catalogStatus: "Tình trạng gói thầu",
    statusDescription: "Mô tả tình trạng",
    status_description: "Mô tả tình trạng",
    plannedAction: "Hành động tiếp theo",
    planned_action: "Hành động tiếp theo",
    plannedActions: "Danh sách hành động",
    planned_actions: "Danh sách hành động",
    assignedUsername: "Tài khoản được phân quyền",
    assigned_username: "Tài khoản được phân quyền",
    startDate: "Ngày bắt đầu",
    start_date: "Ngày bắt đầu",
    endDate: "Ngày kết thúc",
    end_date: "Ngày kết thúc",
    expectedBuildDate: "Ngày dự kiến xây",
    expected_build_date: "Ngày dự kiến xây",
    officialBuildDate: "Ngày xây chính thức",
    official_build_date: "Ngày xây chính thức",
    fileName: "Tên tệp",
    createdAt: "Thời gian tạo",
    updatedAt: "Thời gian cập nhật",
    updated_at: "Thời gian cập nhật",
    quantity: "Số lượng",
    price: "Đơn giá",
    buildRows: "Dữ liệu xây thầu",
    partnerRows: "Dữ liệu đối tác",
    expectedRows: "Dữ liệu dự kiến",
    capabilityRows: "Dữ liệu năng lực",
    sourceSheets: "Trang dữ liệu nguồn",
    participantHospitalIds: "Bệnh viện tham gia",
    totalRowsCount: "Tổng số dòng",
    listType: "Nhóm dữ liệu",
    primaryModule: "Module thao tác chính",
    affectedModules: "Module bị ảnh hưởng"
  };

  const CDCC_ACTIVITY_LABELS = {
    cdccConfigs: "Cấu hình các dòng CDCC",
    cdccForecasts: "Dự đoán CDCC",
    cdccForecastMeta: "Ghi chú / trạng thái CDCC",
    cdccSalesHistory: "Lịch sử bán hàng CDCC",
    cdccAssignments: "Phân quyền sản phẩm CDCC",
    cdccYears: "Thiết lập năm CDCC"
  };

  const CDCC_TECHNICAL_ACTIVITY_FIELDS = new Set([
    "id", "key", "__auditKey", "fingerprint",
    "config_key", "configKey", "product_key", "productKey", "product_id", "productId",
    "row_id", "rowId", "cdcc_row_id", "cdccRowId", "source_row_ids", "sourceRowIds",
    "source_product_id", "sourceProductId", "source_relinked_from_ids", "group_id", "groupId",
    "pipeline_version", "pipelineVersion", "updated_at", "updatedAt"
  ]);

  function isGeneratedCdccCode(value) {
    return /^(?:(?:TT_CAC_SP|DANH_SACH_SP)-\d+|(?:master-)?product-\d{10,}(?:-.*)?|(?:master-)?source-product-.+)$/i.test(String(value || "").trim());
  }

  function isTechnicalActivityField(field, log = {}, beforeValue, afterValue) {
    if (["__auditKey", "fingerprint", "productRefs"].includes(field)) return true;
    if (log.moduleName !== "cdcc" && !CDCC_ACTIVITY_LABELS[log.moduleName]) return false;
    if (CDCC_TECHNICAL_ACTIVITY_FIELDS.has(field)) return true;
    // Product catalog codes may be entered by people. Hide only known generated
    // codes in CDCC, never a real code change or an unrelated module's fields.
    if (["product_code", "productCode"].includes(field)) {
      const values = [beforeValue, afterValue].filter(value => value !== undefined && value !== null && value !== "");
      return values.length > 0 && values.every(isGeneratedCdccCode);
    }
    return false;
  }

  function visibleActivityFields(fields, log, before = {}, after = {}) {
    return fields.filter(field => !isTechnicalActivityField(field, log, before?.[field], after?.[field]));
  }

  function cdccRecordContext(log = {}, entry = {}) {
    if (!CDCC_ACTIVITY_LABELS[log.moduleName]) return null;
    const resolved = log.recordContexts?.[changeIdentity(entry)];
    const context = entry.context || resolved;
    if (entry.context && !entry.context.rowDetails && resolved?.rowDetails) {
      return { ...entry.context, rowDetails: resolved.rowDetails, rowDetailsResolution: resolved.rowDetailsResolution };
    }
    if (context && typeof context === "object" && !Array.isArray(context)) return context;
    const value = entry.value && typeof entry.value === "object" ? entry.value : {};
    return {
      productName: value.productName || value.product_name || "",
      productKey: value.productKey || value.product_key || value.product_id || "",
      ...(log.moduleName === "cdccYears" ? { scope: "global" } : {})
    };
  }

  function cdccContextHtml(context = {}) {
    if (context.scope === "global") return "";
    const monthLabel = value => /^\d{4}-\d{2}$/.test(String(value || ""))
      ? `${String(value).slice(5)}/${String(value).slice(0, 4)}` : "";
    const rows = [
      ["Mã sản phẩm", isGeneratedCdccCode(context.productCode) ? "" : context.productCode],
      ["Bệnh viện", context.hospitalName],
      ["Dòng / khách hàng", context.rowLabel],
      ["Tháng dự đoán", monthLabel(context.month)],
      ["Nguồn dự đoán", context.owner === "admin" ? "Admin" : context.owner === "qldb" ? "QLĐB" : ""],
      ["Kỳ CDCC", [monthLabel(context.periodStart), monthLabel(context.periodEnd)].filter(Boolean).join(" → ")],
      ["Dòng nguồn", [context.sourceSheet, context.sourceRow && `Dòng ${context.sourceRow}`].filter(Boolean).join(" · ")]
    ].filter(([, value]) => value);
    const notice = !context.productName
      ? "Chưa có đủ thông tin để xác định tên sản phẩm. Mã nội bộ được giữ trong phần dữ liệu kỹ thuật."
      : context.resolution === "current"
        ? "Tên sản phẩm/dòng được đối chiếu từ dữ liệu hiện tại; giá trị cũ → mới vẫn lấy từ nhật ký."
        : "";
    return `<div class="activity-record-context">
      ${rows.length ? `<dl>${rows.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}</dl>` : ""}
      ${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
    </div>`;
  }

  function cdccFieldLabel(field, log, context) {
    if (!context) return "";
    if (field === "value") return log.moduleName === "cdccForecasts" ? "Số lượng dự đoán" : "Giá trị";
    return ({
      product_key: "Khóa sản phẩm", product_id: "Mã sản phẩm", config_key: "Khóa cấu hình",
      period_start: "Bắt đầu kỳ", period_end: "Kết thúc kỳ", proposal_rows: "Dòng đề xuất", rows: "Dòng CDCC",
      manualStatus: "Mã trạng thái sản phẩm", manualStatusLabel: "Trạng thái sản phẩm",
      manualStatusUpdatedAt: "Thời gian lưu trạng thái", manualStatusUpdatedBy: "Người lưu trạng thái",
      balancedAt: "Thời gian cân đối", status: "Kết quả cân đối",
      review_state: "Trạng thái duyệt", reviewedBy: "Người duyệt",
      reviewedAt: "Thời gian duyệt", assignedAt: "Thời gian phân quyền", assignedBy: "Người phân quyền"
    })[field] || "";
  }

  const ACTIVITY_COLLECTION_LABELS = {
    debt_invoices: "Hóa đơn Công nợ", debt_payments: "Khoản thu", debt_customers: "Khách hàng Công nợ", debt_imports: "Nhập Excel Công nợ",
    taskWork: "Công việc", taskActions: "Hành động",
    hospitals: "Bệnh viện",
    hospitalCatalogs: "Gói thầu bệnh viện",
    centralTenders: "Đấu thầu tập trung",
    centralTenderCatalogs: "Gói thầu tập trung",
    masterHospitals: "Danh mục bệnh viện",
    customProducts: "Sản phẩm XDDM",
    products: "Sản phẩm",
    executing: "Bán hàng",
    npp: "Nhà phân phối",
    dealers: "Đại lý",
    tenders: "Dự thầu",
    upcoming: "Sắp dự thầu",
    planned: "Dự kiến thầu",
    stock: "Tồn kho",
    purchasePlan: "Kế hoạch mua hàng",
    users: "Tài khoản",
    notes: "Ghi chú",
    rows: "Dòng dữ liệu",
    entries: "Thiết lập"
  };

  function friendlyFieldLabel(key = "") {
    const normalized = String(key || "");
    if (ACTIVITY_FIELD_LABELS[normalized]) return ACTIVITY_FIELD_LABELS[normalized];
    const words = normalized
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/[_-]+/g, " ")
      .trim();
    return words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : "Nội dung";
  }

  function friendlyCollectionLabel(value = "") {
    const normalized = String(value || "").trim();
    return ACTIVITY_COLLECTION_LABELS[normalized] || friendlyFieldLabel(normalized || "Dòng dữ liệu");
  }

  function friendlyDevice(userAgent = "") {
    const source = String(userAgent || "");
    if (!source) return "Không xác định";
    let browser = "Trình duyệt web";
    let operatingSystem = "thiết bị không xác định";
    const chrome = source.match(/(?:Chrome|CriOS)\/(\d+)/i);
    const edge = source.match(/Edg(?:e|A|iOS)?\/(\d+)/i);
    const firefox = source.match(/Firefox\/(\d+)/i);
    const safari = source.match(/Version\/(\d+).+Safari/i);
    if (edge) browser = `Microsoft Edge ${edge[1]}`;
    else if (chrome) browser = `Google Chrome ${chrome[1]}`;
    else if (firefox) browser = `Firefox ${firefox[1]}`;
    else if (safari) browser = `Safari ${safari[1]}`;
    if (/Windows NT 10/i.test(source)) operatingSystem = "Windows 10/11";
    else if (/Windows/i.test(source)) operatingSystem = "Windows";
    else if (/iPhone/i.test(source)) operatingSystem = "iPhone";
    else if (/iPad/i.test(source)) operatingSystem = "iPad";
    else if (/Android/i.test(source)) operatingSystem = "Android";
    else if (/Mac OS X/i.test(source)) operatingSystem = "macOS";
    else if (/Linux/i.test(source)) operatingSystem = "Linux";
    return `${browser} trên ${operatingSystem}`;
  }

  function friendlyValue(value) {
    if (value === null || value === undefined || value === "") return "Chưa có";
    if (typeof value === "boolean") return value ? "Có" : "Không";
    if (typeof value === "number") return formatNumber(value);
    if (typeof value === "string") {
      const date = /^\d{4}-\d{2}-\d{2}(?:T[^\s]+)?$/.test(value) ? new Date(value) : null;
      if (date && !Number.isNaN(date.getTime())) {
        return /T/.test(value)
          ? new Intl.DateTimeFormat("vi-VN", { dateStyle: "short", timeStyle: "medium" }).format(date)
          : new Intl.DateTimeFormat("vi-VN", { dateStyle: "short" }).format(date);
      }
      return value;
    }
    if (Array.isArray(value)) return `${formatNumber(value.length)} mục`;
    if (typeof value === "object") {
      if (Number.isFinite(Number(value.count))) return `${formatNumber(value.count)} mục`;
      const visibleEntries = Object.entries(value).filter(([key]) => key !== "fingerprint");
      if (visibleEntries.length === 1) return friendlyValue(visibleEntries[0][1]);
      return `${formatNumber(visibleEntries.length)} thông tin`;
    }
    return String(value);
  }

  function preferredRecordName(entry = {}) {
    if (String(entry.label || "").trim()) return String(entry.label).trim();
    const source = entry.value && typeof entry.value === "object" ? entry.value : {};
    for (const key of ["hospitalName", "hospital_name", "productName", "product_name", "customerName", "customer_name", "name", "username"]) {
      if (String(source[key] || "").trim()) return String(source[key]).trim();
    }
    const id = String(entry.id || "").trim();
    if (id && id.length <= 70 && !/linked-|index-/i.test(id)) return id;
    return "Dòng dữ liệu được chọn";
  }

  function changeIdentity(entry = {}) {
    return `${String(entry.collection || "rows")}::${String(entry.id || "")}`;
  }

  function changedFieldNames(beforeEntry = {}, afterEntry = {}) {
    const declared = [
      ...(Array.isArray(beforeEntry.changedFields) ? beforeEntry.changedFields : []),
      ...(Array.isArray(afterEntry.changedFields) ? afterEntry.changedFields : [])
    ];
    const beforeValue = beforeEntry.value && typeof beforeEntry.value === "object" ? beforeEntry.value : {};
    const afterValue = afterEntry.value && typeof afterEntry.value === "object" ? afterEntry.value : {};
    const calculated = [...new Set([...Object.keys(beforeValue), ...Object.keys(afterValue)])]
      .filter(key => JSON.stringify(beforeValue[key]) !== JSON.stringify(afterValue[key]));
    return [...new Set([...declared, ...calculated])];
  }

  function renderExpandableValue(value) {
    const text = friendlyValue(value);
    if (text.length <= 220) return escapeHtml(text);
    return `<details class="activity-value-details"><summary><span class="activity-value-preview">${escapeHtml(text.slice(0, 220).trimEnd())}<span class="activity-value-toggle">… Xem đầy đủ</span></span><span class="activity-value-collapse">Thu gọn</span></summary><div class="activity-value-full">${escapeHtml(text)}</div></details>`;
  }

  function renderFieldDifference(field, beforeValue, afterValue, fieldLabel = "") {
    const nestedContentChanged = beforeValue && afterValue && typeof beforeValue === "object" && typeof afterValue === "object" &&
      beforeValue.fingerprint && afterValue.fingerprint && beforeValue.fingerprint !== afterValue.fingerprint;
    return `<div class="activity-field-change">
      <div class="activity-field-name">${escapeHtml(fieldLabel || friendlyFieldLabel(field))}</div>
      <div class="activity-old-value"><span>Cũ</span>${renderExpandableValue(beforeValue)}</div>
      <div class="activity-change-arrow" aria-hidden="true">→</div>
      <div class="activity-new-value"><span>Mới</span>${renderExpandableValue(afterValue)}${nestedContentChanged ? '<small>Nội dung bên trong đã thay đổi</small>' : ""}</div>
    </div>`;
  }

  function renderCdccAssignmentChange(context = {}, previousUsername, assignedUsername) {
    const account = value => value === undefined ? "Không có dữ liệu" : String(value || "").trim() || "Trống";
    const heading = context.productName ? `Sản phẩm: ${context.productName}` : "Chưa xác định được sản phẩm";
    return `<article class="activity-change-card is-update">
      <header><span class="activity-change-kind">Phân quyền</span><div><strong>${escapeHtml(heading)}</strong><small>Tài khoản được phân quyền</small></div></header>
      ${cdccContextHtml(context)}
      <div class="activity-field-change-list">${renderFieldDifference("assignedUsername", account(previousUsername), account(assignedUsername))}</div>
    </article>`;
  }

  function renderRecordChange(kind, beforeEntry = {}, afterEntry = {}, log = {}) {
    const reference = Object.keys(afterEntry).length ? afterEntry : beforeEntry;
    const collection = friendlyCollectionLabel(reference.collection || "rows");
    const context = cdccRecordContext(log, reference);
    const recordProducts = log.recordProducts?.[changeIdentity(reference)];
    const productNames = (recordProducts?.items || []).map(item => item.name).filter(Boolean);
    const heading = log.moduleName === "tasks" ? `Công việc: ${log.taskContext?.objectName || reference.label || ""}` : context
      ? context.scope === "global" ? "Thiết lập chung CDCC" : context.productName ? `Sản phẩm: ${context.productName}` : "Chưa xác định được sản phẩm"
      : productNames.length ? `Sản phẩm: ${productNames.join("; ")}` : collection;
    const name = context ? cdccOperationLabel(log) || CDCC_ACTIVITY_LABELS[log.moduleName]
      : log.moduleName === "products" && productNames.length ? "Thông tin sản phẩm" : preferredRecordName(reference);
    const labels = { create: "Đã thêm", update: "Đã sửa", delete: "Đã xóa" };
    const beforeValue = beforeEntry.value && typeof beforeEntry.value === "object" ? beforeEntry.value : {};
    const afterValue = afterEntry.value && typeof afterEntry.value === "object" ? afterEntry.value : {};
    if (log.moduleName === "cdccAssignments" &&
        (Object.hasOwn(beforeValue, "assignedUsername") || Object.hasOwn(afterValue, "assignedUsername"))) {
      return renderCdccAssignmentChange(context || {},
        kind === "create" ? "" : beforeValue.assignedUsername,
        kind === "delete" ? "" : afterValue.assignedUsername);
    }
    const recordedFields = kind === "update"
      ? changedFieldNames(beforeEntry, afterEntry)
      : Object.keys(kind === "create" ? afterValue : beforeValue);
    const visibleFields = visibleActivityFields(recordedFields, log, beforeValue, afterValue);
    if (recordedFields.length && !visibleFields.length) return "";
    const fields = kind === "update" || ["tasks", "receivables"].includes(log.moduleName) ? visibleFields : visibleFields.slice(0, 8);
    const details = fields.length
      ? fields.map(field => renderFieldDifference(
        field,
        kind === "create" ? null : beforeValue[field],
        kind === "delete" ? null : afterValue[field],
        cdccFieldLabel(field, log, context)
      )).join("")
      : `<div class="activity-change-message">${kind === "create" ? "Một dòng dữ liệu mới đã được thêm." : kind === "delete" ? "Dòng dữ liệu này đã được xóa." : "Nội dung của dòng đã được cập nhật."}</div>`;
    return `<article class="activity-change-card is-${kind}">
      <header>
        <span class="activity-change-kind">${labels[kind]}</span>
        <div><strong>${escapeHtml(heading)}</strong><small>${escapeHtml(name)}</small></div>
      </header>
      ${context ? cdccContextHtml(context) : ""}
      ${recordProducts?.items?.some(item => item.fromCurrentState) ? '<div class="activity-record-context"><p>Tên sản phẩm được đối chiếu từ dữ liệu hiện tại; giá trị cũ → mới vẫn lấy từ nhật ký.</p></div>' : ""}
      <div class="activity-field-change-list">${details}</div>
    </article>`;
  }

  function renderCdccForecastChanges(log, changes) {
    const handled = new Set();
    if (log.moduleName !== "cdccForecasts") return { html: "", handled };
    const products = new Map();
    const monthLabel = value => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || ""))
      ? `${value.slice(5)}/${value.slice(0, 4)}` : "Chưa rõ tháng";
    const present = value => value !== undefined && value !== null && value !== "";
    for (const change of changes) {
      const { kind, beforeEntry, afterEntry } = change;
      const reference = kind === "delete" ? beforeEntry : afterEntry;
      const fields = visibleActivityFields(changedFieldNames(beforeEntry, afterEntry), log, beforeEntry.value, afterEntry.value);
      if (!fields.includes("value") || fields.some(field => field !== "value")) continue;
      const oldValue = kind === "create" ? null : beforeEntry.value?.value;
      const newValue = kind === "delete" ? null : afterEntry.value?.value;
      // Unusual legacy structures still use the generic renderer; never hide their fields.
      if ([oldValue, newValue].some(value => value !== null && typeof value === "object")) continue;
      handled.add(change);
      if (kind === "update" && JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
      const context = cdccRecordContext(log, reference) || {};
      const productId = JSON.stringify([
        context.productKey || changeIdentity(reference), context.productName, context.productCode,
        context.periodStart, context.periodEnd
      ]);
      if (!products.has(productId)) products.set(productId, { context, rows: new Map() });
      const product = products.get(productId);
      product.currentInfo ||= context.resolution === "current" || context.rowDetailsResolution === "current";
      // IDs, not similar hospital names, define a row. Keep Admin and QLĐB forecasts separate.
      const rowId = JSON.stringify([
        context.rowId || changeIdentity(reference), context.owner, context.rowLabel,
        context.hospitalName, context.sourceSheet, context.sourceRow, context.rowDetails
      ]);
      if (!product.rows.has(rowId)) product.rows.set(rowId, { context, cells: [] });
      product.rows.get(rowId).cells.push({ kind, month: context.month, oldValue, newValue });
    }
    const sourceLabels = { executing: "1. QLĐB", npp: "2. NPP", dealers: "3. Đại lý", tenders: "Thầu", upcoming: "Sắp dự thầu", planned: "Dự kiến thầu" };
    const html = [...products.values()].map(product => {
      const { context } = product;
      const rows = [...product.rows.values()];
      const detailValue = (row, key) => row.context.rowDetails?.[key];
      const sourceLabel = row => [row.context.sourceSheet || sourceLabels[detailValue(row, "sourceType")],
        row.context.sourceRow && `Dòng ${row.context.sourceRow}`].filter(Boolean).join(" · ");
      const optional = [
        ["Nguồn", sourceLabel],
        ["Khu vực", row => detailValue(row, "region")],
        ["Địa bàn / bệnh viện", row => row.context.hospitalName || row.context.rowLabel || "Chưa xác định dòng", true],
        ["Ngày bắt đầu", row => detailValue(row, "startDate")],
        ["Ngày kết thúc", row => detailValue(row, "endDate")],
        ["QLĐB", row => detailValue(row, "manager")],
        ["SLTT", row => detailValue(row, "targetQuantity")],
        ["SLĐB", row => detailValue(row, "deliveredQuantity")],
        ["SLCL", row => detailValue(row, "remainingQuantity")],
        ["Tiến độ", row => detailValue(row, "progress")]
      ];
      const columns = optional.filter(([, value, required]) => required || rows.some(row => present(value(row))));
      const currentInfo = product.currentInfo;
      const period = [context.periodStart, context.periodEnd].filter(Boolean).map(monthLabel).join(" → ");
      const title = context.productName ? `Sản phẩm: ${context.productName}` : "Chưa xác định được sản phẩm";
      const description = [!isGeneratedCdccCode(context.productCode) && context.productCode, period && `Kỳ CDCC ${period}`].filter(Boolean).join(" · ");
      const quantity = value => value === null || value === "" ? "Trống"
        : value === undefined ? "Không có dữ liệu" : friendlyValue(value);
      return `<section class="activity-cdcc-forecast-group">
        <header><strong>${escapeHtml(title)}</strong>${description ? `<small>${escapeHtml(description)}</small>` : ""}</header>
        <div class="activity-cdcc-forecast-scroll" role="region" aria-label="Thay đổi dự đoán của ${escapeHtml(context.productName || "sản phẩm chưa xác định")}" tabindex="0">
          <table class="activity-cdcc-forecast-table">
            <thead><tr>${columns.map(([label]) => `<th scope="col">${escapeHtml(label)}</th>`).join("")}<th scope="col">Số lượng dự đoán thay đổi</th></tr></thead>
            <tbody>${rows.map(row => `<tr>
              ${columns.map(([label, value]) => `<td${label === "Địa bàn / bệnh viện" ? ' class="activity-cdcc-location"' : ""}>${escapeHtml(present(value(row)) ? friendlyValue(value(row)) : "—")}</td>`).join("")}
              <td class="activity-cdcc-changed-months"><div class="activity-cdcc-cell-list">${row.cells.sort((a, b) => String(a.month || "").localeCompare(String(b.month || ""))).map(cell => `
                <div class="activity-cdcc-cell-change is-${cell.kind}">
                  <strong>${cell.month ? "Tháng " : ""}${escapeHtml(monthLabel(cell.month))} · ${row.context.owner === "admin" ? "Admin" : row.context.owner === "qldb" ? "QLĐB" : "Chưa rõ nguồn dự đoán"}</strong>
                  <div class="activity-cdcc-quantity-change">
                    <span class="activity-cdcc-old"><small>Cũ</small>${escapeHtml(quantity(cell.oldValue))}</span>
                    <span class="activity-cdcc-quantity-arrow" aria-hidden="true">→</span>
                    <span class="activity-cdcc-new"><small>Mới</small>${escapeHtml(quantity(cell.newValue))}</span>
                  </div>
                </div>`).join("")}</div></td>
            </tr>`).join("")}</tbody>
          </table>
        </div>
        ${currentInfo ? '<p class="activity-cdcc-forecast-note">Thông tin dòng được đối chiếu từ dữ liệu hiện tại; số lượng cũ → mới lấy từ nhật ký.</p>' : ""}
        ${!context.productName ? '<p class="activity-cdcc-forecast-note">Chưa đủ thông tin để xác định tên sản phẩm.</p>' : ""}
      </section>`;
    }).join("");
    return { html, handled };
  }

  function renderGenericDifferences(log = {}, requestedKind = "update") {
    const before = log.beforeData && typeof log.beforeData === "object" ? log.beforeData : {};
    const after = log.afterData && typeof log.afterData === "object" ? log.afterData : {};
    const reserved = new Set(["state", "request", "updated", "added", "removed", "truncated", "primaryModule", "affectedModules", "operation", "technicalChanges", "productRefs", "taskContext", "receivablesContext"]);
    const fields = visibleActivityFields([...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter(key => !reserved.has(key) && JSON.stringify(before[key]) !== JSON.stringify(after[key])), log, before, after);
    if (!fields.length) return "";
    const kind = ["create", "update", "delete"].includes(requestedKind) ? requestedKind : "update";
    const labels = { create: "Đã thêm", update: "Đã sửa", delete: "Đã xóa" };
    return `<article class="activity-change-card is-${kind}">
      <header><span class="activity-change-kind">${labels[kind]}</span><div><strong>${escapeHtml(moduleLabel(log.moduleGroup || log.moduleName))}</strong><small>Thông tin chung</small></div></header>
      <div class="activity-field-change-list">${fields.map(field => renderFieldDifference(field, before[field], after[field])).join("")}</div>
    </article>`;
  }

  function renderFriendlyChanges(log = {}) {
    const before = log.beforeData && typeof log.beforeData === "object" ? log.beforeData : {};
    const after = log.afterData && typeof log.afterData === "object" ? log.afterData : {};
    const beforeUpdated = Array.isArray(before.updated) ? before.updated : [];
    const afterUpdated = Array.isArray(after.updated) ? after.updated : [];
    const group = activityActionGroup(log);
    if (group === "error") {
      return `<div class="activity-friendly-empty is-error"><strong>${escapeHtml(activitySummary(log))}</strong><span>Chênh lệch dữ liệu chỉ được giữ để điều tra kỹ thuật. Nhật ký này không phải bằng chứng tài khoản đã chủ động xóa dữ liệu.</span></div>`;
    }
    // Older redundant access records put the previous account in afterData.
    // Display its actual transition, not two unrelated empty -> account fields.
    if (log.moduleName === "cdcc" && ["cdcc_row_assigned", "cdcc_row_unassigned"].includes(log.action) &&
        Object.hasOwn(after, "previousAssignedUsername") && Object.hasOwn(after, "assignedUsername")) {
      return renderCdccAssignmentChange({ productName: after.productName || "", productKey: after.productKey || "", resolution: "snapshot" },
        after.previousAssignedUsername, after.assignedUsername);
    }
    const beforeMap = new Map(beforeUpdated.map(entry => [changeIdentity(entry), entry]));
    const afterMap = new Map(afterUpdated.map(entry => [changeIdentity(entry), entry]));
    const updatedKeys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])];
    const changes = [
      ...(Array.isArray(after.added) ? after.added : []).map(entry => ({ kind: "create", beforeEntry: {}, afterEntry: entry })),
      ...updatedKeys.map(key => ({ kind: "update", beforeEntry: beforeMap.get(key) || {}, afterEntry: afterMap.get(key) || {} })),
      ...(Array.isArray(before.removed) ? before.removed : []).map(entry => ({ kind: "delete", beforeEntry: entry, afterEntry: {} }))
    ];
    const forecast = renderCdccForecastChanges(log, changes);
    const cards = [forecast.html, ...changes.filter(change => !forecast.handled.has(change))
      .map(change => renderRecordChange(change.kind, change.beforeEntry, change.afterEntry, log))].filter(Boolean);
    if (after.truncated && forecast.html) cards.push('<p class="activity-cdcc-forecast-note">Nhật ký chỉ lưu một phần các thay đổi trong lần thao tác này.</p>');
    const generic = ["login", "view"].includes(group) ? "" : renderGenericDifferences(log, group);
    if (generic) cards.push(generic);
    if (cards.length) return cards.join("");
    const technicalOnly = changes.some(change => changedFieldNames(change.beforeEntry, change.afterEntry)
      .some(field => isTechnicalActivityField(field, log, change.beforeEntry.value?.[field], change.afterEntry.value?.[field]))) ||
      [...new Set([...Object.keys(before), ...Object.keys(after)])].some(field =>
        JSON.stringify(before[field]) !== JSON.stringify(after[field]) && isTechnicalActivityField(field, log, before[field], after[field]));
    if (technicalOnly) {
      return '<div class="activity-friendly-empty"><strong>Không có thay đổi nghiệp vụ để hiển thị.</strong><span>Các trường kỹ thuật tự sinh được giữ trong “Xem dữ liệu kỹ thuật”.</span></div>';
    }
    const messages = {
      login: String(log.action || "") === "login_failed" ? "Hệ thống ghi nhận một lần đăng nhập không thành công." : "Tài khoản đã đăng nhập vào hệ thống thành công.",
      view: "Tài khoản chỉ xem dữ liệu; không có nội dung nào bị thay đổi.",
      create: "Hệ thống đã ghi nhận dữ liệu mới được thêm.",
      archive: "Hệ thống đã chuyển dữ liệu khỏi màn vận hành vào Lưu trữ.",
      delete: "Hệ thống đã ghi nhận dữ liệu bị xóa.",
      update: "Hệ thống đã ghi nhận thao tác sửa, nhưng nhật ký cũ không có đủ chi tiết để so sánh từng trường.",
      error: "Hệ thống phát hiện đồng bộ bất thường và không quy kết đây là thao tác xóa chủ động."
    };
    return `<div class="activity-friendly-empty is-${escapeHtml(group)}"><strong>${escapeHtml(activitySummary(log))}</strong><span>${escapeHtml(messages[group] || messages.update)}</span></div>`;
  }

  function activityProductLabel(log = {}) {
    const subject = activitySubject(log);
    const names = (Array.isArray(subject?.items) ? subject.items : [])
      .map(item => typeof item?.name === "string" ? item.name.trim() : "").filter(Boolean);
    if (subject?.unresolved) names.push(isXddmActivity(log) ? "Chưa xác định địa bàn/bệnh viện" : "Chưa xác định sản phẩm");
    if (subject?.truncated) names.push("Nhật ký chỉ lưu một phần thay đổi");
    return [...new Set(names)].join("; ") || "—";
  }

  function activityProductTitle(log = {}) {
    const subject = activitySubject(log);
    const currentNames = (Array.isArray(subject?.items) ? subject.items : [])
      .filter(item => item?.fromCurrentState).map(item => item.name);
    return activityProductLabel(log) + (currentNames.length
      ? `\nTên đối chiếu từ dữ liệu hiện tại: ${currentNames.join("; ")}` : "");
  }

  function isXddmActivity(log = {}) {
    return ["xddm", "xddmDemo", "xddmNotifications"].includes(log.moduleName) || log.moduleGroup === "xddm";
  }

  function activitySubject(log = {}) {
    if (log.moduleName === "receivables" || log.moduleGroup === "receivables") {
      const context = log.receivablesContext || {};
      const name = [context.customerName, context.invoiceNumber].filter(Boolean).join(" · ");
      return { items: name ? [{ name }] : [] };
    }
    if (log.moduleName === "tasks" || log.moduleGroup === "tasks") return { items: log.taskContext?.objectName ? [{ name: log.taskContext.objectName }] : [] };
    return isXddmActivity(log) ? log.hospitals : log.products;
  }

  function friendlyEntity(log = {}) {
    const before = log.beforeData && typeof log.beforeData === "object" ? log.beforeData : {};
    const after = log.afterData && typeof log.afterData === "object" ? log.afterData : {};
    const entries = [
      ...(Array.isArray(after.added) ? after.added : []),
      ...(Array.isArray(after.updated) ? after.updated : []),
      ...(Array.isArray(before.removed) ? before.removed : [])
    ];
    if (entries.length) return `${friendlyCollectionLabel(entries[0].collection)} · ${formatNumber(entries.length)} dòng`;
    const label = entityTypeLabel(log.entityType);
    return log.entityId ? `${label} · ${log.entityId}` : label;
  }

  function friendlyDetailTitle(log = {}) {
    if (["tasks", "receivables"].includes(log.moduleName) || cdccOperationLabel(log)) return activitySummary(log);
    const before = log.beforeData && typeof log.beforeData === "object" ? log.beforeData : {};
    const after = log.afterData && typeof log.afterData === "object" ? log.afterData : {};
    const group = activityActionGroup(log);
    if (["login", "view", "error"].includes(group)) return activitySummary(log);
    const count = group === "create"
      ? (Array.isArray(after.added) ? after.added.length : 0)
      : group === "delete"
        ? (Array.isArray(before.removed) ? before.removed.length : 0)
        : Math.max(Array.isArray(before.updated) ? before.updated.length : 0, Array.isArray(after.updated) ? after.updated.length : 0);
    const countText = count ? ` ${formatNumber(count)} dòng` : " dữ liệu";
    return `${moduleLabel(log.moduleGroup || log.moduleName)}: ${actionLabel(log).toLowerCase()}${countText}`;
  }

  const padDatePart = value => String(value).padStart(2, "0");

  function selectedDateRange() {
    const year = Number(byId("activityYearFilter")?.value || 0);
    const month = Number(byId("activityMonthFilter")?.value || 0);
    const day = Number(byId("activityDayFilter")?.value || 0);
    if (!year) return { from: "", to: "" };
    if (!month) return { from: `${year}-01-01`, to: `${year}-12-31` };
    const lastDay = new Date(year, month, 0).getDate();
    if (!day) {
      return {
        from: `${year}-${padDatePart(month)}-01`,
        to: `${year}-${padDatePart(month)}-${padDatePart(lastDay)}`
      };
    }
    const exactDate = `${year}-${padDatePart(month)}-${padDatePart(Math.min(day, lastDay))}`;
    return { from: exactDate, to: exactDate };
  }

  function filterValues() {
    const dateRange = selectedDateRange();
    return {
      search: byId("activitySearchInput")?.value.trim() || "",
      actor: byId("activityActorFilter")?.value || "",
      module: state.activeModule,
      actionGroup: byId("activityActionFilter")?.value || "",
      from: dateRange.from,
      to: dateRange.to
    };
  }

  function activityFilterSignature(filters = filterValues()) {
    return [
      filters.module,
      filters.search,
      filters.actor,
      filters.actionGroup,
      filters.from,
      filters.to
    ].join("\u001f");
  }

  function activityDateKey(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return "";
    const parts = Object.fromEntries(
      ACTIVITY_DATE_FORMATTER.formatToParts(date)
        .filter(part => part.type !== "literal")
        .map(part => [part.type, part.value])
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  function activitySearchText(log = {}) {
    return [
      log.actorUsername,
      log.action,
      log.moduleName,
      log.moduleGroup,
      moduleLabel(log.moduleGroup || log.moduleName),
      cdccOperationLabel(log),
      activityProductLabel(log),
      log.summary,
      log.entityType,
      log.entityId,
      log.requestMethod,
      log.requestPath,
      log.ipAddress
    ].map(value => String(value || "").toLocaleLowerCase("vi")).join(" ");
  }

  function emptyActivitySummary() {
    return { total: 0, today: 0, actors: 0, destructive: 0 };
  }

  function activityLogId(log = {}) {
    return String(log.id ?? "").trim();
  }

  function highestActivityLogId(logs = [], fallback = "0") {
    let highest = /^\d+$/.test(String(fallback)) ? BigInt(fallback) : 0n;
    logs.forEach(log => {
      const id = activityLogId(log);
      if (!/^\d+$/.test(id)) return;
      const numericId = BigInt(id);
      if (numericId > highest) highest = numericId;
    });
    return highest.toString();
  }

  function activityTabModules() {
    const modules = [...document.querySelectorAll("[data-activity-module]")]
      .map(tab => String(tab.dataset.activityModule || ""));
    return [...new Set(["", ...modules])];
  }

  function ensureActivityTabBodies() {
    const originalBody = byId("activityTableBody");
    const table = originalBody?.closest("table");
    if (!originalBody || !table) return;
    activityTabModules().forEach(moduleName => {
      let body = moduleName === ""
        ? originalBody
        : [...table.tBodies].find(item => item.dataset.activityModuleBody === moduleName);
      if (!body) {
        body = document.createElement("tbody");
        body.dataset.activityModuleBody = moduleName;
        body.hidden = true;
        table.appendChild(body);
      }
      if (moduleName === "") body.dataset.activityModuleBody = "";
      state.tableBodies.set(moduleName, body);
    });
    if (!state.activeTableBody?.isConnected) {
      state.activeTableBody = [...state.tableBodies.values()].find(body => !body.hidden) || originalBody;
    }
  }

  function activityTableBodyElement(moduleName = state.activeModule) {
    const key = String(moduleName || "");
    const cachedBody = state.tableBodies.get(key);
    if (cachedBody?.isConnected) return cachedBody;
    ensureActivityTabBodies();
    return state.tableBodies.get(key) || byId("activityTableBody");
  }

  function showActivityTableBody(moduleName = state.activeModule) {
    if (!state.tableBodies.size) ensureActivityTabBodies();
    const activeModule = String(moduleName || "");
    const body = activityTableBodyElement(activeModule);
    if (state.activeTableBody !== body) {
      if (state.activeTableBody?.isConnected) state.activeTableBody.hidden = true;
      body.hidden = false;
      state.activeTableBody = body;
    } else if (body.hidden) {
      body.hidden = false;
    }
    const scroll = activityTableScrollElement();
    const virtualState = activityVirtualState(activeModule);
    if (scroll && Math.abs(scroll.scrollTop - virtualState.scrollTop) > 1) {
      scroll.scrollTop = virtualState.scrollTop;
    }
    return body;
  }

  function activityMetadata(log = {}) {
    let metadata = state.index.metadata.get(log);
    if (metadata) return metadata;
    metadata = {
      module: String(log.moduleGroup || log.moduleName || ""),
      actionGroup: activityActionGroup(log),
      dateKey: activityDateKey(log.createdAt),
      searchText: ""
    };
    state.index.metadata.set(log, metadata);
    return metadata;
  }

  function buildActivityIndex(logs = []) {
    const tabModules = activityTabModules();
    const byModule = new Map(tabModules.map(moduleName => [moduleName, moduleName ? [] : logs]));
    const metadata = new WeakMap();
    const summaryBuilders = new Map();
    const rowHtml = new WeakMap();
    const logIds = new Set(logs.map(activityLogId).filter(Boolean));
    const today = activityDateKey(new Date());
    const summaryBuilder = moduleName => {
      if (!summaryBuilders.has(moduleName)) {
        summaryBuilders.set(moduleName, { total: 0, today: 0, actors: new Set(), destructive: 0 });
      }
      return summaryBuilders.get(moduleName);
    };
    const addToSummary = (summary, log, logMetadata) => {
      summary.total += 1;
      if (logMetadata.dateKey === today) summary.today += 1;
      if (String(log.actorUsername || "").trim()) summary.actors.add(String(log.actorUsername).trim());
      if (logMetadata.actionGroup === "delete") summary.destructive += 1;
    };

    tabModules.forEach(summaryBuilder);
    logs.forEach(log => {
      const moduleName = String(log.moduleGroup || log.moduleName || "");
      const logMetadata = {
        module: moduleName,
        actionGroup: activityActionGroup(log),
        dateKey: activityDateKey(log.createdAt),
        searchText: ""
      };
      metadata.set(log, logMetadata);
      if (moduleName && !byModule.has(moduleName)) byModule.set(moduleName, []);
      if (moduleName) byModule.get(moduleName).push(log);
      addToSummary(summaryBuilder(""), log, logMetadata);
      if (moduleName) addToSummary(summaryBuilder(moduleName), log, logMetadata);
    });

    const summaryByModule = new Map();
    const actorSetsByModule = new Map();
    summaryBuilders.forEach((summary, moduleName) => {
      actorSetsByModule.set(moduleName, new Set(summary.actors));
      summaryByModule.set(moduleName, {
        total: summary.total,
        today: summary.today,
        actors: summary.actors.size,
        destructive: summary.destructive
      });
    });
    state.index = { byModule, metadata, summaryByModule, rowHtml, actorSetsByModule, logIds };
    state.latestLogId = highestActivityLogId(logs);
    tabModules.forEach(moduleName => {
      (byModule.get(moduleName) || [])
        .slice(0, ACTIVITY_TAB_WARM_ROW_COUNT)
        .forEach(activityRowHtml);
    });
  }

  function activityMatchesFilters(log = {}, filters = filterValues(), metadata = activityMetadata(log)) {
    if (filters.module && metadata.module !== filters.module) return false;
    if (filters.actor && String(log.actorUsername || "") !== filters.actor) return false;
    if (filters.actionGroup && metadata.actionGroup !== filters.actionGroup) return false;
    if (filters.from && (!metadata.dateKey || metadata.dateKey < filters.from)) return false;
    if (filters.to && (!metadata.dateKey || metadata.dateKey > filters.to)) return false;
    const search = String(filters.search || "").toLocaleLowerCase("vi");
    if (!search) return true;
    if (!metadata.searchText) metadata.searchText = activitySearchText(log);
    return metadata.searchText.includes(search);
  }

  function summarizeActivityLogs(logs = []) {
    const actorNames = new Set();
    let today = 0;
    let destructive = 0;
    const todayKey = activityDateKey(new Date());
    logs.forEach(log => {
      const metadata = activityMetadata(log);
      if (metadata.dateKey === todayKey) today += 1;
      if (metadata.actionGroup === "delete") destructive += 1;
      if (String(log.actorUsername || "").trim()) actorNames.add(String(log.actorUsername).trim());
    });
    return {
      total: logs.length,
      today,
      actors: actorNames.size,
      destructive
    };
  }

  function activityTableScrollElement() {
    return document.querySelector(".activity-table-scroll");
  }

  function activityVirtualState(moduleName = state.activeModule) {
    const key = String(moduleName || "");
    if (!state.virtual.byModule.has(key)) {
      state.virtual.byModule.set(key, {
        scrollTop: 0,
        windowKey: "",
        filterSignature: "",
        filteredLogs: null,
        filteredSummary: null,
        filteredActorNames: new Set()
      });
    }
    return state.virtual.byModule.get(key);
  }

  function resetActivityVirtualWindow({ scrollTop = true } = {}) {
    const virtualState = activityVirtualState();
    virtualState.windowKey = "";
    if (!scrollTop) return;
    state.virtual.byModule.forEach(tabVirtualState => {
      tabVirtualState.scrollTop = 0;
      tabVirtualState.windowKey = "";
      tabVirtualState.filterSignature = "";
    });
    const scroll = activityTableScrollElement();
    if (scroll) scroll.scrollTop = 0;
  }

  function applyActivityFilters({ resetScroll = true } = {}) {
    const filters = filterValues();
    const filterSignature = activityFilterSignature(filters);
    const virtualState = activityVirtualState(filters.module);
    const filterChanged = virtualState.filterSignature !== filterSignature;
    if (resetScroll) resetActivityVirtualWindow();
    const candidates = state.index.byModule.get(filters.module) || [];
    const hasSecondaryFilters = Boolean(filters.search || filters.actor || filters.actionGroup || filters.from || filters.to);
    state.filteredLogs = hasSecondaryFilters
      ? candidates.filter(log => activityMatchesFilters(log, filters))
      : candidates;
    state.filteredSummary = hasSecondaryFilters
      ? summarizeActivityLogs(state.filteredLogs)
      : (state.index.summaryByModule.get(filters.module) || emptyActivitySummary());
    virtualState.filterSignature = filterSignature;
    virtualState.filteredLogs = state.filteredLogs;
    virtualState.filteredSummary = state.filteredSummary;
    virtualState.filteredActorNames = new Set(
      state.filteredLogs.map(log => String(log.actorUsername || "").trim()).filter(Boolean)
    );
    showActivityTableBody(filters.module);
    renderSummary();
    renderTable({ force: filterChanged || resetScroll });
  }

  function scheduleActivityFilterApply({ resetScroll = true } = {}) {
    const filterSequence = ++state.filterSequence;
    if (state.filterFrame) window.cancelAnimationFrame(state.filterFrame);
    state.filterFrame = window.requestAnimationFrame(() => {
      state.filterFrame = 0;
      window.setTimeout(() => {
        if (filterSequence !== state.filterSequence) return;
        applyActivityFilters({ resetScroll });
      }, 0);
    });
  }

  function updateSelect(select, values, placeholder, labeler = value => value) {
    if (!select) return;
    const selected = select.value;
    select.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>${(values || []).map(value =>
      `<option value="${escapeHtml(value)}">${escapeHtml(labeler(value))}</option>`
    ).join("")}`;
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
  }

  function updateTimeFilters(years = null) {
    const yearSelect = byId("activityYearFilter");
    const monthSelect = byId("activityMonthFilter");
    const daySelect = byId("activityDayFilter");
    if (!yearSelect || !monthSelect || !daySelect) return;

    if (Array.isArray(years)) {
      const availableYears = [...new Set([
        new Date().getFullYear(),
        ...years.map(Number).filter(year => Number.isInteger(year) && year > 0)
      ])].sort((left, right) => right - left);
      updateSelect(yearSelect, availableYears, "Tất cả năm");
    }

    const selectedYear = Number(yearSelect.value || 0);
    const selectedMonth = Number(monthSelect.value || 0);
    const selectedDay = daySelect.value;
    monthSelect.disabled = !selectedYear;
    updateSelect(monthSelect, Array.from({ length: 12 }, (_, index) => index + 1), "Tất cả tháng", value => `Tháng ${value}`);
    if (!selectedYear) monthSelect.value = "";

    const activeMonth = Number(monthSelect.value || selectedMonth || 0);
    daySelect.disabled = !selectedYear || !activeMonth;
    const dayCount = selectedYear && activeMonth ? new Date(selectedYear, activeMonth, 0).getDate() : 0;
    updateSelect(daySelect, Array.from({ length: dayCount }, (_, index) => index + 1), "Tất cả ngày", value => `Ngày ${value}`);
    if (selectedDay && [...daySelect.options].some(option => option.value === selectedDay)) daySelect.value = selectedDay;
    if (daySelect.disabled) daySelect.value = "";
  }

  function renderSummary() {
    const summary = state.filteredSummary;
    byId("activityTotalKpi").textContent = formatNumber(summary.total);
    byId("activityTodayKpi").textContent = formatNumber(summary.today);
    byId("activityActorsKpi").textContent = formatNumber(summary.actors);
    byId("activityDestructiveKpi").textContent = formatNumber(summary.destructive);
    if (state.loading && !state.loaded && !state.displayLayerHydrated) {
      byId("activitySummary").textContent = "Đang tải nhật ký theo từng đợt...";
      return;
    }
    if (state.error && !state.loaded && !state.displayLayerHydrated) {
      byId("activitySummary").textContent = state.error;
      return;
    }
    const filteredCount = state.filteredLogs.length;
    const totalCount = state.logs.length;
    const countText = filteredCount === totalCount
      ? `${formatNumber(filteredCount)} hoạt động`
      : `${formatNumber(filteredCount)} / ${formatNumber(totalCount)} hoạt động`;
    const statusText = state.loading
      ? (state.historyComplete ? " · đang đồng bộ hoạt động mới" : " · đang tải tiếp nhật ký")
      : state.error
        ? ` · tải lại thất bại: ${state.error}`
        : "";
    const cacheText = state.cacheError ? ` · ${state.cacheError}` : "";
    byId("activitySummary").textContent = `${countText} · render theo vùng đang xem${statusText}${cacheText}`;
  }

  function activityVirtualSpacerRow(height) {
    const safeHeight = Math.max(Number(height) || 0, 0);
    if (safeHeight < 1) return "";
    return `<tr class="virtual-spacer-row activity-virtual-spacer" style="height:${Math.round(safeHeight)}px"><td colspan="${ACTIVITY_TABLE_COLUMN_COUNT}"></td></tr>`;
  }

  function activityRowHtml(log = {}) {
    const cachedHtml = state.index.rowHtml.get(log);
    if (cachedHtml) return cachedHtml;
    const badgeClass = activityBadgeClass(log);
    const rawDevice = [log.ipAddress, log.userAgent].filter(Boolean).join(" · ");
    const device = [friendlyDevice(log.userAgent), log.ipAddress].filter(Boolean).join(" · ");
    const rowHtml = `<tr data-activity-row-id="${escapeHtml(log.id)}">
      <td class="activity-time"><span class="activity-cell-clamp">${escapeHtml(formatTime(log.createdAt))}</span></td>
      <td><div class="activity-actor activity-cell-clamp">${escapeHtml(activityActorLabel(log))}</div></td>
      <td><span class="activity-badge is-${escapeHtml(badgeClass)}${cdccOperationLabel(log) ? " is-specific" : ""}" title="${escapeHtml(actionLabel(log))}"><span class="activity-cell-clamp">${escapeHtml(actionLabel(log))}</span></span></td>
      <td><span class="activity-cell-clamp">${escapeHtml(moduleLabel(log.moduleGroup || log.moduleName))}</span></td>
      <td class="activity-product" title="${escapeHtml(activityProductTitle(log))}"><span class="activity-cell-clamp">${escapeHtml(activityProductLabel(log))}</span></td>
      <td class="activity-device" title="${escapeHtml(rawDevice)}"><span class="activity-cell-clamp">${escapeHtml(device || "—")}</span></td>
      <td><button class="btn" type="button" data-activity-detail="${escapeHtml(log.id)}">Xem</button></td>
    </tr>`;
    state.index.rowHtml.set(log, rowHtml);
    return rowHtml;
  }

  function renderTable({ force = false, moduleName = state.activeModule, logs = state.filteredLogs } = {}) {
    const body = activityTableBodyElement(moduleName);
    if (!body) return;
    const isActiveModule = String(moduleName || "") === String(state.activeModule || "");
    if (isActiveModule && state.loading && !state.loaded && !state.displayLayerHydrated) {
      body.innerHTML = `<tr><td colspan="${ACTIVITY_TABLE_COLUMN_COUNT}">Đang tải nhật ký theo từng đợt...</td></tr>`;
      return;
    }
    if (isActiveModule && state.error && !state.loaded && !state.displayLayerHydrated) {
      body.innerHTML = `<tr><td colspan="${ACTIVITY_TABLE_COLUMN_COUNT}">${escapeHtml(state.error)}</td></tr>`;
      return;
    }
    if (!logs.length) {
      body.innerHTML = `<tr><td colspan="${ACTIVITY_TABLE_COLUMN_COUNT}">Không có hoạt động phù hợp với bộ lọc.</td></tr>`;
      if (isActiveModule) primeActivityDetails([]);
      return;
    }

    const scroll = activityTableScrollElement();
    const virtualState = activityVirtualState(moduleName);
    const viewportHeight = Math.max(scroll?.clientHeight || 0, 420);
    const maxScrollTop = Math.max(0, logs.length * ACTIVITY_VIRTUAL_ROW_HEIGHT - viewportHeight);
    const scrollTop = Math.min(Math.max(virtualState.scrollTop || 0, 0), maxScrollTop);
    virtualState.scrollTop = scrollTop;
    if (isActiveModule && scroll && Math.abs(scroll.scrollTop - scrollTop) > 1) scroll.scrollTop = scrollTop;
    const firstVisibleIndex = Math.floor(scrollTop / ACTIVITY_VIRTUAL_ROW_HEIGHT);
    const blockStartIndex = Math.floor(firstVisibleIndex / ACTIVITY_VIRTUAL_BLOCK_SIZE) * ACTIVITY_VIRTUAL_BLOCK_SIZE;
    const startIndex = Math.max(0, blockStartIndex - ACTIVITY_VIRTUAL_OVERSCAN);
    const visibleCount = Math.ceil(viewportHeight / ACTIVITY_VIRTUAL_ROW_HEIGHT)
      + (ACTIVITY_VIRTUAL_OVERSCAN * 2)
      + ACTIVITY_VIRTUAL_BLOCK_SIZE;
    const endIndex = Math.min(logs.length, startIndex + visibleCount);
    // Warm the actual visible rows first, then the nearby virtual window. This
    // starts before Xem without fetching every full audit in the whole database.
    if (isActiveModule) primeActivityDetails([
      ...logs.slice(firstVisibleIndex, Math.min(logs.length, endIndex + ACTIVITY_VIRTUAL_BLOCK_SIZE)),
      ...logs.slice(startIndex, firstVisibleIndex)
    ]);
    const windowKey = `${startIndex}:${endIndex}:${logs.length}`;
    if (!force && virtualState.windowKey === windowKey) return;
    virtualState.windowKey = windowKey;
    body.innerHTML = [
      activityVirtualSpacerRow(startIndex * ACTIVITY_VIRTUAL_ROW_HEIGHT),
      logs.slice(startIndex, endIndex).map(activityRowHtml).join(""),
      activityVirtualSpacerRow((logs.length - endIndex) * ACTIVITY_VIRTUAL_ROW_HEIGHT)
    ].join("");
  }

  function materializeAllActivityTabLayers({ resetScroll = false } = {}) {
    if (resetScroll) resetActivityVirtualWindow();
    const activeModule = state.activeModule;
    const activeFilters = filterValues();
    activityTabModules().forEach(moduleName => {
      const filters = { ...activeFilters, module: moduleName };
      const candidates = state.index.byModule.get(moduleName) || [];
      const hasSecondaryFilters = Boolean(filters.search || filters.actor || filters.actionGroup || filters.from || filters.to);
      const logs = hasSecondaryFilters
        ? candidates.filter(log => activityMatchesFilters(log, filters))
        : candidates;
      const virtualState = activityVirtualState(moduleName);
      virtualState.filteredLogs = logs;
      virtualState.filteredSummary = hasSecondaryFilters
        ? summarizeActivityLogs(logs)
        : (state.index.summaryByModule.get(moduleName) || emptyActivitySummary());
      virtualState.filteredActorNames = hasSecondaryFilters
        ? new Set(logs.map(log => String(log.actorUsername || "").trim()).filter(Boolean))
        : new Set(state.index.actorSetsByModule.get(moduleName) || []);
      virtualState.filterSignature = activityFilterSignature(filters);
      virtualState.windowKey = "";
      // Prepare each hidden table once when data/filters change. Tab selection
      // reuses the same DOM rows and cached labels instead of rebuilding them.
      if (moduleName !== activeModule) renderTable({ force: true, moduleName, logs });
    });
    state.activeModule = activeModule;
    const activeVirtualState = activityVirtualState(activeModule);
    state.filteredLogs = activeVirtualState.filteredLogs || [];
    state.filteredSummary = activeVirtualState.filteredSummary || emptyActivitySummary();
    showActivityTableBody(activeModule);
    renderSummary();
    renderTable({ force: true, moduleName: activeModule, logs: state.filteredLogs });
  }

  function applyActivityDisplayPayload(payload = {}, { authoritative = false, render = true } = {}) {
    const normalized = normalizedActivityDisplayPayload(payload);
    state.logs = normalized.logs;
    state.displayFacets = normalized.facets;
    state.displaySignature = JSON.stringify(normalized);
    buildActivityIndex(state.logs);
    if (authoritative) {
      state.loaded = true;
      state.displayLayerHydrated = false;
    } else {
      state.displayLayerHydrated = true;
    }
    state.error = "";
    const actors = normalized.facets.actors.length
      ? normalized.facets.actors
      : [...new Set(state.logs.map(log => log.actorUsername).filter(Boolean))]
        .sort((left, right) => left.localeCompare(right, "vi"));
    const years = normalized.facets.years.length
      ? normalized.facets.years
      : [...new Set(state.logs.map(log => new Date(log.createdAt).getFullYear()).filter(Number.isFinite))];
    updateSelect(byId("activityActorFilter"), actors, "Tất cả tài khoản");
    updateTimeFilters(years);
    if (render) materializeAllActivityTabLayers({ resetScroll: true });
    return normalized;
  }

  async function restoreActivityDisplayLayer() {
    if (state.displayRestorePromise) return state.displayRestorePromise;
    state.displayRestorePromise = (async () => {
      try {
        const scope = activityDisplayLayerScope();
        state.displayScope = scope;
        const cached = await getActivityLargeCache(activityDisplayLayerCacheKey());
        const cachedAt = Number(cached?.cachedAt || 0);
        if (
          cached?.version !== 1 ||
          cached?.scope !== scope ||
          scope !== activityDisplayLayerScope() ||
          !cachedAt ||
          !cached.payload ||
          typeof cached.payload !== "object" ||
          !Array.isArray(cached.payload.logs)
        ) {
          return false;
        }
        applyActivityDisplayPayload(cached.payload, { authoritative: false, render: true });
        if (/^\d+$/.test(String(cached.cursor || ""))) {
          state.latestLogId = highestActivityLogId(state.logs, cached.cursor);
        }
        state.historyComplete = cached.complete !== false;
        document.body.classList.remove("activity-initial-loading");
        return true;
      } catch (error) {
        console.warn("Activity display layer cache unavailable.", error);
        return false;
      }
    })();
    return state.displayRestorePromise;
  }

  function extendActivityModuleSummary(moduleName, logs = []) {
    if (!logs.length) return;
    const summary = state.index.summaryByModule.get(moduleName) || emptyActivitySummary();
    const actorNames = state.index.actorSetsByModule.get(moduleName) || new Set();
    const todayKey = activityDateKey(new Date());
    logs.forEach(log => {
      const metadata = activityMetadata(log);
      summary.total += 1;
      if (metadata.dateKey === todayKey) summary.today += 1;
      if (metadata.actionGroup === "delete") summary.destructive += 1;
      const actorName = String(log.actorUsername || "").trim();
      if (actorName) actorNames.add(actorName);
    });
    summary.actors = actorNames.size;
    state.index.summaryByModule.set(moduleName, summary);
    state.index.actorSetsByModule.set(moduleName, actorNames);
  }

  function synchronizeActivityMaterializedLayer(moduleName, incomingLogs = []) {
    if (!state.tableBodies.has(moduleName)) return;
    const filters = { ...filterValues(), module: moduleName };
    const filterSignature = activityFilterSignature(filters);
    const virtualState = activityVirtualState(moduleName);
    const candidates = state.index.byModule.get(moduleName) || [];
    const hasSecondaryFilters = Boolean(filters.search || filters.actor || filters.actionGroup || filters.from || filters.to);
    const signatureChanged = virtualState.filterSignature !== filterSignature || !Array.isArray(virtualState.filteredLogs);
    let matchedIncoming = incomingLogs;

    if (signatureChanged) {
      virtualState.filteredLogs = hasSecondaryFilters
        ? candidates.filter(log => activityMatchesFilters(log, filters))
        : candidates;
      virtualState.filteredSummary = hasSecondaryFilters
        ? summarizeActivityLogs(virtualState.filteredLogs)
        : (state.index.summaryByModule.get(moduleName) || emptyActivitySummary());
      virtualState.filteredActorNames = hasSecondaryFilters
        ? new Set(virtualState.filteredLogs.map(log => String(log.actorUsername || "").trim()).filter(Boolean))
        : new Set(state.index.actorSetsByModule.get(moduleName) || []);
      matchedIncoming = incomingLogs.filter(log => activityMatchesFilters(log, filters));
    } else if (hasSecondaryFilters) {
      matchedIncoming = incomingLogs.filter(log => activityMatchesFilters(log, filters));
      if (matchedIncoming.length) {
        virtualState.filteredLogs.unshift(...matchedIncoming);
        const summary = { ...(virtualState.filteredSummary || emptyActivitySummary()) };
        const actorNames = virtualState.filteredActorNames || new Set();
        const todayKey = activityDateKey(new Date());
        matchedIncoming.forEach(log => {
          const metadata = activityMetadata(log);
          summary.total += 1;
          if (metadata.dateKey === todayKey) summary.today += 1;
          if (metadata.actionGroup === "delete") summary.destructive += 1;
          const actorName = String(log.actorUsername || "").trim();
          if (actorName) actorNames.add(actorName);
        });
        summary.actors = actorNames.size;
        virtualState.filteredSummary = summary;
        virtualState.filteredActorNames = actorNames;
      }
    } else {
      virtualState.filteredLogs = candidates;
      virtualState.filteredSummary = state.index.summaryByModule.get(moduleName) || emptyActivitySummary();
      virtualState.filteredActorNames = new Set(state.index.actorSetsByModule.get(moduleName) || []);
    }

    virtualState.filterSignature = filterSignature;
    if (matchedIncoming.length && virtualState.scrollTop > 0) {
      virtualState.scrollTop += matchedIncoming.length * ACTIVITY_VIRTUAL_ROW_HEIGHT;
    }
    if (signatureChanged || matchedIncoming.length) {
      virtualState.windowKey = "";
      renderTable({ force: true, moduleName, logs: virtualState.filteredLogs });
    }
    if (moduleName === state.activeModule) {
      state.filteredLogs = virtualState.filteredLogs;
      state.filteredSummary = virtualState.filteredSummary;
      renderSummary();
    }
  }

  function mergeActivityLayerDelta(logs = []) {
    const knownLogIds = new Set(state.index.logIds);
    const uniqueLogs = logs
      .filter(log => !isCdccConfigSideEffect(log))
      .filter(log => {
        const id = activityLogId(log);
        if (!id || knownLogIds.has(id)) return false;
        knownLogIds.add(id);
        return true;
      })
      .sort((left, right) => {
        const leftId = /^\d+$/.test(activityLogId(left)) ? BigInt(activityLogId(left)) : 0n;
        const rightId = /^\d+$/.test(activityLogId(right)) ? BigInt(activityLogId(right)) : 0n;
        return leftId === rightId ? 0 : leftId > rightId ? -1 : 1;
      });
    if (!uniqueLogs.length) return 0;

    uniqueLogs.forEach(log => {
      state.index.logIds.add(activityLogId(log));
      activityMetadata(log);
    });
    state.logs.unshift(...uniqueLogs);
    state.index.byModule.set("", state.logs);

    const incomingByModule = new Map();
    uniqueLogs.forEach(log => {
      const moduleName = activityMetadata(log).module;
      if (!moduleName) return;
      if (!incomingByModule.has(moduleName)) incomingByModule.set(moduleName, []);
      incomingByModule.get(moduleName).push(log);
    });
    incomingByModule.forEach((moduleLogs, moduleName) => {
      if (!state.index.byModule.has(moduleName)) state.index.byModule.set(moduleName, []);
      state.index.byModule.get(moduleName).unshift(...moduleLogs);
    });

    extendActivityModuleSummary("", uniqueLogs);
    incomingByModule.forEach((moduleLogs, moduleName) => extendActivityModuleSummary(moduleName, moduleLogs));
    state.latestLogId = highestActivityLogId(uniqueLogs, state.latestLogId);

    synchronizeActivityMaterializedLayer("", uniqueLogs);
    incomingByModule.forEach((moduleLogs, moduleName) => {
      synchronizeActivityMaterializedLayer(moduleName, moduleLogs);
    });

    const actorSelect = byId("activityActorFilter");
    const actors = [...new Set([
      ...[...(actorSelect?.options || [])].map(option => option.value).filter(Boolean),
      ...uniqueLogs.map(log => String(log.actorUsername || "").trim()).filter(Boolean)
    ])]
      .sort((left, right) => left.localeCompare(right, "vi"));
    const yearSelect = byId("activityYearFilter");
    const years = [...new Set([
      ...[...(yearSelect?.options || [])].map(option => Number(option.value)).filter(year => Number.isInteger(year) && year > 0),
      ...uniqueLogs.map(log => new Date(log.createdAt).getFullYear()).filter(Number.isFinite)
    ])];
    state.displayFacets = { actors, years };
    updateSelect(actorSelect, actors, "Tất cả tài khoản");
    updateTimeFilters(years);
    return uniqueLogs.length;
  }

  async function activityDeltaPayload(afterId, { signal } = {}) {
    const controller = new AbortController();
    let timeoutId;
    let onAbort;
    const cancelled = new Promise((resolve, reject) => {
      onAbort = () => {
        controller.abort();
        reject(Object.assign(new Error("Đã dừng tải nhật ký."), { name: "AbortError" }));
      };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      timeoutId = window.setTimeout(() => {
        controller.abort();
        reject(new Error("Tải một đợt nhật ký quá thời gian cho phép. Phần đã tải được giữ lại; bấm Tải lại để tiếp tục."));
      }, ACTIVITY_BATCH_TIMEOUT_MS);
    });
    try {
      return await Promise.race([cancelled, (async () => {
        const response = await fetch(
          activityApiUrl(`/api/activity-logs?view=delta&afterId=${encodeURIComponent(afterId)}&limit=${ACTIVITY_DELTA_BATCH_LIMIT}`),
          activityAuthFetchOptions({ cache: "no-store", signal: controller.signal })
        );
        const payload = await response.json();
        if (!response.ok) {
          const error = new Error(payload.error || "Không đồng bộ được nhật ký hoạt động.");
          error.status = response.status;
          throw error;
        }
        const cursor = String(payload.nextAfterId ?? "");
        if (payload.delta !== true || !Array.isArray(payload.logs) ||
            payload.logs.length > ACTIVITY_DELTA_BATCH_LIMIT || typeof payload.hasMore !== "boolean" ||
            !/^\d+$/.test(cursor) || BigInt(cursor) < BigInt(afterId) ||
            (payload.hasMore && BigInt(cursor) <= BigInt(afterId)) ||
            payload.logs.some(log => !/^\d+$/.test(activityLogId(log)) || BigInt(log.id) <= BigInt(afterId)) ||
            highestActivityLogId(payload.logs, afterId) !== cursor) {
          throw new Error("Mốc đồng bộ nhật ký không hợp lệ. Chưa thay đổi phần đã tải.");
        }
        return payload;
      })()]);
    } finally {
      window.clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function synchronizeActivityLayers({ force = false } = {}) {
    if (state.loading) return state.loadPromise;
    if (!force && document.hidden) return false;
    if (!activityDetailSessionValid()) return false;
    return loadActivities({ background: true });
  }

  function scheduleActivityVirtualRender() {
    if (state.virtual.frame) return;
    state.virtual.frame = window.requestAnimationFrame(() => {
      state.virtual.frame = 0;
      renderTable();
    });
  }

  function buildActivityDetailLayer(log = {}) {
    const primaryModuleLabel = moduleLabel(log.moduleGroup || log.moduleName);
    const systemError = activityActionGroup(log) === "error";
    const affectedModules = Array.isArray(log.afterData?.affectedModules)
      ? [...new Set(log.afterData.affectedModules.map(moduleLabel))]
        .filter(label => label !== primaryModuleLabel)
        .join(", ")
      : "";
    const metaHtml = [
      ["Thời gian", formatTime(log.createdAt)],
      [systemError ? "Nguồn ghi nhận" : "Tài khoản", activityActorLabel(log)],
      ...(systemError && log.actorUsername ? [["Phiên đăng nhập liên quan", log.actorUsername]] : []),
      ["Tác vụ", actionLabel(log)],
      ...(activitySubject(log)?.items?.length ? [[log.moduleName === "tasks" ? "Công việc" : log.moduleName === "receivables" ? "Khách hàng / Hóa đơn" : isXddmActivity(log) ? "Địa bàn / Bệnh viện" : "Sản phẩm", activityProductLabel(log)]] : []),
      ...(systemError ? [["Kết luận", "Không xác định là thao tác xóa chủ động"]] : []),
      ["Module thao tác chính", primaryModuleLabel],
      ...(affectedModules ? [["Module bị ảnh hưởng", affectedModules]] : []),
      ["Địa chỉ mạng (IP)", log.ipAddress || "—"],
      ["Thiết bị", friendlyDevice(log.userAgent)]
    ].map(([label, value]) => `<div><strong>${escapeHtml(label)}</strong><br>${escapeHtml(value)}</div>`).join("");
    const friendlyHtml = renderFriendlyChanges(log);
    const technicalHtml = [
      ["Đối tượng kỹ thuật", `${log.entityType || "—"} · ${log.entityId || "—"}`],
      ["Yêu cầu máy chủ", `${log.requestMethod || ""} ${log.requestPath || ""} · HTTP ${log.statusCode || "—"}`],
      ["Chuỗi thiết bị", log.userAgent || "—"]
    ].map(([label, value]) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`).join("");
    const beforeText = prettyJson(log.beforeData);
    const afterText = prettyJson(log.afterData);
    const nodes = html => {
      const template = document.createElement("template");
      template.innerHTML = html;
      return [...template.content.childNodes];
    };
    return {
      weight: 2 * (metaHtml.length + friendlyHtml.length + technicalHtml.length + beforeText.length + afterText.length),
      contents: {
        activityDetailTitle: [document.createTextNode(friendlyDetailTitle(log))],
        activityDetailMeta: nodes(metaHtml), activityFriendlyChanges: nodes(friendlyHtml),
        activityTechnicalMeta: nodes(technicalHtml),
        activityBeforeData: [document.createTextNode(beforeText)], activityAfterData: [document.createTextNode(afterText)]
      }
    };
  }

  function renderDetail(layer) {
    // Reattach prepared nodes, including full technical JSON. No fetch, diff,
    // formatting or HTML parsing runs on the ready Xem path.
    for (const [id, nodes] of Object.entries(layer.contents)) {
      const fragment = document.createDocumentFragment();
      nodes.forEach(node => fragment.appendChild(node));
      byId(id).replaceChildren(fragment);
    }
    const technicalDetails = byId("activityTechnicalMeta")?.closest("details");
    if (technicalDetails) technicalDetails.open = false;
  }

  function showDetailLoading(log = {}) {
    byId("activityDetailTitle").textContent = activitySummary(log);
    byId("activityDetailMeta").innerHTML = `<div><strong>Trạng thái</strong><br>Đang tải chi tiết thay đổi...</div>`;
    byId("activityFriendlyChanges").innerHTML = '<div class="activity-friendly-empty"><strong>Đang chuẩn bị chi tiết...</strong><span>Dữ liệu đang được chuẩn bị ở nền. Nội dung sẽ hiện ngay khi sẵn sàng.</span></div>';
    byId("activityTechnicalMeta").textContent = "Đang tải dữ liệu kỹ thuật...";
    byId("activityBeforeData").textContent = "Đang tải dữ liệu...";
    byId("activityAfterData").textContent = "Đang tải dữ liệu...";
  }

  async function fetchActivityDetailBatch(ids, signal) {
    const response = await fetch(activityApiUrl(`/api/activity-logs/details?ids=${encodeURIComponent(ids.join(","))}`),
      activityAuthFetchOptions({ cache: "no-store", signal }));
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !Array.isArray(payload.logs)) {
      const error = new Error(payload.error || "Không tải được chi tiết hoạt động.");
      error.status = response.status;
      throw error;
    }
    return payload.logs;
  }

  function activityDetailLayer() {
    return state.detailLayer ||= window.ActivityDetailLayer.create({
      loadBatch: fetchActivityDetailBatch,
      prepare: async log => {
        // Yield between complete logs so background formatting does not run as
        // one long batch on the first-paint/click call stack.
        await new Promise(resolve => window.setTimeout(resolve, 0));
        return buildActivityDetailLayer(log);
      },
      scope: activityDetailScope,
      canPrepare: () => state.loaded && !document.hidden && activityDetailSessionValid(),
      isPinned: id => state.activeDetailId === id,
      onInvalidate: () => {
        hideDetail();
        ["activityDetailTitle", "activityDetailMeta", "activityFriendlyChanges", "activityTechnicalMeta", "activityBeforeData", "activityAfterData"]
          .forEach(id => byId(id)?.replaceChildren());
      }
    });
  }

  function activityDetailScope() {
    try {
      return `${activityDisplayLayerScope()}|${window.localStorage.getItem("supplyDemoLocal.authSessionToken.v1") || ""}`;
    } catch { return activityDisplayLayerScope(); }
  }

  function activityDetailSessionValid() {
    try {
      const expires = Date.parse(window.localStorage.getItem("supplyDemoLocal.authSessionExpiresAt.v1") || "");
      return window.SUPPLYDEMO_ACTIVITY_AUTHORIZED !== false && activitySession().role === "admin"
        && !!window.localStorage.getItem("supplyDemoLocal.authSessionToken.v1")
        && (!Number.isFinite(expires) || expires > Date.now());
    } catch { return false; }
  }

  function invalidateActivityDetailAccess(error) {
    if (error?.status !== 401 && error?.status !== 403) return;
    window.SUPPLYDEMO_ACTIVITY_AUTHORIZED = false;
    state.detailLayer?.reset();
  }

  function primeActivityDetails(logs) {
    if (!activityDetailSessionValid()) { state.detailLayer?.reset(); return; }
    if (state.loaded) activityDetailLayer().prime(logs);
  }

  async function showDetail(id) {
    const log = state.logs.find(item => String(item.id) === String(id));
    if (!log) return;
    const layer = activityDetailLayer();
    const authorized = activityDetailSessionValid();
    if (!authorized) layer.reset();
    // Scope changes may invalidate/close the previous detail inside peek.
    const prepared = authorized ? layer.peek(log) : null;
    state.activeDetailId = String(id);
    const requestSequence = ++state.detailRequestSequence;
    if (prepared) renderDetail(prepared);
    else showDetailLoading(log);
    byId("activityDetailModal").classList.remove("hidden");
    document.body.style.overflow = "hidden";
    if (prepared) return;
    try {
      if (!authorized) throw new Error("Phiên đăng nhập không còn quyền xem nhật ký. Vui lòng đăng nhập lại.");
      if (!state.loaded && !await loadActivities()) throw new Error("Chưa xác nhận được quyền tải nhật ký. Vui lòng thử lại.");
      if (requestSequence !== state.detailRequestSequence || state.activeDetailId !== String(id)) return;
      const detail = await layer.get(log);
      if (requestSequence !== state.detailRequestSequence || state.activeDetailId !== String(id)) return;
      renderDetail(detail);
    } catch (error) {
      if (requestSequence !== state.detailRequestSequence || state.activeDetailId !== String(id)) return;
      byId("activityFriendlyChanges").innerHTML = `<div class="activity-friendly-empty"><strong>Không tải được chi tiết</strong><span>${escapeHtml(error.message || "Vui lòng thử lại.")}</span></div>`;
      byId("activityTechnicalMeta").textContent = error.message || "Không tải được dữ liệu kỹ thuật.";
      byId("activityBeforeData").textContent = "Không có dữ liệu";
      byId("activityAfterData").textContent = "Không có dữ liệu";
    }
  }

  function hideDetail() {
    state.activeDetailId = "";
    state.detailRequestSequence += 1;
    byId("activityDetailModal")?.classList.add("hidden");
    document.body.style.overflow = "";
  }

  async function loadActivities({ force = false, background = false } = {}) {
    const openingScope = activityDetailScope();
    if (!activityDetailSessionValid()) return false;
    // Focus, polling and refresh can fire while IndexedDB is still opening.
    // They must share the restore and start after its durable cursor is known.
    await restoreActivityDisplayLayer();
    if (openingScope !== activityDetailScope() || state.displayScope !== activityDisplayLayerScope()) return false;
    if (state.loadPromise && !force) return state.loadPromise;
    if (!activityDetailSessionValid()) return false;
    if (force) state.requestController?.abort();
    const requestSequence = ++state.requestSequence;
    const requestScope = activityDetailScope();
    const controller = new AbortController();
    state.requestController = controller;
    const hasPreparedDisplay = state.loaded || state.displayLayerHydrated;
    state.loading = true;
    state.error = "";
    document.body.classList.toggle("activity-initial-loading", !hasPreparedDisplay);
    const refreshButton = byId("activityRefreshBtn");
    if (refreshButton) {
      refreshButton.disabled = true;
      refreshButton.textContent = "Đang tải...";
    }
    if (!background) renderSummary();
    if (!hasPreparedDisplay) renderTable({ force: true });

    const isCurrent = () => requestSequence === state.requestSequence &&
      requestScope === activityDetailScope() && !controller.signal.aborted;
    const request = (async () => {
      try {
        do {
          const previousCursor = state.latestLogId || "0";
          const wasComplete = state.historyComplete;
          const payload = await activityDeltaPayload(previousCursor, { signal: controller.signal });
          if (!isCurrent()) return false;
          // The cache supplies display data only. A successful authenticated
          // delta verifies access; each accepted batch advances its own cursor.
          state.displayLayerHydrated = !state.loaded;
          const merged = mergeActivityLayerDelta(normalizedActivityDisplayPayload(payload).logs);
          state.latestLogId = String(payload.nextAfterId);
          state.historyComplete = !payload.hasMore;
          if (state.historyComplete) {
            state.loaded = true;
            state.displayLayerHydrated = false;
          }
          document.body.classList.remove("activity-initial-loading");
          if (merged || !background) renderSummary();
          // Do not rebuild unchanged table rows. This also primes details once
          // the restored display has been authorized by the server.
          renderTable();
          if (merged || state.latestLogId !== previousCursor || state.historyComplete !== wasComplete ||
              state.cacheError) await rememberActivityDisplayLayer();
          if (!isCurrent()) return false;
          if (!payload.hasMore) return true;
          await new Promise(resolve => window.setTimeout(resolve, 0));
        } while (isCurrent());
        return false;
      } catch (error) {
        if (!isCurrent() || error?.name === "AbortError") return false;
        invalidateActivityDetailAccess(error);
        state.error = error.message || "Không tải được nhật ký hoạt động.";
        renderSummary();
        if (!state.loaded && !state.displayLayerHydrated) renderTable({ force: true });
        return false;
      } finally {
        if (requestSequence === state.requestSequence) {
          state.loading = false;
          state.requestController = null;
          state.loadPromise = null;
          document.body.classList.remove("activity-initial-loading");
          if (refreshButton) {
            refreshButton.disabled = false;
            refreshButton.textContent = "Tải lại";
          }
          renderSummary();
        }
      }
    })();
    state.loadPromise = request;
    return request;
  }

  function clearFilters() {
    ["activitySearchInput", "activityActorFilter", "activityActionFilter", "activityYearFilter", "activityMonthFilter", "activityDayFilter"]
      .forEach(id => { if (byId(id)) byId(id).value = ""; });
    updateTimeFilters();
    materializeAllActivityTabLayers({ resetScroll: true });
  }

  function runActivityAfterNextPaint(callback) {
    window.requestAnimationFrame(() => window.setTimeout(callback, 0));
  }

  function syncActivityRoute(moduleName = state.activeModule) {
    if (!window.history?.replaceState) return;
    const url = new URL(window.location.href);
    if (moduleName) url.searchParams.set("module", moduleName);
    else url.searchParams.delete("module");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }

  function scheduleActivityRouteSync() {
    const routeModule = state.activeModule;
    const routeSequence = ++state.routeSequence;
    runActivityAfterNextPaint(() => {
      if (routeSequence !== state.routeSequence) return;
      syncActivityRoute(routeModule);
    });
  }

  function selectModuleTab(moduleName = "", { render = true, updateRoute = true, ensureVisible = false } = {}) {
    const normalized = String(moduleName || "").trim();
    const tabs = [...document.querySelectorAll("[data-activity-module]")];
    const nextModule = tabs.some(tab => tab.dataset.activityModule === normalized) ? normalized : "";
    const selectionChanged = nextModule !== state.activeModule;
    state.activeModule = nextModule;
    tabs.forEach(tab => {
      const active = tab.dataset.activityModule === state.activeModule;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
      if (active && ensureVisible) tab.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
    });
    const label = state.activeModule ? moduleLabel(state.activeModule) : "Dashboard tổng";
    byId("activityTableTitle").textContent = state.activeModule
      ? `Lịch sử thay đổi · ${label}`
      : "Lịch sử thay đổi";
    byId("activityFilterSubtitle").textContent = `Các bộ lọc bên dưới áp dụng trong tab ${label}.`;
    const subjectHeader = document.querySelector(".activity-table thead th:nth-child(5)");
    if (subjectHeader) subjectHeader.textContent = state.activeModule === "receivables" ? "Khách hàng / Hóa đơn" : state.activeModule === "tasks" ? "Công việc / Dữ liệu" : state.activeModule === "xddm" ? "Địa bàn / Bệnh viện" : state.activeModule ? "Sản phẩm" : "Sản phẩm / Địa bàn / Công việc";
    const searchInput = byId("activitySearchInput");
    if (searchInput) searchInput.placeholder = state.activeModule === "receivables" ? "Khách hàng, hóa đơn, tài khoản, tác vụ..." : state.activeModule === "tasks" ? "Công việc, tài khoản, tác vụ..." : state.activeModule === "xddm" ? "Địa bàn, bệnh viện, tài khoản, tác vụ..." : "Sản phẩm, tài khoản, tác vụ...";
    const virtualState = activityVirtualState();
    showActivityTableBody();
    const layerReady = (
      virtualState.filterSignature === activityFilterSignature() &&
      Array.isArray(virtualState.filteredLogs) &&
      virtualState.filteredSummary
    );
    if (layerReady) {
      state.filteredLogs = virtualState.filteredLogs;
      state.filteredSummary = virtualState.filteredSummary;
      renderSummary();
      renderTable({
        force: virtualState.windowKey === "",
        moduleName: state.activeModule,
        logs: state.filteredLogs
      });
    }
    if (updateRoute) scheduleActivityRouteSync();
    if (render && selectionChanged && !layerReady) scheduleActivityFilterApply({ resetScroll: false });
  }

  function setup() {
    if (window.SUPPLYDEMO_ACTIVITY_AUTHORIZED === false) return;
    ensureActivityTabBodies();
    byId("activityRefreshBtn")?.addEventListener("click", () => loadActivities({ force: true }));
    byId("activityClearBtn")?.addEventListener("click", clearFilters);
    ["activityActorFilter", "activityActionFilter"]
      .forEach(id => byId(id)?.addEventListener("change", () => materializeAllActivityTabLayers({ resetScroll: true })));
    byId("activityModuleTabs")?.addEventListener("click", event => {
      const tab = event.target.closest("[data-activity-module]");
      if (tab) selectModuleTab(tab.dataset.activityModule);
    });
    byId("activityYearFilter")?.addEventListener("change", () => {
      byId("activityMonthFilter").value = "";
      byId("activityDayFilter").value = "";
      updateTimeFilters();
      materializeAllActivityTabLayers({ resetScroll: true });
    });
    byId("activityMonthFilter")?.addEventListener("change", () => {
      byId("activityDayFilter").value = "";
      updateTimeFilters();
      materializeAllActivityTabLayers({ resetScroll: true });
    });
    byId("activityDayFilter")?.addEventListener("change", () => materializeAllActivityTabLayers({ resetScroll: true }));
    byId("activitySearchInput")?.addEventListener("input", () => {
      window.clearTimeout(state.searchTimer);
      state.searchTimer = window.setTimeout(() => materializeAllActivityTabLayers({ resetScroll: true }), 250);
    });
    activityTableScrollElement()?.addEventListener("scroll", () => {
      activityVirtualState().scrollTop = activityTableScrollElement()?.scrollTop || 0;
      scheduleActivityVirtualRender();
    }, { passive: true });
    window.addEventListener("resize", () => {
      activityVirtualState().windowKey = "";
      scheduleActivityVirtualRender();
    }, { passive: true });
    activityTableScrollElement()?.addEventListener("click", event => {
      const button = event.target.closest("[data-activity-detail]");
      if (button) showDetail(button.dataset.activityDetail);
    });
    byId("activityDetailCloseBtn")?.addEventListener("click", hideDetail);
    byId("activityDetailModal")?.addEventListener("click", event => {
      if (event.target === byId("activityDetailModal")) hideDetail();
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") hideDetail();
    });
    const requestedModule = new URLSearchParams(window.location.search).get("module") || "";
    selectModuleTab(requestedModule, { render: false, updateRoute: false, ensureVisible: true });
    // Every accepted delta already checkpoints its rows and cursor together.
    // Navigation only waits for that write; it must not rewrite an older tab.
    window.SUPPLYDEMO_PREPARED_DISPLAY_HANDOFF = () => activityDisplayLayerWritePromise;
    loadActivities();
    if (!state.syncTimer) {
      state.syncTimer = window.setInterval(() => synchronizeActivityLayers(), ACTIVITY_LAYER_SYNC_INTERVAL_MS);
    }
    window.addEventListener("focus", () => synchronizeActivityLayers({ force: true }), { passive: true });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        synchronizeActivityLayers({ force: true });
        renderTable();
      }
    }, { passive: true });
    window.addEventListener("storage", event => {
      if (!event.key || /authSession|apiBaseUrl/.test(event.key)) state.detailLayer?.reset();
    });
    window.addEventListener("pagehide", () => state.detailLayer?.reset());
    window.addEventListener("pageshow", event => { if (event.persisted) renderTable(); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setup, { once: true });
  else setup();
})();
