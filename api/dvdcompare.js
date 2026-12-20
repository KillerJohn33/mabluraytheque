// Source de secours pour les éditions françaises : DVDCompare.net (pistes audio, sous-titres, bonus, format d'image).
const SITE = 'https://www.dvdcompare.net';
const rateBuckets = new Map();
function allowRequest(req, limit = 30, windowMs = 60000) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now(); const cur = rateBuckets.get(ip);
  if (!cur || cur.resetAt <= now) { rateBuckets.set(ip, { count: 1, resetAt: now + windowMs }); return true; }
  cur.count += 1; return cur.count <= limit;
}
function decode(v = '') {
  return v.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/\s+/g, ' ').trim();
}
const lines = html => html.replace(/<br\s*\/?\s*>/gi, '\n').split('\n').map(decode).filter(Boolean);
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();

// « Godfather: Part III (The) AKA … (Blu-ray 4K) (1990) » → noms possibles, format, année
function parseSearchTitle(raw) {
  const text = decode(raw);
  const year = Number((text.match(/\((\d{4})(?:-\d{4})?\)\s*$/) || [])[1]) || 0;
  let t = text.replace(/\(\d{4}(?:-\d{4})?\)\s*$/, '').trim();
  const fmt = /\(Blu-ray 4K\)/i.test(t) ? '4k' : /\(Blu-ray(?: 3D)?\)/i.test(t) ? 'bd' : 'dvd';
  t = t.replace(/\((Blu-ray 4K|Blu-ray 3D|Blu-ray|HD DVD|UMD)\)/gi, '').trim();
  const names = t.split(/\s+AKA\s+/i).map(n => { const m = n.match(/^(.*?)\s*\((The|A|An)\)(.*)$/); return m ? `${m[2]} ${m[1]}${m[3]}` : n; }).map(norm);
  return { names, fmt, year };
}

function parseFilm(html) {
  const out = [];
  const parts = html.split(/<h3>/i).slice(1);
  for (const part of parts) {
    const header = decode((part.match(/^([\s\S]*?)<\/h3>/i) || [])[1] || '');
    if (!header) continue;
    const block = part.split(/<\/ul>/i)[0];
    const fields = {};
    const re = /<div class="label">([\s\S]*?)<\/div>[\s\S]*?<div class="description">([\s\S]*?)(?=<div class="label">|$)/gi;
    let m;
    while ((m = re.exec(block))) fields[decode(m[1]).replace(/:$/, '').toLowerCase()] = m[2];
    out.push({
      label: header.replace(/\s*\[\d{4} Release\]\s*$/i, ''),
      country: (header.match(/^(?:Blu-ray(?: 4K)?|DVD)\s+\S+\s+(.*?)\s+-/i) || [])[1] || '',
      steelbook: /steelbook/i.test(header),
      audio: lines(fields['soundtrack(s)'] || '').filter(v => !/^\*|^-+$/.test(v)).map(v => v.replace(/^([A-Za-z]+)(?:\s*\([^)]*\))?\s+/, '$1: ')),
      subtitles: decode(fields['subtitles'] || '').split(/\s*,\s*/).map(v => v.replace(/\s*\((Parisian|Castilian|Latin|Canadian|Brazilian|European|Mandarin|Cantonese)\)/i, '')).filter(Boolean),
      extras: lines(fields['extras'] || '').filter(v => !/^DISC\b|^\* The Film$|^-+$/i.test(v)),
      aspectRatio: decode(fields['aspect ratio'] || '').split(/\s+/)[0] || '',
      upc: decode(fields['upc number'] || '').replace(/\D/g, '')
    });
  }
  return out;
}

async function get(url, signal) {
  const r = await fetch(url, { signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MaBluraytheque/1.0)', 'Accept': 'text/html' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return new TextDecoder('windows-1252').decode(await r.arrayBuffer());
}

export default async function handler(req, res) {
  if (!allowRequest(req)) return res.status(429).json({ error: 'Trop de requêtes.' });
  const titles = [req.query.title, req.query.original].map(v => String(v || '').trim()).filter(Boolean);
  const year = Number(req.query.year) || 0;
  const fmt = ['4k', 'bd', 'dvd'].includes(req.query.fmt) ? req.query.fmt : 'bd';
  const upc = String(req.query.upc || '').replace(/\D/g, '');
  const steel = req.query.steelbook === '1';
  if (!titles.length) return res.status(400).json({ error: 'title requis' });
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 9000);
  try {
    let fid = '';
    for (const t of titles) {
      const html = await get(`${SITE}/comparisons/search.php?param=${encodeURIComponent(t)}&searchtype=text`, controller.signal);
      const want = norm(t);
      const links = [...html.matchAll(/<a href="[^"]*film\.php\?fid=(\d+)"[^>]*>([\s\S]*?)<\/a>/gi)].map(m => ({ fid: m[1], ...parseSearchTitle(m[2]) }));
      const hit = links.find(l => l.fmt === fmt && l.names.includes(want) && (!year || !l.year || Math.abs(l.year - year) <= 1));
      if (hit) { fid = hit.fid; break; }
    }
    if (!fid) return res.status(404).json({ error: 'Film introuvable sur DVDCompare' });
    const url = `${SITE}/comparisons/film.php?fid=${fid}`;
    const releases = parseFilm(await get(url, controller.signal)).filter(r => /^France$/i.test(r.country));
    if (!releases.length) return res.status(404).json({ error: 'Pas d’édition française sur DVDCompare' });
    const best = releases.find(r => upc && r.upc === upc) || releases.find(r => r.steelbook === steel) || releases[0];
    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800');
    return res.status(200).json({ ...best, url, source: SITE });
  } catch (e) { return res.status(502).json({ error: 'DVDCompare indisponible', detail: String(e?.message || e).slice(0, 120) }); }
  finally { clearTimeout(timer); }
}
export { parseFilm, parseSearchTitle };
