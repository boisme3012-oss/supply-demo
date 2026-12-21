(() => {
  "use strict";

  const AUTH_SESSION_STORAGE_KEY = "supplyDemoLocal.authSession.v1";
  const AUTH_SESSION_TOKEN_STORAGE_KEY = "supplyDemoLocal.authSessionToken.v1";
  const AUTH_SESSION_EXPIRES_STORAGE_KEY = "supplyDemoLocal.authSessionExpiresAt.v1";
  const SIDEBAR_COLLAPSED_STORAGE_KEY = "supplyDemoLocal.sidebarCollapsed.v1";
  const NOTES_DISPLAY_LAYER_CACHE_PREFIX = "supplyDemoLocal.notes.displayLayer.v1";
  const NOTES_DISPLAY_LAYER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const LARGE_CACHE_DB_NAME = "supplyDemoLocal.largeCache.v1";
  const LARGE_CACHE_STORE_NAME = "kv";
  const AUTH_REFRESH_THRESHOLD_MS = 30 * 60 * 1000;
  const AUTH_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const NOTES_REALTIME_RECONNECT_MS = 5000;

  const ROLE_LABELS = {
    admin: "Admin",
    manager: "Manager",
    viewer: "Chỉ xem",
    admin_xddm: "Admin XDDM",
    manager_xddm: "Manager XDDM",
    admin_bhcdcc: "Admin BHCDCC",
    admin_cdcc: "Admin CDCC",
    admin_ptsp: "Admin PTSP",
    qldb: "QLDB"
  };

  const state = {
    notes: [],
    canEdit: false,
    revision: "",
    updatedAt: "",
    displayLayerHydrated: false,
    authoritativeLoaded: false,
    editingId: "",
    loading: false,
    saving: false,
    deletingId: ""
  };
  const composingNoteInputs = new Set();
  const ownMutationIds = new Set();
  let notesDisplayLayerWritePromise = Promise.resolve(false);
  let notesLoadPromise = null;
  let notesRefreshPending = false;
  let notesClientMutationGeneration = 0;
  let notesRealtimeSource = null;
  let notesRealtimeReconnectTimer = 0;
  let notesRealtimeRefreshTimer = 0;
  let notesLastRefreshAt = 0;
  let noteBackdropPointerStarted = false;

  const VIQR_DIACRITIC_FORMS = {
    a: { "(": "ă", "^": "â" },
    A: { "(": "Ă", "^": "Â" },
    e: { "^": "ê" },
    E: { "^": "Ê" },
    o: { "^": "ô", "+": "ơ" },
    O: { "^": "Ô", "+": "Ơ" },
    u: { "+": "ư" },
    U: { "+": "Ư" },
    d: { "-": "đ" },
    D: { "-": "Đ" }
  };
  const VIQR_TONE_INDEX = { "'": 1, "`": 2, "?": 3, "~": 4, ".": 5 };
  const VIQR_TONE_FORMS = [
    "aáàảãạ", "AÁÀẢÃẠ", "ăắằẳẵặ", "ĂẮẰẲẴẶ", "âấầẩẫậ", "ÂẤẦẨẪẬ",
    "eéèẻẽẹ", "EÉÈẺẼẸ", "êếềểễệ", "ÊẾỀỂỄỆ", "iíìỉĩị", "IÍÌỈĨỊ",
    "oóòỏõọ", "OÓÒỎÕỌ", "ôốồổỗộ", "ÔỐỒỔỖỘ", "ơớờởỡợ", "ƠỚỜỞỠỢ",
    "uúùủũụ", "UÚÙỦŨỤ", "ưứừửữự", "ƯỨỪỬỮỰ", "yýỳỷỹỵ", "YÝỲỶỸỴ"
  ];

  const byId = id => document.getElementById(id);

  function storageValue(key) {
    try {
      return String(window.localStorage.getItem(key) || "");
    } catch {
      return "";
    }
  }

  function readSession() {
    try {
      const session = JSON.parse(storageValue(AUTH_SESSION_STORAGE_KEY) || "{}");
      return session && typeof session === "object" && !Array.isArray(session) ? session : {};
    } catch {
      return {};
    }
  }

  function clearSession() {
    [AUTH_SESSION_STORAGE_KEY, AUTH_SESSION_TOKEN_STORAGE_KEY, AUTH_SESSION_EXPIRES_STORAGE_KEY].forEach(key => {
      try {
        window.localStorage.removeItem(key);
      } catch {}
    });
  }

  function notesApiBaseUrl() { return window.location.origin; }

  function notesApiUrl(pathname = "") {
    const baseUrl = notesApiBaseUrl();
    return pathname ? `${baseUrl}${pathname.startsWith("/") ? pathname : `/${pathname}`}` : baseUrl;
  }

  function authFetchOptions(options = {}) {
    const token = storageValue(AUTH_SESSION_TOKEN_STORAGE_KEY);
    const headers = new Headers(options.headers || {});
    if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
    return { ...options, headers };
  }

  function openLargeCacheDb() {
    if (!window.indexedDB) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const request = window.indexedDB.open(LARGE_CACHE_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(LARGE_CACHE_STORE_NAME)) {
          db.createObjectStore(LARGE_CACHE_STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
    });
  }

  async function getLargeLocalCache(key) {
    const db = await openLargeCacheDb();
    if (!db) return null;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(LARGE_CACHE_STORE_NAME, "readonly");
      const request = transaction.objectStore(LARGE_CACHE_STORE_NAME).get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error || new Error("IndexedDB read failed"));
      transaction.oncomplete = () => db.close();
      transaction.onerror = () => db.close();
    });
  }

  async function setLargeLocalCache(key, value) {
    const db = await openLargeCacheDb();
    if (!db) return false;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(LARGE_CACHE_STORE_NAME, "readwrite");
      transaction.objectStore(LARGE_CACHE_STORE_NAME).put(value, key);
      transaction.oncomplete = () => {
        db.close();
        resolve(true);
      };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error || new Error("IndexedDB write failed"));
      };
    });
  }

  function notesDisplayLayerScope(session = readSession()) {
    return [
      String(notesApiBaseUrl() || window.location.origin || "local").toLowerCase(),
      String(session.username || "anonymous").toLowerCase(),
      String(session.role || "viewer").toLowerCase()
    ].join("|");
  }

  function notesDisplayLayerCacheKey(session = readSession()) {
    return `${NOTES_DISPLAY_LAYER_CACHE_PREFIX}:${notesDisplayLayerScope(session)}`;
  }

  function normalizedDisplayNotes(value = []) {
    return (Array.isArray(value) ? value : [])
      .filter(note => note && typeof note === "object" && !Array.isArray(note) && String(note.id || "").trim())
      .map(note => ({
        id: String(note.id || "").trim(),
        title: String(note.title || ""),
        content: String(note.content || ""),
        createdAt: String(note.createdAt || note.created_at || ""),
        updatedAt: String(note.updatedAt || note.updated_at || note.createdAt || note.created_at || ""),
        createdBy: String(note.createdBy || note.created_by || ""),
        updatedBy: String(note.updatedBy || note.updated_by || note.createdBy || note.created_by || "")
      }))
      .sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
  }

  function notesListsMatch(left = [], right = []) {
    const leftNotes = normalizedDisplayNotes(left);
    const rightNotes = normalizedDisplayNotes(right);
    if (leftNotes.length !== rightNotes.length) return false;
    return leftNotes.every((note, index) => {
      const other = rightNotes[index] || {};
      return note.id === other.id &&
        note.title === other.title &&
        note.content === other.content &&
        note.createdAt === other.createdAt &&
        note.updatedAt === other.updatedAt &&
        note.createdBy === other.createdBy &&
        note.updatedBy === other.updatedBy;
    });
  }

  function createOwnMutationId(prefix = "note") {
    const randomId = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const mutationId = `${prefix}-${randomId}`;
    ownMutationIds.add(mutationId);
    window.setTimeout(() => ownMutationIds.delete(mutationId), 30000);
    return mutationId;
  }

  function rememberNotesDisplayLayer() {
    if (!state.authoritativeLoaded && !state.displayLayerHydrated) return Promise.resolve(false);
    const session = readSession();
    const snapshot = {
      version: 1,
      scope: notesDisplayLayerScope(session),
      cachedAt: Date.now(),
      updatedAt: state.updatedAt,
      revision: state.revision,
      notes: normalizedDisplayNotes(state.notes)
    };
    notesDisplayLayerWritePromise = notesDisplayLayerWritePromise
      .catch(() => false)
      .then(() => setLargeLocalCache(notesDisplayLayerCacheKey(session), snapshot))
      .catch(error => {
        console.warn("Notes display layer cache skipped.", error);
        return false;
      });
    return notesDisplayLayerWritePromise;
  }

  async function restoreNotesDisplayLayer() {
    try {
      const session = readSession();
      const scope = notesDisplayLayerScope(session);
      const cached = await getLargeLocalCache(notesDisplayLayerCacheKey(session));
      const cachedAt = Number(cached?.cachedAt || 0);
      if (
        cached?.version !== 1 ||
        cached?.scope !== scope ||
        !cachedAt ||
        Date.now() - cachedAt > NOTES_DISPLAY_LAYER_CACHE_TTL_MS ||
        !Array.isArray(cached.notes)
      ) {
        return false;
      }
      state.notes = normalizedDisplayNotes(cached.notes);
      state.revision = String(cached.revision || "");
      state.updatedAt = String(cached.updatedAt || "");
      state.displayLayerHydrated = true;
      renderNotes();
      showStatus("");
      return true;
    } catch (error) {
      console.warn("Notes display layer cache unavailable.", error);
      return false;
    }
  }

  function loginUrl() {
    const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    return `/admin/login.html?next=${encodeURIComponent(next)}`;
  }

  function redirectToLogin() {
    clearSession();
    window.location.replace(loginUrl());
  }

  function authorizeRoute() {
    const session = readSession();
    const expiresAt = Date.parse(storageValue(AUTH_SESSION_EXPIRES_STORAGE_KEY));
    if (!session.username || !storageValue(AUTH_SESSION_TOKEN_STORAGE_KEY) || (Number.isFinite(expiresAt) && expiresAt <= Date.now())) {
      redirectToLogin();
      return null;
    }
    document.body.dataset.authRole = String(session.role || "viewer");
    return session;
  }

  function setupAuthChip(session) {
    const chip = document.createElement("div");
    chip.className = "auth-chip";
    const identity = document.createElement("div");
    const name = document.createElement("strong");
    const role = document.createElement("span");
    const logout = document.createElement("button");
    name.textContent = session.displayName || session.username || "Tài khoản";
    role.textContent = ROLE_LABELS[session.role] || session.role || "Tài khoản";
    logout.className = "row-btn";
    logout.type = "button";
    logout.textContent = "Đăng xuất";
    logout.addEventListener("click", redirectToLogin);
    identity.append(name, role);
    chip.append(identity, logout);
    document.body.appendChild(chip);
  }

  function setupSidebar() {
    const button = document.createElement("button");
    const applyCollapsed = collapsed => {
      document.body.classList.toggle("sidebar-collapsed", collapsed);
      button.setAttribute("aria-pressed", String(collapsed));
      button.setAttribute("aria-label", collapsed ? "Mở thanh điều hướng" : "Ẩn thanh điều hướng");
      button.title = collapsed ? "Mở thanh điều hướng" : "Ẩn thanh điều hướng";
      button.textContent = collapsed ? ">" : "<";
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(collapsed));
      } catch {}
    };
    button.type = "button";
    button.className = "sidebar-toggle";
    document.body.appendChild(button);
    applyCollapsed(storageValue(SIDEBAR_COLLAPSED_STORAGE_KEY) === "true");
    button.addEventListener("click", () => applyCollapsed(!document.body.classList.contains("sidebar-collapsed")));
  }

  function setupNavigation() {
    document.querySelectorAll("button.nav-item[data-page-url]").forEach(item => {
      item.addEventListener("click", () => {
        const target = String(item.dataset.pageUrl || "");
        if (!target || target === "notes.html") return;
        document.body.classList.add("route-loading");
        const prepared = target === "receivables.html"
          ? window.SUPPLYDEMO_RECEIVABLES_PREPARED_LAYER?.ensure?.()
          : null;
        Promise.resolve(prepared).finally(() => {
          window.requestAnimationFrame(() => { window.location.href = target; });
        });
      });
    });
  }

  function showStatus(message = "", type = "") {
    const status = byId("notesStatus");
    status.textContent = message;
    status.classList.toggle("visible", Boolean(message));
    status.classList.toggle("error", type === "error");
  }

  function showFormMessage(message = "") {
    const box = byId("noteFormMessage");
    box.textContent = message;
    box.classList.toggle("hidden", !message);
  }

  function viqrToneCharacter(character = "", marker = "") {
    const toneIndex = VIQR_TONE_INDEX[marker];
    if (!toneIndex) return character;
    const forms = VIQR_TONE_FORMS.find(item => item[0] === character);
    return forms ? forms[toneIndex] : character;
  }

  function textLooksLikeViqr(value = "") {
    const text = String(value || "");
    return /(?:[Aa]\(|[AaEeOo]\^|[OoUu]\+|[Dd]-)/.test(text) ||
      /[AaEeIiOoUuYy]['`~](?=[A-Za-zÀ-ỹ]|$)/.test(text) ||
      /[AaEeIiOoUuYy]\?(?=[A-Za-zÀ-ỹ])/.test(text) ||
      /[AaEeIiOoUuYy]\.(?=[A-Za-zÀ-ỹ])/.test(text);
  }

  function convertViqrToUnicode(value = "") {
    const text = String(value || "");
    if (!textLooksLikeViqr(text)) return text.normalize("NFC");
    let converted = "";
    for (let index = 0; index < text.length; index += 1) {
      const character = text[index];
      if (character === "\\" && index + 1 < text.length) {
        converted += text[index + 1];
        index += 1;
        continue;
      }
      let nextCharacter = character;
      const diacriticMarker = text[index + 1];
      const diacriticForm = VIQR_DIACRITIC_FORMS[character]?.[diacriticMarker];
      if (diacriticForm) {
        nextCharacter = diacriticForm;
        index += 1;
      }
      const toneMarker = text[index + 1];
      if (Object.prototype.hasOwnProperty.call(VIQR_TONE_INDEX, toneMarker)) {
        const followingCharacter = text[index + 2] || "";
        const punctuationAtWordEnd = [".", "?"].includes(toneMarker) && !/[A-Za-zÀ-ỹ]/.test(followingCharacter);
        const apostropheIsPossessive = toneMarker === "'" && /^[sS](?:[^A-Za-zÀ-ỹ]|$)/.test(text.slice(index + 2));
        const quoteBeforeUppercase = ["'", "`"].includes(toneMarker) && /[A-Z]/.test(followingCharacter);
        const tonedCharacter = punctuationAtWordEnd || apostropheIsPossessive || quoteBeforeUppercase
          ? nextCharacter
          : viqrToneCharacter(nextCharacter, toneMarker);
        if (tonedCharacter !== nextCharacter) {
          nextCharacter = tonedCharacter;
          index += 1;
        }
      }
      converted += nextCharacter;
    }
    return converted.normalize("NFC");
  }

  function normalizeNoteInput(input) {
    if (!input || composingNoteInputs.has(input)) return;
    const normalizedValue = convertViqrToUnicode(input.value);
    if (normalizedValue !== input.value) input.value = normalizedValue;
  }

  function setupVietnameseNoteInput(input) {
    if (!input) return;
    input.lang = "vi";
    input.autocapitalize = "sentences";
    input.spellcheck = true;
    input.addEventListener("compositionstart", () => composingNoteInputs.add(input));
    input.addEventListener("compositionend", () => {
      composingNoteInputs.delete(input);
      normalizeNoteInput(input);
    });
    input.addEventListener("blur", () => normalizeNoteInput(input));
  }

  function formatTime(value = "") {
    const date = new Date(value);
    if (!value || Number.isNaN(date.getTime())) return "—";
    return new Intl.DateTimeFormat("vi-VN", {
      dateStyle: "short",
      timeStyle: "short"
    }).format(date);
  }

  function renderNotes() {
    const body = byId("notesTableBody");
    const actionHeader = document.querySelector(".notes-table thead .notes-action-column");
    actionHeader?.classList.toggle("hidden", !state.canEdit);
    byId("addNoteBtn")?.classList.toggle("hidden", !state.canEdit);
    byId("notesSummary").textContent = `${new Intl.NumberFormat("vi-VN").format(state.notes.length)} ghi chú dùng chung`;
    body.replaceChildren();

    if (!state.notes.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.className = "notes-empty";
      cell.colSpan = state.canEdit ? 5 : 4;
      cell.textContent = state.canEdit
        ? "Chưa có ghi chú. Bấm “Thêm ghi chú” để tạo ghi chú đầu tiên."
        : "Chưa có ghi chú nào.";
      row.appendChild(cell);
      body.appendChild(row);
      return;
    }

    state.notes.forEach((note, index) => {
      const row = document.createElement("tr");
      const indexCell = document.createElement("td");
      const titleCell = document.createElement("td");
      const contentCell = document.createElement("td");
      const updatedCell = document.createElement("td");
      indexCell.textContent = String(index + 1);
      titleCell.className = "notes-title";
      titleCell.textContent = convertViqrToUnicode(note.title) || "—";
      contentCell.className = "notes-content";
      contentCell.textContent = convertViqrToUnicode(note.content) || "—";
      updatedCell.className = "notes-updated";
      const updatedTime = document.createElement("strong");
      const updatedBy = document.createElement("span");
      updatedTime.textContent = formatTime(note.updatedAt || note.createdAt);
      updatedBy.textContent = note.updatedBy ? `Bởi ${note.updatedBy}` : "";
      updatedCell.append(updatedTime, updatedBy);
      row.append(indexCell, titleCell, contentCell, updatedCell);

      if (state.canEdit) {
        const actionCell = document.createElement("td");
        const actionGroup = document.createElement("div");
        const editButton = document.createElement("button");
        const deleteButton = document.createElement("button");
        actionCell.className = "notes-action-column";
        actionGroup.className = "notes-row-actions";
        editButton.className = "row-btn";
        editButton.type = "button";
        editButton.textContent = "Điều chỉnh";
        editButton.addEventListener("click", () => openNoteModal(note));
        deleteButton.className = "row-btn danger";
        deleteButton.type = "button";
        deleteButton.textContent = state.deletingId === note.id ? "Đang chuyển..." : "Xóa";
        deleteButton.disabled = Boolean(state.deletingId);
        deleteButton.addEventListener("click", () => archiveNote(note, deleteButton));
        actionGroup.append(editButton, deleteButton);
        actionCell.appendChild(actionGroup);
        row.appendChild(actionCell);
      }
      body.appendChild(row);
    });
  }

  function loadNotes({ background = false } = {}) {
    if (notesLoadPromise) {
      notesRefreshPending = true;
      return notesLoadPromise;
    }
    if (!background && !state.displayLayerHydrated) showStatus("Đang tải ghi chú...");
    state.loading = true;
    const mutationGeneration = notesClientMutationGeneration;
    const ifRevision = state.revision;
    const requestPath = ifRevision
      ? `/api/notes?ifRevision=${encodeURIComponent(ifRevision)}`
      : "/api/notes";
    notesLoadPromise = (async () => {
      try {
        const response = await fetch(notesApiUrl(requestPath), authFetchOptions({ cache: "no-store" }));
        const payload = await response.json().catch(() => ({}));
        if (response.status === 401) {
          redirectToLogin();
          return false;
        }
        if (!response.ok) throw new Error(payload.error || "Không tải được ghi chú.");
        if (mutationGeneration !== notesClientMutationGeneration) return false;

        const nextNotes = payload.notModified === true
          ? state.notes
          : normalizedDisplayNotes(payload.notes);
        const notesChanged = payload.notModified !== true && !notesListsMatch(state.notes, nextNotes);
        state.canEdit = payload.canEdit === true;
        state.revision = String(payload.revision || state.revision || "");
        state.updatedAt = String(payload.updatedAt || state.updatedAt || "");
        state.authoritativeLoaded = true;
        notesLastRefreshAt = Date.now();
        document.body.dataset.authRole = state.canEdit ? "admin" : String(readSession().role || "viewer");
        if (payload.notModified !== true) state.notes = nextNotes;
        if (notesChanged || !state.displayLayerHydrated) renderNotes();
        state.displayLayerHydrated = true;
        await rememberNotesDisplayLayer();
        showStatus("");
        return true;
      } catch (error) {
        if (!state.displayLayerHydrated && !state.authoritativeLoaded) {
          state.notes = [];
          renderNotes();
          showStatus(error.message || "Không tải được ghi chú.", "error");
        } else {
          showStatus("Đang hiển thị dữ liệu ghi chú gần nhất; chưa đối chiếu được với server.", "error");
        }
        return false;
      } finally {
        const shouldRefreshAgain = notesRefreshPending;
        notesRefreshPending = false;
        state.loading = false;
        notesLoadPromise = null;
        if (shouldRefreshAgain) window.setTimeout(() => void loadNotes({ background: true }), 0);
      }
    })();
    return notesLoadPromise;
  }

  function openNoteModal(note = null) {
    if (!state.canEdit) return;
    state.editingId = String(note?.id || "");
    byId("noteModalTitle").textContent = note ? "Điều chỉnh ghi chú" : "Thêm ghi chú";
    byId("noteTitleInput").value = convertViqrToUnicode(note?.title || "");
    byId("noteContentInput").value = convertViqrToUnicode(note?.content || "");
    byId("saveNoteBtn").textContent = note ? "Lưu điều chỉnh" : "Lưu ghi chú";
    showFormMessage("");
    byId("noteModal").classList.remove("hidden");
    document.body.style.overflow = "hidden";
    window.setTimeout(() => byId("noteTitleInput").focus(), 0);
  }

  function closeNoteModal() {
    if (state.saving) return;
    state.editingId = "";
    byId("noteForm").reset();
    showFormMessage("");
    byId("noteModal").classList.add("hidden");
    document.body.style.overflow = "";
  }

  async function saveNote(event) {
    event.preventDefault();
    if (!state.canEdit || state.saving) return;
    if (composingNoteInputs.size) {
      showFormMessage("Đang hoàn tất ghép dấu tiếng Việt, vui lòng bấm Lưu lại.");
      return;
    }
    normalizeNoteInput(byId("noteTitleInput"));
    normalizeNoteInput(byId("noteContentInput"));
    const title = byId("noteTitleInput").value.trim().normalize("NFC");
    const content = byId("noteContentInput").value.trim().normalize("NFC");
    if (!title || !content) {
      showFormMessage(!title ? "Vui lòng nhập tiêu đề ghi chú." : "Vui lòng nhập nội dung ghi chú.");
      return;
    }

    state.saving = true;
    const saveButton = byId("saveNoteBtn");
    const previousText = saveButton.textContent;
    saveButton.disabled = true;
    saveButton.textContent = "Đang lưu...";
    showFormMessage("");
    notesClientMutationGeneration += 1;
    const clientMutationId = createOwnMutationId(state.editingId ? "note-edit" : "note-create");
    try {
      const editingId = state.editingId;
      const response = await fetch(
        notesApiUrl(editingId ? `/api/notes/${encodeURIComponent(editingId)}` : "/api/notes"),
        authFetchOptions({
          method: editingId ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title, content, clientMutationId })
        })
      );
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401) {
        redirectToLogin();
        return;
      }
      if (!response.ok) throw new Error(payload.error || "Không lưu được ghi chú.");
      const note = payload.note;
      if (!note?.id) throw new Error("Server chưa trả về ghi chú vừa lưu.");
      if (editingId) {
        state.notes = state.notes.map(item => item.id === editingId ? note : item);
      } else {
        state.notes = [note, ...state.notes];
      }
      state.notes = normalizedDisplayNotes(state.notes);
      state.revision = String(payload.revision || state.revision || "");
      state.updatedAt = String(payload.updatedAt || state.updatedAt || "");
      state.authoritativeLoaded = true;
      state.editingId = "";
      state.saving = false;
      byId("noteModal").classList.add("hidden");
      byId("noteForm").reset();
      document.body.style.overflow = "";
      renderNotes();
      await rememberNotesDisplayLayer();
      showStatus(editingId ? "Đã cập nhật ghi chú." : "Đã thêm ghi chú.");
      window.setTimeout(() => showStatus(""), 2200);
    } catch (error) {
      ownMutationIds.delete(clientMutationId);
      showFormMessage(error.message || "Không lưu được ghi chú.");
    } finally {
      state.saving = false;
      saveButton.disabled = false;
      saveButton.textContent = previousText;
    }
  }

  async function archiveNote(note = {}, button = null) {
    if (!state.canEdit || state.deletingId || !note.id) return;
    if (!window.confirm(`Chuyển ghi chú “${note.title || "Không có tiêu đề"}” vào Lưu trữ? Bạn có thể khôi phục ghi chú sau.`)) return;

    state.deletingId = note.id;
    notesClientMutationGeneration += 1;
    const previousNotes = state.notes.slice();
    const clientMutationId = createOwnMutationId("note-archive");
    state.notes = state.notes.filter(item => item.id !== note.id);
    renderNotes();
    if (button) {
      button.disabled = true;
      button.textContent = "Đang chuyển...";
    }
    try {
      const response = await fetch(
        notesApiUrl(
          `/api/notes/${encodeURIComponent(note.id)}?compact=1&clientMutationId=${encodeURIComponent(clientMutationId)}`
        ),
        authFetchOptions({ method: "DELETE", cache: "no-store" })
      );
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401) {
        redirectToLogin();
        return;
      }
      if (!response.ok) throw new Error(payload.error || "Không chuyển được ghi chú vào Lưu trữ.");
      if (String(payload.archivedNoteId || "") !== String(note.id)) {
        throw new Error("Server chưa xác nhận đúng ghi chú vừa chuyển.");
      }
      state.revision = String(payload.revision || state.revision || "");
      state.updatedAt = String(payload.updatedAt || state.updatedAt || "");
      state.authoritativeLoaded = true;
      await rememberNotesDisplayLayer();
      showStatus("Đã chuyển ghi chú vào Lưu trữ.");
      window.setTimeout(() => showStatus(""), 2200);
    } catch (error) {
      ownMutationIds.delete(clientMutationId);
      state.notes = previousNotes;
      showStatus(error.message || "Không chuyển được ghi chú vào Lưu trữ.", "error");
    } finally {
      state.deletingId = "";
      renderNotes();
    }
  }

  function scheduleNotesRealtimeRefresh(delayMs = 80) {
    if (notesRealtimeRefreshTimer) window.clearTimeout(notesRealtimeRefreshTimer);
    notesRealtimeRefreshTimer = window.setTimeout(() => {
      notesRealtimeRefreshTimer = 0;
      void loadNotes({ background: true });
    }, delayMs);
  }

  function scheduleNotesRealtimeReconnect() {
    if (notesRealtimeReconnectTimer) return;
    notesRealtimeReconnectTimer = window.setTimeout(() => {
      notesRealtimeReconnectTimer = 0;
      startNotesRealtimeEvents();
    }, NOTES_REALTIME_RECONNECT_MS);
  }

  function startNotesRealtimeEvents() {
    if (notesRealtimeSource || !("EventSource" in window)) return;
    try {
      const source = new EventSource(notesApiUrl("/api/events"));
      notesRealtimeSource = source;
      source.addEventListener("state-updated", event => {
        let payload = {};
        try {
          payload = JSON.parse(event.data || "{}");
        } catch {}
        if (payload.clientMutationId && ownMutationIds.delete(payload.clientMutationId)) return;
        if (["notes", "state"].includes(String(payload.moduleName || ""))) {
          scheduleNotesRealtimeRefresh();
        }
      });
      source.onerror = () => {
        source.close();
        if (notesRealtimeSource === source) notesRealtimeSource = null;
        scheduleNotesRealtimeReconnect();
      };
    } catch {
      notesRealtimeSource = null;
      scheduleNotesRealtimeReconnect();
    }
  }

  function refreshNotesWhenReturning() {
    if (document.visibilityState === "hidden") return;
    if (Date.now() - notesLastRefreshAt < 30000) return;
    void loadNotes({ background: true });
  }

  async function refreshSession() {
    const token = storageValue(AUTH_SESSION_TOKEN_STORAGE_KEY);
    const expiresAt = Date.parse(storageValue(AUTH_SESSION_EXPIRES_STORAGE_KEY));
    if (!token || (Number.isFinite(expiresAt) && expiresAt <= Date.now())) {
      redirectToLogin();
      return;
    }
    if (Number.isFinite(expiresAt) && expiresAt - Date.now() > AUTH_REFRESH_THRESHOLD_MS) return;
    try {
      const response = await fetch(notesApiUrl("/api/session/refresh"), {
        method: "POST",
        cache: "no-store",
        headers: { Authorization: `Bearer ${token}` }
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401) {
        redirectToLogin();
        return;
      }
      if (!response.ok || !payload.sessionToken) return;
      window.localStorage.setItem(AUTH_SESSION_TOKEN_STORAGE_KEY, String(payload.sessionToken));
      if (payload.sessionExpiresAt) {
        window.localStorage.setItem(AUTH_SESSION_EXPIRES_STORAGE_KEY, String(payload.sessionExpiresAt));
      }
    } catch {}
  }

  const session = authorizeRoute();
  if (!session) return;
  state.canEdit = String(session.role || "").trim().toLowerCase() === "admin";
  setupAuthChip(session);
  setupSidebar();
  setupNavigation();
  setupVietnameseNoteInput(byId("noteTitleInput"));
  setupVietnameseNoteInput(byId("noteContentInput"));
  byId("addNoteBtn").addEventListener("click", () => openNoteModal());
  byId("closeNoteModalBtn").addEventListener("click", closeNoteModal);
  byId("cancelNoteBtn").addEventListener("click", closeNoteModal);
  byId("noteForm").addEventListener("submit", saveNote);
  byId("noteModal").addEventListener("pointerdown", event => {
    noteBackdropPointerStarted = event.target === event.currentTarget;
  });
  byId("noteModal").addEventListener("pointercancel", () => {
    noteBackdropPointerStarted = false;
  });
  byId("noteModal").addEventListener("click", event => {
    const clickedBackdrop = noteBackdropPointerStarted && event.target === event.currentTarget;
    noteBackdropPointerStarted = false;
    if (clickedBackdrop) closeNoteModal();
  });
  document.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229 || composingNoteInputs.size) return;
    if (event.key === "Escape" && !byId("noteModal").classList.contains("hidden")) closeNoteModal();
  });
  window.setTimeout(refreshSession, 15000);
  window.setInterval(refreshSession, AUTH_REFRESH_INTERVAL_MS);
  document.addEventListener("visibilitychange", refreshNotesWhenReturning);
  window.addEventListener("focus", refreshNotesWhenReturning);
  startNotesRealtimeEvents();
  void restoreNotesDisplayLayer()
    .then(restored => loadNotes({ background: restored }))
    .catch(() => loadNotes());
})();
