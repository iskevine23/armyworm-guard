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
    keys: ["hello", "hi", "hey", "muraho", "mwiriwe", "amakuru", "good morning", "good afternoon"],
    reply: ({ lang }) => lang === "rw"
      ? "Muraho. Ndi umufasha wa Umurima — nta AI yo hanze, ni inyandiko z'ubuhinzi ziri muri iyi porogaramu. Mbaza ku gusuzuma umurima, icyo urwego rw'ibyangiritse rusobanura, amababi y'umuhondo, gukoresha imiti mu mutekano, ikirere, cyangwa icyo gukora.\n\nUhinga iki?"
      : "Hello. I'm Umurima's own assistant — no outside AI, just the crop notes this app carries. Ask me about scouting, what a damage stage means, yellow leaves, spraying safely, the weather behind a pest, or what to do next.\n\nWhich crop are you looking at?",
  },

  {
    id: "scout",
    weight: 2, // "how do I … my field?" is a method question; it beats naming the pest in passing
    keys: ["scout", "scouting", "w pattern", "how do i check", "how often", "walk the field", "monitor", "suzuma", "nsuzuma", "nasuzuma", "gusuzuma", "inshuro", "genda mu murima", "reba umurima", "genda urebe"],
    reply: ({ c, lang }) => lang === "rw"
      ? `Suzuma ${rw(c)} kabiri mu cyumweru igihe ibihingwa bikiri bito. Genda mu murima ku buryo bwa W: ahantu 5, ibihingwa 4 kuri buri hantu, ni ibihingwa 20 byose, kandi ufungure umutwe w'ikibabi kuri buri kimwe. Reba amababi yaciweho uduce duto (window-pane), imyobo, amase y'udukoko n'udukoko ubwako. Kuri ${rw(c)} ibyo kwitondera ni: ${list(c, "rw")}. Andika umubare w'ibihingwa byangiritse — ni wo ugena niba gukoresha imiti ari ngombwa.`
      : `Scout ${en(c)} twice a week while the plants are young. Walk a W: five stops, four plants at each stop, twenty plants in total, and open the whorl of every one. Look for window-pane feeding, ragged holes, frass and the larvae themselves. On ${en(c)}, the problems to know are ${list(c, lang)}. Write down how many plants are damaged — that count, not a feeling, is what decides whether spraying is worth the money.`,
  },

  {
    id: "stages",
    keys: ["stage", "stages", "what does early mean", "moderate", "severe", "how bad", "urwego", "bikomeye", "byangiritse"],
    reply: ({ lang }) => lang === "rw"
      ? "Urwego rw'ibyangiritse rugufasha kugereranya isuzuma n'irikurikira. Bito: uduce duto tw'amababi yaciwe, ibihingwa bikiri gukura. Biringaniye: imyobo n'amababi yasennye ku bihingwa byinshi, amase y'udukoko mu mutwe, ariko aho gukura kurakomeje. Bikomeye: umutwe w'ikibabi wariwe, ibihingwa bihagarara cyangwa bigapfa, kandi birakwirakwira. Niba uri ku biringaniye kandi udukoko dukiranabaho, kora ubu; niba ari bito, ongera usuzume nyuma y'iminsi 2 aho gukoresha imiti."
      : "A damage stage is how you compare this visit with the next one. Early: a few small window-pane patches, plants still growing. Moderate: holes and torn leaves on several plants, frass in the whorl, but the growing point is intact. Severe: the whorl is eaten down, plants stunted or dead heart, and it is spreading. Early with no larvae means scout again in two days; moderate with larvae still present is the point to act.",
  },

  {
    id: "spray",
    keys: ["spray", "spraying", "pesticide", "insecticide", "should i spray", "when to spray", "miti", "imiti", "umuti", "gutera umuti", "ivanga", "gusasa", "fumbira"],
    reply: ({ lang }) => lang === "rw"
      ? "Gukoresha imiti ni intambwe ya nyuma, si iya mbere. Kora igihe isuzuma ryagaragaje ko hafi ikihingwa kimwe ku binyabaga gatanu cyangiritse kandi udukoko dukiranabaho mu mutwe w'ikibabi. Mbere y'aho, gukura udukoko n'amaboko n'umurima muzima bikunze guhagije. Niba ugomba kuvanga: soma etiketi, koresha ingano iri kuri etiketi (sinatanga ingano), ambara mask, uturindantoki, inkweto n'imyambaro miremire, uvange mu gitondo kare cyangwa nimugoroba, kandi ntuvange mbere y'isarura. Ntukoreshe umuti umwe imyaka yose — udukoko dukura ubudahangarwa. Baza umujyanama wa sektori cyangwa uwugurira imiti imiti yemewe ku gihingwa cyawe."
      : "Spraying is a last step, not a first one. Act when scouting finds damage on about one plant in five and larvae are still in the whorl; before that, hand-picking and a healthy crop usually do the job. If you do spray: read the label, use the rate printed on it (I never give doses), wear a mask, gloves, boots and long sleeves, and spray early morning or late afternoon — never in the heat of the day, into the wind, or close to harvest. Do not use the same product season after season: pests build resistance. Ask your sector agronomist or agro-dealer which product is registered for your crop.",
  },

  {
    id: "neem",
    weight: 2, // "neem" also mentions imiti; the question is still about neem
    keys: ["neem", "botanical", "organic", "natural spray", "bt ", "bacillus", "igiti cya neem", "uburobyi"],
    reply: ({ lang }) => lang === "rw"
      ? "Imiti ikomoka ku giti cya neem iri mu yoroshye ku muhinzi muto: nta ngaruka nyinshi ku bantu iyo ikoreshejwe nk'uko etiketi ibivuga, kandi ireka utunyugunyugu twinshi twangiza udukoko. Ikora neza ku dukoko duto, kandi ntisimbura gukoresha imiti ikaze. Vanga nimugoroba, ujishe umutwe w'ikibabi, kandi usubiremo nk'uko etiketi yemerera. Niba ibyangiritse byarakomeye, baza umujyanama mbere yo kwishyura."
      : "Neem-based products are among the safer choices for a smallholder: low risk to people when used as the label says, and they leave many natural enemies alone. They work best on young larvae and they are not a knock-down, so spray in the evening, cover the whorl, and repeat only as the label allows. Neem does not replace scouting: if the damage is already severe, ask an advisor before spending money.",
  },

  {
    id: "dose",
    // safety first: this topic wins over any other when a dose is being asked for
    weight: 6,
    keys: ["dose", "dosage", "how much do i", "how much should i", "how much to use", "what rate", "rate per", "ml per", "grams per", "kg per", "litre per", "liter per", "ingano y'umuti", "kigero cy'umuti", "ingarika y'umuti"],
    reply: ({ lang }) => lang === "rw"
      ? "Sinatanga ingano y'umuti, kandi ntukayikure mu porogaramu iyo ari yo yose. Ingano ikwiye iterwa n'umuti uri mu kuboko kwawe, kandi etiketi iri ku icupa ni yo soko yizewe. Jya n'umuti kuri uwugurira imiti cyangwa umujyanama wa sektori, musome etiketi hamwe, kandi ukurikize ibiriho — harimo imyambaro y'umutekano n'igihe cyo gutegereza mbere y'isarura."
      : "I won't give a dose, and I'd rather you didn't take one from any app. The right amount depends on the product in your hand, and the label on that bottle is the only reliable source. Take the product to your agro-dealer or sector agronomist, read the label together, and follow it exactly — including the protective clothing and the waiting time before harvest.",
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
          ? `${nutrientFromScan ? "Ifoto yerekanye" : "Uvuze"} ${label}, ariko ifoto ntishobora gupima ibura ry'intungamubiri. Inkomoko ishoboka: ${cause}. Ibimenyetso: ${signs}. ${advice} ${caution}`
          : `${nutrientFromScan ? "The photo suggested" : "You asked about"} ${label}, but a photo cannot measure a shortage. Likely cause: ${cause}. The pattern to look for: ${signs}. ${advice} ${caution}`;
      }
      return lang === "rw"
        ? "Amababi y'umuhondo afite ibintu bitatu bikunze kubitera, kandi bigaragara mu buryo butandukanye. Ibura ry'intungamubiri rigaragaza uburyo: azote ihindura ikibabi cyose cy'hejuru umuhondo uhereye ku mpera ukagera ku murongo wo hagati; magesiyumu ihindura umuhondo hagati y'imitsi naho imitsi igasigara icyatsi; potasiyumu itwika imipaka n'impera z'amababi. Indwara nk'indwara y'imirongo ku bigori ituma habaho imirongo y'umuhondo itandukanye ku mababi mashya. Amazi arenze mu butaka cyangwa imizi yangiritse bihindura igihingwa cyose umuhondo, bitangira hasi. Reba uburyo n'imyaka y'ikibabi mbere; niba nta dukoko duhari kandi uburyo buhuye n'ibura, tangira ku ifumbire y'ubwoya cyangwa compost, ukurikirane isuzuma ry'ubutaka mbere yo kugura ifumbire."
        : "Yellow leaves have three common causes and they look different. A shortage shows a pattern: nitrogen fades the whole older leaf from the tip down the midrib; magnesium yellows between the veins while the veins stay green; potassium scorches the edges and tips. A virus such as maize streak makes sharp broken streaks on the youngest leaves. Waterlogging or root damage yellows the plant evenly, starting at the bottom. Check the pattern and the age of the leaf first; if there is no insect damage and the pattern fits a shortage, start with manure or compost and drainage, and get a soil test before buying fertilizer.";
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
          : "I don't see a scan on this page yet. Take or upload a photo of the leaf in the Scan tab, then ask me again and I'll talk through what came back.";
      }
      const pest = scan.pest && scan.pest !== "none"
        ? pestName(c, scan.pest, lang)
        : (lang === "rw" ? "nta dukoko twagaragaye" : "no pest detected");
      const crop = lang === "rw" ? rw(c) : en(c);
      const parts = [];
      if (lang === "rw") {
        parts.push(`Isuzuma rya vuba kuri ${crop}: porogaramu yatekereje ko ari ${pest}, urwego ${stageName(stage, lang)}.`);
        if (scan.affectedArea) parts.push(`Icyagaragaye: ${scan.affectedArea}.`);
        if (scan.recommendation) parts.push(`Icyo gukora: ${scan.recommendation}.`);
        parts.push("Fata ibi nk'igitekerezo gusa, si isuzuma ryemejwe: reba mu mutwe w'ikibabi ubwawe urebe udukoko n'amase mashya.");
        if (scan.nutrient) parts.push(`Ifoto kandi yerekanye ${nutrientName(scan.nutrient, lang)}, ibyo isuzuma ry'ubutaka gusa rishobora kwemeza.`);
      } else {
        parts.push(`Your last scan on ${crop}: the app estimated ${pest} at the ${stageName(stage, lang)} stage.`);
        if (scan.affectedArea) parts.push(`What it saw: ${scan.affectedArea}.`);
        if (scan.recommendation) parts.push(`Suggested next step: ${scan.recommendation}.`);
        parts.push("Treat that as an estimate, not a diagnosis — open the whorls yourself and look for larvae and fresh frass.");
        if (scan.nutrient) parts.push(`The photo also hinted at ${nutrientName(scan.nutrient, lang)}, which only a soil test can confirm.`);
      }
      return parts.join(" ");
    },
  },

  {
    id: "armyworm",
    keys: ["armyworm", "fall armyworm", "army worm", "inkongwa", "caterpillar", "larvae", "udukoko"],
    reply: ({ lang }) => lang === "rw"
      ? "Inkongwa ni ikinyugunyugu kiriya ibigori. Ibimenyetso: amababi mato yaciweho uduce duto, imyobo, amase y'udukoko mu mutwe w'ikibabi, n'udukoko dufite Y ihindukye ku mutwe n'utudomo tune kuri iherezo. Igira nabi mu gihe cy'ubushyuhe n'ubukonje bw'amazi nyuma y'imvura. Yangiza n'amasaka, umuceri n'ibisheke. Reba imitwe y'ibihingwa 20; kura amagi n'udukoko ubona, kandi ukore mbere y'uko umutwe w'ikibabi uribwa."
      : "Fall armyworm (inkongwa) is the caterpillar that eats maize whorls. The signs: window-pane feeding on young leaves, ragged holes, moist sawdust-like frass in the whorl, and larvae with an inverted Y on the head and four dots in a square at the tail. It is worst in warm weather after rain, and it also attacks sorghum, rice and sugarcane. Check the whorls of twenty plants, hand-pick the egg masses and larvae you find, and act before the whorl is eaten down.",
  },

  {
    id: "weather",
    keys: ["weather", "rain", "dry spell", "drought", "climate", "forecast", "ikirere", "imvura", "ubushyuhe", "amazi"],
    reply: ({ lang }) => lang === "rw"
      ? "Ikiganiro cy'ikirere gisoma iminsi 30 ishize y'imvura, ubuhehere bw'ubutaka n'ubushyuhe biva muri NASA POWER — ni amakuru umujyanama yasaba. Ibiri ingenzi: igihe cy'ubukonje bw'amazi gituma ibihingwa n'imiti bishobora kwihanganira nabi, kandi imvura nyinshi mu minsi itatu yongera ibyago by'indwara z'ibihumyo nka late blight ku birayi. Reba ibimenyetso kuri paji y'ikirere: ubukonje, imvura nyinshi, ubushyuhe n'indwara."
      : "The Conditions card reads the last 30 days of rain, soil moisture and heat from NASA POWER — the same figures an agronomist would ask for. Two things matter most: a dry spell weakens the plants and makes armyworm damage worse, and heavy rain in three days raises the risk of fungal disease such as late blight on potato. Read the flags on that card — drought, flood, heat, disease — and scout more often in the week after either extreme.",
  },

  {
    id: "spread",
    keys: ["spread", "outbreak", "nearby", "neighbours", "neighbors", "risk score", "gukwirakwira", "icyorezo", "abaturanyi", "ibyago"],
    reply: ({ lang }) => lang === "rw"
      ? "Umubare w'ibyago byo gukwirakwira uri munsi y'igisubizo ni ikigereranyo gishingiye ku masuzuma yanditswe hafi aha muri iyi porogaramu — si model iteganya. Akamaro kayo ni ukubona itsinda: niba abahinzi benshi mu bilometero bike bavuga udukoko tumwe mu cyumweru kimwe, fata nk'icyorezo cy'akarere kandi usuzume kenshi. Emeza n'umujyanama mbere yo kwiyumvisha icyorezo; porogaramu ntiyatangaza icyorezo yonyine."
      : "The spread number under your result is a rule-based estimate from the scans logged nearby in this app — not a forecasting model. Its use is spotting a cluster: if several farmers within a few kilometres report the same pest in the same week, treat it as a local outbreak and scout more often. Confirm it with your advisor before assuming an outbreak; the app never declares one on its own.",
  },

  {
    id: "prevent",
    keys: ["prevent", "avoid", "next season", "rotation", "resistant", "prepare", "kwirinda", "guhindura ibihingwa", "mbere"],
    reply: ({ lang }) => lang === "rw"
      ? "Igihembwe kihendutse ni icyo witeguye. Hinduranya ibihingwa n'ibishyimbo, siba umurima nyuma y'isarura, uhinge ku gihe n'uruhande rukwiye, kandi utangire gusuzuma mu cyumweru cya mbere aho gupfukira imiti. Ubungabunge utunyugunyugu twangiza udukoko — ntukoreshe imiti yose 'nkaho ishobora kugirira akamaro'. Ku bigori, guhinga kare n'igihingwa kizima bikomeza kurwanya inkongwa."
      : "The cheapest season is the one you prepare for. Rotate with a legume, clean the field after harvest, plant on time at the right spacing, and scout from the first week instead of from the first spray. Protect natural enemies — do not spray broad-spectrum products 'just in case'. For maize, early planting and a healthy, well-fed crop survive armyworm far better.",
  },

  {
    id: "advisor",
    keys: ["advisor", "agronomist", "expert", "person", "help me", "umujyanama", "umuhanga", "ubufasha", "agronome"],
    reply: ({ lang }) => lang === "rw"
      ? "Ku byo udashobora kwemeza wenyine, baza umuntu: buto ya 'Request advisor help' yohereza isuzuma ryawe ku mujyanama w'ubuhinzi w'akarere kawe, agasubiza kuri imeri. Umujyanama wa sektori ashobora kandi kureba igihingwa mu murima, kandi isuzuma ry'ubutaka ni bwo buryo bwonyine bwo kwemeza ibura ry'intungamubiri."
      : "For anything you cannot confirm yourself, ask a person: 'Request advisor help' in this app sends your scan to the agricultural advisor for your district and they answer by email. Your sector agronomist can also look at the plant in the field, and a soil test is the only way to confirm a nutrient shortage.",
  },

  {
    id: "about",
    keys: ["who are you", "are you", "chatgpt", "gemini", "openai", "which ai", "own ai", "umufasha", "porogaramu", "iyi app", "privacy", "stored", "banga", "how much does", "cost", "free to use", "subscription"],
    reply: ({ lang }) => lang === "rw"
      ? "Ndi umufasha wa Umurima. Nkoresha inyandiko z'ubuhinzi ziri muri iyi porogaramu, si AI yo hanze nka Google cyangwa ChatGPT — ni yo mpamvu ntatanga ibisubizo bitari mu byo twize, kandi igisubizo kigera ako kanya nta kiguzi ku kibazo. Amafoto asuzumwa na serivisi y'ubwenge buhangano yagenwe kuri iyi porogaramu; ibisubizo byombi ni ibigereranyo kandi bishobora kuba binyuranije n'ukuri. Ibyo wandika ntibibikwa nyuma yo gufunga porogaramu."
      : "I'm Umurima's assistant. I answer from the crop notes built into this app rather than from an outside AI such as Google or ChatGPT — which is why I would rather tell you I don't know than invent an answer, and why a reply arrives instantly and costs nothing per question. The app is free while you have an account. Photos are read by the vision service this app is configured with; both results are estimates that can be wrong. Nothing you type is stored once you close the app.",
  },

  {
    id: "uproot",
    keys: ["uproot", "pull out", "pull the plant", "remove the plant", "dig out", "destroy the crop", "kurandura", "kuvura ibihingwa", "gukuramo ibihingwa"],
    reply: ({ lang }) => lang === "rw"
      ? "Ntukure ibihingwa kubera ifoto yonyine. Indwara y'imirongo n'ibura ry'intungamubiri bishobora kugaragara kimwe, kandi kuvura ikibingwa kimwe cyangwa bibiri ntibibyara umusaruro. Emeza mbere: reba udukoko, reba uburyo ibimenyetso bikwirakwira, baza umujyanama. Niba byemejwe kandi bikwirakwira, kura gusa ibihingwa byanduye, ubijugunye hanze y'umurima cyangwa ubishyire mu nsi, kandi ukarabe amaboko n'ibikoresho mbere yo gukora ku bihingwa bizima."
      : "Don't pull out plants on the strength of a photo. A virus and a nutrient shortage can look alike, and losing a plant costs more than waiting a few days. Confirm first: look for insects and their damage, check whether the symptoms are on one plant or spreading, and ask an advisor. If it is confirmed and spreading, remove only the affected plants, carry them out of the field or bury them, and wash your hands and tools before touching healthy plants.",
  },

  {
    id: "crop",
    keys: ["what is on my", "what is wrong", "disease", "pest", "problems on", "ibyonnyi", "indwara", "ikibazo"],
    reply: ({ c, lang }) => {
      const lines = c.pests.map((p) => `- ${lang === "rw" ? p.rw : p.name}: ${p.signs}`);
      return lang === "rw"
        ? `${c.rw}: ibibazo iyi porogaramu ireba ni:\n${lines.join("\n")}\n\nFata ifoto y'ikibabi kiriho ibimenyetso kugira ngo ubone urwego n'icyo gukora. Niba udashobora kubona udukoko, andika ibyo ubona: aho ibimenyetso biri, iminsi bimaze, n'ikindi gihingwa kiri hafi.`
        : `${c.en}: the problems this app watches for are:\n${lines.join("\n")}\n\nTake a photo of the damaged leaf to get a stage and a next step. If you cannot find the insect, note where the damage is, how long it has been there, and what is growing next to the field.`;
    },
  },
];

const FALLBACK = {
  en: "I can only help with crop protection: pests, diseases, damage stages, nutrient shortages, scouting, spraying safely, weather risk, and how to use this app. I don't know about prices, markets or loans, and I would rather say so than guess. Try me on:\n\n- How do I scout my maize?\n- My leaves are turning yellow\n- When is spraying worth it?\n- Explain my last scan",
  rw: "Nshobora gufasha gusa ku bidukikije ibihingwa: udukoko, indwara, urwego rw'ibyangiritse, ibura ry'intungamubiri, gusuzuma, gukoresha imiti mu mutekano, ibyago by'ikirere, n'ukoresha iyi porogaramu. Sinzi ibijyanye n'ibiciro, amasoko cyangwa inguzanyo, kandi ni byiza kubivuga aho guhinyuza. Gerageza:\n\n- Nsuzuma nte ibigori byanjye?\n- Amababi yanjye arahinduka umuhondo\n- Ni ryari gukoresha imiti ari ngombwa?\n- Sobanura isuzuma ryanjye",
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
  if (/^(hi|hey|hello|muraho|mwiriwe|amakuru)[!. ]*$/.test(text)) return TOPICS.find((t) => t.id === "greeting");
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
