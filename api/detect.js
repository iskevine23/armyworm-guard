// POST /api/detect
// body: { image: "<base64 string, no data-uri prefix>", mediaType: "image/jpeg", crop: "maize", lang: "en" }
// returns: { pestDetected, pest, confidence, stage, affectedArea, recommendation, crop, model }
//
// Thin wrapper around lib/vision.js so the public endpoint and /api/scans share ONE prompt.
// The prompt itself comes from lib/crops.js, so every supported crop gets its own pest list.
// The vision provider can be changed from Vercel without editing code:
//   VISION_BASE_URL  any OpenAI-compatible base URL (default https://openrouter.ai/api/v1)
//   VISION_MODEL     model id (default qwen/qwen2.5-vl-72b-instruct)
//   VISION_MODELS    comma-separated list, tried in order
// Without VISION_API_KEY this answers 503 and the UI falls back to the guided self-check.

import { detectImage } from "../lib/vision.js";
import { getCrop } from "../lib/crops.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Use POST" });
  }
  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: "Invalid JSON body" }); }
  }
  body = body || {};
  if (!body.image) {
    return res.status(400).json({ error: "Missing 'image' (base64) in request body" });
  }

  const crop = getCrop(body.crop).id;
  const lang = body.lang === "rw" ? "rw" : "en";
  try {
    const { result, model } = await detectImage({ image: body.image, mediaType: body.mediaType, lang, crop });
    return res.status(200).json({ ...result, crop, model });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error("detect.js error:", err);
    return res.status(status).json({ error: err.message || "Detection failed. Please try again." });
  }
}
