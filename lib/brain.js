// Umurima's own assistant: no model, no API key, no network call.
//
// Every answer here is built from what this repository already knows — the crop catalog
// (lib/crops.js), the nutrient notes (lib/nutrients.js) and the plain agronomy rules the app
// applies elsewhere (damage stages, scouting, spraying safety, weather risk, spread risk).
//
// How a question is answered:
//   1. the text is matched against a small set of topics, in English and Kinyarwanda at once;
//   2. the best topic answers with our own wording, using the crop the page sent and, when there
//     is one, the scan the farmer is looking at;
//   3. if nothing matches, it says what it can do instead of inventing an answer.
//
// The rules that matter are kept from the model prompt this replaced, because they are about
// honesty rather than about AI: never a pesticide or fertilizer dose, never certainty from a
// photo, always the cheap step first, and always a way to reach a person.
//
// The voice is deliberately not a manual. Short sentences, contractions, first person, plain
// words — it should read like a neighbour who knows the crop, not like a report. No headings, no
// bullet lists except where a list is genuinely the clearest thing (a crop's pests, the fallback's
// examples), and no filler like "as an AI" or "please note". Being casual never softens a safety
// answer: the dose refusal and the "check before you uproot" lines are still blunt.

import { HttpError } from "./http.js";
import { CROPS, getCrop } from "./crops.js";
import {
  normaliseNutrientCode, nutrientInfo, nutrientAdvice, nutrientCause, NUTRIENT_CAUTION,
} from "./nutrients.js";

const MAX_MESSAGES = 7;
const MAX_CHARS = 500;
const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const lower = (v) => clean(v, 1000).toLowerCase();

/* ---------------- reading the question ---------------- */

// Words that tell us the farmer is writing Kinyarwanda, even if the page is in English.
const RW_MARKERS = [
  "muraho", "mwiriwe", "amakuru", "ndashaka", "mbona", "nsuzuma", "suzuma", "muzima",
  "ibigori", "ibishyimbo", "imyumbati", "ibitoke", "umuceri", "ibirayi", "ibijumba", "ikawa",
  "ibyonnyi", "indwara", "ubuhinzi", "umurima", "ifumbire", "amababi", "umuhondo", "ingano",
  "umuti", "imiti", "ikirere", "imvura", "ubutaka", "icyorezo", "ubufasha", "umujyanama",
  "kuki", "ryari", "bite", "cyane", "ntabwo", "yego", "oya", "kandi", "ahubwo",
];

function looksKinyarwanda(text) {
  const words = text.split(/[^a-z']+/).filter(Boolean);
  let hits = 0;
  for (const w of words) {
    if (RW_MARKERS.includes(w)) hits++;
    else if (w.length > 5 && /(yomba|ishy|wacu|abantu|ubw|agaciro)/.test(w)) hits += 0.5;
  }
  return hits >= 2 || words.some((w) => RW_MARKERS.includes(w) && w.length > 6);
}

// The crop the question is about: the page tells us, but a farmer may ask about another one.
function cropFromText(text, fallback) {
  for (const c of CROPS) {
    const names = [c.en.toLowerCase(), c.rw.toLowerCase(), c.id.replace(/-/g, " ")];
    if (names.some((n) => n && text.includes(n))) return c;
  }
  return getCrop(fallback);
}

function nutrientFromText(text) {
  for (const n of ["nitrogen", "phosphorus", "potassium", "magnesium", "calcium", "sulfur", "iron", "zinc", "boron", "manganese", "copper", "molybdenum"]) {
    if (text.includes(n)) return n;
  }
  for (const [word, code] of [["azote", "nitrogen"], ["fosifore", "phosphorus"], ["potasiyumu", "potassium"], ["magesiyumu", "magnesium"], ["kalisiyumu", "calcium"], ["sulfur", "sulfur"], ["icyuma", "iron"]]) {
    if (text.includes(word)) return code;
  }
  return null;
}

/* ---------------- the things we can talk about ----------------
   keys: what a farmer might type (English and Kinyarwanda mixed together, lowercased)
   reply: (ctx) => text in the language ctx.lang */

const list = (c, lang) => c.pests.map((p) => (lang === "rw" ? p.rw : p.name)).join(", ");
// the catalog stores names as headings ("Maize", "Ibigori"); mid-sentence they read better low.
const en = (c) => String(c.en).toLowerCase();
const rw = (c) => String(c.rw).toLowerCase();
const lowerFirst = (v) => String(v).charAt(0).toLowerCase() + String(v).slice(1);
// The scan stores pest names in English (that is what the vision prompt asks for). In Kinyarwanda
// we use the catalog's own name for that pest, so the reply reads like the rest of the app.
const STAGE_RW = {
  none: "nta cyangiritse",
  early: "byangiritse gake",
  moderate: "byangiritse mu rugero",
  severe: "byangiritse cyane",
};
const stageName = (stage, lang) => (lang === "rw" ? STAGE_RW[stage] || stage : stage);
const nutrientName = (value, lang) => {
  const nut = nutrientInfo(normaliseNutrientCode(value) || value);
  if (!nut) return value;
  return lang === "rw" ? lowerFirst(nut.rw) : nut.en;
};
const pestName = (c, label, lang) => {
  if (lang !== "rw") return label;
  const hit = c.pests.find((p) => String(p.name).toLowerCase() === String(label).toLowerCase());
  return hit ? lowerFirst(hit.rw) : label;
};

const TOPICS = [
  {
    id: "greeting",
    keys: ["hello", "hi", "hey", "muraho", "mwiriwe", "good morning", "good afternoon",
      "how are you", "how's it going", "how is it going", "you there"],
    reply: ({ lang }) => lang === "rw"
      ? "Muraho! Ndi umufasha w'iyi porogaramu — nta AI nini inyuma yanjye, ni inyandiko z'ubuhinzi ziri muri Umurima. Mbaza ku dukoko, ku mababi adasanzwe, ku miti, ku kirere cyangwa ku cyo gukora ubutaha. Uhinga iki?"
      : "Hey! I'm the helper built into Umurima — nothing clever behind me, just the crop notes this app already carries. Ask me about pests, odd-looking leaves, spraying, the weather, or what to do next. What are you growing?",
  },

  {
    id: "thanks",
    keys: ["thank", "thanks", "asante", "murakoze", "urakoze", "cheers", "appreciate"],
    reply: ({ lang }) => lang === "rw"
      ? "Nta kibazo. Niba amababi azongeye kugaragaza ibidasanzwe, uze tuganire — ndi aha."
      : "Any time. If the leaves start looking odd again, come back and we'll figure it out together.",
  },

  {
    id: "scout",
    weight: 2, // "how do I … my field?" is a method question; it beats naming the pest in passing
    keys: ["scout", "scouting", "w pattern", "how do i check", "how often", "walk the field", "monitor", "suzuma", "nsuzuma", "nasuzuma", "gusuzuma", "inshuro", "genda mu murima", "reba umurima", "genda urebe"],
    reply: ({ c, lang }) => lang === "rw"
      ? `Suzuma ${rw(c)} kabiri mu cyumweru igihe ibihingwa bikiri bito. Genda mu murima mu buryo bwa W: ahantu 5, ibihingwa 4 kuri buri hantu — ni ibihingwa 20 byose — kandi ufungure umutwe w'ikibabi kuri buri kimwe. Reba amababi yaciweho uduce duto, imyobo, amase y'udukoko n'udukoko ubwako. Ibikunze kuboneka ni: ${list(c, "rw")}. Andika umubare w'ibihingwa byangiritse — ni wo ugena niba imiti ikwiye, si uko wiyumva.`
      : `Honestly, scouting is the cheapest thing you can do. Walk the field in a W — five stops, four plants each, that's twenty plants — and open the whorl every single time. Look for window-pane feeding, ragged holes, frass, and the caterpillars themselves. On ${en(c)} the usual suspects are ${list(c, lang)}. Write down how many plants are damaged. That number, not a hunch, is what tells you whether spraying is worth your money.`,
  },

  {
    id: "stages",
    keys: ["stage", "stages", "what does early mean", "moderate", "severe", "how bad", "urwego", "bikomeye", "byangiritse"],
    reply: ({ lang }) => lang === "rw"
      ? "Urwego rugufasha kugereranya uyu munsi n'isuzuma rikurikira. Bito: uduce duto tw'amababi yaciwe, igihingwa kikiri gukura. Biringaniye: imyobo n'amababi yasennye ku bihingwa byinshi, amase mu mutwe w'ikibabi, ariko aho gukura kurakomeje. Bikomeye: umutwe w'ikibabi wariwe, kandi birakwirakwira. Bito kandi nta dukoko? Ongera urebe nyuma y'iminsi 2. Biringaniye kandi udukoko dukiranabaho? Ni bwo ukora."
      : "Think of the stage as a way to compare today with your next visit. Early: a few small window-pane patches, plant still growing. Moderate: holes and torn leaves on several plants, frass in the whorl, but the growing point is fine. Severe: the whorl's eaten down, plants stunted, and it's spreading. Early with no larvae? Go and look again in two days. Moderate with larvae still in there? That's your cue to act.",
  },

  {
    id: "spray",
    keys: ["spray", "spraying", "pesticide", "insecticide", "should i spray", "when to spray", "miti", "imiti", "umuti", "gutera umuti", "ivanga", "gusasa", "fumbira"],
    reply: ({ lang }) => lang === "rw"
      ? "Gukoresha imiti ni intambwe ya nyuma, si iya mbere. Urugero: ikihingwa kimwe ku binyabaga gatanu cyangiritse, kandi udukoko dukiranabaho mu mutwe — ni bwo bibyara. Mbere y'aho, amaboko yawe n'igihingwa kizima bikunze guhagije. Niba ugomba kuvanga, etiketi ni yo itegeka: ingano iri kuri yo, mask, uturindantoki n'inkweto, mu gitondo kare cyangwa nimugoroba, ntubikore mu muyaga, kandi ntwegere isarura. Ntukoreshe umuti umwe imyaka yose — ni ko wongerera udukoko ubudahangarwa. Baza uwugurira imiti imiti yemewe ku gihingwa cyawe."
      : "Spraying is the last move, not the first. Rough rule: about one plant in five damaged and larvae still in the whorl — then it's worth it. Before that, your hands and a healthy crop usually do more. If you do spray, the label is the boss: the rate on it, mask and gloves and boots on, early morning or late afternoon, never into the wind, never close to harvest. And don't lean on one product season after season — that's how you breed resistant pests. Ask your agro-dealer which product is registered for your crop.",
  },

  {
    id: "neem",
    weight: 2, // "neem" also mentions imiti; the question is still about neem
    keys: ["neem", "botanical", "organic", "natural spray", "bt ", "bacillus", "igiti cya neem", "uburobyi"],
    reply: ({ lang }) => lang === "rw"
      ? "Imiti ya neem iri mu yoroshye ku muhinzi muto: ntiyangiza abantu, kandi ireka utunyugunyugu twiza. Ariko ni gahoro — ikora ku dukoko duto, ntisimbura imiti ikaze. Vanga nimugoroba, ujishe umutwe w'ikibabi, kandi usubiremo nk'uko etiketi ibivuga. Niba umurima warariwe cyane, banza ugure inama."
      : "Neem's one of the friendlier options: easy on people, easy on the good insects. It's gentle, though — it works on young larvae and it's not a knock-down. Spray in the evening, get it into the whorl, and repeat only as the label allows. If your field is already badly chewed, spend your money on advice first.",
  },

  {
    id: "dose",
    // safety first: this topic wins over any other when a dose is being asked for
    weight: 6,
    keys: ["dose", "dosage", "how much", "what rate", "rate per", "per litre", "per liter", "ml per", "grams per", "kg per", "ingano y'umuti", "kigero cy'umuti", "ingarika y'umuti", "ingano iyihe"],
    reply: ({ lang }) => lang === "rw"
      ? "Ibyo sinabishubiza, kandi nta porogaramu ikwiye kubishubiza. Ingano ikwiye iri ku icupa kiri mu kuboko kwawe, si mu kiganiro. Jya nayo kuri uwugurira imiti cyangwa umujyanama wa sektori, musome etiketi hamwe, kandi muyikurikize — imyambaro y'umutekano n'igihe cyo gutegereza isarura birimo."
      : "Ah, that one I won't answer — and honestly no app should. The right amount is on the bottle in your hand, not in a chat. Take it to your agro-dealer or sector agronomist, read the label together, and follow it to the letter, protective gear and the wait before harvest included.",
  },

  {
    id: "yellow",
    keys: ["yellow", "yellowing", "pale", "umuhondo", "yahindutse", "yera", "intungamubiri", "ifumbire", "fertilizer", "fertiliser", "deficiency", "nutrient", "ibura"],
    reply: ({ nutrient, nutrientFromScan, lang }) => {
      const nut = nutrient ? nutrientInfo(nutrient) : null;
      if (nut) {
        const label = lang === "rw" ? nut.rw : nut.en;
        const signs = nut.signs;
        const cause = nutrientCause(nut.code, lang);
        const advice = nutrientAdvice(nut.code, lang);
        const caution = NUTRIENT_CAUTION[lang] || NUTRIENT_CAUTION.en;
        return lang === "rw"
          ? `${nutrientFromScan ? "Ifoto yerekanye" : "Uvuze"} ${label}, ariko ifoto ntishobora gupima ibura — igaragaza gusa. Inkomoko ishoboka: ${cause}. Ibimenyetso: ${signs}. Ibyakumarira: ${advice} ${caution}`
          : `${nutrientFromScan ? "The photo pointed at" : "You're asking about"} ${label}, and a photo can't really measure that — it only points. Likely cause: ${cause}. What the pattern looks like: ${signs}. What usually helps: ${advice} ${caution}`;
      }
      return lang === "rw"
        ? "Amababi y'umuhondo ni ikibazo abahinzi babaza cyane, kandi akenshi ni kimwe mu bitatu. Ibura ry'intungamubiri rigaragaza uburyo: azote ihindura ikibabi cyose cy'hejuru umuhondo uhereye ku mpera ukagera ku murongo wo hagati; magesiyumu ihindura umuhondo hagati y'imitsi naho imitsi igasigara icyatsi; potasiyumu itwika imipaka n'impera. Virusi nk'iy'imirongo ku bigori ituma habaho imirongo itandukanye ku mababi mashya. Amazi arenze cyangwa imizi yangiritse bihindura igihingwa cyose umuhondo, bitangira hasi. Reba uburyo n'imyaka y'ikibabi mbere. Nta dukoko duhari kandi uburyo buhuye n'ibura? Tangira ku ifumbire y'ubwoya cyangwa compost, ukosore amazi, hanyuma usuzume ubutaka mbere yo kugura ifumbire."
        : "Yellow leaves are the question I get most, and it's usually one of three things. A shortage shows a pattern: nitrogen fades the whole older leaf from the tip down the midrib; magnesium yellows between the veins while the veins stay green; potassium scorches the edges and tips. A virus like maize streak gives sharp broken streaks on the youngest leaves. Waterlogged roots or root damage yellow the plant evenly, starting at the bottom. Look at the pattern and the age of the leaf first. No insects, and the pattern fits a shortage? Start with manure or compost and fix the drainage, then get a soil test before you spend money on fertilizer.";
    },
  },

  {
    id: "scan",
    keys: ["my scan", "last scan", "the photo", "photo said", "result", "what did it find", "isuzuma", "ifoto", "ibyasohotse", "umusaruro w'isuzuma"],
    reply: ({ scan, c, lang }) => {
      const stage = scan.stage;
      if (!stage) {
        return lang === "rw"
          ? "Ntabwo mbona isuzuma kuri iyi paji ubu. Fata cyangwa ushyireho ifoto y'ikibabi mu gice cya Scan, hanyuma tuvugane ku cyasohotse."
          : "I don't see a scan on this page yet. Take or upload a photo of the leaf in the Scan tab, then ask me again and we'll go through it together.";
      }
      const crop = lang === "rw" ? rw(c) : en(c);
      const parts = [];
      const pest = scan.pest && scan.pest !== "none"
        ? pestName(c, scan.pest, lang)
        : (lang === "rw" ? "nta dukoko twagaragaye" : "no pest detected");

      if (lang === "rw") {
        if (stage === "none") {
          parts.push(`Amakuru meza: kuri ifoto y'${crop} nta cyangiritse byagaragaye.`);
        } else {
          const open = { early: "Nuko, ni ibitangira — kandi byiza ko urebye.", severe: "Nuko, ibi ntibyiza cyane." }[stage] || "Reka tubivuge:";
          parts.push(`${open} Isuzuma riheruka: porogaramu yarebye ifoto y'${crop} ivuga ${pest}, ${stageName(stage, lang)}.`);
        }
        if (scan.affectedArea) parts.push(`Ibyagaragaye: ${scan.affectedArea}.`);
        if (scan.recommendation) parts.push(`Icyo yatanze: ${scan.recommendation}.`);
        parts.push("Fata ibi nk'igitekerezo cy'ifoto, si isuzuma ryemejwe — jya ufungure imitwe y'ibihingwa urebe udukoko n'amase mashya.");
        if (scan.nutrient) parts.push(`Ifoto kandi yerekanye ${nutrientName(scan.nutrient, lang)}, ariko isuzuma ry'ubutaka ni ryo ryakwemeza.`);
      } else {
        if (stage === "none") {
          parts.push(`Good news, actually: your last scan on ${crop} found no damage.`);
        } else {
          const open = { early: "Okay — early days, and good that you looked.", severe: "Okay, this one isn't great." }[stage] || "Right, this one.";
          parts.push(`${open} Your last scan on ${crop}: the app looked at the photo and called it ${pest} — ${stageName(stage, lang)} damage.`);
        }
        if (scan.affectedArea) parts.push(`What it saw: ${scan.affectedArea}.`);
        if (scan.recommendation) parts.push(`What it suggested: ${scan.recommendation}.`);
        parts.push("Treat that as a photo's guess, not a diagnosis — go open a few whorls and look for larvae and fresh frass.");
        if (scan.nutrient) parts.push(`It also nudged at ${nutrientName(scan.nutrient, lang)}, though only a soil test can settle that.`);
      }
      return parts.join(" ");
    },
  },

  {
    id: "armyworm",
    keys: ["armyworm", "fall armyworm", "army worm", "inkongwa", "caterpillar", "larvae", "udukoko"],
    reply: ({ lang }) => lang === "rw"
      ? "Inkongwa ni ikinyugunyugu kiriya ibigori. Ibimenyetso: amababi mato yaciweho uduce duto, imyobo, amase y'udukoko mu mutwe w'ikibabi, n'udukoko dufite Y ihindukye ku mutwe n'utudomo tune ku iherezo. Igira nabi mu bushyuhe nyuma y'imvura, kandi yangiza n'amasaka, umuceri n'ibisheke. Fungura imitwe y'ibihingwa 20, ure amagi n'udukoko ubona, kandi ukore mbere y'uko umutwe w'ikibabi uribwa."
      : "Fall armyworm — inkongwa — is the caterpillar that wrecks maize whorls. What to look for: window-pane feeding on the young leaves, ragged holes, damp sawdust-like frass in the whorl, and larvae with an upside-down Y on the head and four dots in a square near the tail. It loves warm weather after rain, and it'll hit sorghum, rice and sugarcane too. Open twenty whorls, squash the egg masses and larvae you find, and move before the whorl is eaten down.",
  },

  {
    id: "weather",
    keys: ["weather", "rain", "dry spell", "drought", "climate", "forecast", "ikirere", "imvura", "ubushyuhe", "amazi"],
    reply: ({ lang }) => lang === "rw"
      ? "Amakuru y'ikirere ari kuri iyo paji asoma iminsi 30 ishize y'imvura, ubuhehere bw'ubutaka n'ubushyuhe biva muri NASA POWER — ni amakuru umujyanama yagusaba. Ibiri ingenzi: amapfa atuma ibihingwa bishobora kwihanganira nabi, kandi imvura nyinshi mu minsi itatu yongera ibyago by'indwara z'ibihumyo nka late blight ku birayi. Reba ibimenyetso kuri iyo paji — amapfa, umwuzure, ubushyuhe n'indwara — hanyuma usuzume kenshi nyuma y'ibihe byombi."
      : "That Conditions card is reading the last 30 days of rain, soil moisture and heat from NASA POWER — basically what an agronomist would ask you for anyway. Two things bite hardest: a dry spell weakens the plants (and makes armyworm worse), and heavy rain in three days is a red flag for fungal trouble like late blight on potatoes. Check the flags on that card — drought, flood, heat, disease — and go scouting after either extreme.",
  },

  {
    id: "spread",
    keys: ["spread", "outbreak", "nearby", "neighbours", "neighbors", "risk score", "gukwirakwira", "icyorezo", "abaturanyi", "ibyago"],
    reply: ({ lang }) => lang === "rw"
      ? "Umubare w'ibyago uri munsi y'igisubizo ni ikigereranyo gishingiye ku masuzuma yanditswe hafi aha — si iteganyagihe. Akamaro kayo ni ukubona itsinda: niba abahinzi benshi mu bilometero bike bavuga udukoko tumwe mu cyumweru kimwe, fata nk'icyorezo cy'akarere kandi usuzume kenshi. Ntukabyite imvugo y'Imana — umujyanama ni we ugena, kandi porogaramu ntiyatangaza icyorezo yonyine."
      : "That spread number under your result is a rough guess from the scans logged nearby in this app — not a forecast. What it's good for is spotting a cluster: if several farmers within a few kilometres report the same pest in the same week, treat it like a local outbreak and look more often. Don't take it as gospel, though — your advisor decides, and the app never declares an outbreak on its own.",
  },

  {
    id: "prevent",
    keys: ["prevent", "avoid", "next season", "rotation", "resistant", "prepare", "kwirinda", "guhindura ibihingwa", "mbere"],
    reply: ({ lang }) => lang === "rw"
      ? "Igihembwe kihendutse ni icyo wateguye. Hinduranya ibihingwa n'ibishyimbo, siba umurima nyuma y'isarura, uhinge ku gihe n'uruhande rukwiye, kandi utangire gusuzuma mu cyumweru cya mbere aho gupfukira imiti. Ubungabunge utunyugunyugu twangiza udukoko — ntukoreshe imiti yose 'nkaho ishobora kugirira akamaro'. Ku bigori, igihingwa kizima cyatewe ku gihe kirwanya inkongwa kurusha ibindi."
      : "The cheapest season is the one you planned for. Rotate with a legume, clean up after harvest, plant on time at the right spacing, and start looking in week one instead of starting with the sprayer. Be nice to the insects that eat pests — skip the 'just in case' broad-spectrum sprays. With maize, an early, well-fed crop shrugs armyworm off far better.",
  },

  {
    id: "advisor",
    keys: ["advisor", "agronomist", "expert", "person", "help me", "umujyanama", "umuhanga", "ubufasha", "agronome"],
    reply: ({ lang }) => lang === "rw"
      ? "Iyo ufite ikibazo kidashobora kwemezwa, baza umuntu. 'Request advisor help' yohereza isuzuma ryawe ku mujyanama w'ubuhinzi w'akarere kawe, agasubiza kuri imeri. Umujyanama wa sektori ashobora kandi kuza arebe igihingwa mu murima. Kandi niba ushaka kumenya icyabuze mu butaka, isuzuma ry'ubutaka ni ryo ryonyine ribikubwira."
      : "When you're stuck, ask a human. 'Request advisor help' sends your scan to the agricultural advisor for your district and they answer by email. Your sector agronomist can also come out and look at the plant. And if you want to know what the soil is short of, a soil test is the only thing that actually tells you.",
  },

  {
    id: "about",
    keys: ["who are you", "who made you", "your name", "uri nde", "wakozwe", "uwo uri we", "are you", "chatgpt", "gemini", "openai", "which ai", "own ai", "umufasha", "porogaramu", "iyi app", "privacy", "stored", "banga", "how much does", "cost", "free to use", "subscription"],
    reply: ({ lang }) => lang === "rw"
      ? "Ndi umufasha wa Umurima. Nta Google, nta ChatGPT — nsoma inyandiko z'ubuhinzi ziri muri iyi porogaramu, ni yo mpamvu nkunda kukubwira nti 'sinzi' aho guhinyuza, kandi igisubizo kigera ako kanya nta kiguzi. Porogaramu ubwayo ni ubuntu mu gihe ufite konti. Kimwe ntaguhisha: amafoto asuzumwa na serivisi y'amafoto iyi porogaramu ikoresha (kuri ubu ni Gemini). Kandi ibyo wandika ntibibikwa."
      : "I'm Umurima's own helper — no Google, no ChatGPT. I just read from this app's crop notes, which is why I'd rather say 'no idea' than make something up, and why answers land instantly and cost nothing. The app itself is free while you have an account. One honest exception: photos go to the vision service this app uses (Gemini, for now). And nothing you type gets stored.",
  },

  {
    id: "uproot",
    keys: ["uproot", "pull out", "pull the plant", "remove the plant", "dig out", "destroy the crop", "kurandura", "kuvura ibihingwa", "gukuramo ibihingwa"],
    reply: ({ lang }) => lang === "rw"
      ? "Ntukure ibihingwa kubera ifoto yonyine. Indwara y'imirongo n'ibura ry'intungamubiri bishobora kugaragara kimwe, kandi gutakaza igihingwa bitura n'amategeko menshi kurusha gutegereza iminsi ibiri. Banza urebe: hari udukoko? ni igihingwa kimwe cyangwa birakwirakwira? Baza umujyanama. Niba byemejwe kandi bikwirakwira, kura gusa ibihingwa byanduye, ubijugunye hanze y'umurima cyangwa ubishyire mu nsi, kandi ukarabe amaboko n'ibikoresho mbere yo gukora ku bihingwa bizima."
      : "Don't yank plants out because of a photo. A virus and a hungry plant can look almost the same, and losing a plant costs more than waiting a couple of days. Check first: any insects? one plant, or spreading? Ask your advisor. If it's confirmed, pull only the sick ones, carry them out of the field or bury them, and wash your hands and tools before you touch the healthy plants.",
  },

  {
    id: "crop",
    keys: ["what is on my", "what is wrong", "disease", "pest", "problems on", "ibyonnyi", "indwara", "ikibazo"],
    reply: ({ c, lang }) => {
      const lines = c.pests.map((p) => `- ${lang === "rw" ? p.rw : p.name}: ${p.signs}`);
      return lang === "rw"
        ? `Ah, ${rw(c)}. Dore ibyo nkurikirana:\n${lines.join("\n")}\n\nFata ifoto y'ikibabi cyangiritse, nkuhe urwego n'icyo gukora. Ntibona udukoko? Mbwira aho ibimenyetso biri, iminsi bimaze, n'ibihingwa biri hafi.`
        : `Ah, ${en(c)}. Here's what I keep an eye out for on it:\n${lines.join("\n")}\n\nSnap a photo of the damaged leaf and I'll give you the stage and a next step. Can't find the pest? Tell me where the damage is, how long it's been there, and what's growing next door.`;
    },
  },
];

const FALLBACK = {
  en: "Hmm, that one's outside my lane. I'm only good at crop protection — pests, diseases, damage stages, shortages, scouting, spraying safely, weather risk, and how this app works. Prices, markets, loans? No idea, and I'd rather say so than make something up. Try me on:\n\n- How do I scout my maize?\n- My leaves are turning yellow\n- When is spraying worth it?\n- Explain my last scan",
  rw: "Hmm, ibyo birenze urugero rwanjye. Nshobora gufasha ku ndwara n'udukoko gusa — udukoko, indwara, urwego rw'ibyangiritse, ibura ry'intungamubiri, gusuzuma, imiti mu mutekano, ibyago by'ikirere, n'ukoresha iyi porogaramu. Ibiciro, amasoko, inguzanyo? Sinzi, kandi ni byiza kubivuga aho guhinyuza. Gerageza:\n\n- Nsuzuma nte ibigori byanjye?\n- Amababi yanjye arahinduka umuhondo\n- Ni ryari gukora imiti ari ngombwa?\n- Sobanura isuzuma ryanjye",
};

/* ---------------- choosing an answer ---------------- */

const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A key matches as a whole word (or a phrase), never inside another word: "hey" must not fire on
// "they", and "miti" must not fire on "imiti". A trailing plural "s" is allowed.
function hasKey(text, key) {
  const k = key.trim();
  if (!k) return false;
  if (k.includes(" ")) return text.includes(k);
  return new RegExp(`(^|[^a-z])${esc(k)}s?(?![a-z])`).test(text);
}

function scoreTopic(topic, text) {
  let score = 0;
  for (const key of topic.keys) {
    if (hasKey(text, key)) score += key.includes(" ") ? 2 : 1;
  }
  if (score && topic.weight) score += topic.weight;
  return score;
}

function pickTopic(text) {
  if (/^(hi|hey|hello|muraho|mwiriwe|amakuru|bite)[!. ]*$/.test(text)) return TOPICS.find((t) => t.id === "greeting");
  // "how much does it cost" is a question about the app, not a request for a dose
  if (/(how much (does|do) (it|this|the app|you) cost|is (it|this|the app) free|does it cost|subscription)/.test(text)) {
    return TOPICS.find((t) => t.id === "about");
  }
  let best = null;
  let bestScore = 0;
  for (const topic of TOPICS) {
    const score = scoreTopic(topic, text);
    if (score > bestScore) {
      bestScore = score;
      best = topic;
    }
  }
  return bestScore > 0 ? best : null;
}

/* ---------------- the entry point ---------------- */

// Same contract as the model this replaced: { messages, context, lang, crop } -> { reply }.
export async function chatReply({ messages, context, lang, crop } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) throw new HttpError(400, "Send at least one message");

  const turns = messages
    .filter((m) => m && (m.role === "user" || m.role === "model") && clean(m.text, MAX_CHARS))
    .map((m) => ({ role: m.role, text: clean(m.text, MAX_CHARS) }))
    .slice(-MAX_MESSAGES);
  while (turns.length && turns[0].role !== "user") turns.shift();
  if (!turns.length || turns[turns.length - 1].role !== "user") throw new HttpError(400, "The last message must be from the user");

  const question = lower(turns[turns.length - 1].text);
  const replyLang = lang === "rw" || looksKinyarwanda(question) ? "rw" : "en";

  // the scan the page is showing, when the widget sent one
  const scan = context && typeof context === "object" && context.stage ? {
    stage: clean(context.stage, 20),
    pest: clean(context.pest, 60),
    affectedArea: clean(context.affectedArea, 300),
    recommendation: clean(context.recommendation, 300),
    riskLevel: clean(context.riskLevel, 20),
    nutrient: clean(context.nutrient, 60),
  } : null;

  const ctx = {
    lang: replyLang,
    c: cropFromText(question, crop),
    scan,
    topic: "fallback",
  };

  // a nutrient the page flagged, or one the farmer named, is worth answering directly
  if (scan && scan.nutrient) {
    ctx.nutrient = normaliseNutrientCode(scan.nutrient) || scan.nutrient;
    ctx.nutrientFromScan = true;
  }
  const named = nutrientFromText(question);
  if (named) {
    ctx.nutrient = named;
    ctx.nutrientFromScan = false;
  }

  let topic = pickTopic(question);
  // "what is on my beans, any disease?" has no keyword of ours on its own; the crop is the topic
  if (!topic || topic.id === "crop") {
    if (!topic && mentionsProblem(question) && cropsMentioned(question)) topic = TOPICS.find((t) => t.id === "crop");
  }
  // a question with no topic but a scan on screen is about the scan
  if (!topic && scan && /explain|serious|worry|bad\b|why|what next|this|that|it\b/.test(question)) {
    topic = TOPICS.find((t) => t.id === "scan");
  }

  ctx.topic = topic ? topic.id : "fallback";
  const reply = topic ? topic.reply(ctx) : FALLBACK[replyLang];
  // bullets and line breaks are meaningful here, so tidy spaces without flattening the answer
  return String(reply).replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, 1600);
}

// A crop name alone is not a question ("what is the price of maize?"); a damage word makes it one.
function mentionsProblem(text) {
  return /pest|disease|problem|wrong|spot|hole|sign|attack|damage|damaged|dying|wilt|yellow|ibyonnyi|indwara|ikibazo|yangiritse|umuhondo|byangiritse/.test(text);
}

function cropsMentioned(text) {
  return CROPS.some((c) => text.includes(c.en.toLowerCase()) || text.includes(c.rw.toLowerCase()));
}

// What the health check and the admin screen report. There is nothing to configure: the assistant
// is part of the app, so it is always "ready" — and it works with the network down.
export function brainConfigured() {
  return true;
}

// For the docs and for anyone extending it: the topics it can answer today.
export function brainTopics() {
  return TOPICS.map((t) => t.id);
}
