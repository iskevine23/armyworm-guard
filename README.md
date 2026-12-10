# Umurima v2

Crop pest and disease early warning for smallholder farmers in Rwanda and East Africa.
Anyone can photograph a maize leaf and get a basic AI check. Farmers with a free account get full
results, history, spread risk and help from agricultural advisors. When several farmers report
serious damage close together, the system raises an outbreak alert and emails advisors and administrators.

Static pages + Vercel serverless functions + PostgreSQL. No framework, no build step.

### Naming

The product is **Umurima**. The addresses around it deliberately keep the historical ArmywormGuard
name, because people already have them and they are not worth breaking:

- Vercel projects and URLs: `armyworm-guard` (https://armyworm-guard.vercel.app) and
  `armyworm-guard-demo` (https://armyworm-guard-demo.vercel.app)
- the sending mailbox `armywormguard@gmail.com`, and the `EMAIL_FROM` display name built on it
- the GitHub repository `iskevine23/armyworm-guard`

Only the name a farmer sees in the app is Umurima. Do not "fix" the list above to Umurima.

## What each person can do

| | Visitor | Farmer | Advisor | Administrator |
|---|---|---|---|---|
| Scan a leaf on the homepage | basic result (damage yes/no, stage, confidence) | full result | full result | full result |
| What the AI saw, what to do, spread risk | — | ✓ | ✓ | ✓ |
| Scan history (any phone), CSV export | — | own | area | all |
| Request advisor help, follow the conversation | — | ✓ | answers | all |
| Assistant (chat) | — | ✓ | ✓ | ✓ |
| Outbreak alerts: view, investigate, confirm, close | — | sees *confirmed* ones near the farm | ✓ | ✓ |
| Users, roles, suspend, delete, invites | — | — | — | ✓ |
| Thresholds, limits, email log + retry, activity log, CSV reports | — | — | — | ✓ |

Every rule is enforced on the server (`lib/access.js`, `lib/http.js`), not only hidden in the page.
Advisors see requests assigned to them, unassigned requests in their districts, farmer scans in their
districts, and every scan attached to a request or outbreak they can see.

## Emails (real delivery over SMTP)

| When | Who gets it |
|---|---|
| Farmer creates a help request | the assigned advisor (or all advisors covering the district) |
| Advisor replies / changes status / is assigned | the farmer / the advisor |
| Farmer replies or marks resolved | the advisor |
| Suspected outbreak raised automatically | advisors covering the district + all admins |
| Outbreak status changes | advisors covering the district + admins |
| Outbreak confirmed (and later closed) | farmers who reported it + farmers whose farm is inside the area |
| Account created by admin, password reset, welcome | that person |

Every email is written to `email_log` first, then sent. The log shows `sent` (with the server's message
id), `failed` (with the error), or `skipped` (the user turned emails off). Admins can retry failures.
Nothing is simulated: if email is not configured, sends are logged as failed and the admin overview
shows a red "Email not configured" warning. Users also get the same messages in the app (🔔).

## How outbreak detection works (`lib/outbreak.js`)

A scan **counts** when it is from an active **farmer** account, the AI found a qualifying stage
(default moderate or severe) with confidence ≥ 0.6, and it has a real location (phone GPS or the
saved farm location, never the Musanze fallback).

When **N different farmers** (default 3) have counting scans within **R km** (default 5) during the
last **D days** (default 7), a **suspected** alert is created. Repeat scans by one farmer always count
once (distinct accounts), and the alert centre uses one point per farmer, so one person scanning
many times cannot raise or move an alert. Later scans in the area join the open alert instead of
creating new ones. Scans already in an alert closed as resolved or false alarm do not count again.
A database lock prevents two simultaneous scans from creating duplicate alerts.

Statuses: `suspected` (automatic) → `investigating` → `confirmed` (needs a field note; only a
person can confirm) or `false_alarm` → `resolved`. Every change is kept in the alert's history.
Admins change N, R, D, stages and confidence in **Settings**.

## Crops other than maize (`lib/crops.js`)

The app is no longer maize-only. `lib/crops.js` is the single source of truth for **13 crops**:
maize, beans, cassava, banana, rice, Irish potato, sweet potato, coffee, groundnut, soybean,
sorghum, tomato and cabbage. Each entry carries the English and Kinyarwanda name, the four pests
or diseases that matter most on that crop with the visible signs to look for, how much water a
season needs, how long the season is, and the temperature at which the crop starts to suffer.

Adding a crop is a data change, not a code change:

1. add one entry to `CROPS` in `lib/crops.js`
2. that is it — the scanner prompt, the assistant, the farmer's "crops you grow" list, the
   climate advisory and the outbreak rules all read from the same list

What changed with it:

- `scans.crop` and `scans.pest_label` are stored, so reports can be filtered (`?crop=beans`) and
  exported per crop. Unknown or missing crop falls back to `maize`, so old clients keep working.
- The photo prompt is built from the crop: maize still looks for fall armyworm, beans look for bean
  fly, anthracnose, rust and blight, coffee looks for berry disease and leaf rust, and so on. The
  answer now includes `pest`, the most likely cause by name.
- Outbreak clusters are **per crop**: three bean reports can no longer complete a maize cluster, and
  an open alert only accepts scans of its own crop (`outbreak_alerts.crop`).
- Farmers pick their crops on the scan screen (homepage too) and list what they grow under
  **My farm**.

## Nutrient deficiencies (`lib/nutrients.js`)

The same photo call answers **two** questions: is there pest or disease damage, and does the leaf
pattern suggest a nutrient problem. The prompt asks for both because they happen together, and the
model has to say which pattern it saw.

Eight nutrients are covered — nitrogen (N), phosphorus (P), potassium (K), magnesium (Mg),
calcium (Ca), sulfur (S), iron (Fe) and zinc (Zn). Each entry in `lib/nutrients.js` carries the
visible signs, the likely cause, and a fix that starts with the cheap, low-risk steps (manure,
compost, rotation, drainage, correct watering).

The honesty rules are in the code, not just in the docs:

- the app says **"possible nutrient deficiency"**, never "your soil is short of nitrogen"
- every result ends with the same caution: a photo can only suggest it, so confirm with a soil test
  or the district agronomist **before buying fertilizer**
- the app never states a fertilizer dose; it points to the advisor for the rate
- the assistant's own answers carry the same rule, so it cannot invent a dose either
- the fix text is written by us and reviewed per language — the model only names the nutrient and
  describes the pattern it saw, so it cannot hallucinate a product or a rate

### Yellow streaks: the hardest call in the app

A photograph cannot separate maize streak virus from a magnesium, nitrogen or iron shortage — they are
all "yellow lines on a maize leaf". The first version got this wrong in the obvious way: the maize
pest list described streak virus as "broken yellow streaks along the veins", the model named the
virus with 95% confidence, and the deficiency question was dropped because the prompt said not to
name a nutrient when a pest explained the pattern better.

Three things changed:

- the pest entry and the prompt now give the *discriminating* signs: a virus has sharp broken streaks
  on the **youngest** leaves with stunting; magnesium yellows **between** the veins of **older**
  leaves while the veins stay green; nitrogen fades the whole older leaf in a V from the tip; iron
  hits the youngest leaves first; potassium scorches the edges
- the model must answer the nutrient question even when it also names a disease, and must say in its
  own words when the pattern could be either
- whenever a virus, streak or mosaic is named, `lookAlikeNote()` in `lib/nutrients.js` attaches a
  fixed caution — in both languages, shown to visitors too — saying the streaks could be a shortage
  and to confirm with a soil test or the agronomist **before pulling out any plant**. The vision
  prompt also forbids telling a farmer to destroy plants on an unconfirmed photo diagnosis

A scan can therefore carry a pest *and* a deficiency; the pest still wins `issue_type` (outbreaks
are about pests) and the deficiency is shown as "could also be a nutrient shortage".

What this changes in the data model (migration 4):

| column | meaning |
|---|---|
| `scans.issue_type` | `pest`, `nutrient` or `none` |
| `scans.nutrient` | code from `lib/nutrients.js`, e.g. `nitrogen` |
| `scans.nutrient_confidence` | 0–1, how strongly the pattern points that way |
| `scans.nutrient_signs` | what the AI saw, in the farmer's language |

Behaviour that follows from it:

- a deficiency **never counts toward an outbreak** and gets **no spread risk** — a deficiency does
  not travel from field to field, so the app says that instead of inventing a number
- visitors see the name, the confidence and the caution; the full fix needs a free account
- advisors can pull just the deficiency reports with `/api/scans?action=list&issue=nutrient` (or
  `&nutrient=potassium`), and the CSV export carries `issue_type`, `nutrient`,
  `nutrient_confidence`
- adding a nutrient is a data change: one entry in `lib/nutrients.js`

## Row Level Security: the public REST API sees nothing (`db/migrations.js` v7)

On a Supabase project, every table in the `public` schema is published at
`https://<ref>.supabase.co/rest/v1/<table>` to anyone holding the **anon key** — a key by design
shipped to browsers. Supabase's own linter flags this as an ERROR for every table without Row Level
Security, and it was on for none of ours: `scans`, `farmer_profiles`, `assistance_requests`,
`outbreak_alerts`, `password_resets`, `email_log`, `settings`… all readable.

**Why the app was never actually broken by it, and why the fix is free:** the server talks to
Postgres directly through `DATABASE_URL` (`pg`), as the table owner — it never goes through
PostgREST and never uses the anon key. So RLS can be switched on with **no policy for the public
roles at all**, and the app keeps working. Migration 7 does exactly that:

- `ENABLE ROW LEVEL SECURITY` on the 19 tables this app creates.
- One policy, `umurima_server`, `FOR ALL TO current_user` — the server's own role keeps its access
  even if it were later moved to a role that does not own the tables. **No policy exists for
  `anon` or `authenticated`, so they match nothing.**
- `REVOKE ALL` from `anon` and `authenticated` on those tables, so a future change of defaults
  cannot quietly re-open the door.
- **Not** `FORCE ROW LEVEL SECURITY`: that applies policies to the owner too and would lock the
  server out of its own data.

**Verified, not assumed.** The e2e suite creates a throwaway role, grants it `SELECT/INSERT/UPDATE/
DELETE ON ALL TABLES` — everything PostgREST could have — switches into it (`SET LOCAL ROLE`) and
asserts `scans`, `users` and `assistance_requests` return **0 rows**, that an `INSERT` fails with
`42501`, and that the app's own connection still reads everything. Migration 7 is also re-runnable:
it is written as a `DO` block that skips what it cannot reach and warns, and
`GET /api/admin?action=health` → `accessRules` reports what the database says right now
(*on · 19/19 tables refuse the public REST API*). If a later table is added without RLS, that line
turns red instead of the hole going unnoticed.

**What the linter still reports in this project, and why it is not ours.** After migration 7 the
`rls_disabled_in_public` ERRORs are gone: no table this app creates appears in the report any more.
Nine WARNs remain, all of them objects the app's database role does not own — checked against the
live project, not assumed:

| finding | object | why it stays | what would clear it |
| --- | --- | --- | --- |
| `extension_in_public` | `postgis` in `public` | PostGIS declares itself **non-relocatable** (`extrelocatable = false`), so `ALTER EXTENSION postgis SET SCHEMA extensions` fails with `0A000: extension "postgis" does not support SET SCHEMA`. Its owner is `supabase_admin`, and `postgres` is not a member of that role, so the app cannot move or drop it either. | Removing `postgis` from *Dashboard → Database → Extensions*, where extension management is not bound to the `postgres` role the way the SQL editor is (worth trying; the SQL editor certainly refuses) — and only because **nothing in this database uses it**: 0 `geometry`/`geography` columns in `public`. |
| `anon_…_security_definer_function_executable` ×3, `authenticated_…` ×3 | `st_estimatedextent(text,text)`, `(text,text,text)`, `(text,text,text,boolean)` | PostGIS functions, `SECURITY DEFINER`, owned by `supabase_admin`, with `EXECUTE` granted **directly** to `anon`/`authenticated` *by* `supabase_admin` — a grant we are not the grantor of and cannot revoke. They return a planner *estimate* of a table's bounding box, no rows. | Dropping the extension (above). |
| `rls_policy_always_true` ×3 | `sentinel_fields`, `sentinel_observations`, `sentinel_alerts` | **Not this app's tables** — they belong to `ubuhinzi-sentinel` (`Nasa-space-app-challenge`), which shares this database. Its `public insert …` policies allowed anonymous `INSERT` with `WITH CHECK (true)`. Checked against that app's source before touching anything: every read *and write* goes through a Next.js route using `getSupabaseAdmin()` — the **service-role** key, which bypasses RLS — and its exported anon client is imported nowhere, with no client component touching Supabase at all. So the policies were pure attack surface, and were dropped: `DROP POLICY "public insert alerts|fields|obs"`. Its public `SELECT` policies stay on purpose (the linter excludes them). Live again within a minute of the change: `ubuhinzi-sentinel.vercel.app/api/fields` still serves its fields through the service role. | That repo's `supabase/schema.sql` still creates the three insert policies, so re-running its `db:setup` would bring them back — delete those `create policy … for insert with check (true)` lines there to make the fix durable. |

**What this does not (and cannot) cover.** The `service_role` key and the `postgres` password
bypass RLS entirely — never ship either to a browser or a phone. `public.spatial_ref_sys` is owned
by the PostGIS extension's role, so the app cannot alter it; it holds the EPSG coordinate-system
catalogue, not anyone's records, and the health line lists it as *another role owns them* rather
than pretending it is protected.

## The same screens in Kinyarwanda (`js/advisor.js`, `js/admin.js`, `js/staff.js`)

Advisors and administrators used to get English only. They now get the selector in the header, the
same one the farmer dashboard has, and it is remembered on the phone *and* on the account
(`preferredLang`), so a Kinyarwanda-speaking advisor does not have to choose twice.

- **One dictionary, checked by the tests.** The e2e suite reads `js/i18n.js`, takes every key
  beginning `st_` or `ad_` (163 of them), asserts each exists in both languages, and then goes
  further: every `data-i18n*` attribute in all five pages and every `t('…')` call in the three
  staff scripts must be a key that exists — in English *and* Kinyarwanda. A missing translation
  fails the build, it does not fall back silently on the screen.
- **What a translator should look at.** The vocabulary matches what farmers already see:  *indwara
  n'ibyonnyi*, *amasuzuma*, *ibibazo by'abahinzi*, *ibyonnyi bikekwa / byemejwe*, *umujyanama*,
  *umuyobozi*. The outbreak statuses (`Suspected`, `Investigating`, `Confirmed`, `Resolved`,
  `False alarm`), the filter pills, the case list headers and the confirm/investigate buttons are
  all in the dictionary, so an advisor can work a case end to end in Kinyarwanda.
- **Records are not translated.** A farmer's name, a sector, the words they typed in a help request
  and an advisor's reply are shown exactly as they were written — that is data, not interface.
- **Still English, deliberately:** the conversation view (`js/threads.js`), the tables inside
  `js/admin.js` (users, email log, activity), and the CSV files themselves. Those are the next
  pass; the README will shrink this list rather than pretend it is empty.

## Satellites see heat, not caterpillars (`lib/firms.js`)

Advisors get one more signal beside the outbreak alerts: **NASA FIRMS hotspots** — heat anomalies
picked up by the VIIRS sensor on a NOAA satellite, for Rwanda and a margin over the border.
`GET /api/outbreaks?action=hotspots&days=1..5[&lat=&lng=]` (advisor or admin), rendered as a card on
the Outbreaks tab and as one line in the admin health panel.

The honest part matters more than the feature:

- A hotspot is **a fire, a hot field, a burning heap — not a caterpillar**. Every screen that shows
  one carries that sentence, and the API returns it as `note`, so no client can quietly drop it.
- **No key, no pretence.** Without `FIRMS_MAP_KEY` the endpoint answers `configured: false` with a
  message naming the variable, the card says the satellites are off, and the admin panel shows it as
  off-and-optional. The demo deployment runs without the key on purpose, so the off-path is what a
  reviewer sees.
- **One look every three hours.** Fetched rows are stored in `satellite_hotspots` (migration 6,
  keyed on `lat, lng, acq_at`, so a satellite pass seen twice is stored once) and reused for
  `FIRMS_CACHE_HOURS`. A screen refresh never hits NASA; `FIRMS_CACHE_HOURS=0` in the tests makes
  that checkable. Rows older than seven days are swept.
- **A NASA outage is not an empty sky.** If the fetch fails the stored hotspots are still served,
  with a `warning` saying they may be older.
- The CSV is parsed by **column name**, not position — the feed sometimes grows a `country_id`
  column first, and that should never shift every hotspot one field to the left.

## Field conditions from NASA POWER (`lib/climate.js`, `api/climate.js`)

`GET /api/climate?action=field` answers the question a photo cannot: *is this field short of water,
flooded, too hot, or about to break out in disease?* It uses **NASA POWER**
(https://power.larc.nasa.gov), the free NASA agro-climatology service — no account, no API key, no
satellite image to download:

- rainfall, max/min/mean temperature, humidity, solar radiation and root-zone soil wetness, daily
- the last 30 days compared with the same 30-day window in each of the previous 5 years, so
  "40% below normal" means that place, that month — not a national average
- dry-spell length, 3-day heavy-rain total, heat-stress days above the crop's threshold,
  growing-degree-day accumulation, and a fungal-pressure score (rainy days × humidity × warmth)

Output flags: `drought`, `flood`, `heat`, `disease`, each with an advisory that names the crop and
the disease to look for (`late blight` on potato, `coffee berry disease` on coffee, …). The response
carries the required attribution line ("Climate data: NASA POWER, CC BY 4.0").

Design notes that matter in production:

- **One JSON call per field per 12 hours.** Results are cached in `climate_cache` (key: ~1 km cell +
  crop + day), so a farmer's dashboard never waits on a government API, and we stay inside fair use.
- If NASA is slow or down, the last good summary is served with `stale: true` rather than an error.
- The browser never calls NASA directly; there is no key to leak and no CORS problem.
- No farm location saved yet? The endpoint says so plainly instead of guessing a district centre.

**Honest limits.** NASA POWER is ~0.5° (about 50 km) gridded reanalysis, not a satellite image of
your field: it is right about regional rainfall and drought, and wrong about one hillside versus the
next. It cannot see armyworm. It says "this field is stressed and the weather favours pests" — the
photo and the farmer say what is actually there. Higher-resolution vegetation indices
(Sentinel-2, 10 m, 5-day revisit through the Copernicus Data Space / Sentinel Hub Statistical API)
are the natural next layer; the free tier is 10,000 processing units a month at roughly 34 PU per
field request, and `lib/climate.js` is already the place to add it.

## The assistant, one tap away (`js/assistant.js`)

A round button sits bottom-right on the homepage, the farmer dashboard and the advisor and admin
dashboards. It is one file, injected at load, so there is no markup to keep in sync across four
pages.

**There is exactly one chat, and it opens where you are.** Tapping the button — or the "Ask the
assistant" button in a scan result, or the palette entry — opens the panel over the page you are
reading: no tab switch, no reload, nothing to come back from. The dashboard no longer carries a
second chat of its own; that was two histories and one confusing choice.

**It does not sit on top of the content.** The shape follows the screen:

- **1024 px and wider** — the panel docks to the right edge and the page gives up exactly that
  strip of width (`body.assist-docked` reserves 384 px), so the text you are reading re-centres
  beside it instead of disappearing underneath. No backdrop, no scroll lock: the page stays usable
  while you talk.
- **720–1023 px** — the strip is not worth its width, so the panel floats in the corner, as before.
- **under 720 px** — it is the whole screen (full viewport height, safe-area padding, page scroll
  locked), because a phone has no corner to spare.

A **Fill the screen** button in the header still gives the big overlay anywhere it fits, and on a
wide screen it turns into **Back to the side**. The choice is remembered, and crossing a breakpoint
re-applies it automatically. `farmer.html#assistant` (old links, emails) opens the same panel.

Things it gets right without being asked:

- it carries the **scan the page is showing** (stage, pest, affected area, the flagged nutrient) as
  context, so "explain this" works on the homepage right after a photo
- it speaks the page's language, and follows the language selector if you change it — and if you
  type Kinyarwanda into an English page it answers in Kinyarwanda
- it answers instantly and costs nothing per question: the reply is computed in the same serverless
  function, from the app's own notes (`lib/brain.js` below)
- the assistant needs an account (it keeps a history and can reach an advisor), so a signed-out visitor gets a short
  explanation and **Create a free account / Log in** buttons — never a dead end
- it hides itself while a modal is open, and stays out of the way on phones (icon only,
  reduced-motion respected)
- the conversation lives in that page load only; the server keeps no transcript

To open the assistant to visitors without an account, the change is in `api/chat.js` (drop
`auth: "any"` and add an IP rate limit like `api/scans.js` does) — the widget then hides the locked
state by itself, because it only asks whether the session exists.

### What answers the question (`lib/brain.js`)

The assistant is **ours**: no model, no API key, no network call, no per-question cost. `lib/brain.js`
matches the question against a small topic set — scouting, damage stages, spraying and label safety,
neem and botanicals, yellow leaves and nutrient shortages, the scan on the page, fall armyworm,
weather risk, spread risk, prevention, reaching an advisor, what the app is — and answers in wording
this repository owns, in English or Kinyarwanda.

Everything it says comes from data that is already here: the 13-crop catalog (`lib/crops.js`), the
nutrient notes (`lib/nutrients.js`) and the agronomy rules the rest of the app applies. The scan the
page is showing is passed in as context, so "explain this" works right after a photo. The same
question always gets the same answer.

It talks like a neighbour, not a manual: short sentences, contractions, first person, no headings or
"as an AI" filler. It says hello and thanks, opens a scan with "good news" or "this one isn't great"
depending on the stage, and answers in the casual register in Kinyarwanda too. Being friendly never
softens a safety answer — the dose refusal and the "check before you pull the plants" lines are
still blunt.

It is deliberately small and honest:

- outside crop protection (prices, markets, loans) it says so, and offers what it can do instead
- it never gives a pesticide or fertilizer dose — it names the label, the agro-dealer and the sector
  agronomist
- it never calls a photo a diagnosis, and never tells a farmer to uproot plants on the strength of one
- it says plainly that it answers from the app's notes rather than from an outside AI

To teach it something, add a topic to `TOPICS` in `lib/brain.js`: keywords in both languages plus a
reply function that can use the crop and the scan. No prompt, no deploy knob, no budget line.

**Photos are the one part that still needs a vision model**, and it sits behind `lib/vision.js`, which
speaks two dialects:

- **OpenAI-compatible (preferred).** `VISION_API_KEY` + `VISION_BASE_URL` + `VISION_MODEL` — one
  `POST {base}/chat/completions` with an `image_url` part, so OpenRouter, Groq, Mistral, Together, a
  self-hosted vLLM or Ollama's `/v1` all work. Defaults: OpenRouter with
  `qwen/qwen2.5-vl-72b-instruct`.
- **Google Gemini (kept on purpose).** While `VISION_API_KEY` is empty, an existing `GEMINI_API_KEY`
  is used for photos, so the project that already has one keeps scanning with nothing to migrate.
  This deployment does exactly that.

`VISION_*` always wins, so moving photos off Gemini later is three variables, not a code change —
`Admin > Health` names the provider in use. With neither key, `/api/scans` answers 503 with a clear
message and the scan page falls back to the self-check questions instead of breaking.

## A page that answers back (`js/motion.js`, `js/command.js`, `css/style.css`)

The visual layer is deliberately boring to maintain: **no build step, no framework, no new
dependency**. One stylesheet and two small scripts carry it, and everything they add is optional —
with JavaScript off the pages still read, scroll and scan exactly as before.

What a visitor gets:

- **a leaf you can scan on the spot.** The demo button in the hero runs the real sequence — laser
  sweep, three status lines, confidence ring, verdict and the next step — against a sample leaf,
  entirely on the device. No photo is uploaded and `/api/chat` is not called. It exists so the
  first ten seconds on the page are the product, not a description of it.
- **a crop ribbon** under the hero: all 13 crops, in both languages, looping slowly and pausing on
  hover. Tapping one selects that crop and jumps to the scanner — the same selection as the chips,
  so there is one source of truth.
- **a command palette** (`Ctrl/⌘ K`, or the search chip in the header): every page and action in
  one filterable list. It is a dialog with a real focus trap, arrow-key navigation and Escape to
  close, and it only ever links to a page a person could reach by hand. It calls no API.
- **light that follows the pointer** — a soft lamp behind the page, glass cards with depth, buttons
  that lean towards the cursor, the hero leaning in 3D, and a nav underline that tracks the section
  you are reading.

Ground rules it keeps: every animation is off under `prefers-reduced-motion`, nothing animates
forever in a way that costs battery on a phone (the aurora and ribbon stop under reduced motion),
the palette and the demo are keyboard-reachable, and no new text ships in one language only —
`js/i18n.js` holds both English and Kinyarwanda for every new label.

### The menu steps aside on a phone (`css/style.css`, `js/ui.js`)

Six dashboard tabs — nine in admin — in one row are not a menu on a phone: half the labels sit
off-screen behind a horizontal scroll, and the strip eats height from whatever you are reading.
Under **861 px** the same `<nav>` becomes a **drawer** that slides in from the left behind one
clearly visible **Menu** button in the header:

- every destination is a full-width row, **54 px** tall and set in bolder type (**1.06 rem**), the
  label wrapping instead of clipping, and the page you are on marked with a lime bar down its left
  edge — readable in sunlight, hittable with a thumb
- the drawer has its own title and **×** close button, so you never have to aim back at the header
- it closes on the dimmed background, on Escape, on picking an item, on a hash change and when the
  screen grows back to desktop; Tab stays inside it while it is open, and the page behind it stops
  scrolling
- it is the **same element** as the desktop strip — no duplicated links, no second source of truth,
  so the tab handlers, `aria-current` and the translations keep working untouched
- off-canvas rows carry `inert`, so a closed drawer cannot be tabbed into
- on the homepage the same button reveals the four section links, which used to disappear entirely
  below 860 px — the phone header is now only the wordmark, **Menu**, the language selector and the
  account, on every page. The page-wide search chip moves into the sheet as its first row (the
  sheet closes and the palette opens on top), so nothing is lost by keeping the header small

### A bar at the bottom, where the thumb already is

Three destinations stay at thumb height the whole time — four on the homepage, which has exactly
four links and so needs no fourth slot:

- **farmer**: Overview · Scan · History, then **More**
- **advisor**: Overview · Farmer cases · Outbreak alerts, then **More**
- **admin**: Overview · Users · Scans, then **More**
- **home**: Scan · How it works · Conditions · About

The daily moves need no menu at all. **More** is the sheet's door and everything else is still in
the sheet, which keeps listing every tab, so nothing is hidden behind a guess about what you use
most. Each bar item is a plain link to the same hash the tab uses, and the bar *mirrors* the tab's
`aria-current` through a `MutationObserver` rather than keeping its own idea of where you are — so
a tab click, a browser Back, an email link or a language switch all move the bar with it. With the
bar in place the page keeps 92 px of bottom padding (plus the safe-area inset) so the last line of
a card is never underneath it, and the assistant's button lifts clear of it.

All of it is inherited by `index.html`, `farmer.html`, `advisor.html` and `admin.html` from
`css/style.css` + `js/ui.js`; the only per-page markup is one button. Three strings —
`menuLabel` ("Menu" / "Menyu"), `menuClose` ("Close menu" / "Funga menyu") and `menuMore`
("More" / "Ibindi") — ship in both languages.

Two things make it behave on a real phone rather than only in a DOM test:

- **The drawer is lifted out of `.wrap`.** Every page sits in a wrapper that is its own stacking
  context (`position:relative; z-index:1`), so a drawer painted inside it can never rise above
  anything the page puts at body level — its own scrim included, which then sits on top of it and
  eats the taps. On a phone `js/ui.js` moves the `<nav>` to `<body>` (and puts it back above
  860 px); moving a node keeps its listeners, id, classes and `aria-current` wiring.
- **The stylesheet and scripts are requested with a version** (`?v=18`). A phone holding an old
  `ui.js` next to new markup used to get a button that did nothing; the query string makes that
  mismatch impossible, and the service-worker shell stores the versioned URLs it actually sees.

### When the phone has no signal

The app keeps working without a connection, and says so instead of pretending. Both parts are
invisible while the network is healthy.

**The last good answer stays on the phone.** Every successful `GET /api/…` reply is kept in
`localStorage` under `umurima.snap:` — capped at about 2.4 MB, oldest dropped first, the session
being the one entry kept for a week (everything else for a month). When a request cannot leave the
phone at all — a thrown network error, never an HTTP status — `apiCall()` in `js/ui.js` answers
from that copy, so `requireRole()` stops bouncing a farmer to a dead `login.html`. A small strip at
the bottom of the screen says *what* is being shown and *when* it was saved ("Offline — showing
what was saved at 14:02"), or, when nothing has ever been saved, that this page needs a connection
the first time. When the signal comes back it turns green and offers a tap to refresh.
`Offline.forget()` empties the store on logout, and `navigator.storage.persist()` asks the browser
not to evict it.

**The assistant answers without the server.** `lib/brain.js` is deterministic and needs no network,
but `/lib` is not served (Vercel redirects it), so `npm run brain` generates `js/brain-offline.js`:
`lib/nutrients.js` + `lib/crops.js` + `lib/brain.js` in one ES module — 53 kB, no imports, one
export. `js/assistant.js` loads it only when `POST /api/chat` fails *without* an HTTP status (a 401
or a 429 still speaks for itself) and labels the reply "answered on this phone, no connection". The
generator refuses to write the file unless ten probe questions — English, Kinyarwanda, a dose
refusal, a price question, an unknown one — come back byte-identical from both copies, so the two
can never drift apart; `npm run brain:check` asserts the shipped file is current, and the test
suite runs exactly that.

**A PIN in front of it.** Because the farm now lives on the phone, the account tab offers a
4-digit lock (`js/pin.js`): once set, `loadSession()` opens the lock screen before anything is
drawn, and `apiCall()` sends no request at all until the PIN is in — so the dashboard cannot load
behind the screen and then be read out of the DOM. It is per account and per phone, hashed with
SHA-256 and a random salt (a browser too old for `crypto.subtle` falls back to a weaker local
hash), asks once per tab, and is off unless the farmer turns it on. Five wrong tries wipe the saved
copy and sign the phone out; "Forgot it? Sign out" does the same in one tap. It is a **screen
lock, not encryption** — it stops the neighbour and the child, not someone with a developer
console.

**Writes that wait.** The other half of offline: a scan or a help request made with no signal used
to fail. `js/outbox.js` now keeps it — the photo is already downscaled to 1024 px, about 200 kB,
six at most, each under its own `localStorage` key so one big photo cannot take the others down
with it — and sends it in order the moment there is a signal, from the `online` event, on the next
open, or every 45 seconds while something is waiting.

Sending twice is the danger in any retry, so every queued write carries an `Idempotency-Key`, and
`lib/http.js` replays the stored answer for that key instead of doing the work again
(`lib/idempotency.js`, table `idempotency`, migration 5, swept after 7 days). A key belongs to one
call: reusing it for another route is refused with 422 rather than answered with somebody else's
result. A refused write (400, 409) stays on the phone *with the server's reason* and is not
retried; a busy or expired one (429, 401, 5xx) is simply asked again later. The overview card says
how many are waiting and that nothing goes twice.

Saved copies cover **reads only**. Scans, help requests and profile edits still need the network
and say so plainly, and photo analysis needs the network *and* `GEMINI_API_KEY`. Web fonts are
cached by the service worker the first time they arrive, so the type survives the signal too.

## Demo deployment (no login, separate database)

For a review, a hackathon submission or a public demo you can run a **second** Vercel project that
needs no login, while production stays exactly as it is. The demo is safe because it is isolated,
not because of clever filtering:

- its own Vercel project (`armyworm-guard-demo`) and **its own database** — nothing a visitor does
  can reach a real farmer's row
- `DEMO_MODE=1` only on that project
- authentication is bypassed: every request acts as a seeded persona, chosen with the
  `demo_persona` cookie and the switcher in the header (farmer · advisor · admin)
- **authorisation is not bypassed**: a farmer persona gets 403 on the admin and advisor APIs
- `login`, `register`, `forgot` and `reset` answer 403, so no real account can be created
- email is recorded in `email_log` as `skipped` — the demo can never use your Gmail/SMTP sender
- the database **seeds itself on first request** (`lib/demo.js`): five people, farms in Musanze and
  Burera, thirteen scans across maize/beans/potato, a confirmed outbreak, two help conversations and
  notifications. `settings.demo_seeded` makes it happen once.

Set it up with:

```
git push                      # merge the code first
vercel project create         # or the dashboard: New Project > same repo > name armyworm-guard-demo
# Environment variables on the DEMO project only:
DEMO_MODE=1
DATABASE_URL=<a separate Postgres/Supabase/Neon database>
DATABASE_SSL=no-verify        # only if your provider needs it
JWT_SECRET=<random>
VISION_API_KEY=<same key>
APP_URL=https://armyworm-guard-demo.vercel.app
# deliberately NOT set: GMAIL_*, SMTP_*
```

`GET /api/demo` reports the current persona, and `/api/demo?action=switch&persona=advisor&next=advisor.html`
switches it. Both return 404 when `DEMO_MODE` is not set, so the endpoint is inert in production.

## Project layout

```
index.html            public homepage: scanning only
login.html            log in / sign up / forgot / reset password
farmer.html           farmer dashboard     js/farmer.js
advisor.html          advisor dashboard    js/advisor.js
admin.html            admin dashboard      js/admin.js
dashboard.html        email links land here and open the right dashboard
js/ui.js              API calls, session, modals, toasts, tabs
js/offline.js         the saved copy of the last good reply, and the strip that says when it was saved
js/pin.js             the optional 4-digit screen lock over the saved copy
js/outbox.js          writes made with no signal, sent once when the phone finds a connection
js/brain-offline.js   GENERATED by scripts/build-brain.mjs: the assistant as one browser module
js/scanner.js, js/result.js, js/home.js   photo handling and result display
js/threads.js, js/staff.js                help-request conversation, outbreaks, scan reports
js/assistant.js       floating assistant button, shared by every app page
js/command.js         command palette (Ctrl/⌘ K) on every page that has the header
js/motion.js          reveal, counters, ripple, pointer light, tilt, nav tracking
js/i18n.js, js/store.js, js/nearby.js     unchanged in spirit: languages, location, nearby directory
api/auth.js           register, login, logout, me, forgot, reset, change-password
api/scans.js          scan (public basic / full), claim, list, get, delete, export
api/requests.js       help requests and replies
api/outbreaks.js      outbreak alerts
api/me.js             own profile, notifications
api/admin.js          users, settings, stats, health, emails, activity, reports
api/chat.js           assistant (logged in)       api/alert.js  send a result to own email/Telegram
api/climate.js        NASA POWER field conditions (rain, soil, heat, disease risk)
api/demo.js           demo deployment: status and the no-login role switcher
api/predict-spread.js unchanged public calculation
lib/                  database, auth, mailer, outbreak engine, access rules, vision, validation
lib/idempotency.js    the server's memory of keys, so a retried write happens once
lib/firms.js          NASA hotspots: fetch, parse, cache — off unless FIRMS_MAP_KEY is set
lib/brain.js          the assistant: topics, matching and answers — no model, no network
lib/vision.js         leaf photo analysis behind a provider seam (any OpenAI-compatible API)
lib/crops.js          crop catalog: names, pests, water need, heat limit (add a crop here)
lib/climate.js        NASA POWER client, climatology maths, caching, advisories
lib/demo.js           DEMO_MODE: personas, self-seeding sample data, route policy
db/schema.sql         all tables (created automatically on first request, or `npm run migrate`)
db/migrations.js      incremental migrations for databases that already exist (append only)
scripts/              dev server, migrate, create-admin, build-brain (the offline bundle)
tests/e2e.mjs         92 end-to-end checks against real Postgres + a real SMTP server
```

Vercel's Hobby plan allows 12 functions; this uses 12 (api/demo.js included).

## Deploy on Vercel (step by step)

1. **Push** this folder to your GitHub repository (replace the old files; `.env` is ignored).
2. **Database**: Vercel → your project → *Storage* → *Create* → **Neon (Postgres)** → connect to the
   project. This adds `DATABASE_URL` automatically. (Or paste a Supabase/other Postgres URL yourself.)
3. **Email**: create an account with an SMTP provider and verify your sending domain or address.
   Brevo and Resend have free tiers; Gmail with an app password works for a small pilot.
4. **Environment variables**: Settings → Environment Variables. Add everything marked REQUIRED in
   `.env.example`: `JWT_SECRET`, `VISION_API_KEY`, `APP_URL`, `BOOTSTRAP_ADMIN_EMAIL`, and the
   `SMTP_*` + `EMAIL_FROM` values (or `GMAIL_*`). Keep `TELEGRAM_BOT_TOKEN` if you used it before.
   Optional: `FIRMS_MAP_KEY` for satellite hotspots (the feature stays off, honestly, without it).
5. **Redeploy** (Deployments → ⋯ → Redeploy). The tables are created on the first request.
6. Open the site → **Sign up** with the `BOOTSTRAP_ADMIN_EMAIL` address → you are the administrator.
   (Alternative: `npm run create-admin -- you@example.org "Your Name"` from your computer with
   `DATABASE_URL` in `.env`.)
7. Admin → **Overview**: all four checks should be green. **Emails** → *Send test email* to yourself.
8. Admin → **Users** → *Add user* for each advisor, with the districts they cover. They receive an
   email to choose their password.
9. Admin → **Settings**: set the outbreak threshold for your pilot.

Optional, after the first admin exists: remove `BOOTSTRAP_ADMIN_EMAIL` (it is ignored anyway once an admin exists).

## Troubleshooting: `tenant/user "postgres.<ref>" not found` on Supabase

This is not a password problem — the pooler does not host that project under the hostname you are
using. Supabase has two pooler hostnames per region and projects are moved between them:

```
postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres
postgresql://postgres.<ref>:<password>@aws-1-<region>.pooler.supabase.com:6543/postgres
```

Copy the string from Project Settings → Database → Connection pooling, or simply try the other
prefix. A wrong hostname fails instantly and identically (`XX000`), so it is cheap to test; set
`DEMO_DEBUG=1` on the demo project to see the real message instead of "Server error".

## Troubleshooting: `password authentication failed for user "postgres"` (28P01)

This means the app reached your Postgres server but the password in `DATABASE_URL` is wrong.
It is a deployment setting, not an app bug — every request fails the same way until the
connection string matches the database. Fix it in this order:

1. **Get a fresh URL.** In Neon (Dashboard → your project → *Connect*) or Supabase
   (Project Settings → Database → *Connection pooling*, port 6543), copy the **pooled**
   connection string with the provider's copy button. Never retype the password: characters
   like `@ # / ? %` break the URL when typed by hand. On Supabase the pooler user must be
   `postgres.<project-ref>` — plain `postgres` is rejected.
2. **Reset the password if unsure.** Neon: *Roles → Reset password*. Supabase: *Database →
   Reset database password*. Then copy the new string again.
3. **Paste it into Vercel.** Settings → Environment Variables: set `DATABASE_URL` for
   **Production and Preview**. Delete any duplicate or stale `DATABASE_URL`/`POSTGRES_URL`
   that points at a different database — the app uses `DATABASE_URL` first, so a wrong
   hand-pasted value shadows the correct one from the Vercel/Neon integration.
4. **Redeploy.** Changing environment variables does nothing until you redeploy
   (Deployments → ⋯ → Redeploy). The server logs will then show
   `Database: using DATABASE_URL → host=… user=…` — check it names the right host/user.
5. **Verify before redeploying.** Put the same value in your local `.env` and run
   `npm run check-db` — it prints the target (never the password) and the exact fix for
   the error code it hits.

## Troubleshooting: TLS errors (`SELF_SIGNED_CERT_IN_CHAIN`, `DEPTH_ZERO_SELF_SIGNED_CERT`)

Supabase's pooler serves a certificate chain that newer Node.js runtimes do not trust. Symptoms:
every page that touches the database fails, and `/api/admin?action=health` reports
`dbCode: "SELF_SIGNED_CERT_IN_CHAIN"`.

- The app recovers automatically: the first failed handshake is retried once without certificate
  verification and a line is written to the function log
  (`Database TLS: the server's certificate chain is not trusted…`).
- To make it explicit, set `DATABASE_SSL=no-verify` (Production and Preview) and redeploy.
- To refuse any downgrade instead, set `DATABASE_SSL=strict`.
- `DATABASE_SSL=disable` turns TLS off entirely (local Postgres only).
- The `sslmode=` parameter inside the URL is ignored when `DATABASE_SSL` is set, because
  pg would otherwise treat `sslmode=require` as `verify-full` and reject the connection anyway.

## Run locally

```bash
npm install
cp .env.example .env          # fill in DATABASE_URL, JWT_SECRET, VISION_API_KEY, email
npm run migrate
npm run dev                   # http://localhost:3000  (no Vercel account needed)
```

Tests (uses a throwaway database, which is wiped, a local SMTP server and a stand-in for the vision API):

```bash
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/armyworm_test npm test
```

## Security notes

- Passwords: bcrypt. Sessions: signed JWT in an HttpOnly, SameSite=Lax, Secure cookie; the user is
  re-read from the database on each request, so suspensions, role changes and password changes
  take effect immediately (other devices are signed out).
- Cross-site requests are refused (JSON-only + Origin check). Inputs are validated and length-capped;
  all SQL is parameterised; the pages insert all text with `textContent`.
- Rate limits (stored in the database): login, sign-up, password reset, public scans per IP,
  scans and assistant questions per user. Admins can change the usage limits.
- No secret is ever sent to the browser. The old public `/api/detect` (anyone could spend your
  photo quota) and the open email relay in `/api/alert` were removed / locked to logged-in users.
- Visitors' unclaimed scans are deleted after 48 hours.

## Honest limits

- The leaf result is a vision-model estimate with no measured accuracy yet; outbreak alerts built on it are
  *suspected* until an advisor checks the field.
- Spread risk is still the rule-based heuristic, now fed with every farmer's reports instead of one phone.
- One person creating several accounts could still look like several farmers. Watch the Users
  list; email verification or phone (SMS) verification would close this gap.
- Scan history saved on phones by v1 stays on those phones; it is not imported.
- Offline reads come from `js/offline.js`; offline **writes** (a scan, a help request) wait in
  `js/outbox.js` and send exactly once. What still needs the network: profile edits, email and
  Telegram alerts, marking a request answered, and the photo analysis itself — the queue sends the
  photo when the signal returns, so the *answer* arrives later, not instantly. The assistant's
  answers are the one thing that works with no server at all.
- The PIN is a screen lock, not encryption: with the phone already unlocked and a developer console
  open, the saved copy can still be read. It is there for the everyday case, and it wipes itself
  after five wrong tries.
- New Kinyarwanda text was written quickly. Ask a Kinyarwanda speaker and an agronomist to review
  `js/i18n.js`. The advisor and administrator screens now follow the same dictionary (see below);
  what is still English there is listed at the end of that section.
- Photos go to whichever vision provider is configured — Gemini while only `GEMINI_API_KEY` is set,
  otherwise the `VISION_*` provider; read that provider's terms before real farmers use it. Chat text
  goes nowhere: `lib/brain.js` answers in the app.
