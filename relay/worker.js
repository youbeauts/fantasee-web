// Fantasee relay: a Cloudflare Worker (free plan). It does two jobs.
//
// 1. ESPN relay. Web pages can't read ESPN's fantasy league data directly, so the Fantasee web version
//    asks this worker, which fetches it from ESPN and hands it back. It only passes through reads of
//    public ESPN football leagues, only for the Fantasee site, and it never sees anyone's ESPN login.
//
// 2. Shared bets. "Share with league" stores the bet's legs here for two weeks under a short code, so
//    the link in the group chat is short and shows a preview card:
//      POST /bets          store a bet, answer { code, url }
//      GET  /bets/<code>   the bet, for Fantasee to add
//      GET  /b/<code>      the short link: a page with preview tags that opens Fantasee
//    Only the legs, the bet's name, the team and league names are kept. Never stakes, returns or odds.
//    Needs a KV namespace bound to this worker as BETS.

const ESPN = 'https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl';
const ALLOWED_ORIGINS = ['https://youbeauts.github.io'];
// /seasons/2026/segments/0/leagues/12345678
const PATH = /^\/seasons\/\d{4}\/segments\/0\/leagues\/\d{1,12}$/;
const VIEWS = new Set(['mTeam', 'mSettings', 'mStatus', 'mMatchupScore', 'mScoreboard', 'mRoster', 'mMatchup']);

const APP = 'https://youbeauts.github.io/fantasee-web/sandpit/';      // where a short link opens
const CARD = 'https://youbeauts.github.io/fantasee-web/share-card.jpg';
const KEEP = 14 * 24 * 3600;           // seconds a shared bet is kept
const PER_HOUR = 20;                   // shares one person can make in an hour
const CODE = /^[23456789abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ]{7}$/;

const KINDS = new Set(['plus', 'prop', 'td', 'win', 'line', 'total', 'tdtotal']);
const STATS = { receptions: 'receptions', receivingYards: 'receiving yds', rushingYards: 'rushing yds', passingYards: 'passing yds',
  passingTouchdowns: 'passing TDs', rushRecYards: 'rush + rec yds', touchdowns: 'touchdowns' };
const NICK = { ARI: 'Cardinals', ATL: 'Falcons', BAL: 'Ravens', BUF: 'Bills', CAR: 'Panthers', CHI: 'Bears', CIN: 'Bengals', CLE: 'Browns',
  DAL: 'Cowboys', DEN: 'Broncos', DET: 'Lions', GB: 'Packers', HOU: 'Texans', IND: 'Colts', JAX: 'Jaguars', KC: 'Chiefs', LAC: 'Chargers',
  LAR: 'Rams', LV: 'Raiders', MIA: 'Dolphins', MIN: 'Vikings', NE: 'Patriots', NO: 'Saints', NYG: 'Giants', NYJ: 'Jets', PHI: 'Eagles',
  PIT: 'Steelers', SEA: 'Seahawks', SF: '49ers', TB: 'Buccaneers', TEN: 'Titans', WSH: 'Commanders' };

// the same checks Fantasee makes: anything else is refused
function clean(d) {
  const str = (x, n) => typeof x === 'string' ? x.slice(0, n) : '';
  const team = x => /^[A-Z]{2,3}$/.test(x || '') ? x : '';
  if (!d || typeof d !== 'object' || d.v !== 1 || !Array.isArray(d.legs) || !d.legs.length || d.legs.length > 20) return null;
  const legs = [];
  for (const l of d.legs) {
    if (!l || typeof l !== 'object' || !KINDS.has(l.kind)) return null;
    const o = {};
    for (const [k, v] of Object.entries(l).slice(0, 16)) {
      if (!/^[a-zA-Z]{1,12}$/.test(k)) continue;
      if (typeof v === 'string') o[k] = v.slice(0, 60);
      else if (typeof v === 'number' && Number.isFinite(v)) o[k] = v;
      else if (typeof v === 'boolean') o[k] = v;
    }
    legs.push(o);
  }
  const t = str(d.t, 60).replace(/\s*@\s*\$?\d+(?:\.\d+)?\s*$/, '').trim() || 'Bet';   // never the odds
  return { v: 1, t, a: team(d.a), h: team(d.h), m: !!d.m, legs, by: str(d.by, 40), ln: str(d.ln, 60) };
}
const nick = a => NICK[a] || a;
function legText(l) {
  if (l.kind === 'plus') return `${l.player} ${l.n}+ ${STATS[l.stat] || l.stat}`;
  if (l.kind === 'prop') return `${l.player} ${l.dir === 'under' ? 'under' : 'over'} ${l.line} ${STATS[l.stat] || l.stat}`;
  if (l.kind === 'td') return `${l.player} anytime TD`;
  if (l.kind === 'win') return `${nick(l.team)} to win`;
  if (l.kind === 'line') return `${nick(l.team)} ${l.line > 0 ? '+' : ''}${l.line}`;
  if (l.kind === 'total') return `${l.dir === 'under' ? 'Under' : 'Over'} ${l.line} total points`;
  if (l.kind === 'tdtotal') return `${l.dir === 'under' ? 'Under' : 'Over'} ${l.line} total TDs`;
  return 'Leg';
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const poss = n => n + (/s$/i.test(n) ? "'" : "'s");
function newCode() {
  const abc = '23456789abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ', b = new Uint8Array(7);
  crypto.getRandomValues(b);
  return [...b].map(x => abc[x % abc.length]).join('');
}

function preview(code, d, origin) {
  const short = `${origin}/b/${code}`, open = `${APP}?b=${code}`;
  const title = (d.by ? `${poss(d.by)} ` : '') + d.t;
  const desc = d.legs.map(legText).join(' · ') + ' · Follow it live on Fantasee (18+)';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Fantasee</title>
<meta property="og:type" content="website">
<meta property="og:site_name" content="Fantasee">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(short)}">
<meta property="og:image" content="${esc(CARD)}">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Fantasee: a mate shared a bet">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#0E131D">
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0E131D;color:#EEF2F8;font:16px system-ui,sans-serif;text-align:center}a{color:#2EE6A6}</style>
</head><body><p>Opening ${esc(title)} in Fantasee…<br><a href="${esc(open)}">Tap here if it doesn't open</a></p>
<script>location.replace(${JSON.stringify(open)})</script></body></html>`;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const origins = env.DEV === '1' ? [...ALLOWED_ORIGINS, 'http://localhost:8811'] : ALLOWED_ORIGINS;
    const allow = origins.includes(origin) ? origin : ALLOWED_ORIGINS[0];
    const cors = { 'Access-Control-Allow-Origin': allow, 'Vary': 'Origin' };
    const url = new URL(request.url);
    const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json', ...extra } });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } });

    // ---- shared bets ----
    if (url.pathname === '/bets' || url.pathname.startsWith('/bets/') || url.pathname.startsWith('/b/')) {
      if (!env.BETS) return json({ error: 'Sharing is not set up yet' }, 503);
      if (url.pathname === '/bets') {
        if (request.method !== 'POST') return json({ error: 'Use POST' }, 405);
        if (!origins.includes(origin)) return json({ error: 'Not allowed' }, 403);
        const ip = request.headers.get('CF-Connecting-IP') || 'x', hour = Math.floor(Date.now() / 3600e3);
        const rk = `rl:${ip}:${hour}`, used = +(await env.BETS.get(rk)) || 0;
        if (used >= PER_HOUR) return json({ error: 'Too many shares, try again in an hour' }, 429);
        const text = await request.text();
        if (text.length > 6000) return json({ error: 'Too big' }, 413);
        let d; try { d = clean(JSON.parse(text)); } catch { d = null; }
        if (!d) return json({ error: 'Not a Fantasee bet' }, 400);
        let code = newCode();
        if (await env.BETS.get('b:' + code)) code = newCode();
        await env.BETS.put('b:' + code, JSON.stringify(d), { expirationTtl: KEEP });
        await env.BETS.put(rk, String(used + 1), { expirationTtl: 3700 });
        return json({ code, url: `${url.origin}/b/${code}` }, 201);
      }
      if (request.method !== 'GET') return json({ error: 'Use GET' }, 405);
      const code = url.pathname.split('/')[2] || '';
      if (!CODE.test(code)) return json({ error: 'Not found' }, 404);
      const raw = await env.BETS.get('b:' + code);
      if (url.pathname.startsWith('/bets/')) return raw ? json({ code, ...JSON.parse(raw) }, 200, { 'Cache-Control': 'public, max-age=300' }) : json({ error: 'This bet has expired or was never shared' }, 404);
      if (!raw) return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Fantasee</title><body style="background:#0E131D;color:#EEF2F8;font:16px system-ui;text-align:center;padding:40px">This shared bet has expired. <a style="color:#2EE6A6" href="${APP}">Open Fantasee</a></body>`, { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      return new Response(preview(code, JSON.parse(raw), url.origin), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
    }

    // ---- ESPN relay ----
    if (request.method !== 'GET') return new Response('Only GET', { status: 405, headers: cors });
    if (!PATH.test(url.pathname)) return new Response('Not found', { status: 404, headers: cors });
    // keep only the ESPN views Fantasee uses (they repeat: view=mTeam&view=mSettings)
    const q = new URLSearchParams();
    for (const v of url.searchParams.getAll('view')) if (VIEWS.has(v)) q.append('view', v);
    const sp = url.searchParams.get('scoringPeriodId');
    if (sp && /^\d{1,2}$/.test(sp)) q.set('scoringPeriodId', sp);

    const r = await fetch(ESPN + url.pathname + (q.toString() ? '?' + q : ''), {
      headers: { 'User-Agent': 'Fantasee relay' },
      cf: { cacheTtl: 15, cacheEverything: true }   // everyone in a league shares one fetch every 15 seconds
    });
    return new Response(r.body, {
      status: r.status,
      headers: { ...cors, 'Content-Type': r.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store' }
    });
  }
};
