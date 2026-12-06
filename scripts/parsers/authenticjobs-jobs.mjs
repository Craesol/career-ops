// Local parser for authenticjobs.com — the board's own public RSS feed.
// Contract (jobs-json-v1): print [{ title, url, company, location?, postedAt?, description? }].
//
// WHY a local parser and not `provider: wp-job-manager`: the site looks like a
// WP Job Manager board (`/?feed=job_feed` answers) but it 301-redirects that
// path to `/job-feed.xml`, and wp-job-manager.mjs fetches with
// `redirect: 'error'` on purpose, so that entry fails with a bare
// "fetch failed" (measured 2026-12-06). The canonical feed is read here
// directly instead. robots.txt allows `/` and disallows only /admin/ and
// /post/edit/, neither of which this parser requests.
//
// Item shape (verified live 2026-12-06, 29 items):
//   <title>Manager, Designer Advocates - Figma Weave (New York, United States) at Figma</title>
//   <link>https://authenticjobs.com/job/40022/pinecone-director-customer-success/</link>
//   <pubDate>Wed, 02 Dec 2026 19:41:12 GMT</pubDate>
//   <description>  excerpt of the JD, plain text
//
// The feed has no company or location element: the title carries both, in the
// form "{role} at {Company}", with the place sometimes in a trailing
// parenthetical. So the LAST " at " splits role from employer, and a trailing
// "(…)" becomes `location` only when it does not read as an employment type —
// otherwise the field is omitted, which scan.mjs passes by design rather than
// guessing a place. A title with no " at " keeps the whole string as the role
// and falls back to the board name for `company`, so the posting still
// surfaces instead of being dropped on a formatting change.

const FEED_URL = 'https://authenticjobs.com/job-feed.xml';
const UA = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  accept: 'application/rss+xml, application/xml, text/xml',
};
const DESCRIPTION_CHARS = 1500; // the whole JD is re-fetched at evaluation time

/** A trailing parenthetical that is a work arrangement, not a place. */
const NOT_A_PLACE = /^(full[- ]?time|part[- ]?time|contract|freelance|internship|temporary|permanent|w2|c2c)$/i;

const unwrap = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');

const entities = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&hellip;/g, '…')
    .replace(/&amp;/g, '&');

const text = (s) => entities(unwrap(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

function tag(item, name) {
  const m = item.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`));
  return m ? text(m[1]) : '';
}

/** "{role} (Place) at {Company}" → { title, company, location }. */
export function splitTitle(raw) {
  const at = raw.lastIndexOf(' at ');
  let role = raw;
  let company = '';
  if (at > 0) {
    role = raw.slice(0, at).trim();
    company = raw.slice(at + 4).trim();
  }
  let location = '';
  const paren = role.match(/\(([^()]+)\)\s*$/);
  if (paren && !NOT_A_PLACE.test(paren[1].trim())) {
    location = paren[1].trim();
    role = role.slice(0, paren.index).trim();
  }
  return { title: role, company, location };
}

let xml;
try {
  const res = await fetch(FEED_URL, { headers: UA, signal: AbortSignal.timeout(18000) });
  if (!res.ok) {
    console.error(`authenticjobs-jobs: HTTP ${res.status} from ${FEED_URL}`);
    process.exit(1);
  }
  xml = await res.text();
} catch (e) {
  console.error(`authenticjobs-jobs: fetch failed — ${e.message}`);
  process.exit(1);
}

const jobs = new Map(); // url → job
for (const item of xml.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
  const rawTitle = tag(item, 'title');
  const url = tag(item, 'link');
  if (!rawTitle || !url) continue;
  // Only the board's own posting pages; a feed row pointing elsewhere is dropped.
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'authenticjobs.com') continue;
  } catch {
    continue;
  }
  const { title, company, location } = splitTitle(rawTitle);
  if (!title) continue;
  const posted = Date.parse(tag(item, 'pubDate'));
  jobs.set(url, {
    title,
    url,
    company: company || 'Authentic Jobs',
    ...(location ? { location } : {}),
    ...(Number.isFinite(posted) ? { postedAt: posted } : {}),
    ...(() => {
      const d = tag(item, 'description').slice(0, DESCRIPTION_CHARS);
      return d ? { description: d } : {};
    })(),
  });
}

if (jobs.size === 0) {
  console.error('authenticjobs-jobs: 0 postings parsed — feed shape may have changed');
  process.exit(1);
}
console.log(JSON.stringify([...jobs.values()]));
