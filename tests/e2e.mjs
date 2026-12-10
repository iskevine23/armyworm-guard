// End-to-end test of the whole system against a real PostgreSQL database and a real SMTP server.
//
// It starts: a local SMTP server that records every email it receives, a stand-in for the vision
// provider's OpenAI-compatible API (so tests are repeatable and free), and the dev server.
// The chat assistant is ours (lib/brain.js) and reaches no network at all, so it is tested as code. Then it drives the API like the
// browser does: public scan, registration, roles, help requests, replies, outbreak detection,
// permissions, settings, password reset and reports.
//
// Usage:  TEST_DATABASE_URL=postgres://user:pass@localhost:5432/armyworm_test npm test
// WARNING: the test database is wiped first. Never point it at production.
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import pg from "pg";
import { SMTPServer } from "smtp-server";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error("Set TEST_DATABASE_URL (a throwaway database; it is wiped)."); process.exit(1); }
const PORT = 3100, SMTP_PORT = 2526, VISION_PORT = 4012, CLIM_PORT = 4013, FIRMS_PORT = 4014;
const BASE = `http://127.0.0.1:${PORT}`;

/* ---------- SMTP sink ---------- */
const inbox = [];
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, session, cb) {
    let raw = "";
    stream.on("data", (c) => (raw += c));
    stream.on("end", () => {
      const to = session.envelope.rcptTo.map((r) => r.address.toLowerCase());
      const subject = (raw.match(/^Subject: (.*(?:\r?\n[ \t].*)*)/im) || [])[1]?.replace(/\r?\n[ \t]/g, " ") || "";
      inbox.push({ to, subject: decodeMime(subject), raw: raw.replace(/=\r?\n/g, "").replace(/=3D/g, "=") });
      cb();
    });
  },
});
function decodeMime(s) {
  return s.replace(/=\?utf-8\?Q\?(.*?)\?=/gi, (_, q) => decodeURIComponent(q.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, "%$1")))
          .replace(/=\?utf-8\?B\?(.*?)\?=/gi, (_, b) => Buffer.from(b, "base64").toString("utf8"));
}
const mailsTo = (addr) => inbox.filter((m) => m.to.includes(addr.toLowerCase()));

/* ---------- vision stand-in: the "photo" text decides the answer ----------
   Serves both dialects lib/vision.js can speak: the OpenAI chat-completions shape (VISION_*) and the
   Gemini generateContent shape (GEMINI_*, the key this project already had). Anything else fails, so
   a regression to an undeclared endpoint shows up here instead of in production. */
let visionCalls = 0;
const visionAnswer = (label, prompt) => {
  if (!label) return "Scout 20 plants in a W pattern and check the whorls.";
  if (label.startsWith("streak")) {
    // "streak virus|both <stage>" -> yellow streaks the model may read as maize streak virus
    const mode = label.split(/[\s-]+/)[1] || "both";
    const sev = label.split(/[\s-]+/)[2] || "moderate";
    return JSON.stringify({
      pestDetected: true, pest: "maize streak virus", confidence: 0.9, stage: sev,
      affectedArea: "broken yellow streaks along the veins; it could also be a shortage of magnesium",
      recommendation: "check the youngest leaves for leafhoppers before pulling out any plant",
      nutrientDetected: mode === "both", nutrient: mode === "both" ? "magnesium" : "none",
      nutrientConfidence: mode === "both" ? 0.62 : 0,
      nutrientSigns: mode === "both" ? "yellow between the veins while the veins stay green" : "",
    });
  }
  if (label.startsWith("nutrient")) {
    // "nutrient <code> <stage>" -> a photo of an evenly yellowing leaf, no insects
    const [, code = "nitrogen", sev = "moderate"] = label.split(/[\s-]+/);
    return JSON.stringify({
      pestDetected: false, pest: "none", confidence: 0.35, stage: sev,
      affectedArea: "even yellowing of older leaves, no holes, no frass, no insects visible",
      recommendation: "take the plant to your sector agronomist and ask for a soil test",
      nutrientDetected: true, nutrient: code, nutrientConfidence: 0.74,
      nutrientSigns: "yellowing starts at the leaf tip and runs down the midrib in a V",
    });
  }
  const stage = ["severe", "moderate", "early"].find((st) => label.startsWith(st)) || "none";
  const pest = prompt.includes("Beans (Ibishyimbo)") ? "bean rust"
    : prompt.includes("Coffee (Ikawa)") ? "coffee leaf rust"
    : "fall armyworm";
  return JSON.stringify({
    pestDetected: stage !== "none", pest: stage === "none" ? "none" : pest, confidence: stage === "none" ? 0.9 : 0.85, stage,
    affectedArea: stage === "none" ? "healthy leaf" : `${stage} window-pane damage in the whorl`,
    recommendation: stage === "none" ? "keep scouting weekly" : "hand-pick larvae and talk to your advisor",
    nutrientDetected: false, nutrient: "none", nutrientConfidence: 0, nutrientSigns: "",
  });
};

const vision = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const send = (status, obj) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(obj));
    };
    const j = JSON.parse(body || "{}");
    if (req.method !== "POST") return send(404, { error: "not found" });

    if (/\/chat\/completions$/.test(req.url)) {
      visionCalls++;
      const msgs = j.messages || [];
      const system = msgs.find((m) => m.role === "system")?.content || "";
      const user = msgs.find((m) => m.role === "user")?.content || [];
      const prompt = system + " " + (Array.isArray(user) ? user.map((c) => c.text || "").join(" ") : String(user));
      const imagePart = Array.isArray(user) ? user.find((c) => c.type === "image_url") : null;
      const url = imagePart?.image_url?.url || "";
      const label = url.startsWith("data:") ? Buffer.from(url.split(",")[1] || "", "base64").toString("utf8") : "";
      return send(200, {
        model: j.model,
        choices: [{ index: 0, message: { role: "assistant", content: visionAnswer(label, prompt) } }],
      });
    }

    if (/\/v1beta\/models\/[^/]+:generateContent$/.test(req.url)) {
      visionCalls++;
      const parts = j.contents?.[0]?.parts || [];
      const img = parts.find((p) => p.inline_data);
      const prompt = parts.find((p) => p.text)?.text || "";
      const label = img ? Buffer.from(img.inline_data.data, "base64").toString("utf8") : "";
      return send(200, { candidates: [{ content: { parts: [{ text: visionAnswer(label, prompt) }] } }] });
    }

    return send(404, { error: "not found" });
  });
});

/* ---------- NASA FIRMS stand-in: two hotspots in the last day, one near Musanze ---------- */
let firmsHits = 0;
const firms = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const parts = u.pathname.split("/");          // ['', 'api','area','csv', KEY, SOURCE, BOX, DAYS]
  if (parts[1] !== "api" || parts[4] !== "test-firms-key") {
    res.writeHead(400, { "Content-Type": "text/plain" });
    return res.end("Invalid MAP_KEY");
  }
  firmsHits++;
  const today = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "text/csv");
  res.end([
    "country_id,latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight",
    `RWA,-1.5012,29.6301,330.1,0.4,0.4,${today},0812,N,VIIRS,h,2.0NRT,290.2,12.4,D`,
    `RWA,-2.6034,29.7400,315.7,0.4,0.4,${today},0812,N,VIIRS,l,2.0NRT,292.1,3.1,D`,
    `RWA,-1.5012,29.6301,330.1,0.4,0.4,${today},0812,N,VIIRS,h,2.0NRT,290.2,12.4,D`,   // the same spot again
  ].join("\n"));
});

/* ---------- NASA POWER stand-in: a dry field near Musanze, a soaked field further south ---------- */
const climate = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const lat = Number(u.searchParams.get("latitude"));
  const start = u.searchParams.get("start");
  const end = u.searchParams.get("end");
  const parse = (s) => new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
  const endD = parse(end);
  const recent = new Date(endD); recent.setUTCDate(recent.getUTCDate() - 29);
  const days = [];
  for (let d = parse(start); d <= endD; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const wet = lat < -2;                       // south of Musanze: 75 mm in three days
  const p = { PRECTOTCORR: {}, T2M: {}, T2M_MAX: {}, T2M_MIN: {}, RH2M: {}, GWETROOT: {}, ALLSKY_SFC_SW_DWN: {} };
  days.forEach((d, i) => {
    const key = d.toISOString().slice(0, 10).replace(/-/g, "");
    const isRecent = d >= recent;
    const daysFromEnd = Math.round((endD - d) / 86400000);
    let rain;
    if (wet) rain = daysFromEnd <= 2 ? 25 : isRecent ? 6 : 3;
    else rain = isRecent ? 0.2 : 3;
    p.PRECTOTCORR[key] = rain;
    p.T2M[key] = wet ? 28 : 21;
    p.T2M_MAX[key] = wet ? 36 : 28;
    p.T2M_MIN[key] = wet ? 20 : 14;
    p.RH2M[key] = wet ? 90 : 70;
    p.GWETROOT[key] = wet ? 0.95 : isRecent ? 0.25 : 0.4;
    p.ALLSKY_SFC_SW_DWN[key] = 20;
  });
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ properties: { parameter: p } }));
});

/* ---------- HTTP client with a cookie jar per user ---------- */
class Client {
  constructor(name, base = BASE) { this.name = name; this.base = base; this.cookie = ""; }
  async call(method, url, body, headers = {}) {
    const res = await fetch(this.base + url, {
      redirect: "manual", // the demo role switch answers 302; the test wants to see it, not follow it
      method,
      headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(this.cookie ? { Cookie: this.cookie } : {}), ...headers },
      body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    });
    const sc = res.headers.get("set-cookie");
    if (sc) { const v = sc.split(";")[0]; this.cookie = v.endsWith("=") ? "" : v; }
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }
  get(u) { return this.call("GET", u); }
  post(u, b = {}) { return this.call("POST", u, b); }
  put(u, b = {}) { return this.call("PUT", u, b); }
  del(u) { return this.call("DELETE", u); }
}
const img = (label) => Buffer.from(label + "-" + Math.random()).toString("base64");

let passed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log("  ✓", name); }
  catch (err) { console.error("  ✗", name, "\n   ", err.message); throw err; }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function expect(r, status, msg) {
  assert.equal(r.status, status, `${msg || ""} expected HTTP ${status}, got ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
  return r.data;
}

/* ---------- run ---------- */
const pool = new pg.Pool({ connectionString: DB });
await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
await new Promise((r) => smtp.listen(SMTP_PORT, "127.0.0.1", r));
await new Promise((r) => vision.listen(VISION_PORT, "127.0.0.1", r));
await new Promise((r) => climate.listen(CLIM_PORT, "127.0.0.1", r));
await new Promise((r) => firms.listen(FIRMS_PORT, "127.0.0.1", r));
const server = spawn(process.execPath, [path.join(root, "scripts/dev-server.mjs")], {
  cwd: root,
  env: {
    ...process.env, PORT: String(PORT), DATABASE_URL: DB, JWT_SECRET: "test-secret-0123456789-0123456789-abcdef",
    VISION_API_KEY: "test", VISION_BASE_URL: `http://127.0.0.1:${VISION_PORT}`, VISION_MODELS: "vision-test",
    CLIMATE_API_BASE: `http://127.0.0.1:${CLIM_PORT}`,
    FIRMS_API_BASE: `http://127.0.0.1:${FIRMS_PORT}`, FIRMS_MAP_KEY: "test-firms-key",
    SMTP_HOST: "127.0.0.1", SMTP_PORT: String(SMTP_PORT), SMTP_SECURE: "false", SMTP_IGNORE_TLS: "true", SMTP_USER: "", SMTP_PASS: "",
    EMAIL_FROM: "Umurima <alerts@umurima.test>", APP_URL: BASE, BOOTSTRAP_ADMIN_EMAIL: "boss@test.rw",
    GMAIL_USER: "", GMAIL_APP_PASSWORD: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
for (let i = 0; i < 50 && !serverLog.includes("dev server"); i++) await wait(100);

// A second instance of the same code with DEMO_MODE=1: the public, no-login demo deployment.
const DEMO_BASE = `http://127.0.0.1:${PORT + 1}`;
const demoServer = spawn(process.execPath, [path.join(root, "scripts/dev-server.mjs")], {
  cwd: root,
  env: {
    ...process.env, PORT: String(PORT + 1), DATABASE_URL: DB, JWT_SECRET: "test-secret-0123456789-0123456789-abcdef",
    VISION_API_KEY: "test", VISION_BASE_URL: `http://127.0.0.1:${VISION_PORT}`, VISION_MODELS: "vision-test",
    CLIMATE_API_BASE: `http://127.0.0.1:${CLIM_PORT}`,
    EMAIL_FROM: "Umurima <alerts@umurima.test>", APP_URL: DEMO_BASE,
    GMAIL_USER: "", GMAIL_APP_PASSWORD: "", SMTP_HOST: "", DEMO_MODE: "1", FIRMS_MAP_KEY: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let demoLog = "";
demoServer.stdout.on("data", (d) => (demoLog += d));
demoServer.stderr.on("data", (d) => (demoLog += d));
for (let i = 0; i < 60 && !demoLog.includes("dev server"); i++) await wait(100);

const anon = new Client("visitor"), admin = new Client("admin"), f1 = new Client("f1"), f2 = new Client("f2"), f3 = new Client("f3"), adv = new Client("advisor"), adv2 = new Client("advisor2");
const X = { lat: -1.4995, lng: 29.6335 }; // Musanze
let anonScan, advisorId, adv2Id, requestId, f1ScanId, alertId;

try {
  console.log("Public homepage scanning");
  await step("visitor gets the BASIC result only", async () => {
    const d = expect(await anon.post("/api/scans", { image: img("severe"), mediaType: "image/jpeg", lang: "en" }), 200);
    assert.equal(d.basic, true); assert.equal(d.stage, "severe"); assert.equal(d.pestDetected, true);
    assert.equal(d.affectedArea, undefined); assert.equal(d.recommendation, undefined); assert.equal(d.spread, undefined);
    assert.ok(d.claimToken && d.scanId);
    anonScan = d;
  });
  await step("visitor cannot list scans, chat, or request help", async () => {
    expect(await anon.get("/api/scans?action=list"), 401);
    expect(await anon.post("/api/chat", { messages: [{ role: "user", text: "hi" }] }), 401);
    expect(await anon.post("/api/requests?action=create", { subject: "help", message: "help me" }), 401);
  });
  await step("cross-site and non-JSON posts are refused", async () => {
    expect(await anon.call("POST", "/api/auth?action=login", "email=a", { "Content-Type": "application/x-www-form-urlencoded" }), 415);
    expect(await anon.call("POST", "/api/auth?action=login", { email: "a@b.c", password: "x" }, { Origin: "https://evil.example" }), 403);
  });

  console.log("Accounts and roles");
  await step("BOOTSTRAP_ADMIN_EMAIL registers as the first administrator", async () => {
    const d = expect(await admin.post("/api/auth?action=register", { fullName: "Boss Admin", email: "boss@test.rw", password: "AdminPass123" }), 201);
    assert.equal(d.user.role, "admin");
  });
  await step("farmers register (role is always farmer) and get a real welcome email", async () => {
    const d = expect(await f1.post("/api/auth?action=register", { fullName: "Farmer One", email: "f1@test.rw", password: "FarmPass123", district: "Musanze", sector: "Muhoza", role: "admin" }), 201);
    assert.equal(d.user.role, "farmer");
    expect(await f2.post("/api/auth?action=register", { fullName: "Farmer Two", email: "f2@test.rw", password: "FarmPass123", district: "Musanze" }), 201);
    expect(await f3.post("/api/auth?action=register", { fullName: "Farmer Three", email: "f3@test.rw", password: "FarmPass123", district: "Musanze" }), 201);
    await wait(200);
    assert.ok(mailsTo("f1@test.rw").some((m) => /Welcome/.test(m.subject)), "welcome email delivered");
  });
  await step("duplicate email, weak password and bad email are rejected", async () => {
    expect(await new Client().post("/api/auth?action=register", { fullName: "X Y", email: "F1@test.rw", password: "FarmPass123" }), 409);
    expect(await new Client().post("/api/auth?action=register", { fullName: "X Y", email: "x@test.rw", password: "short" }), 400);
    expect(await new Client().post("/api/auth?action=register", { fullName: "X Y", email: "not-an-email", password: "FarmPass123" }), 400);
  });
  await step("a second bootstrap attempt does not create another admin", async () => {
    const c = new Client();
    expect(await c.post("/api/auth?action=register", { fullName: "Boss Two", email: "boss@test.rw", password: "AdminPass123" }), 409);
  });
  await step("wrong password -> 401, right one -> logged in", async () => {
    const c = new Client();
    expect(await c.post("/api/auth?action=login", { email: "f1@test.rw", password: "WrongPass1" }), 401);
    const d = expect(await c.post("/api/auth?action=login", { email: "f1@test.rw", password: "FarmPass123" }), 200);
    assert.equal(d.user.email, "f1@test.rw");
  });
  await step("admin creates an advisor; the invite email arrives; the advisor sets a password", async () => {
    const d = expect(await admin.post("/api/admin?action=user-create", { fullName: "Agnes Advisor", email: "advisor@test.rw", role: "advisor", phone: "0788000000", coverageDistricts: "Musanze, Burera" }), 201);
    advisorId = d.user.id;
    assert.equal(d.setupLink, null, "email worked, so no fallback link is exposed");
    await wait(200);
    const mail = mailsTo("advisor@test.rw").find((m) => /account/i.test(m.subject));
    assert.ok(mail, "invite email delivered");
    const token = mail.raw.match(/#reset=([A-Za-z0-9_-]+)/)[1];
    expect(await adv.post("/api/auth?action=reset", { token, password: "AdvisorPass1" }), 200);
    expect(await new Client().post("/api/auth?action=reset", { token, password: "AdvisorPass1" }), 400, "reset links work once");
    const me = expect(await adv.get("/api/auth?action=me"), 200);
    assert.equal(me.user.role, "advisor");
    const d2 = expect(await admin.post("/api/admin?action=user-create", { fullName: "Bosco Advisor", email: "advisor2@test.rw", role: "advisor", coverageDistricts: "Huye" }), 201);
    adv2Id = d2.user.id;
    await wait(100);
    const t2 = mailsTo("advisor2@test.rw")[0].raw.match(/#reset=([A-Za-z0-9_-]+)/)[1];
    expect(await adv2.post("/api/auth?action=reset", { token: t2, password: "AdvisorPass2" }), 200);
  });
  await step("role checks are enforced on the server", async () => {
    expect(await f1.get("/api/admin?action=users"), 403);
    expect(await adv.get("/api/admin?action=users"), 403);
    expect(await f1.get("/api/outbreaks?action=list"), 403);
    expect(await adv.post("/api/admin?action=user-update&id=" + advisorId, { role: "admin" }), 403);
    expect(await f1.put("/api/admin?action=settings", { outbreak: { min_farmers: 2 } }), 403);
  });

  console.log("Farmer: full results, history, help requests");
  await step("farmer saves farm location", async () => {
    const d = expect(await f1.put("/api/me?action=profile", { farm: { farmName: "Hill plot", lat: X.lat, lng: X.lng } }), 200);
    assert.equal(d.farm.lat, X.lat);
  });
  await step("after logging in, the visitor's scan is claimed and the full result appears", async () => {
    const d = expect(await f1.post("/api/scans?action=claim", { scanId: anonScan.scanId, claimToken: anonScan.claimToken, locSource: "gps", lat: X.lat, lng: X.lng }), 200);
    assert.equal(d.basic, false);
    assert.ok(d.scan.affectedArea && d.scan.recommendation);
    assert.ok(d.spread && typeof d.spread.riskScore === "number");
    f1ScanId = d.scan.id;
    expect(await f2.post("/api/scans?action=claim", { scanId: anonScan.scanId, claimToken: anonScan.claimToken }), 404, "cannot claim twice");
  });
  await step("farmers only see their own scans", async () => {
    const mine = expect(await f1.get("/api/scans?action=list"), 200);
    assert.equal(mine.scans.length, 1);
    expect(await f2.get("/api/scans?action=get&id=" + f1ScanId), 404);
    const theirs = expect(await f2.get("/api/scans?action=list"), 200);
    assert.equal(theirs.scans.length, 0);
  });
  await step("farmer requests help -> assigned advisor gets a real email", async () => {
    const before = mailsTo("advisor@test.rw").length;
    const d = expect(await f1.post("/api/requests?action=create", { subject: "Holes in my maize", message: "Many leaves have holes and sawdust.", scanId: f1ScanId, priority: "high" }), 201);
    requestId = d.request.id;
    assert.equal(d.request.advisor.id, advisorId, "auto-assigned to the advisor covering Musanze");
    assert.equal(d.email.sent, 1);
    await wait(150);
    const got = mailsTo("advisor@test.rw").slice(before);
    assert.ok(got.some((m) => /Farmer needs help/.test(m.subject)), "advisor email delivered");
    assert.equal(mailsTo("advisor2@test.rw").filter((m) => /Farmer needs help/.test(m.subject)).length, 0, "advisor for another district not emailed");
  });
  await step("other farmers and the other-district advisor cannot see the request", async () => {
    expect(await f2.get("/api/requests?action=get&id=" + requestId), 404);
    expect(await adv2.get("/api/requests?action=get&id=" + requestId), 404);
  });
  await step("advisor sees the case and the scan report, replies -> farmer gets an email", async () => {
    const list = expect(await adv.get("/api/requests?action=list"), 200);
    assert.ok(list.requests.some((r) => r.id === requestId));
    const det = expect(await adv.get("/api/requests?action=get&id=" + requestId), 200);
    assert.equal(det.scan.id, f1ScanId); assert.equal(det.request.farmer.phone, null);
    const before = mailsTo("f1@test.rw").length;
    const r = expect(await adv.post("/api/requests?action=reply&id=" + requestId, { body: "I will visit tomorrow. Meanwhile crush egg masses." }), 200);
    assert.equal(r.request.status, "in_progress");
    await wait(150);
    assert.ok(mailsTo("f1@test.rw").slice(before).some((m) => /advisor answered/i.test(m.subject)));
  });
  await step("advisor changes the status -> farmer is emailed; farmer sees the thread", async () => {
    const before = mailsTo("f1@test.rw").length;
    expect(await adv.post("/api/requests?action=status&id=" + requestId, { status: "resolved", note: "Visited, treated with Bt." }), 200);
    await wait(150);
    assert.ok(mailsTo("f1@test.rw").slice(before).some((m) => /Resolved/.test(m.subject)));
    const t = expect(await f1.get("/api/requests?action=get&id=" + requestId), 200);
    assert.ok(t.messages.some((m) => m.kind === "message" && /visit tomorrow/.test(m.body)));
    const n = expect(await f1.get("/api/me?action=notifications"), 200);
    assert.ok(n.unread >= 2);
  });
  await step("farmers cannot set advisor-only statuses", async () => {
    expect(await f1.post("/api/requests?action=status&id=" + requestId, { status: "in_progress" }), 403);
  });
  await step("assistant works for logged-in users", async () => {
    const d = expect(await f1.post("/api/chat", { messages: [{ role: "user", text: "How do I scout?" }] }), 200);
    assert.ok(d.reply.length > 5);
  });

  console.log("Automatic outbreak detection");
  const near = (km) => ({ lat: X.lat + km / 111, lng: X.lng });
  await step("repeated scans by ONE farmer never raise an alert", async () => {
    for (let i = 0; i < 3; i++) {
      const d = expect(await f1.post("/api/scans", { image: img("severe"), locSource: "gps", ...X }), 200);
      assert.equal(d.outbreak.action, "none");
      assert.equal(d.outbreak.qualifies, true);
    }
    const a = expect(await admin.get("/api/outbreaks?action=list"), 200);
    assert.equal(a.alerts.length, 0);
  });
  await step("healthy / early scans and scans without a real location do not count", async () => {
    const h = expect(await f2.post("/api/scans", { image: img("healthy"), locSource: "gps", ...near(1) }), 200);
    assert.equal(h.outbreak.qualifies, false);
    const e = expect(await f2.post("/api/scans", { image: img("early"), locSource: "gps", ...near(1) }), 200);
    assert.equal(e.outbreak.qualifies, false);
    const nl = expect(await f3.post("/api/scans", { image: img("severe"), locSource: "default", ...near(1) }), 200);
    assert.equal(nl.outbreak.qualifies, false);
  });
  await step("second farmer: still below the threshold (2 of 3)", async () => {
    const d = expect(await f2.post("/api/scans", { image: img("moderate"), locSource: "gps", ...near(1.2) }), 200);
    assert.equal(d.outbreak.action, "none");
    assert.equal(d.outbreak.farmersNearby, 2);
  });
  await step("a far-away farmer does not complete the cluster", async () => {
    const far = new Client();
    expect(await far.post("/api/auth?action=register", { fullName: "Far Farmer", email: "far@test.rw", password: "FarmPass123", district: "Huye" }), 201);
    const d = expect(await far.post("/api/scans", { image: img("severe"), locSource: "gps", lat: -2.6, lng: 29.74 }), 200);
    assert.equal(d.outbreak.action, "none");
  });
  await step("third independent farmer nearby -> SUSPECTED alert, advisors + admins emailed", async () => {
    const advBefore = mailsTo("advisor@test.rw").length, adminBefore = mailsTo("boss@test.rw").length;
    const d = expect(await f3.post("/api/scans", { image: img("severe"), locSource: "gps", ...near(2) }), 200);
    assert.equal(d.outbreak.action, "created");
    assert.equal(d.outbreak.alertStatus, "suspected");
    alertId = d.outbreak.alertId;
    await wait(200);
    assert.ok(mailsTo("advisor@test.rw").slice(advBefore).some((m) => /Suspected outbreak/.test(m.subject)), "advisor emailed");
    assert.ok(mailsTo("boss@test.rw").slice(adminBefore).some((m) => /Suspected outbreak/.test(m.subject)), "admin emailed");
    assert.equal(mailsTo("advisor2@test.rw").filter((m) => /Suspected outbreak/.test(m.subject)).length, 0, "other-district advisor not emailed");
    const det = expect(await adv.get("/api/outbreaks?action=get&id=" + alertId), 200);
    assert.equal(det.alert.farmerCount, 3);
    assert.ok(det.scans.length >= 5, "all qualifying scans in the cluster are linked");
    assert.equal(new Set(det.scans.map((s) => s.farmer.id)).size, 3);
  });
  await step("later scans join the open alert instead of creating a new one", async () => {
    const d = expect(await f1.post("/api/scans", { image: img("moderate"), locSource: "gps", ...near(0.5) }), 200);
    assert.equal(d.outbreak.action, "joined");
    assert.equal(d.outbreak.alertId, alertId);
    const list = expect(await admin.get("/api/outbreaks?action=list"), 200);
    assert.equal(list.alerts.length, 1);
  });
  await step("advisor can now see the outbreak scan reports of farmers in the alert", async () => {
    const s = expect(await adv.get("/api/scans?action=list&pest=1"), 200);
    assert.ok(s.scans.length >= 5);
  });
  await step("confirming requires a field note; confirming emails the farmers in the area", async () => {
    expect(await adv.post("/api/outbreaks?action=status&id=" + alertId, { status: "confirmed" }), 400);
    expect(await adv.post("/api/outbreaks?action=status&id=" + alertId, { status: "investigating", note: "Going to the site" }), 200);
    const fBefore = mailsTo("f2@test.rw").length;
    const d = expect(await adv.post("/api/outbreaks?action=status&id=" + alertId, { status: "confirmed", note: "Larvae found in 30% of plants." }), 200);
    assert.equal(d.alert.status, "confirmed");
    assert.equal(d.alert.confirmedBy.id, advisorId);
    await wait(200);
    assert.ok(mailsTo("f2@test.rw").slice(fBefore).some((m) => /outbreak confirmed/i.test(m.subject)));
    const near1 = expect(await f1.get("/api/outbreaks?action=nearby"), 200);
    assert.equal(near1.alerts.length, 1);
    const hist = expect(await admin.get("/api/outbreaks?action=get&id=" + alertId), 200);
    assert.ok(hist.updates.length >= 3);
  });
  await step("admin changes the threshold; invalid values are refused", async () => {
    expect(await admin.put("/api/admin?action=settings", { outbreak: { min_farmers: 1 } }), 400);
    expect(await admin.put("/api/admin?action=settings", { outbreak: { qualifying_stages: [] } }), 400);
    const d = expect(await admin.put("/api/admin?action=settings", { outbreak: { min_farmers: 4, radius_km: 3, window_days: 10 } }), 200);
    assert.equal(d.settings.outbreak.min_farmers, 4);
  });

  console.log("Administration");
  await step("admin sees every scan, request, email and activity", async () => {
    const s = expect(await admin.get("/api/admin?action=stats"), 200);
    assert.ok(s.scans.total >= 9);
    const e = expect(await admin.get("/api/admin?action=emails"), 200);
    assert.ok(e.emails.some((m) => m.status === "sent"));
    const a = expect(await admin.get("/api/admin?action=activity"), 200);
    assert.ok(a.activity.some((x) => x.action === "outbreak_status"));
    const h = expect(await admin.get("/api/admin?action=health"), 200);
    assert.equal(h.database, true); assert.equal(h.email, true);
    assert.equal(h.dbCode, null);
    // Health must stay reachable without a session: when the DB credentials break nobody can log in,
    // and this endpoint is how the operator finds out why.
    const pub = expect(await anon.get("/api/admin?action=health"), 200);
    assert.equal(pub.database, true);
    assert.equal(pub.dbTarget, undefined, "anonymous callers do not get infrastructure details");
    assert.equal(pub.dbHelp, undefined);
  });
  await step("CSV reports download", async () => {
    for (const type of ["scans", "requests", "outbreaks", "users", "districts", "emails"]) {
      const r = await admin.get("/api/admin?action=report&type=" + type);
      assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /text\/csv/);
    }
  });
  await step("admin test email is really delivered", async () => {
    expect(await admin.post("/api/admin?action=email-test", { to: "boss@test.rw" }), 200);
    await wait(100);
    assert.ok(mailsTo("boss@test.rw").some((m) => /test email/.test(m.subject)));
  });
  await step("suspending a user ends their session immediately", async () => {
    const f2id = (await f2.get("/api/auth?action=me")).data.user.id;
    expect(await admin.post("/api/admin?action=user-update&id=" + f2id, { status: "suspended" }), 200);
    const me = expect(await f2.get("/api/auth?action=me"), 200);
    assert.equal(me.user, null);
    expect(await new Client().post("/api/auth?action=login", { email: "f2@test.rw", password: "FarmPass123" }), 403);
  });
  await step("the last administrator cannot be demoted or deleted", async () => {
    const bossId = (await admin.get("/api/auth?action=me")).data.user.id;
    expect(await admin.post("/api/admin?action=user-update&id=" + bossId, { role: "farmer" }), 400);
    expect(await admin.del("/api/admin?action=user&id=" + bossId), 400);
  });
  await step("promoting a farmer to advisor changes their access", async () => {
    const f3id = (await f3.get("/api/auth?action=me")).data.user.id;
    expect(await admin.post("/api/admin?action=user-update&id=" + f3id, { role: "advisor", coverageDistricts: ["Musanze"] }), 200);
    expect(await f3.get("/api/auth?action=me"), 200); // old token is now invalid
    expect(await f3.get("/api/outbreaks?action=list"), 401);
    expect(await f3.post("/api/auth?action=login", { email: "f3@test.rw", password: "FarmPass123" }), 200);
    expect(await f3.get("/api/outbreaks?action=list"), 200);
    expect(await admin.post("/api/admin?action=user-update&id=" + f3id, { role: "farmer" }), 200);
  });

  console.log("Other crops and NASA POWER field conditions");
  await step("the public crop list covers the main Rwandan crops", async () => {
    const d = expect(await anon.get("/api/climate?action=crops"), 200);
    const ids = d.crops.map((c) => c.id);
    for (const id of ["maize", "beans", "cassava", "banana", "rice", "potato", "coffee"]) assert.ok(ids.includes(id), "missing crop " + id);
    assert.equal(d.crops.find((c) => c.id === "beans").rw, "Ibishyimbo");
    assert.equal(d.defaultCrop, "maize");
  });
  await step("a bean scan is saved with its crop and the pest the AI named", async () => {
    const d = expect(await f1.post("/api/scans", { image: img("moderate"), crop: "beans", locSource: "gps", lat: X.lat, lng: X.lng }), 200);
    assert.equal(d.scan.crop, "beans");
    assert.equal(d.scan.pest, "bean rust");
    const list = expect(await f1.get("/api/scans?action=list&crop=beans"), 200);
    assert.ok(list.scans.length >= 1 && list.scans.every((x) => x.crop === "beans"));
  });
  await step("an unknown crop is refused, an omitted crop falls back to maize", async () => {
    expect(await f1.get("/api/scans?action=list&crop=bananas"), 400);
    const d = expect(await f1.post("/api/scans", { image: img("early"), locSource: "gps", lat: X.lat, lng: X.lng }), 200);
    assert.equal(d.scan.crop, "maize");
  });
  console.log("Nutrient deficiencies");
  await step("a visitor sees the suspected deficiency by name, but not the full advice", async () => {
    const c = new Client("visitor2");
    const d = expect(await c.post("/api/scans", { image: img("nutrient nitrogen moderate"), mediaType: "image/jpeg", lang: "en" }), 200);
    assert.equal(d.basic, true);
    assert.equal(d.issueType, "nutrient");
    assert.equal(d.pestDetected, false);
    assert.equal(d.nutrient.code, "nitrogen");
    assert.equal(d.nutrient.label, "Nitrogen (N)");
    assert.equal(Math.round(d.nutrient.confidence * 100), 74);
    assert.equal(d.nutrient.advice, undefined, "the full fix needs an account");
  });
  await step("a deficiency scan keeps the advice, never counts for outbreaks, and has no spread risk", async () => {
    const c = new Client("visitor3");
    const first = expect(await c.post("/api/scans", { image: img("nutrient potassium early"), mediaType: "image/jpeg", lang: "en" }), 200);
    const d = expect(await f1.post("/api/scans?action=claim", { scanId: first.scanId, claimToken: first.claimToken, locSource: "gps", lat: X.lat, lng: X.lng }), 200);
    assert.equal(d.basic, false);
    assert.equal(d.scan.issueType, "nutrient");
    assert.equal(d.scan.nutrient.code, "potassium");
    assert.equal(d.scan.nutrient.confidence, 0.74);
    assert.match(d.scan.nutrient.advice, /soil test|MOP|manure/i);
    assert.match(d.scan.nutrient.caution, /soil test/i);
    assert.equal(d.scan.qualifiesOutbreak, false);
    assert.equal(d.outbreak.action, "none");
    assert.equal(d.spread, null, "nothing spreads, so no spread number is invented");
  });
  await step("deficiency reports are filterable and appear in the CSV export", async () => {
    const list = expect(await f1.get("/api/scans?action=list&issue=nutrient"), 200);
    assert.ok(list.scans.length >= 1, "at least one deficiency scan");
    assert.ok(list.scans.every((x) => x.issueType === "nutrient"));
    const csv = await f1.get("/api/scans?action=export");
    assert.equal(csv.status, 200);
    assert.match(csv.data, /"issue_type","nutrient","nutrient_confidence"/, "CSV has the new columns");
    assert.match(csv.data, /"nutrient","potassium"/);
    expect(await f1.get("/api/scans?action=list&issue=wrong"), 400);
  });
  await step("a streaky leaf is not written off as a virus: the shortage is kept and the caution is shown", async () => {
    const c = new Client("visitor4");
    const first = expect(await c.post("/api/scans", { image: img("streak both moderate"), mediaType: "image/jpeg", lang: "en" }), 200);
    // a pest still wins the flag (outbreaks are about pests), but the shortage is not thrown away
    assert.equal(first.issueType, "pest");
    assert.equal(first.pest, "maize streak virus");
    assert.equal(first.nutrient.code, "magnesium", "the deficiency answer survives next to the virus");
    assert.match(first.lookAlike || "", /magnesium/i, "a visitor is told the streak could be a shortage");
    const d = expect(await f1.post("/api/scans?action=claim", { scanId: first.scanId, claimToken: first.claimToken, locSource: "gps", lat: X.lat, lng: X.lng }), 200);
    assert.equal(d.scan.issueType, "pest");
    assert.equal(d.scan.nutrient.code, "magnesium");
    assert.ok(d.spread && d.spread.riskScore > 0, "a pest scan still gets its spread estimate");
    assert.match(d.scan.lookAlike, /magnesium/i);
  });
  await step("even a bare virus result tells the farmer to confirm before pulling out plants", async () => {
    const d = expect(await f1.post("/api/scans", { image: img("streak virus early"), mediaType: "image/jpeg", lang: "en", locSource: "farm" }), 200);
    assert.equal(d.scan.nutrient, null, "no deficiency was flagged this time");
    assert.match(d.scan.lookAlike, /magnesium/i);
    assert.match(d.scan.lookAlike, /soil test|agronomist/i, "confirm before acting");
  });
  await step("the caution speaks Kinyarwanda too", async () => {
    const d = expect(await f1.post("/api/scans", { image: img("streak virus early"), mediaType: "image/jpeg", lang: "rw", locSource: "farm" }), 200);
    assert.match(d.scan.lookAlike, /magesiyumu/i);
  });

  await step("the assistant is told about the flagged nutrient, not told to guess a dose", async () => {
    const d = expect(await f1.post("/api/chat", { messages: [{ role: "user", text: "my maize is yellow, what fertilizer?" }], context: { stage: "early", pest: "none", nutrient: "Potassium (K)" }, crop: "maize", lang: "en" }), 200);
    assert.ok(d.reply && d.reply.length > 10);
    assert.doesNotMatch(d.reply, /kg per hectare|bags per hectare/i, "no invented fertilizer dose");
  });

  await step("field conditions are private and need a location", async () => {
    expect(await anon.get("/api/climate?action=field"), 401);
    const landless = new Client("landless");
    expect(await landless.post("/api/auth?action=register", { fullName: "No Farm", email: "nofarm@test.rw", password: "FarmPass123" }), 201);
    expect(await landless.get("/api/climate?action=field"), 400, "no farm saved yet");
  });
  await step("a dry field raises a drought warning from NASA POWER data", async () => {
    const d = expect(await f1.get("/api/climate?action=field&crop=maize&fresh=1"), 200);
    assert.equal(d.source, "NASA POWER");
    assert.ok(/NASA POWER/.test(d.attribution), "NASA attribution is required");
    assert.equal(d.crop.id, "maize");
    assert.ok(d.rain.last30mm < 10, "30-day rain " + d.rain.last30mm);
    assert.ok(d.rain.anomalyPct < -50, "anomaly " + d.rain.anomalyPct);
    assert.ok(d.flags.includes("drought"), "flags: " + d.flags.join(","));
    assert.ok(d.drySpellDays >= 20, "dry spell " + d.drySpellDays);
    assert.ok(d.waterNeed30mm > 0);
    assert.equal(d.cached, false);
  });
  await step("the second visit is served from the cache, not NASA", async () => {
    const d = expect(await f1.get("/api/climate?action=field&crop=maize"), 200);
    assert.equal(d.cached, true);
    assert.ok(d.rain.last30mm < 10);
  });
  await step("a soaked field raises flood, heat and disease warnings", async () => {
    const d = expect(await f1.get("/api/climate?action=field&crop=potato&lat=-2.5&lng=29.2&fresh=1"), 200);
    assert.equal(d.crop.id, "potato");
    assert.ok(d.heavyRain3dMm >= 50, "3-day rain " + d.heavyRain3dMm);
    for (const flag of ["flood", "disease", "heat"]) assert.ok(d.flags.includes(flag), "missing " + flag + " in " + d.flags.join(","));
    assert.equal(d.fungalRisk, "high");
    assert.ok(d.advisory.some((a) => a.code === "disease" && /late blight/.test(a.disease)), "potato advice names late blight");
  });
  await step("the database is at the latest migration version", async () => {
    const v = await pool.query("SELECT version FROM schema_meta WHERE id=1");
    assert.ok(v.rows[0].version >= 2, "schema_meta version is " + v.rows[0].version);
    const c = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='scans' AND column_name IN ('crop','pest_label')");
    assert.equal(c.rowCount, 2, "scans.crop and scans.pest_label exist");
  });
  await step("crop choice changes what the assistant is told", async () => {
    const d = expect(await f1.post("/api/chat", {
      messages: [{ role: "user", text: "What is on my beans?" }],
      crop: "beans",
      context: { stage: "moderate", pest: "bean rust" },
    }), 200);
    assert.ok(d.reply.length > 0);
  });

  console.log("Our own assistant (no model, no network)");
  await step("it answers a crop question from the app's own notes, without calling the photo provider", async () => {
    const before = visionCalls;
    const d = expect(await f1.post("/api/chat", {
      messages: [{ role: "user", text: "How do I scout my beans?" }], crop: "beans", lang: "en",
    }), 200);
    assert.match(d.reply, /scout/i);
    assert.match(d.reply, /bean/i);
    assert.match(d.reply, /twenty plants|20 plants/i, "the W-pattern method is our own content");
    assert.equal(visionCalls, before, "a chat question must not reach the photo provider");
  });
  await step("the same question gets the same answer twice (deterministic, no sampling)", async () => {
    const ask = () => f1.post("/api/chat", { messages: [{ role: "user", text: "When is spraying worth it?" }], crop: "maize", lang: "en" });
    const [a, b] = [expect(await ask(), 200), expect(await ask(), 200)];
    assert.equal(a.reply, b.reply);
    assert.match(a.reply, /label/i);
  });
  await step("it talks like a person: contractions, a human opener, no assistant-speak", async () => {
    const ask = (text, lang = "en") => f1.post("/api/chat", {
      messages: [{ role: "user", text }], crop: "beans", lang,
      context: { stage: "moderate", pest: "bean rust" },
    });
    const scout = expect(await ask("How do I scout my beans?"), 200).reply;
    const scan = expect(await ask("Explain my last scan"), 200).reply;
    const thanks = expect(await ask("murakoze", "rw"), 200).reply;
    for (const r of [scout, scan, thanks]) {
      assert.doesNotMatch(r, /\bas an ai\b|\bi am unable\b|\bplease note\b|\bfurthermore\b/i, "no assistant-speak");
      assert.doesNotMatch(r, /^[A-Z][a-z]+ (is|are) the (process|practice|act) of/, "no textbook openings");
      assert.ok(r.length < 1200, "short enough for a phone");
    }
    assert.match(scout, /^(Honestly|Look|Scout)\b/, "it opens like a person: " + scout.slice(0, 40));
    assert.match(scout, /'|’/, "it uses contractions");
    assert.match(scan, /^(Right|Okay|Good news)/, "it reacts to the scan first: " + scan.slice(0, 40));
    assert.match(thanks, /Nta kibazo/, "a thank-you gets an answer, not a topic change");
  });
  await step("Kinyarwanda in, Kinyarwanda out, even when the page is in English", async () => {
    const d = expect(await f1.post("/api/chat", {
      messages: [{ role: "user", text: "Nsuzuma nte ibigori byanjye?" }], crop: "maize", lang: "en",
    }), 200);
    assert.match(d.reply, /Suzuma/);
    assert.match(d.reply, /ibigori/i);
    assert.doesNotMatch(d.reply, /^Scout/);
  });
  await step("a dose question is refused and the label is named instead", async () => {
    const d = expect(await f1.post("/api/chat", {
      messages: [{ role: "user", text: "How much insecticide do I mix per litre?" }], crop: "maize", lang: "en",
    }), 200);
    assert.match(d.reply, /label/i);
    assert.doesNotMatch(d.reply, /\d+\s?(ml|g|kg|litre|liter)/i, "no invented quantity");
  });
  await step("it explains the scan on the page and calls it an estimate, not a diagnosis", async () => {
    const d = expect(await f1.post("/api/chat", {
      messages: [{ role: "user", text: "Explain my last scan" }], crop: "maize", lang: "en",
      context: { stage: "moderate", pest: "fall armyworm", affectedArea: "window-pane damage in the whorl", recommendation: "hand-pick larvae", riskLevel: "high" },
    }), 200);
    assert.match(d.reply, /fall armyworm/i);
    assert.match(d.reply, /moderate/i);
    assert.match(d.reply, /estimate|diagnosis/i);
  });
  await step("a question outside crop protection gets an honest answer, not a guess", async () => {
    const d = expect(await f1.post("/api/chat", {
      messages: [{ role: "user", text: "What is the market price of maize today?" }], crop: "maize", lang: "en",
    }), 200);
    assert.match(d.reply, /prices|markets/i);
    assert.match(d.reply, /crop protection/i);
  });
  await step("it never tells a farmer to uproot plants on the strength of a photo", async () => {
    const d = expect(await f1.post("/api/chat", {
      messages: [{ role: "user", text: "Should I uproot the sick plants?" }], crop: "maize", lang: "en",
    }), 200);
    assert.match(d.reply, /confirm|advisor/i);
    assert.doesNotMatch(d.reply, /^(yes,? )?pull (them|the plants) out/i);
  });
  await step("the existing GEMINI_API_KEY still scans, through the same seam", async () => {
    const { detectImage, visionProvider } = await import(new URL("../lib/vision.js", import.meta.url).href);
    const saved = { v: process.env.VISION_API_KEY, g: process.env.GEMINI_API_KEY, b: process.env.GEMINI_API_BASE, m: process.env.GEMINI_MODELS };
    delete process.env.VISION_API_KEY;
    process.env.GEMINI_API_KEY = "test";
    process.env.GEMINI_API_BASE = `http://127.0.0.1:${VISION_PORT}`;
    process.env.GEMINI_MODELS = "gemini-test";
    try {
      assert.equal(visionProvider(), "gemini", "the Gemini dialect is used while no VISION_API_KEY is set");
      const d = await detectImage({ image: img("severe"), mediaType: "image/jpeg", lang: "en", crop: "maize" });
      assert.equal(d.result.pest, "fall armyworm");
      assert.equal(d.result.stage, "severe");
      assert.equal(d.model, "gemini-test", "the model name is reported back for the scan record");
    } finally {
      for (const [k, v] of [["VISION_API_KEY", saved.v], ["GEMINI_API_KEY", saved.g], ["GEMINI_API_BASE", saved.b], ["GEMINI_MODELS", saved.m]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
  await step("VISION_API_KEY wins over the Gemini fallback, and health reports the provider", async () => {
    const { visionProvider } = await import(new URL("../lib/vision.js", import.meta.url).href);
    const saved = process.env.VISION_API_KEY;
    process.env.VISION_API_KEY = "test";
    try { assert.equal(visionProvider(), "openai"); }
    finally { if (saved === undefined) delete process.env.VISION_API_KEY; else process.env.VISION_API_KEY = saved; }
    const h = expect(await admin.get("/api/admin?action=health"), 200);
    assert.equal(h.assistant, true, "the assistant is always ready: it is our own code");
    assert.equal(h.vision, true);
    assert.ok(["openai", "gemini"].includes(h.visionProvider), "health names the photo provider: " + h.visionProvider);
  });
  await step("with no vision key at all, photo analysis fails with a clear 503 instead of crashing", async () => {
    const { detectImage } = await import(new URL("../lib/vision.js", import.meta.url).href);
    const saved = { v: process.env.VISION_API_KEY, g: process.env.GEMINI_API_KEY };
    delete process.env.VISION_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      await assert.rejects(
        () => detectImage({ image: img("severe"), mediaType: "image/jpeg", lang: "en", crop: "maize" }),
        (err) => err.status === 503 && /VISION_API_KEY|GEMINI_API_KEY/.test(err.message)
      );
    } finally {
      for (const [k, v] of [["VISION_API_KEY", saved.v], ["GEMINI_API_KEY", saved.g]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  console.log("Assistant on every page");
  await step("the floating assistant is wired into the app pages and translated", async () => {
    const fs = await import("node:fs/promises");
    const read = (f) => fs.readFile(new URL("../" + f, import.meta.url), "utf8");
    for (const page of ["index.html", "farmer.html", "advisor.html", "admin.html"]) {
      assert.match(await read(page), /js\/assistant\.js/, page + " loads the widget");
    }
    assert.match(await read("sw.js"), /js\/assistant\.js/, "the offline shell caches it");
    const i18n = await read("js/i18n.js");
    for (const key of ["assistantOpen", "assistantClose", "assistantTitle", "assistantIntro", "assistantLockedTitle", "assistantLockedText", "assistantExpand", "assistantShrink", "chip4", "chip5"]) {
      const hits = (i18n.match(new RegExp('"' + key + '"', "g")) || []).length;
      assert.equal(hits, 2, key + " exists in both languages");
    }
    const widget = await read("js/assistant.js");
    // one assistant, one chat: the panel opens in place instead of switching to another tab
    assert.doesNotMatch(await read("farmer.html"), /id="view-assistant"/, "the dashboard has no second chat view");
    assert.doesNotMatch(await read("farmer.html"), /id="chatLog"/, "the dashboard has no chat log of its own");
    assert.match(await read("js/farmer.js"), /askAiBtn[\s\S]{0,200}Assistant\.open/, "Ask the assistant opens the panel in place");
    assert.equal((widget.match(/\/api\/\w+/g) || []).join(","), "/api/chat", "the widget only talks to the assistant API");
    // the size behaviour lives in one place: phones fill the screen, a wide screen docks
    assert.match(widget, /is-fullscreen/, "the full-screen class exists");
    assert.match(widget, /assistFull/, "the chosen size is remembered");
    assert.match(widget, /is-docked/, "the panel can dock beside the page");
    assert.match(widget, /assist-docked/, "the page makes room for a docked panel");
    const css = await read("css/style.css");
    assert.match(css, /\.assist-panel\.is-fullscreen/, "the stylesheet has the full-screen rules");
    assert.match(css, /\.assist-panel\.is-docked/, "the stylesheet has the docked rules");
    assert.match(css, /body\.assist-docked\{[^}]*padding-right/, "the page reserves the strip the panel uses");
    assert.match(css, /max-width: 719px[\s\S]{0,400}100dvh/, "phones use the whole viewport height");
  });

  console.log("The menu fits in a phone");
  await step("six tabs become a drawer behind one clearly visible button", async () => {
    const fs = await import("node:fs/promises");
    const read = (f) => fs.readFile(new URL("../" + f, import.meta.url), "utf8");
    for (const page of ["index.html", "farmer.html", "advisor.html", "admin.html"]) {
      const html = await read(page);
      assert.match(html, /id="siteMenu"/, page + " marks the nav the drawer moves");
      assert.match(html, /class="nav-toggle"[^>]*aria-controls="siteMenu"/, page + " has the button that opens it");
      assert.match(html, /aria-expanded="false"/, page + " starts with the drawer announced as closed");
    }
    const i18n = await read("js/i18n.js");
    for (const key of ["menuLabel", "menuClose", "menuMore"]) {
      const hits = (i18n.match(new RegExp('"' + key + '"', "g")) || []).length;
      assert.equal(hits, 2, key + " exists in both languages");
    }
    const css = await read("css/style.css");
    assert.match(css, /\.nav-toggle\{ display:none; \}/, "wide screens show no button");
    assert.match(css, /@media \(max-width: 860px\)[\s\S]{0,4000}#siteMenu\{[^}]*position:fixed/, "the nav is parked off-canvas on a phone");
    assert.match(css, /body\.nav-open #siteMenu\{ transform:none/, "one class opens it");
    assert.match(css, /body\.nav-open\{ overflow:hidden; \}/, "the page behind stops scrolling");
    assert.match(css, /#siteMenu > button, #siteMenu > a\{[^}]*min-height:54px/, "every row is a real tap target");
    assert.match(css, /\.nav-toggle-text\{[^}]*clip:rect/, "the label stays for screen readers on tiny screens");
    const ui = await read("js/ui.js");
    assert.match(ui, /function setupNavDrawer\(/, "the drawer has one owner");
    assert.match(ui, /aria-expanded', 'true'/, "the button reports the state");
    assert.match(ui, /e\.key === 'Escape'/, "Escape closes it");
    assert.match(ui, /setAttribute\('inert'/, "a closed drawer cannot be tabbed into");
    assert.match(ui, /addEventListener\('hashchange'[\s\S]{0,60}closeDrawer/, "picking an item closes it");
    assert.match(ui, /querySelector\('\.nav-toggle'\)/, "it wires the button that is in the pages");
    // the page lives in a stacking context: a drawer in there would be painted under its own scrim
    assert.match(ui, /document\.body\.appendChild\(nav\)/, "the drawer is lifted out of .wrap so it can sit above its scrim");
    assert.match(ui, /function parkNav\(/, "and put back for the wide strip");
    // the thumb bar: three destinations at the bottom, the rest behind its fourth slot
    assert.match(css, /\.tabbar\{ display:none; \}/, "the bar is a phone thing");
    assert.match(css, /\.tabbar-item\{[^}]*min-height:52px/, "its slots are thumb-sized");
    assert.match(css, /body\.has-tabbar \.wrap\{ padding-bottom/, "the page makes room for the bar");
    assert.match(css, /#siteMenu > button, #siteMenu > a\{[^}]*font-size:1\.06rem/, "sheet labels are bigger and bolder");
    assert.match(ui, /const BAR_SLOTS = 3/, "the bar keeps three destinations");
    assert.match(ui, /classList\.add\('has-tabbar'\)/, "the page knows the bar is there");
    assert.match(ui, /MutationObserver\(syncBar\)/, "the bar follows the real tab, it does not invent its own state");
    assert.match(ui, /nav-drawer-search/, "the page-wide search moves into the sheet on a phone");
    assert.match(css, /#siteMenu > button\.nav-drawer-search/, "and is styled as an action, not a destination");
    assert.match(css, /\.cmdk-trigger\{ display:none !important; \}/, "the header keeps four things, so the chip goes");
    for (const page of ["index.html", "farmer.html", "advisor.html", "admin.html", "login.html"]) {
      const html = await read(page);
      assert.match(html, /css\/style\.css\?v=\d+/, page + " asks for a versioned stylesheet, so a stale one cannot pair with new markup");
      assert.match(html, /js\/ui\.js\?v=\d+/, page + " asks for a versioned ui.js");
    }
  });

  console.log("A phone that can work without a signal");
  await step("the last good answer stays on the phone, and the page says when it was saved", async () => {
    const fs = await import("node:fs/promises");
    const read = (f) => fs.readFile(new URL("../" + f, import.meta.url), "utf8");
    const offline = await read("js/offline.js");
    assert.match(offline, /umurima\.snap:/, "saved replies live under their own key prefix");
    assert.match(offline, /2_400_000/, "the pile is capped, so a phone cannot be filled up");
    assert.match(offline, /action=me\/\.test\(url\) \? 7 \* DAY/, "the session is the one thing kept for a week");
    assert.match(offline, /navigator\.storage\?\.persist/, "asks the browser not to throw it away");
    assert.match(offline, /function forget\(/, "and logout can wipe it");
    assert.match(offline, /offlineChip/, "the page carries a strip that says so");
    const ui = await read("js/ui.js");
    assert.match(ui, /const saved = canRecall \? Offline\.recall\(url\) : null;/, "a GET that cannot leave the phone answers from the saved copy");
    assert.match(ui, /if \(saved\) return saved\.data;/, "and the page renders exactly as it would have");
    assert.match(ui, /never paper over it with a saved copy/, "a real server error is never swapped for a stale one");
    assert.match(ui, /Offline\.remember\(url, data\)/, "every good GET is recorded");
    assert.match(ui, /Offline\.forget\(\)/, "logout clears it");
    assert.match(ui, /Offline\.watch\(\)/, "the strip is switched on by the shell every page loads");
    for (const page of ["index.html", "farmer.html", "advisor.html", "admin.html", "login.html"]) {
      const html = await read(page);
      assert.match(html, /<script defer src="js\/offline\.js\?v=\d+"><\/script>/, page + " loads the memory before the app");
    }
    const css = await read("css/style.css");
    assert.match(css, /\.offline-chip\{[^}]*position:fixed/, "the strip floats, it never pushes the page around");
    assert.match(css, /body\.has-tabbar \.offline-chip\{ bottom:calc\(78px/, "and sits above the thumb bar");
    const i18n = await read("js/i18n.js");
    for (const key of ["offlineChip", "offlineNoData", "offlineBack", "offlineStale", "chatOffline"]) {
      assert.equal((i18n.match(new RegExp('"' + key + '"', "g")) || []).length, 2, key + " exists in both languages");
    }
    const sw = await read("sw.js");
    assert.match(sw, /const CACHE = 'umurima-v\d+';/, "the shell cache is versioned");
    assert.match(sw, /'js\/offline\.js\?v=\d+'/, "the memory script is part of the shell");
    assert.ok(sw.includes("(googleapis|gstatic)"), "web fonts are kept too, so the type survives the signal");
  });

  await step("the assistant answers with no network at all, in the same words the server would use", async () => {
    const { execFileSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const check = execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/build-brain.mjs", import.meta.url)), "--check"], { encoding: "utf8" });
    assert.match(check, /answers match/, "the shipped copy is in step with lib/brain.js");
    const fs = await import("node:fs/promises");
    const file = new URL("../js/brain-offline.js", import.meta.url);
    const src = await fs.readFile(file, "utf8");
    assert.ok(!/^\s*import\s/m.test(src), "the browser copy imports nothing");
    assert.equal((src.match(/^export /gm) || []).length, 1, "it exposes one entry point");
    assert.ok(src.length < 200_000, "and stays small for a cheap phone (" + Math.round(src.length / 1024) + " kB)");
    const server = await import("../lib/brain.js");
    const phone = await import(file.href);
    const questions = [
      { messages: [{ role: "user", text: "How do I scout my maize field?" }], crop: "maize", lang: "en" },
      { messages: [{ role: "user", text: "ni gute nsuzuma umurima w'ibigori?" }], crop: "maize", lang: "rw" },
      { messages: [{ role: "user", text: "How much should I spray per litre?" }], crop: "maize", lang: "en" },
      { messages: [{ role: "user", text: "my beans have holes in the leaves" }], crop: "beans", lang: "en" },
      { messages: [{ role: "user", text: "what is the price of maize in Kigali?" }], crop: "maize", lang: "en" },
      { messages: [{ role: "user", text: "who made you?" }], lang: "en" },
    ];
    for (const q of questions) {
      assert.equal(await phone.chatReply(q), await server.chatReply(q), "same words on the phone: " + q.messages[0].text);
    }
    const assistant = await fs.readFile(new URL("../js/assistant.js", import.meta.url), "utf8");
    assert.match(assistant, /await import\(new URL\('js\/brain-offline\.js\?v=\d+'/, "the brain is fetched only when a send fails");
    assert.match(assistant, /if \(err && err\.status\) throw err;/, "a real server answer (401, 429) is never replaced");
    assert.match(assistant, /d\.offline/, "and an answer computed on the phone is marked as such");
  });

  await step("a PIN can stand in front of the copy of the farm the phone keeps", async () => {
    const fs = await import("node:fs/promises");
    const read = (f) => fs.readFile(new URL("../" + f, import.meta.url), "utf8");
    const pin = await read("js/pin.js");
    assert.match(pin, /umurima\.pin'/, "the PIN is stored under its own key");
    assert.match(pin, /crypto\.subtle\.digest\('SHA-256'/, "never as the digits themselves");
    assert.match(pin, /const MAX_TRIES = 5/, "five wrong tries is the end of it");
    assert.match(pin, /const LENGTH = 4/, "four digits");
    assert.match(pin, /Offline\.forget\(\)/, "giving up wipes the saved copy, not just the screen");
    const ui = await read("js/ui.js");
    assert.match(ui, /Pin\.forUser\(SESSION\.user\.id\) && !Pin\.unlocked/, "the lock is checked before the dashboard is drawn");
    assert.match(ui, /Pin\.lock\(\)/, "logging out puts the lock back");
    const css = await read("css/style.css");
    assert.match(css, /\.pin-gate\{[^}]*position:fixed; inset:0; z-index:3000/, "the screen covers everything, the assistant included");
    const i18n = await read("js/i18n.js");
    for (const key of ["pinTitle", "pinWrong", "pinWiped", "pinForgot", "pinSet", "pinOn", "pinOff"]) {
      assert.equal((i18n.match(new RegExp('"' + key + '"', "g")) || []).length, 2, key + " exists in both languages");
    }
    const farmer = await read("farmer.html");
    assert.match(farmer, /id="pinBtn"/, "the farmer has a switch for it on the account tab");
    const js = await read("js/farmer.js");
    assert.match(js, /Pin\.mountCard\(\{ btn: \$\('pinBtn'\)/, "and it is wired");
    for (const page of ["farmer.html", "advisor.html", "admin.html"]) {
      assert.match(await read(page), /js\/pin\.js\?v=\d+/, page + " asks for the lock before it draws");
    }
    assert.match(await read("sw.js"), /'js\/pin\.js\?v=\d+'/, "and the shell carries it");
  });

  console.log("Writes that wait");
  await step("a write retried from a phone with a bad signal happens exactly once", async () => {
    const key = "test-key-" + Date.now();
    const h = { "Idempotency-Key": key };
    const body = { image: img("healthy"), locSource: "gps", lat: -1.9, lng: 30.06 };
    const r1 = await f1.call("POST", "/api/scans", body, h);
    const first = expect(r1, 200);
    const r2 = await f1.call("POST", "/api/scans", body, h);
    const again = expect(r2, 200);
    assert.equal(again.scan.id, first.scan.id, "the retry gets the first answer back");
    assert.equal(r2.headers.get("idempotent-replay"), "1", "and says so");
    const list = expect(await f1.get("/api/scans?action=list&limit=50"), 200);
    assert.equal(list.scans.filter((x) => x.id === first.scan.id).length, 1, "one scan, not two");
    const reused = await f1.call("POST", "/api/requests?action=create", { subject: "Queued " + key, message: "Written with no signal." }, h);
    assert.equal(reused.status, 422, "the scan's key cannot create a request: one key, one call");
    const qkey = "req-key-" + Date.now();
    const qh = { "Idempotency-Key": qkey };
    const qbody = { subject: "Queued " + key, message: "Written with no signal." };
    const fresh = expect(await f1.call("POST", "/api/requests?action=create", qbody, qh), 201);
    const dup = expect(await f1.call("POST", "/api/requests?action=create", qbody, qh), 201);
    assert.equal(dup.request.id, fresh.request.id, "the retry is the same request");
    const reqs = expect(await f1.get("/api/requests?action=list"), 200);
    assert.equal(reqs.requests.filter((r) => r.subject === "Queued " + key).length, 1, "one request, not two");
  });
  await step("a key is per farmer, and a refused write is not remembered", async () => {
    const key = "shared-key-" + Date.now();
    const a = expect(await f1.call("POST", "/api/requests?action=create", { subject: "Mine " + key, message: "written with no signal, one" }, { "Idempotency-Key": key }), 201);
    const b = await admin.call("POST", "/api/requests?action=create", { subject: "Theirs " + key, message: "written with no signal, two" }, { "Idempotency-Key": key });
    assert.equal(b.status, 403, "an admin cannot post a farmer's request");
    const again = expect(await f1.call("POST", "/api/requests?action=create", { subject: "Mine again " + key, message: "written with no signal, three" }, { "Idempotency-Key": key }), 201);
    assert.equal(again.request.id, a.request.id, "the farmer's own key still replays");
    const bad = await f1.call("POST", "/api/scans", { image: "not-an-image" }, { "Idempotency-Key": "bad-" + key });
    assert.ok(bad.status >= 400, "a failed write is refused");
    const good = expect(await f1.call("POST", "/api/scans", { image: img("healthy"), locSource: "gps", lat: -1.9, lng: 30.06 }, { "Idempotency-Key": "bad-" + key }), 200);
    assert.ok(good.scan.id, "and the same key can still be used for a write that works");
  });

  await step("a photo taken with no signal waits on the phone instead of failing", async () => {
    const fs = await import("node:fs/promises");
    const read = (f) => fs.readFile(new URL("../" + f, import.meta.url), "utf8");
    const outbox = await read("js/outbox.js");
    assert.match(outbox, /const MAX_ITEMS = 6/, "the queue has a ceiling a cheap phone can hold");
    assert.match(outbox, /'Idempotency-Key': item\.id/, "each write carries the key the server remembers");
    assert.match(outbox, /if \(!status\) break;/, "no signal leaves the queue exactly as it was");
    assert.match(outbox, /RETRY_LATER\.has\(status\)/, "a busy server is asked again, not thrown away");
    const farmer = await read("js/farmer.js");
    assert.match(farmer, /queueScan\(body, err\)/, "the scan keeps the photo when the phone cannot send it");
    assert.match(farmer, /url: '\/api\/requests\?action=create'/, "so does a help request");
    assert.match(farmer, /function renderQueueNote\(/, "the overview says how many are waiting");
    const html = await read("farmer.html");
    assert.match(html, /id="queueNote"/, "and has somewhere to say it");
    const i18n = await read("js/i18n.js");
    for (const key of ["scanQueued", "queueOne", "queueMany", "queueWhen", "reqQueued", "outSent"]) {
      assert.equal((i18n.match(new RegExp('"' + key + '"', "g")) || []).length, 2, key + " exists in both languages");
    }
    assert.match(await read("sw.js"), /'js\/outbox\.js\?v=\d+'/, "the queue is part of the shell");
    assert.match(await read("db/migrations.js"), /CREATE TABLE IF NOT EXISTS idempotency/, "the server has somewhere to remember keys");
  });

  await step("a card that is meant to be absent does not paint an empty box", async () => {
    const { readFile } = await import("node:fs/promises");
    const css = await readFile(path.join(root, "css", "style.css"), "utf8");
    const rule = css.match(/^\s*\[hidden\]\s*\{([^}]*)\}/m);
    assert.ok(rule, "the stylesheet says what the [hidden] attribute means");
    assert.match(rule[1], /display:\s*none\s*!important/, "and says it strongly enough to beat .callout{display:block}");
    // the attribute is actually relied on, so the rule above is not decoration
    let users = 0;
    for (const page of ["farmer.html", "index.html", "advisor.html", "admin.html"]) {
      const html = await readFile(path.join(root, page), "utf8");
      users += (html.match(/\shidden(\s|>)/g) || []).length;
    }
    assert.ok(users >= 2, "pages mark cards hidden (" + users + " elements)");
    const farmer = await readFile(path.join(root, "farmer.html"), "utf8");
    assert.match(farmer, /id="queueNote" class="callout warn" hidden/, "the waiting-writes card starts hidden on the overview");
  });
  console.log("Satellites see heat, not caterpillars");
  await step("NASA hotspots are fetched once, kept, and shown to advisors", async () => {
    const before = firmsHits;
    const d = expect(await adv.get("/api/outbreaks?action=hotspots&days=2"), 200);
    assert.equal(d.configured, true, "the key is in place");
    assert.equal(firmsHits, before + 1, "NASA was asked exactly once");
    assert.equal(d.count, 2, "the same spot in two passes is one hotspot, not two");
    assert.match(d.note, /not a caterpillar/i, "the screen is told what a hotspot is not");
    assert.match(d.attribution, /NASA FIRMS/, "and who sent it");
    const h = d.hotspots.find((x) => x.lat > -1.6 && x.lat < -1.4);
    assert.ok(h, "one hotspot is near Musanze");
    assert.equal(h.confidence, "high", "l/n/h becomes a word");
    assert.match(h.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(\.\d+)?Z$/, "acq_date + acq_time become a time");
    const again = expect(await adv.get("/api/outbreaks?action=hotspots&days=2"), 200);
    assert.equal(again.count, 2);
    assert.equal(firmsHits, before + 1, "the second look is served from what was stored, not from NASA");
  });
  await step("hotspots can be sorted from a place, and farmers cannot ask for them", async () => {
    const d = expect(await adv.get(`/api/outbreaks?action=hotspots&days=2&lat=${X.lat}&lng=${X.lng}`), 200);
    assert.ok(typeof d.hotspots[0].distanceKm === "number", "each one gets a distance from the farm given");
    assert.ok(d.hotspots[0].distanceKm < d.hotspots[1].distanceKm, "and the list is nearest first");
    expect(await f1.get("/api/outbreaks?action=hotspots"), 403, "a farmer has no use for this screen");
  });
  await step("without a key the satellites are simply off, and nothing is invented", async () => {
    const demo = new Client("demo", DEMO_BASE);
    expect(await demo.get("/api/demo?action=switch&persona=advisor&next=advisor.html"), 302);
    const d = expect(await demo.get("/api/outbreaks?action=hotspots"), 200);
    assert.equal(d.configured, false, "the demo deployment has no key");
    assert.equal(d.count, 0, "so it makes up nothing");
    assert.equal(d.hotspots.length, 0);
    assert.match(d.message, /FIRMS_MAP_KEY/, "and says exactly what to set");
    const firmLib = await import("../lib/firms.js");
    const saved = process.env.FIRMS_MAP_KEY;
    process.env.FIRMS_MAP_KEY = "";
    await assert.rejects(firmLib.fetchHotspots(), /FIRMS_MAP_KEY/);
    assert.equal(firmLib.firmsConfigured(), false);
    const fs = await import("node:fs/promises");
    const read = (f) => fs.readFile(new URL("../" + f, import.meta.url), "utf8");
    assert.match(await read("advisor.html"), /id="satelliteBox"/, "the advisor page has a place for the card");
    assert.match(await read("js/advisor.js"), /async function renderSatellite/, "and draws it with the outbreak tab");
    assert.match(await read("js/admin.js"), /t\('st_sat'\)/, "the admin health panel names it (in the reader's language)");
    assert.match(await read(".env.example"), /FIRMS_MAP_KEY=/, "the variable is documented where variables are documented");
    process.env.FIRMS_MAP_KEY = saved;
    const rows = await pool.query("SELECT count(*)::int AS n FROM satellite_hotspots");
    assert.ok(rows.rows[0].n >= 2, "the hotspots that were fetched are in the table");
  });
  await step("the CSV is read by name, so a new first column cannot break it", async () => {
    const firmLib = await import("../lib/firms.js");
    const rows = firmLib.parseCsv([
      "latitude,longitude,acq_date,acq_time,confidence,frp,satellite",
      "-1.5,29.6,2026-11-12,0812,95,4.2,N",
      "-1.6,29.7,2026-11-12,0815,40,1.1,N",
      "not,a,row", "",
    ].join("\n"));
    assert.equal(rows.length, 2, "junk rows are dropped, not guessed at");
    assert.ok(rows.some((r) => r.confidence === "high"), "a 0-100 confidence becomes a word");
    assert.ok(rows.some((r) => r.confidence === "low"), "and so does a weak one");
    assert.equal(rows[0].at, "2026-11-12T08:15:00Z", "newest first");
    const order = firmLib.parseCsv([
      "latitude,longitude,acq_date,acq_time,confidence",
      "-1.5,29.6,2026-11-11,0812,h",
      "-1.5,29.6,2026-11-12,0812,h",
    ].join("\n"));
    assert.ok(order[0].at > order[1].at, "newest first");
  });

  console.log("The staff screens speak Kinyarwanda too");
  await step("every label on the advisor and admin pages exists in both languages", async () => {
    const fs = await import("node:fs/promises");
    const read = (f) => fs.readFile(new URL("../" + f, import.meta.url), "utf8");
    const src = await read("js/i18n.js");
    const grab = (which) => {
      const start = src.indexOf(`const I18N = {`);
      const langs = src.slice(start);
      const at = langs.indexOf(which === "en" ? "  en: {" : "  rw: {");
      const from = langs.indexOf("{", at) + 1;
      const to = langs.indexOf("\n  },", from);
      const body = langs.slice(from, to);
      const keys = new Set();
      for (const m of body.matchAll(/^\s*"([A-Za-z0-9_]+)"\s*:/gm)) keys.add(m[1]);
      return keys;
    };
    const en = grab("en"), rw = grab("rw");
    assert.ok(en.size > 400, "the dictionary is loaded (" + en.size + " English keys)");
    const newKeys = [...en].filter((k) => /^(st|ad)_/.test(k));
    assert.ok(newKeys.length >= 120, "the staff screens have their own vocabulary (" + newKeys.length + " keys)");
    for (const k of newKeys) assert.ok(rw.has(k), k + " is translated");
    for (const page of ["advisor.html", "admin.html", "farmer.html", "index.html", "login.html"]) {
      const html = await read(page);
      const used = new Set();
      for (const m of html.matchAll(/data-i18n(?:-placeholder|-title|-aria)?="([A-Za-z0-9_]+)"/g)) used.add(m[1]);
      for (const k of used) {
        assert.ok(en.has(k), page + " uses " + k + ", which English has");
        assert.ok(rw.has(k), page + " uses " + k + ", which Kinyarwanda has");
      }
    }
    // every t('...') the staff scripts ask for exists too
    for (const file of ["js/advisor.js", "js/admin.js", "js/staff.js"]) {
      const js = await read(file);
      const used = new Set();
      for (const m of js.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)) used.add(m[1]);
      for (const k of used) {
        // a key can be built at call time (t('st_conf' + level)); then every completion must exist
        if (!en.has(k)) {
          const variants = [...en].filter((x) => x.startsWith(k));
          assert.ok(variants.length, file + " asks for " + k + ", which English has");
          for (const v of variants) assert.ok(rw.has(v), file + " asks for " + v + " in both languages");
          continue;
        }
        assert.ok(rw.has(k), file + " asks for " + k + " in both languages");
      }
    }
  });
  await step("the language can be switched on those screens, and is remembered", async () => {
    const fs = await import("node:fs/promises");
    const read = (f) => fs.readFile(new URL("../" + f, import.meta.url), "utf8");
    for (const page of ["advisor.html", "admin.html"]) {
      const html = await read(page);
      assert.match(html, /id="langSelect"/, page + " has the selector in its header");
      assert.match(html, /<option value="rw">Kinyarwanda<\/option>/, page + " offers Kinyarwanda");
    }
    const ui = await read("js/ui.js");
    assert.match(ui, /function applyI18n\(/, "one function fills the whole page");
    assert.match(ui, /function setupLangSelect\(/, "and one wires the selector");
    assert.match(ui, /localStorage\.setItem\('lang', lang\)/, "the choice is kept on the phone");
    assert.match(ui, /data-i18n-placeholder/, "placeholders are translated, not just labels");
    assert.match(ui, /data-i18n-aria/, "and what a screen reader announces");
    for (const file of ["js/advisor.js", "js/admin.js"]) {
      const js = await read(file);
      assert.ok(!/^lang = 'en';$/m.test(js), file + " no longer forces English");
      assert.match(js, /setupLangSelect\(/, file + " wires the selector");
      assert.match(js, /applyI18n\(\)/, file + " repaints when the language changes");
    }
  });

  console.log("A homepage that reacts");
  await step("the demo scan and the command palette are wired up and translated", async () => {
    const fs = await import("node:fs/promises");
    const read = (f) => fs.readFile(new URL("../" + f, import.meta.url), "utf8");
    const home = await read("index.html");
    for (const id of ["demoBtn", "demoResult", "demoRing", "demoScanMine", "cropRibbon"]) {
      assert.match(home, new RegExp('id="' + id + '"'), "the homepage has #" + id);
    }
    // the demo never calls the API: it is a sample leaf, scanned on the device
    const page = await read("js/home.js");
    assert.match(page, /function runDemo\(/, "the demo has its own controller");
    assert.match(page, /is-scanning/, "the leaf shows a scanning state");
    assert.match(page, /renderRibbon/, "the crop ribbon is filled from the crop list");
    // the server sends the crop list after the first paint: the ribbon must be rebuilt then
    assert.match(page, /function onCropChoicesLoaded\(\)[\s\S]{0,120}renderRibbon/, "the ribbon follows the async crop list");
    for (const f of ["index.html", "farmer.html", "advisor.html", "admin.html", "login.html"]) {
      assert.match(await read(f), /js\/command\.js/, f + " loads the palette");
    }
    assert.match(await read("sw.js"), /js\/command\.js/, "the offline shell caches the palette");
    const palette = await read("js/command.js");
    assert.equal((palette.match(/\/api\/\w+/g) || []).length, 0, "the palette never calls the API");
    assert.match(palette, /aria-modal="true"/, "the palette is a dialog");
    assert.match(palette, /Control\+K Meta\+K/, "it advertises its shortcut");
    const i18n = await read("js/i18n.js");
    for (const key of ["demoStart", "demoNote", "demoRec", "ribbonTitle", "cmdTrigger", "cmdPlaceholder", "cmdEmpty"]) {
      const hits = (i18n.match(new RegExp('"' + key + '"', "g")) || []).length;
      assert.equal(hits, 2, key + " exists in both languages");
    }
    const css = await read("css/style.css");
    for (const rule of [/\.hero-art\.is-scanning/, /\.ribbon-track/, /\.cmdk-item/, /\.cursor-lamp/, /@keyframes auroraMove/, /prefers-reduced-motion[\s\S]{0,140}body::before/]) {
      assert.match(css, rule, "the stylesheet has " + rule);
    }
  });

  console.log("Demo deployment (no login, separate from production)");
  const demo = new Client("demo", DEMO_BASE);
  await step("a visitor is signed in as the demo farmer without any password", async () => {
    const d = expect(await demo.get("/api/auth?action=me"), 200);
    assert.equal(d.user.role, "farmer");
    assert.equal(d.demo.persona, "farmer");
    assert.ok(d.user.email.endsWith("@umurima.test"));
  });
  await step("the demo database seeds itself with realistic history", async () => {
    const d = expect(await demo.get("/api/scans?action=list&limit=50"), 200);
    assert.ok(d.total >= 5, "demo farmer has scans: " + d.total);
    const crops = new Set(d.scans.map((s) => s.crop));
    assert.ok(crops.has("beans") && crops.has("maize"), "crops: " + [...crops].join(","));
    const reqs = expect(await demo.get("/api/requests?action=list"), 200);
    assert.ok(reqs.requests.length >= 1, "demo farmer has a help request");
    const seeded = await pool.query("SELECT count(*)::int AS n FROM users WHERE lower(email) LIKE 'demo.%'");
    assert.equal(seeded.rows[0].n, 5, "five demo people, seeded once");
  });
  await step("authorisation still applies to the demo farmer", async () => {
    expect(await demo.get("/api/admin?action=users"), 403);
    expect(await demo.get("/api/outbreaks?action=list"), 403);
  });
  await step("the role switch moves a visitor to advisor without logging in", async () => {
    const r = await demo.get("/api/demo?action=switch&persona=advisor&next=advisor.html");
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/advisor.html");
    const me = expect(await demo.get("/api/auth?action=me"), 200);
    assert.equal(me.user.role, "advisor");
    expect(await demo.get("/api/outbreaks?action=list"), 200);
    expect(await demo.get("/api/admin?action=users"), 403, "an advisor is not an administrator");
  });
  await step("the role switch can also show the administrator screens", async () => {
    assert.equal((await demo.get("/api/demo?action=switch&persona=admin&next=admin.html")).status, 302);
    const d = expect(await demo.get("/api/admin?action=users"), 200);
    assert.ok(d.total >= 5);
  });
  await step("login, registration and password reset are refused in the demo", async () => {
    const r = await demo.post("/api/auth?action=login", { email: "demo.farmer@umurima.test", password: "anything12" });
    assert.equal(r.status, 403);
    assert.ok(/demo/i.test(r.data.error));
    expect(await demo.post("/api/auth?action=register", { fullName: "X Y", email: "x@y.test", password: "Password123" }), 403);
    expect(await demo.post("/api/auth?action=forgot", { email: "demo.farmer@umurima.test" }), 403);
  });
  await step("a visitor can still scan, and the scan is saved as the demo farmer", async () => {
    assert.equal((await demo.get("/api/demo?action=switch&persona=farmer&next=farmer.html")).status, 302);
    const d = expect(await demo.post("/api/scans", { image: img("moderate"), crop: "beans" }), 200);
    assert.equal(d.scan.crop, "beans");
    assert.equal(d.basic, false);
    const list = expect(await demo.get("/api/scans?action=list&crop=beans&limit=5"), 200);
    assert.ok(list.total >= 1);
  });
  await step("demo mode never sends email: it records it as skipped", async () => {
    assert.equal((await demo.get("/api/demo?action=switch&persona=admin&next=admin.html")).status, 302);
    expect(await demo.post("/api/admin?action=email-test", { to: "reviewer@example.com" }), 200);
    const row = await pool.query("SELECT status, error FROM email_log WHERE to_email='reviewer@example.com' ORDER BY id DESC LIMIT 1");
    assert.equal(row.rows[0].status, "skipped");
    assert.ok(/demo/i.test(row.rows[0].error));
  });
  await step("demo endpoints are inert when DEMO_MODE is off", async () => {
    expect(await admin.get("/api/demo"), 404);
  });

  console.log("Password reset and limits");
  await step("forgot password -> email -> new password works, old one does not", async () => {
    const before = mailsTo("f1@test.rw").length;
    expect(await new Client().post("/api/auth?action=forgot", { email: "f1@test.rw" }), 200);
    expect(await new Client().post("/api/auth?action=forgot", { email: "nobody@test.rw" }), 200, "same answer for unknown emails");
    await wait(150);
    const mail = mailsTo("f1@test.rw").slice(before).find((m) => /Reset/.test(m.subject));
    const token = mail.raw.match(/#reset=([A-Za-z0-9_-]+)/)[1];
    const c = new Client();
    expect(await c.post("/api/auth?action=reset", { token, password: "NewFarmPass9" }), 200);
    expect(await f1.get("/api/scans?action=list"), 401, "old sessions are signed out");
    expect(await new Client().post("/api/auth?action=login", { email: "f1@test.rw", password: "FarmPass123" }), 401);
    expect(await f1.post("/api/auth?action=login", { email: "f1@test.rw", password: "NewFarmPass9" }), 200);
  });
  await step("public scan limit per IP is enforced", async () => {
    expect(await admin.put("/api/admin?action=settings", { public_scan: { daily_limit_per_ip: 1 } }), 200);
    await wait(50);
    // the settings cache lives 30 s per server instance; restart is not needed because the limit check reads fresh after update in this instance
    expect(await anon.post("/api/scans", { image: img("early") }), 429);
  });
  await step("farmers can delete their own unlinked scans but not linked ones", async () => {
    const d = expect(await f1.post("/api/scans", { image: img("healthy"), locSource: "gps", lat: -1.9, lng: 30.06 }), 200);
    expect(await f1.del("/api/scans?id=" + d.scan.id), 200);
    expect(await f1.del("/api/scans?id=" + f1ScanId), 409);
  });
  await step("email failures are logged as failed, never pretended", async () => {
    await new Promise((r) => smtp.close(r));
    const r = await admin.post("/api/admin?action=email-test", { to: "boss@test.rw" });
    assert.equal(r.status, 502);
    const e = expect(await admin.get("/api/admin?action=emails&status=failed"), 200);
    assert.ok(e.emails.length >= 1 && e.emails[0].error);
  });

  console.log("The database refuses the public REST API");
  await step("every table the app creates has row level security switched on", async () => {
    const { rows } = await pool.query(
      `SELECT c.relname AS name, c.relrowsecurity AS rls
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'`
    );
    const open = rows.filter((r) => !r.rls).map((r) => r.name);
    assert.deepEqual(open, [], "no table is left readable by whoever holds the anon key: " + open.join(", "));
    // and every table the schema declares is in there, so a new one cannot slip through unnoticed
    const { readFile } = await import("node:fs/promises");
    const sql = await readFile(path.join(root, "db", "schema.sql"), "utf8");
    const declared = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
    assert.ok(declared.length >= 17, "the schema declares its tables (" + declared.length + ")");
    const names = new Set(rows.map((r) => r.name));
    for (const t of declared) assert.ok(names.has(t), t + " exists in the database");
    const v = await pool.query("SELECT version FROM schema_meta WHERE id = 1");
    assert.ok(Number(v.rows[0].version) >= 7, "migration 7 ran (version " + v.rows[0].version + ")");
  });
  await step("a role that is not the server's own sees nothing, and cannot write", async () => {
    const c = await pool.connect();
    const role = "rest_visitor_" + Date.now();
    try {
      await c.query("BEGIN");
      await c.query(`CREATE ROLE ${role} NOLOGIN`);
      await c.query("GRANT USAGE ON SCHEMA public TO " + role);
      await c.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
      // exactly what PostgREST does: act as a role that is not the server's
      await c.query(`SET LOCAL ROLE ${role}`);
      const scans = await c.query("SELECT count(*)::int AS n FROM scans");
      const users = await c.query("SELECT count(*)::int AS n FROM users");
      const reqs = await c.query("SELECT count(*)::int AS n FROM assistance_requests");
      assert.equal(scans.rows[0].n, 0, "scans are invisible to the public REST API");
      assert.equal(users.rows[0].n, 0, "so are user records");
      assert.equal(reqs.rows[0].n, 0, "and help requests");
      await assert.rejects(
        () => c.query("INSERT INTO scans (user_id, created_at) VALUES (NULL, now())"),
        (err) => err.code === "42501",
        "and writing is refused by the policy, not merely ignored"
      );
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
    // the server itself still reads everything, which is the whole point of the policy
    const mine = await pool.query("SELECT count(*)::int AS n FROM scans");
    assert.ok(mine.rows[0].n > 0, "the app's own connection is unaffected");
  });
  await step("the admin health panel reports the same thing", async () => {
    const hl = expect(await admin.get("/api/admin?action=health"), 200);
    assert.ok(hl.accessRules, "health carries the database's access rules");
    assert.equal(hl.accessRules.off.length, 0, "nothing of ours is open");
    assert.ok(hl.accessRules.protected >= 17, "tables protected: " + hl.accessRules.protected);
  });

  console.log(`\nAll ${passed} checks passed. ${inbox.length} real emails were delivered over SMTP.`);
} catch (err) {
  console.error("\nServer log (tail):\n" + serverLog.split("\n").slice(-40).join("\n"));
  process.exitCode = 1;
} finally {
  server.kill();
  demoServer.kill();
  try { smtp.close(); } catch {}
  vision.close();
  climate.close();
  firms.close();
  await pool.end();
}
