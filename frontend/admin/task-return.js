(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.SUPPLYDEMO_TASK_RETURN = api.install(root);
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const prefix = "supplyDemoLocal.taskSourceReturn.v1:";
  const ttl = 24 * 60 * 60 * 1000;
  const allowed = new Set(["index", "products", "sales", "tenders", "inventory", "purchase-plan", "cdcc-detail", "cdcc-qldb", "cdcc-npp", "cdcc-dealer", "receivables"]);
  const anchors = ["data-business-dealer-group", "data-business-row-id", "data-inventory-row-id", "data-product-row-id", "data-cdcc-product-key", "data-debt-row-id", "data-hospital-id"];
  function safeSourceUrl(value, origin) {
    try {
      const url = new URL(value, origin);
      const page = url.pathname.match(/^\/admin\/(?:([a-z-]+)(?:\.html)?)?$/)?.[1] || (url.pathname === "/admin/" ? "index" : "");
      if (url.origin !== origin || url.username || url.password || !allowed.has(page)) return "";
      url.searchParams.delete("taskReturn");
      return url.pathname + url.search + url.hash;
    } catch { return ""; }
  }
  function createStore({ storage, origin, user, now = Date.now }) {
    function read(id) {
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id || "")) return null;
      try {
        const point = JSON.parse(storage.getItem(prefix + id) || "null");
        if (!point || point.user !== user() || !point.user || !Number.isFinite(point.at) || now() - point.at > ttl || point.at > now() || !safeSourceUrl(point.url, origin)) return null;
        return { ...point, url: safeSourceUrl(point.url, origin) };
      } catch { return null; }
    }
    function remember(id, point) {
      if (!point || !/^[a-zA-Z0-9_-]{1,100}$/.test(id || "") || !user()) return false;
      const url = safeSourceUrl(point.url, origin);
      if (!url) return false;
      try {
        const entries = [];
        for (let i = 0; i < storage.length; i++) {
          const key = storage.key(i);
          if (key?.startsWith(prefix)) entries.push(key);
        }
        for (const key of entries.slice(0, Math.max(0, entries.length - 29))) storage.removeItem(key);
        storage.setItem(prefix + id, JSON.stringify({ ...point, url, user: user(), at: now() }));
        return true;
      } catch { return false; }
    }
    function target(id) {
      const point = read(id);
      if (!point) return "";
      const url = new URL(point.url, origin);
      url.searchParams.set("taskReturn", id);
      return url.pathname + url.search + url.hash;
    }
    return { read, remember, target };
  }
  function install(win) {
    const doc = win.document;
    const user = () => {
      try { const s = JSON.parse(win.localStorage.getItem("supplyDemoLocal.authSession.v1") || "null"); return s?.username ? `${s.username.toLowerCase()}|${s.role}` : ""; } catch { return ""; }
    };
    let storage;
    try { storage = win.sessionStorage; } catch {}
    const store = createStore({ storage, origin: win.location.origin, user });
    const returnId = new URL(win.location.href).searchParams.get("taskReturn");
    const point = store.read(returnId);
    const pending = point && safeSourceUrl(win.location.href, win.location.origin) === point.url ? point : null;
    const usable = () => pending && pending.user === user() ? pending : null;
    function capture(button) {
      const url = safeSourceUrl(win.location.href, win.location.origin);
      if (!url || !button) return null;
      const row = button.closest("tr");
      const anchor = anchors.flatMap(name => row?.hasAttribute(name) ? [[name, row.getAttribute(name)]] : []);
      const scroll = [];
      for (let node = button.parentElement; node && node !== doc.body; node = node.parentElement) {
        if (node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth) continue;
        const selector = node.id ? `#${win.CSS.escape(node.id)}` : node.classList.length ? node.tagName.toLowerCase() + [...node.classList].map(c => `.${win.CSS.escape(c)}`).join("") : "";
        if (selector) scroll.push({ selector, index: [...doc.querySelectorAll(selector)].indexOf(node), left: node.scrollLeft, top: node.scrollTop });
      }
      return { url, anchor, context: button.dataset.taskContext, name: button.dataset.taskObjectName,
        sourceTab: button.dataset.taskSourceTab || "", sourceRow: button.dataset.taskSourceRow || "",
        occurrence: [...doc.querySelectorAll("button[data-task-context]")].filter(b => b.dataset.taskContext === button.dataset.taskContext && b.dataset.taskObjectName === button.dataset.taskObjectName && b.dataset.taskSourceTab === button.dataset.taskSourceTab && b.dataset.taskSourceRow === button.dataset.taskSourceRow).indexOf(button),
        scroll, windowX: win.scrollX, windowY: win.scrollY,
        view: win.SUPPLYDEMO_TASK_SOURCE_VIEW?.capture?.() || null };
    }
    function restorePosition() {
      const saved = usable();
      if (!saved || !doc.body) return;
      let lastButton = null, frame = null, finished = false, scrolled = false;
      const cleanUrl = () => {
        const url = new URL(win.location.href);
        if (url.searchParams.has("taskReturn")) { url.searchParams.delete("taskReturn"); win.history.replaceState(win.history.state, "", url.pathname + url.search + url.hash); }
      };
      const stop = () => {
        if (finished) return;
        finished = true; observer.disconnect(); win.clearTimeout(timeout);
        if (frame) win.cancelAnimationFrame(frame);
        for (const event of ["wheel", "pointerdown", "keydown", "pagehide"]) win.removeEventListener(event, stop);
        cleanUrl();
      };
      const restore = () => {
        frame = null;
        if (finished || !usable()) { stop(); return; }
        // Scroll the existing list first so virtualized tables materialize the original row.
        if (!scrolled) {
          let scrollReady = true;
          for (const item of saved.scroll || []) {
            let node;
            try { node = doc.querySelectorAll(item.selector)[item.index]; } catch { continue; }
            if (!node) { scrollReady = false; continue; }
            node.scrollLeft = Math.max(0, Number(item.left) || 0);
            node.scrollTop = Math.max(0, Number(item.top) || 0);
            if (item.top > node.scrollTop + 1 || item.left > node.scrollLeft + 1) scrollReady = false;
          }
          win.scrollTo(Number(saved.windowX) || 0, Number(saved.windowY) || 0);
          scrolled = scrollReady;
        }
        const buttons = [...doc.querySelectorAll("button[data-task-context]")].filter(button => {
          if (!button.getClientRects().length) return false;
          const row = button.closest("tr");
          if (saved.anchor?.length) return saved.anchor.every(([name, value]) => anchors.includes(name) && row?.getAttribute(name) === value);
          return button.dataset.taskContext === saved.context && button.dataset.taskObjectName === saved.name
            && (button.dataset.taskSourceTab || "") === saved.sourceTab && (button.dataset.taskSourceRow || "") === saved.sourceRow;
        });
        const button = saved.anchor?.length ? buttons[0] : buttons[saved.occurrence || 0];
        if (!button || button === lastButton) return;
        lastButton = button;
        button.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        button.focus({ preventScroll: true });
        const row = button.closest("tr") || button;
        const previousOutline = row.style.outline, previousOffset = row.style.outlineOffset;
        row.style.outline = "2px solid #2563eb"; row.style.outlineOffset = "-2px";
        win.setTimeout(() => { row.style.outline = previousOutline; row.style.outlineOffset = previousOffset; }, 4500);
      };
      const schedule = () => { if (!frame && !finished) frame = win.requestAnimationFrame(restore); };
      const observer = new win.MutationObserver(schedule);
      const timeout = win.setTimeout(() => {
        if (!lastButton && usable()) {
          const note = doc.createElement("p"); note.setAttribute("role", "status"); note.className = "import-result";
          note.textContent = "Đã quay lại màn hình nguồn. Dòng đã chọn hiện không có trong danh sách đang hiển thị.";
          (doc.querySelector("main") || doc.body).prepend(note);
        }
        stop();
      }, 15000);
      observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden"] });
      for (const event of ["wheel", "pointerdown", "keydown", "pagehide"]) win.addEventListener(event, stop, { once: true });
      schedule();
    }
    if (pending) {
      if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", restorePosition, { once: true });
      else restorePosition();
    }
    return { capture, remember: store.remember, target: store.target, pending: usable };
  }
  return { createStore, safeSourceUrl, install };
});
