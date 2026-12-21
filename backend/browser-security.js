"use strict";

const FRONTEND_CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "form-action 'self'",
  "script-src 'self'",
  "script-src-attr 'none'",
  // Existing tables/dialogs use inline styles for layout, column widths and
  // progress bars. This exception does not permit inline JavaScript or eval.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'none'",
  "manifest-src 'self'"
].join("; ");
const API_CSP = "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'";

function securityHeaders({ api = false } = {}) {
  return {
    "Content-Security-Policy": api ? API_CSP : FRONTEND_CSP,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    // Clipboard/downloads remain available to the existing business workflows.
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
  };
}

function applySecurityHeaders(req, res) {
  const api = String(req.url || "").startsWith("/api/");
  for (const [key, value] of Object.entries(securityHeaders({ api }))) res.setHeader(key, value);
}

module.exports = { FRONTEND_CSP, API_CSP, securityHeaders, applySecurityHeaders };
