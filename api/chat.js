// POST /api/chat
// body: { messages: [{ role: "user" | "model", text }], context?: { stage, pest, affectedArea, recommendation, riskLevel }, crop, lang }
// returns: { reply }
//
// The crop-protection assistant. The answer is computed by lib/brain.js from the knowledge this
// app ships (crops, pests, nutrient notes, agronomy rules) — no model, no API key, no per-question
// cost. The daily limit is kept only as an abuse brake on the endpoint; it rations nothing.
import { api } from "../lib/http.js";
import { getUser } from "../lib/auth.js";
import { chatReply } from "../lib/brain.js";
import { getSettings, rateLimit } from "../lib/system.js";

export default api(
  {
    "POST ": {
      auth: "any",
      fn: async ({ body, user }) => {
        const settings = await getSettings();
        await rateLimit(`chat:${user.id}`, settings.chat.daily_limit, 86400, "You have asked many questions today. Please try again tomorrow, or request help from an advisor.");
        const reply = await chatReply({ messages: body.messages, context: body.context, lang: body.lang, crop: body.crop });
        return { reply };
      },
    },
  },
  { getUser }
);
