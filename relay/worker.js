// Fantasee ESPN relay: a Cloudflare Worker (free plan).
//
// Web pages can't read ESPN's fantasy league data directly, so the Fantasee web version asks this
// worker, which fetches it from ESPN and hands it back. It only passes through reads of public ESPN
// football leagues, only for the Fantasee site, and it never sees anyone's ESPN login.

const ESPN = 'https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl';
const ALLOWED_ORIGINS = ['https://youbeauts.github.io'];
// /seasons/2026/segments/0/leagues/12345678
const PATH = /^\/seasons\/\d{4}\/segments\/0\/leagues\/\d{1,12}$/;
const VIEWS = new Set(['mTeam', 'mSettings', 'mStatus', 'mMatchupScore', 'mScoreboard', 'mRoster', 'mMatchup']);

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
    const cors = { 'Access-Control-Allow-Origin': allow, 'Vary': 'Origin' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET' } });
    if (request.method !== 'GET') return new Response('Only GET', { status: 405, headers: cors });

    const url = new URL(request.url);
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
