// Photo analysis (the leaf scan) — one seam, two dialects, any vision provider.
//
// The chat no longer comes here: the assistant is our own engine in lib/brain.js and needs no
// network. What is left is the part a photo genuinely needs a vision model for, and it is kept
// behind this file so the provider can be swapped without touching the endpoints.
//
// A. OpenAI-compatible (preferred): set these and they win.
//      VISION_API_KEY    key for the provider below
//      VISION_BASE_URL   any OpenAI-compatible base URL (default https://openrouter.ai/api/v1)
//      VISION_MODEL      model id (default qwen/qwen2.5-vl-72b-instruct)
//      VISION_MODELS     optional comma list, tried in order before repeating the first
//    Works with OpenRouter, Groq, Mistral, Together, a self-hosted vLLM or Ollama's /v1 endpoint:
//    anything that speaks POST {base}/chat/completions with an image_url content part.
//
// B. Google Gemini (kept so an existing key keeps scanning without a migration):
//      GEMINI_API_KEY    the key this project already has
//      GEMINI_MODELS     optional comma list (default below)
//      GEMINI_API_BASE   optional, for tests
//
// With neither key, /api/scans and /api/detect answer 503 and the page falls back to the
// self-check. Moving to a self-hosted vision model later means setting group A — nothing else.
import { HttpError } from "./http.js";
import { cropPrompt, cropLabel, getCrop } from "./crops.js";
import { NUTRIENT_CODES, normaliseNutrientCode } from "./nutrients.js";

const DEFAULT_BASE = "https://openrouter.ai/api/v1";
const DEFAULT_MODEL = "qwen/qwen2.5-vl-72b-instruct";
const DEFAULT_GEMINI_MODELS = "gemini-3.5-flash-lite,gemini-3.8-flash,gemini-3.1-flash-lite";
const RETRY_STATUSES = [404, 408, 409, 429, 500, 502, 503, 504];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function models() {
  const list = (process.env.VISION_MODELS || process.env.VISION_MODEL || DEFAULT_MODEL)
    .split(",").map((m) => m.trim()).filter(Boolean);
  return list.length ? list : [DEFAULT_MODEL];
}
function geminiModels() {
  return (process.env.GEMINI_MODELS || DEFAULT_GEMINI_MODELS).split(",").map((m) => m.trim()).filter(Boolean);
}
function apiBase() {
  return (process.env.VISION_BASE_URL || DEFAULT_BASE).replace(/\/+$/, "");
}
function geminiBase() {
  return (process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
}

// Which photo provider this deployment would use, in the order the docs promise.
export function visionProvider() {
  if (process.env.VISION_API_KEY) return "openai";
  if (process.env.GEMINI_API_KEY) return "gemini";
  return null;
}

export function visionConfigured() {
  return !!visionProvider();
}

// One request shape for every provider. Returns the assistant text, not the raw body.
async function callOpenAI({ system, text, image, mediaType }, deadlineMs, label) {
  if (!process.env.VISION_API_KEY) {
    throw new HttpError(503, "Photo analysis is not configured. Set VISION_API_KEY (see .env.example).");
  }
  const list = models();
  const attempts = [...list, list[0]];
  const tried = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  const body = (model) => JSON.stringify({
    model,
    temperature: 0.2,
    max_tokens: 900,
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: [
          { type: "text", text },
          { type: "image_url", image_url: { url: `data:${mediaType};base64,${image}` } },
        ],
      },
    ],
  });
  try {
    for (let i = 0; i < attempts.length; i++) {
      const model = attempts[i];
      const r = await fetch(`${apiBase()}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.VISION_API_KEY}`,
          "HTTP-Referer": "https://armyworm-guard.vercel.app",
          "X-Title": "Umurima",
        },
        signal: controller.signal,
        body: body(model),
      });
      if (r.ok) {
        const data = await r.json();
        const content = data?.choices?.[0]?.message?.content;
        const out = Array.isArray(content)
          ? content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("")
          : String(content ?? "");
        if (!out.trim()) {
          console.error(`Vision ${label} empty:`, model, JSON.stringify(data).slice(0, 200));
          tried.push(`${model} empty`);
          continue;
        }
        return { text: out, model };
      }
      const errText = await r.text();
      tried.push(`${model} ${r.status}`);
      console.error(`Vision ${label} error:`, model, r.status, errText.slice(0, 300));
      if (!RETRY_STATUSES.includes(r.status)) {
        throw new HttpError(502, `The photo service rejected the request (${r.status}). Check VISION_API_KEY and VISION_MODEL.`);
      }
      if (i < attempts.length - 1) await sleep(900);
    }
    throw new HttpError(503, "The photo service is busy right now. Please try again in a minute. (" + tried.join(", ") + ")");
  } catch (err) {
    if (err.name === "AbortError") {
      throw new HttpError(504, `The photo service took longer than ${Math.round(deadlineMs / 1000)}s. Please try again.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// The dialect this project already had a key for. Same prompt, same deadline, same retry and
// fallback rules as above; only the envelope differs.
async function callGemini({ system, text, image, mediaType }, deadlineMs, label) {
  if (!process.env.GEMINI_API_KEY) {
    throw new HttpError(503, "Photo analysis is not configured. Set VISION_API_KEY or GEMINI_API_KEY.");
  }
  const list = geminiModels();
  const attempts = [...list, list[0]];
  const tried = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    for (let i = 0; i < attempts.length; i++) {
      const model = attempts[i];
      const r = await fetch(`${geminiBase()}/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: `${system}\n\n${text}` }, { inline_data: { mime_type: mediaType, data: image } }] }],
          generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
        }),
      });
      if (r.ok) {
        const data = await r.json();
        const out = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
        if (!out.trim()) {
          tried.push(`${model} empty`);
          continue;
        }
        return { text: out, model };
      }
      const errText = await r.text();
      tried.push(`${model} ${r.status}`);
      console.error(`Gemini ${label} error:`, model, r.status, errText.slice(0, 300));
      if (!RETRY_STATUSES.includes(r.status)) {
        throw new HttpError(502, `The photo service rejected the request (${r.status}). Check GEMINI_API_KEY and GEMINI_MODELS.`);
      }
      if (i < attempts.length - 1) await sleep(900);
    }
    throw new HttpError(503, "The photo service is busy right now. Please try again in a minute. (" + tried.join(", ") + ")");
  } catch (err) {
    if (err.name === "AbortError") {
      throw new HttpError(504, `The photo service took longer than ${Math.round(deadlineMs / 1000)}s. Please try again.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- leaf assessment ---------------- */

// The crop is part of the prompt: maize keeps the original armyworm wording, every other crop
// gets its own pest list from lib/crops.js.
function promptFor(crop) {
  return `${cropPrompt(crop)}

Respond ONLY with valid JSON, no markdown fences, no preamble, in exactly this shape:
{
  "pestDetected": boolean,
  "pest": string (short English name of the most likely pest or disease, exactly one of the names listed above, or "none"),
  "confidence": number (0-1),
  "stage": "none" | "early" | "moderate" | "severe" (how bad the damage or deficiency you can see is),
  "affectedArea": string (short description of what you see, e.g. "window-pane lesions on 3 leaves, no larvae visible"),
  "recommendation": string (one short, concrete, locally actionable next step for a smallholder farmer),
  "nutrientDetected": boolean,
  "nutrient": "none" | ${NUTRIENT_CODES.join(" | ")},
  "nutrientConfidence": number (0-1),
  "nutrientSigns": string (short description of the pattern that points to that nutrient, or "" when none)
}

Rules for the nutrient part:
- Answer the nutrient question even when you also name a pest or disease. The two are not exclusive, and a nutrient shortage often makes a plant look diseased.
- Yellowing and streaking are easily confused. Use these differences, not the overall colour:
  * maize streak virus: sharp broken streaks that follow the veins, mostly on the youngest leaves, stunted plants; the rest of the leaf stays green.
  * magnesium: older leaves go yellow BETWEEN the veins while the veins themselves stay green, sometimes rusty or purplish.
  * nitrogen: the whole older leaf fades evenly, starting at the tip and running down the midrib in a V.
  * iron: the youngest leaves go yellow between the veins, veins stay green, no stunting at first.
  * potassium: older leaves scorch brown at the edges and tips.
- When the photo shows yellowing or streaking and you cannot rule out a shortage, set nutrientDetected true with the nutrient you consider most likely, keep nutrientConfidence at or below 0.7, and say in affectedArea that it could also be a deficiency.
- Do not name a nutrient for damage that is plainly mechanical: holes, chewing, frass, tunnels, wilting with insects present, mould, or water-soaked spots.
- A photo cannot measure a deficiency. If the pattern is only mildly suggestive, set nutrientDetected true but keep nutrientConfidence below 0.6.
- Never invent a fertilizer dose or product rate; the app adds locally reviewed advice itself.
- When there is no nutrient pattern, set nutrientDetected false and nutrient "none".

Rules for the recommendation:
- One short, concrete, low-risk step the farmer can take today.
- Never tell the farmer to uproot or destroy plants for a disease you only suspect from a photo: tell them how to confirm it first (look for the insect that carries it, the older leaves, the pattern on the youngest leaves).

If the image is not a photo of this crop, or too unclear to assess, set pestDetected and nutrientDetected to false, pest and nutrient "none", stage "none", confidence low, and explain why in affectedArea.`;
}

function languageNote(lang, crop) {
  if (lang !== "rw") return "";
  const c = getCrop(crop);
  const names = c.pests.map((p) => `"${p.name}" is "${p.rw}"`).join(", ");
  return `

Language: write the values of "affectedArea", "recommendation" and "nutrientSigns" in simple, clear Kinyarwanda that a smallholder farmer in Rwanda would understand. Keep the JSON keys, the "pest" and "stage" values and every other field exactly as specified above, in English. When naming the problem in Kinyarwanda use these words: ${names}. The crop "${c.en}" is "${c.rw}" in Kinyarwanda.`;
}

const STAGES = ["none", "early", "moderate", "severe"];
const MAX_IMAGE_CHARS = 6_000_000; // ~4.4 MB of JPEG; the browser resizes to 1024 px first

export function validateImage(image, mediaType) {
  if (typeof image !== "string" || !image) throw new HttpError(400, "Missing 'image' (base64) in request body");
  if (image.length > MAX_IMAGE_CHARS) throw new HttpError(413, "The photo is too large. Please use a smaller photo.");
  if (!/^[A-Za-z0-9+/=\s]+$/.test(image.slice(0, 2000))) throw new HttpError(400, "'image' must be base64 without a data: prefix");
  const mt = mediaType || "image/jpeg";
  if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(mt)) throw new HttpError(400, "Unsupported image type");
  return mt;
}

const clamp01 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
};

// Normalises whatever the model returned into the documented shape. Two independent answers come
// back: pest/disease damage, and a *possible* nutrient deficiency.
export function normaliseDetection(raw) {
  const stage = STAGES.includes(raw?.stage) ? raw.stage : "none";
  const confidence = clamp01(raw?.confidence);
  const pest = String(raw?.pest ?? "").trim().slice(0, 80);
  const pestDetected = stage !== "none" && raw?.pestDetected !== false && !!pest;

  const nutrientCode = raw?.nutrientDetected === false ? null : normaliseNutrientCode(raw?.nutrient);
  const nutrientDetected = !!nutrientCode;
  const nutrient = {
    detected: nutrientDetected,
    code: nutrientCode,
    confidence: nutrientDetected ? clamp01(raw?.nutrientConfidence) : 0,
    signs: String(raw?.nutrientSigns ?? "").slice(0, 600),
  };

  return {
    pestDetected,
    pest: pestDetected ? pest : "none",
    confidence,
    stage: pestDetected || nutrientDetected ? stage : "none",
    affectedArea: String(raw?.affectedArea ?? "").slice(0, 600),
    recommendation: String(raw?.recommendation ?? "").slice(0, 600),
    nutrient,
    // one word for the database: a pest wins the flag, because outbreaks are about pests
    issueType: pestDetected ? "pest" : nutrientDetected ? "nutrient" : "none",
  };
}

export async function detectImage({ image, mediaType, lang, crop }) {
  const mt = validateImage(image, mediaType);
  const provider = visionProvider();
  if (!provider) {
    throw new HttpError(503, "Photo analysis is not configured. Set VISION_API_KEY or GEMINI_API_KEY.");
  }
  const request = {
    system: promptFor(crop) + languageNote(lang, crop),
    text: `Assess this ${cropLabel(crop, "en")} leaf photo. Answer with the JSON object only.`,
    image,
    mediaType: mt,
  };
  const { text, model } = provider === "gemini"
    ? await callGemini(request, 25000, "detect")
    : await callOpenAI(request, 25000, "detect");
  const cleaned = text.replace(/```json|```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  let parsed;
  try {
    parsed = JSON.parse(start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned);
  } catch {
    throw new HttpError(502, "The photo service returned an unreadable answer. Please try again.");
  }
  return { result: normaliseDetection(parsed), model };
}
