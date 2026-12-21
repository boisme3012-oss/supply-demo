(() => {
  const AUTH_SESSION_STORAGE_KEY = "supplyDemoLocal.authSession.v1";
  const AUTH_SESSION_TOKEN_STORAGE_KEY = "supplyDemoLocal.authSessionToken.v1";
  const AUTH_SESSION_EXPIRES_STORAGE_KEY = "supplyDemoLocal.authSessionExpiresAt.v1";
  const SIDEBAR_COLLAPSED_STORAGE_KEY = "supplyDemoLocal.sidebarCollapsed.v1";
  const AUTH_REFRESH_THRESHOLD_MS = 30 * 60 * 1000;
  const AUTH_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

  function storageValue(key) {
    try {
      return String(window.localStorage.getItem(key) || "");
    } catch {
      return "";
    }
  }

  function removeStorageValues(keys = []) {
    keys.forEach(key => {
      try {
        window.localStorage.removeItem(key);
      } catch {}
    });
  }

  function readSession() {
    try {
      const session = JSON.parse(storageValue(AUTH_SESSION_STORAGE_KEY) || "{}");
      return session && typeof session === "object" ? session : {};
    } catch {
      return {};
    }
  }

  function activityApiBaseUrl() { return window.location.origin; }

  function activityApiUrl(path = "") {
    const baseUrl = activityApiBaseUrl();
    if (!path) return baseUrl;
    return `${baseUrl}${String(path).startsWith("/") ? path : `/${path}`}`;
  }

  function clearSession() {
    removeStorageValues([
      AUTH_SESSION_STORAGE_KEY,
      AUTH_SESSION_TOKEN_STORAGE_KEY,
      AUTH_SESSION_EXPIRES_STORAGE_KEY
    ]);
  }

  function loginUrl() {
    const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    return `/admin/login.html?next=${encodeURIComponent(next)}`;
  }

  function redirectToLogin() {
    window.SUPPLYDEMO_ACTIVITY_AUTHORIZED = false;
    document.body.classList.add("auth-locked");
    window.location.replace(loginUrl());
  }

  function authorizeActivityRoute() {
    const session = readSession();
    const expiresAt = Date.parse(storageValue(AUTH_SESSION_EXPIRES_STORAGE_KEY));
    if (!session.username || !storageValue(AUTH_SESSION_TOKEN_STORAGE_KEY) || (Number.isFinite(expiresAt) && expiresAt <= Date.now())) {
      clearSession();
      redirectToLogin();
      return null;
    }
    if (session.role !== "admin") {
      window.SUPPLYDEMO_ACTIVITY_AUTHORIZED = false;
      window.location.replace("index.html");
      return null;
    }
    window.SUPPLYDEMO_ACTIVITY_AUTHORIZED = true;
    document.body.dataset.authRole = session.role;
    return session;
  }

  function setupAuthChip(session) {
    const chip = document.createElement("div");
    chip.className = "auth-chip";
    chip.id = "authChip";
    chip.innerHTML = `
      <div>
        <strong data-activity-auth-name></strong>
        <span>Admin</span>
      </div>
      <button class="row-btn" type="button" id="authLogoutBtn">Đăng xuất</button>
    `;
    chip.querySelector("[data-activity-auth-name]").textContent = session.username === "admin" ? "Admin" : session.username;
    document.body.appendChild(chip);
    chip.querySelector("#authLogoutBtn")?.addEventListener("click", () => {
      clearSession();
      redirectToLogin();
    });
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
    button.dataset.sidebarToggle = "true";
    document.body.appendChild(button);
    applyCollapsed(storageValue(SIDEBAR_COLLAPSED_STORAGE_KEY) === "true");
    button.addEventListener("click", () => applyCollapsed(!document.body.classList.contains("sidebar-collapsed")));
  }

  function setupNavigation() {
    let navigationPending = false;
    document.querySelectorAll(".nav-item[data-page-url]").forEach(item => {
      item.addEventListener("click", () => {
        const target = String(item.dataset.pageUrl || "");
        const current = window.location.pathname.split("/").pop() || "index.html";
        if (!target || target === current || navigationPending) return;
        navigationPending = true;
        document.body.classList.add("route-loading");
        const handoff = target === "receivables.html"
          ? window.SUPPLYDEMO_RECEIVABLES_PREPARED_LAYER?.ensure
          : typeof window.SUPPLYDEMO_PREPARED_DISPLAY_HANDOFF === "function"
            ? window.SUPPLYDEMO_PREPARED_DISPLAY_HANDOFF
            : null;
        const navigate = () => window.requestAnimationFrame(() => { window.location.href = target; });
        if (!handoff) {
          navigate();
          return;
        }
        Promise.resolve()
          .then(() => target === "receivables.html" ? handoff.call(window.SUPPLYDEMO_RECEIVABLES_PREPARED_LAYER) : handoff())
          .catch(() => false)
          .finally(navigate);
      });
    });
  }

  async function refreshSession() {
    const token = storageValue(AUTH_SESSION_TOKEN_STORAGE_KEY);
    const expiresAt = Date.parse(storageValue(AUTH_SESSION_EXPIRES_STORAGE_KEY));
    if (!token || (Number.isFinite(expiresAt) && expiresAt <= Date.now())) {
      clearSession();
      redirectToLogin();
      return false;
    }
    if (Number.isFinite(expiresAt) && expiresAt - Date.now() > AUTH_REFRESH_THRESHOLD_MS) return true;
    try {
      const response = await fetch(activityApiUrl("/api/session/refresh"), {
        method: "POST",
        cache: "no-store",
        headers: { Authorization: `Bearer ${token}` }
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401) {
        clearSession();
        redirectToLogin();
        return false;
      }
      if (!response.ok || !payload.sessionToken) return false;
      window.localStorage.setItem(AUTH_SESSION_TOKEN_STORAGE_KEY, String(payload.sessionToken));
      if (payload.sessionExpiresAt) {
        window.localStorage.setItem(AUTH_SESSION_EXPIRES_STORAGE_KEY, String(payload.sessionExpiresAt));
      }
      return true;
    } catch {
      return false;
    }
  }

  const session = authorizeActivityRoute();
  if (!session) return;
  setupAuthChip(session);
  setupSidebar();
  setupNavigation();
  window.setTimeout(refreshSession, 15000);
  window.setInterval(refreshSession, AUTH_REFRESH_INTERVAL_MS);
})();
