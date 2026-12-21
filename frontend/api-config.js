window.SUPPLYDEMO_API_BASE_URL = window.location.origin;
window.SUPPLYDEMO_AI_SALES_APPROVALS_ENABLED = false;

// Clear the previous run's identity before any module can prefetch with a stale token.
try {
  const bootKey = "supplyDemoLocal.boot.v1";
  if (window.SUPPLYDEMO_BOOT_ID && localStorage.getItem(bootKey) !== window.SUPPLYDEMO_BOOT_ID) {
    for (const key of ["authSession", "authSessionToken", "authSessionExpiresAt"]) {
      localStorage.removeItem("supplyDemoLocal." + key + ".v1");
    }
    localStorage.setItem(bootKey, window.SUPPLYDEMO_BOOT_ID);
  }
} catch {}
