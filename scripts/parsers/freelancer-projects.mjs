// Local parser for freelancer.com — the public, zero-auth projects API.
// Contract (jobs-json-v1): print [{ title, url, location, postedAt, description }].
//
// Added 2026-12-06 at the user's explicit request ("añadir … de todas formas"),
// after the trade-off below was raised and reaffirmed.
//
// WHAT THIS IS, AND WHAT IT IS NOT. These are freelance PROJECTS, not job
// postings: one client, one gig, a budget instead of a salary. Two consequences
// to keep in mind when rows from this board reach the pipeline:
//   1. There is NO EMPLOYER. This endpoint returns `owner_id: null` for every
//      row, so the parser emits no `company` and local-parser.mjs falls back to
//      the portals.yml entry name. AGENTS.md's aggregator rule and Block G
//      treat an unidentifiable employer as a legitimacy signal, so a row from
//      here is expected to stop at that gate rather than become an application.
//   2. `budget` is a project price in the CLIENT's currency, not annualized
//      compensation, so it is NEVER mapped to the Job contract's `salary` (the
//      same call providers/kalibrr.mjs makes). It goes into the description
//      text, labelled, where it informs a human and nothing else.
//
// API (verified live 2026-12-06):
//   GET https://www.freelancer.com/api/projects/0.1/projects/active/
//         ?query={text}&limit={n}
//   -> { status, result: { projects: [ { id, title, seo_url, preview_description,
//        time_submitted (epoch SECONDS), type, budget{minimum,maximum},
//        currency{code}, local, location{country{name},city} } ] } }
//   Posting URL: https://www.freelancer.com/projects/{seo_url}  (200, verified)
//
// robots.txt (checked 2026-12-06): the `*` group does NOT disallow /api/ — it
// disallows /ajax/, /projects/browse.php*, /jobs/?* and a list of specific
// project slugs, none of which this parser requests. Compare Upwork, whose
// robots.txt disallows both /ab/ (its RSS feed) and /*/jobs/search*, which is
// why Upwork is covered by an L3 search_query instead of a board here.
//
// One request per search phrase, paced; a phrase that fails is skipped so the
// rest still return. Dedup by project id.

const SEARCHES = [
  'community manager',
  'social media manager',
  'content manager',
  'marketing communications',
  'localization manager',
];
const API = 'https://www.freelancer.com/api/projects/0.1/projects/active/';
const LIMIT = 30; // per phrase; 5 phrases -> at most 150 rows a scan
const REQUEST_DELAY_MS = 1200; // unauthenticated endpoint, no documented limit: stay polite
const TIMEOUT_MS = 15000;
const DESCRIPTION_CHARS = 1200;
const UA = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  accept: 'application/json',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** A project is remote unless the client marked it as location-bound. */
export function locationOf(p) {
  if (p?.local === true) {
    const city = clean(p?.location?.city);
    const country = clean(p?.location?.country?.name);
    const parts = [city, country].filter(Boolean);
    if (parts.length) return `${parts.join(', ')} (on-site)`;
  }
  return 'Remote';
}

/** "Presupuesto: 100-400 INR (hourly)" — a price, deliberately not a salary. */
export function budgetLine(p) {
  const min = Number(p?.budget?.minimum);
  const max = Number(p?.budget?.maximum);
  const code = clean(p?.currency?.code);
  const type = clean(p?.type);
  if (!Number.isFinite(min) && !Number.isFinite(max)) return '';
  const range = [min, max].filter(Number.isFinite).join('-');
  return `Presupuesto del proyecto (no es salario): ${range} ${code}${type ? ` · ${type}` : ''}`;
}

const jobs = new Map(); // project id -> job
let failures = 0;

for (let i = 0; i < SEARCHES.length; i++) {
  if (i > 0) await sleep(REQUEST_DELAY_MS);
  const url = `${API}?query=${encodeURIComponent(SEARCHES[i])}&limit=${LIMIT}`;
  let payload;
  try {
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) {
      failures++;
      console.error(`freelancer-projects: HTTP ${res.status} for "${SEARCHES[i]}"`);
      continue;
    }
    payload = await res.json();
  } catch (e) {
    failures++;
    console.error(`freelancer-projects: "${SEARCHES[i]}" failed — ${e.message}`);
    continue; // one failing phrase must not kill the rest
  }

  const projects = Array.isArray(payload?.result?.projects) ? payload.result.projects : [];
  for (const p of projects) {
    const title = clean(p?.title);
    const seo = clean(p?.seo_url);
    if (!title || !seo || p?.id == null) continue;
    if (p?.deleted === true || p?.nonpublic === true) continue;
    // seo_url is a path fragment from the API; keep it a path and verify the
    // result is still on the board's own host.
    let url2;
    try {
      url2 = new URL(`https://www.freelancer.com/projects/${seo.replace(/^\/+/, '')}`);
      if (url2.hostname !== 'www.freelancer.com') continue;
    } catch {
      continue;
    }
    const seconds = Number(p?.time_submitted);
    const description = [clean(p?.preview_description).slice(0, DESCRIPTION_CHARS), budgetLine(p)]
      .filter(Boolean)
      .join('\n\n');
    jobs.set(p.id, {
      title,
      url: url2.href,
      location: locationOf(p),
      ...(Number.isFinite(seconds) && seconds > 0 ? { postedAt: seconds * 1000 } : {}),
      ...(description ? { description } : {}),
    });
  }
}

if (jobs.size === 0) {
  console.error(
    failures === SEARCHES.length
      ? 'freelancer-projects: every request failed — API unreachable or changed'
      : 'freelancer-projects: 0 projects parsed — response shape may have changed',
  );
  process.exit(1);
}
console.log(JSON.stringify([...jobs.values()]));
