// Small helpers shared by the API functions: errors, routing by ?action=, input validation.

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function clientIp(req) {
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xf || req.headers["x-real-ip"] || req.socket?.remoteAddress || "unknown";
}

import { demoMode, demoUser, demoRouteBlocked } from "./demo.js";

export function isHttps(req) {
  return String(req.headers["x-forwarded-proto"] || "").includes("https") || !!req.socket?.encrypted;
}

// Base URL used in email links. Set APP_URL in production so links never depend on request headers.
export function appUrl(req) {
  const env = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  if (env) return env;
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return "https://" + process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const host = req?.headers?.host || "localhost:3000";
  return (req && isHttps(req) ? "https://" : "http://") + host;
}

// Blocks cross-site form posts: state-changing calls must be JSON and, when the browser says
// where it came from, come from this site.
function checkCsrf(req) {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;
  const ct = String(req.headers["content-type"] || "");
  // DELETE cannot be sent cross-site without a CORS preflight, which this API never approves
  if (req.method !== "DELETE" && !ct.includes("application/json")) throw new HttpError(415, "Send JSON (Content-Type: application/json)");
  const origin = req.headers.origin;
  if (origin && origin !== "null") {
    let host = "";
    try { host = new URL(origin).host; } catch {}
    const allowed = [req.headers.host, req.headers["x-forwarded-host"]].filter(Boolean);
    if (!allowed.includes(host)) throw new HttpError(403, "Cross-site request blocked");
  }
}

// Ensures db/schema.sql has run and every migration in db/migrations.js is applied, before the
// first response of the process — including routes that never query the database themselves
// (the public crop list, for example). Imported dynamically because lib/db.js imports HttpError
// from this file. Failures are logged, not fatal: routes that do need the database report the
// problem themselves with a friendly message.
let dbReady = null;
async function ensureDbReady() {
  if (!dbReady) {
    dbReady = import("./db.js")
      .then((m) => m.ensureSchema())
      .catch((err) => {
        console.error("database not ready:", err.message);
        dbReady = null;
      });
  }
  return dbReady;
}

// A write may be retried: js/outbox.js holds an unsent write on the phone and sends the same
// Idempotency-Key until the server confirms it. The key is parsed here (no import cycle) and the
// store is loaded on demand.
const IDEM_KEY = /^[A-Za-z0-9._:-]{8,100}$/;
function idempotencyKey(req) {
  const raw = req?.headers?.["idempotency-key"];
  const key = String(Array.isArray(raw) ? raw[0] : raw || "").trim();
  return IDEM_KEY.test(key) ? key : null;
}

// routes: { "GET list": { auth: null | "any" | ["admin", ...], fn: async (ctx) => data } }
// ctx = { req, res, body, query, user, ip }
export function api(routes, { getUser } = {}) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      checkCsrf(req);
      await ensureDbReady();
      const query = req.query || {};
      const action = String(query.action || "");
      const route = routes[`${req.method} ${action}`];
      if (!route) {
        const methods = Object.keys(routes).filter((k) => k.endsWith(" " + action)).map((k) => k.split(" ")[0]);
        if (methods.length) {
          res.setHeader("Allow", methods.join(", "));
          throw new HttpError(405, "Use " + methods.join(" or "));
        }
        throw new HttpError(404, "Unknown action");
      }
      let body = req.body;
      if (typeof body === "string") {
        try { body = JSON.parse(body); } catch { throw new HttpError(400, "Invalid JSON body"); }
      }
      if (body === undefined || body === null) body = {};
      if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Body must be a JSON object");

      let user = null;
      const needsAuth = route.auth !== undefined && route.auth !== false;
      if (demoMode()) {
        // Authentication is bypassed, but AUTHORISATION is not: the persona's role is still
        // checked, so a demo visitor cannot open the admin screens while acting as a farmer.
        const path = String(req.url || "").split("?")[0];
        const blocked = demoRouteBlocked(req.method, path, action);
        if (blocked) throw new HttpError(403, blocked);
        res.setHeader("X-Demo-Mode", "1");
        user = await demoUser(req);
      } else if (needsAuth && getUser) {
        user = await getUser(req, res, { optional: route.auth === null });
      }
      if (needsAuth && route.auth !== null) {
        if (!user) throw new HttpError(401, "Please log in");
        if (Array.isArray(route.auth) && !route.auth.includes(user.role)) {
          throw new HttpError(403, "You do not have permission to do this");
        }
      }
      // an answer already given for this key stands in for doing the work twice
      const idemKey = idempotencyKey(req);
      const routeKey = `${req.method} ${String(req.url || "").split("?")[0]}${action ? "?action=" + action : ""}`;
      let idem = null;
      if (idemKey && user && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
        idem = await import("./idempotency.js");
        const seen = await idem.replay(user, idemKey, routeKey);
        if (seen && !seen.same) throw new HttpError(422, "That key was already used for another request. Use a new one.");
        if (seen) {
          res.setHeader("Idempotent-Replay", "1");
          res.setHeader("Cache-Control", "no-store");
          // the same answer, including the status it was given with (a created request stays 201)
          return res.status(seen.response.__status || 200).json(seen.response);
        }
      }

      const data = await route.fn({ req, res, body, query, user, ip: clientIp(req) });
      if (res.headersSent || res.writableEnded) return;
      // remember a successful write so the next try with this key is replayed, not repeated
      if (idem && data && !data.__raw) {
        try { await idem.remember(user, idemKey, data, routeKey); }
        catch (err) { console.error("idempotency not stored:", err.message); }
      }
      if (data && data.__raw) {
        res.statusCode = 200;
        res.setHeader("Content-Type", data.contentType);
        if (data.filename) res.setHeader("Content-Disposition", `attachment; filename="${data.filename}"`);
        res.end(data.body);
        return;
      }
      return res.status(data?.__status || 200).json(data ?? { ok: true });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) console.error(`[${req.method} ${req.url}]`, err);
      const message = err instanceof HttpError ? err.message : "Server error. Please try again.";
      // DEMO_DEBUG=1 exposes the exception text on a demo deployment only, so a fault in the
      // public demo can be diagnosed without digging through function logs. It never leaks a
      // secret: the demo runs on its own database with seeded data.
      const debug = status >= 500 && demoMode() && process.env.DEMO_DEBUG === "1"
        ? { debug: String(err?.message || err), code: err?.code || null, where: `${req.method} ${req.url}` }
        : null;
      if (res.headersSent) return;
      return res.status(status).json({ error: message, ...(err.extra || {}), ...(debug || {}) });
    }
  };
}

/* ---------------- input validation ---------------- */

export function str(v, max = 500, { required = false, name = "field", min = 0 } = {}) {
  const s = v === undefined || v === null ? "" : String(v).trim();
  if (required && !s) throw new HttpError(400, `${name} is required`);
  if (s.length > max) throw new HttpError(400, `${name} is too long (max ${max} characters)`);
  if (s && s.length < min) throw new HttpError(400, `${name} must be at least ${min} characters`);
  return s;
}

export function optStr(v, max = 500, name) {
  const s = str(v, max, { name });
  return s || null;
}

export function email(v, { required = true } = {}) {
  const s = str(v, 200, { required, name: "Email" }).toLowerCase();
  if (s && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new HttpError(400, "Enter a valid email address");
  return s;
}

export function num(v, { min = -Infinity, max = Infinity, name = "value", required = false } = {}) {
  if (v === undefined || v === null || v === "") {
    if (required) throw new HttpError(400, `${name} is required`);
    return null;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${name} must be a number between ${min} and ${max}`);
  return n;
}

export function int(v, opts = {}) {
  const n = num(v, opts);
  return n === null ? null : Math.trunc(n);
}

export function oneOf(v, allowed, { name = "value", fallback } = {}) {
  if ((v === undefined || v === null || v === "") && fallback !== undefined) return fallback;
  if (!allowed.includes(v)) throw new HttpError(400, `${name} must be one of: ${allowed.join(", ")}`);
  return v;
}

export function id(v, name = "id") {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${name}`);
  return n;
}

export function paging(query, { max = 100, def = 25 } = {}) {
  const limit = Math.min(max, Math.max(1, Number(query.limit) || def));
  const offset = Math.max(0, Number(query.offset) || 0);
  return { limit, offset };
}
