// NASA FIRMS — hotspots seen from space.
//
// A hotspot is a heat anomaly picked up by a satellite: a fire, a burning rubbish heap, a kiln,
// occasionally a very hot bare field. It is NOT a caterpillar, and this file says so everywhere it
// can. What it is good for is the one thing a phone in a valley cannot do: noticing that something
// is burning twenty kilometres away, possibly before a farmer reports anything.
//
// Everything here is optional. Without FIRMS_MAP_KEY the app works exactly as it did, and the
// screen says the satellites are off rather than inventing data.
//
//   FIRMS_MAP_KEY      the NASA key (firms.modaps.eosdis.nasa.gov/api/map_key)
//   FIRMS_API_BASE     override the base URL (tests point it at a local stub)
//   FIRMS_CACHE_HOURS  how long a fetch is reused (default 3; NASA asks for restraint)
import { one, many, query } from "./db.js";
import { HttpError } from "./http.js";

const DEFAULT_BASE = "https://firms.modaps.eosdis.nasa.gov";
export const SOURCE = "VIIRS_SNPP_NRT";
const FETCH_TIMEOUT_MS = 15000;

// Rwanda and a margin: a fire just over the border still matters to the district beside it.
export const RWANDA = { west: 28.6, south: -3.1, east: 31.0, north: -0.9 };

export const ATTRIBUTION = "Hotspots: NASA FIRMS (firms.modaps.eosdis.nasa.gov), VIIRS S-NPP.";

// Said on every screen that shows one of these numbers.
export const HOTSPOT_NOTE = "A hotspot is heat seen from a satellite: a fire, a burning heap, a very hot field. "
  + "It is not a caterpillar and it is not an outbreak. It is a reason to go and look.";

export function firmsKey() {
  return String(process.env.FIRMS_MAP_KEY || "").trim();
}
export function firmsConfigured() {
  return !!firmsKey();
}
export function firmsBase() {
  return (process.env.FIRMS_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");
}
export function firmsCacheHours() {
  const n = Number(process.env.FIRMS_CACHE_HOURS);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

export function areaUrl({ bbox = RWANDA, days = 1, key = firmsKey() } = {}) {
  const box = [bbox.west, bbox.south, bbox.east, bbox.north].join(",");
  return `${firmsBase()}/api/area/csv/${encodeURIComponent(key)}/${SOURCE}/${box}/${days}`;
}

/* ---------------- parsing ---------------- */

const num = (v) => {
  const n = Number(String(v ?? "").trim());
  return Number.isFinite(n) ? n : null;
};

// The feed is CSV with a header; some datasets put a country column first, so match by name.
export function parseCsv(text) {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const head = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const at = (row, name) => {
    const i = head.indexOf(name);
    return i === -1 ? undefined : row[i];
  };
  const out = [];
  for (const line of lines.slice(1)) {
    const row = line.split(",");
    const lat = num(at(row, "latitude"));
    const lng = num(at(row, "longitude"));
    if (lat === null || lng === null) continue;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;
    const date = String(at(row, "acq_date") || "").trim();     // 2026-11-12
    const time = String(at(row, "acq_time") || "").trim();     // 0842 (UTC)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const hhmm = time.padStart(4, "0");
    const iso = `${date}T${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}:00Z`;
    if (Number.isNaN(new Date(iso).getTime())) continue;
    const conf = String(at(row, "confidence") ?? "").trim().toLowerCase();
    out.push({
      lat: Math.round(lat * 1e4) / 1e4,
      lng: Math.round(lng * 1e4) / 1e4,
      at: iso,
      confidence: conf === "h" ? "high" : conf === "n" ? "nominal" : conf === "l" ? "low" : (num(conf) !== null ? (num(conf) >= 80 ? "high" : num(conf) >= 50 ? "nominal" : "low") : null),
      frp: num(at(row, "frp")),
      satellite: String(at(row, "satellite") || "").trim() || null,
      instrument: String(at(row, "instrument") || "").trim() || null,
    });
  }
  // newest first, and never the same spot twice for the same pass
  const seen = new Set();
  return out
    .filter((h) => { const k = `${h.lat},${h.lng},${h.at}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => (a.at < b.at ? 1 : -1));
}

export async function fetchHotspots({ days = 1 } = {}) {
  if (!firmsConfigured()) {
    throw new HttpError(503, "Satellite hotspots need a NASA FIRMS key. Add FIRMS_MAP_KEY to switch them on.");
  }
  const url = areaUrl({ days });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: controller.signal, headers: { Accept: "text/csv" } });
    const text = await r.text();
    if (!r.ok) {
      console.error("FIRMS error:", r.status, String(text).slice(0, 200));
      throw new HttpError(502, /invalid map_key|invalid map key/i.test(text)
        ? "NASA did not accept the FIRMS key. Check FIRMS_MAP_KEY."
        : "The satellite service is unavailable right now. Please try again later.");
    }
    if (/invalid map_key/i.test(text)) throw new HttpError(502, "NASA did not accept the FIRMS key. Check FIRMS_MAP_KEY.");
    return parseCsv(text);
  } catch (err) {
    if (err.name === "AbortError") throw new HttpError(504, "The satellite service took too long to answer.");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- the store ---------------- */

export async function lastFetchAt() {
  const row = await one("SELECT max(fetched_at) AS at FROM satellite_hotspots");
  return row && row.at ? new Date(row.at).toISOString() : null;
}

export async function cachedHotspots({ hours = 48 } = {}) {
  const rows = await many(
    `SELECT lat, lng, acq_at, confidence, frp, satellite, instrument
       FROM satellite_hotspots
      WHERE acq_at > now() - ($1 || ' hours')::interval
      ORDER BY acq_at DESC, lat DESC LIMIT 500`,
    [String(hours)]
  );
  return rows.map((r) => ({
    lat: r.lat, lng: r.lng, at: new Date(r.acq_at).toISOString(),
    confidence: r.confidence, frp: r.frp, satellite: r.satellite, instrument: r.instrument,
  }));
}

async function storeHotspots(list) {
  for (const h of list) {
    await query(
      `INSERT INTO satellite_hotspots (lat, lng, acq_at, confidence, frp, satellite, instrument)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (lat, lng, acq_at) DO NOTHING`,
      [h.lat, h.lng, h.at, h.confidence, h.frp, h.satellite, h.instrument]
    );
  }
  await query("DELETE FROM satellite_hotspots WHERE acq_at < now() - interval '7 days'");
}

/* Fetch only when the last look is stale, so a screen refresh does not hammer NASA. */
export async function hotspotsFresh({ days = 1 } = {}) {
  const at = await lastFetchAt();
  const fresh = at && Date.now() - new Date(at).getTime() < firmsCacheHours() * 3600 * 1000;
  if (fresh) return { fetchedAt: at, refreshed: false };
  const list = await fetchHotspots({ days });
  await storeHotspots(list);
  return { fetchedAt: new Date().toISOString(), refreshed: true, count: list.length };
}
