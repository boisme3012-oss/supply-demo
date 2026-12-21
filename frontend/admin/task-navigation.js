(() => {
  "use strict";
  // Runs in <head>, before the complete static sidebar can be painted.
  // This only controls presentation; each page and API still enforce access.
  const sessionKey = "supplyDemoLocal.authSession.v1";
  const tokenKey = "supplyDemoLocal.authSessionToken.v1";
  const expiresKey = "supplyDemoLocal.authSessionExpiresAt.v1";
  const style = document.createElement("style");
  style.dataset.sidebarVisibility = "true";
  document.head.appendChild(style);

  function setUser(user) {
    const role = user?.username && /^[a-z_]+$/.test(user.role || "") ? user.role : "none";
    let taskSessionValid = false;
    try {
      const expiry = Date.parse(localStorage.getItem(expiresKey) || "");
      taskSessionValid = Boolean(localStorage.getItem(tokenKey) && Number.isFinite(expiry) && expiry > Date.now());
    } catch {}
    const css = `.nav-item[data-nav-roles]:not([data-nav-roles~="${role}"]) { display: none; }`
      + (taskSessionValid ? "" : "\n.nav-item[data-task-nav] { display: none; }");
    if (style.textContent !== css) style.textContent = css;
  }

  function syncNavigation() {
    let user = null;
    try { user = JSON.parse(localStorage.getItem(sessionKey) || "null"); } catch {}
    setUser(user);
  }

  window.SUPPLYDEMO_SIDEBAR = { setUser };
  syncNavigation();
  window.addEventListener("pageshow", syncNavigation);
  window.addEventListener("storage", event => {
    if (event.key === null || [sessionKey, tokenKey, expiresKey].includes(event.key)) syncNavigation();
  });
})();
