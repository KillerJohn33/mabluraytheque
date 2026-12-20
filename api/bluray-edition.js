const SITE = 'https://www.blu-ray.com';

const rateBuckets = new Map();

function allowRequest(req, limit = 45, windowMs = 60000) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const current = rateBuckets.get(ip);
  if (!current || current.resetAt <= now) {
    rateBuckets.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  current.count += 1;
  return current.count <= limit;
}

function decode(value = '') {
  return value.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&euro;/gi, '€').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, ' ').trim();
}

function section(html, name, next) {
  const start = html.search(new RegExp(`<span class="subheading">${name}<\\/span>`, 'i'));
  if (start < 0) return '';
  const rest = html.slice(start);
  const end = rest.search(new RegExp(`<span class="subheading">${next}<\\/span>`, 'i'));
  return end < 0 ? '' : rest.slice(0, end);
}

function lines(html) {
  return html.replace(/<br\s*\/?\s*>/gi, '\n').split('\n').map(decode).filter(Boolean);
}

function parseEdition(html, url, id) {
  const title = decode((html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i) || [])[1]
    || (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1]);
  // Jaquette : covers (Blu-ray) ou dvdcovers (DVD), sinon toute image og:image du site.
  const cover = (html.match(/<meta\s+property="og:image"\s+content="(https:\/\/images\.static-bluray\.com\/movies\/[a-z]*covers\/[^"?]+)"/i) || [])[1]
    || (html.match(/<meta\s+property="og:image"\s+content="(https:\/\/images\.static-bluray\.com\/[^"?]+)"/i) || [])[1] || '';
  const video = lines(section(html, 'Video', 'Audio')).filter(v => !/^Video$/i.test(v));
  const audioSection = section(html, 'Audio', 'Subtitles');
  // Liste complète (bloc « longaudio », masqué sur la page) plutôt que l'aperçu tronqué « shortaudio ».
  const shortAudio = (audioSection.match(/<div\s+id="longaudio"[^>]*>([\s\S]*?)<\/div>/i) || audioSection.match(/<div\s+id="shortaudio"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || '';
  // Certaines fiches (DVD notamment) n'ont pas de bloc « shortaudio » : on lit la section entière.
  const more = v => /^\(?\s*(more|less)\s*\)?$/i.test(v);
  const audio = [...new Set(lines(shortAudio || audioSection).map(v => v.replace(/\(\s*(more|less)\s*\)/gi, '').trim()).filter(v => v && !/^Audio$/i.test(v) && !more(v)))];
  const subsSection = section(html, 'Subtitles', 'Discs');
  const shortSubs = (subsSection.match(/<div\s+id="longsubs"[^>]*>([\s\S]*?)<\/div>/i) || subsSection.match(/<div\s+id="shortsubs"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || '';
  const subtitles = (shortSubs ? decode(shortSubs).split(/,\s*/) : lines(subsSection).filter(v => !/^Subtitles$/i.test(v)).join(', ').split(/,\s*/)).map(v => v.replace(/\(\s*(more|less)\s*\)/gi, '').trim()).filter(v => v && !more(v));
  const packaging = lines(section(html, 'Packaging', 'Playback')).find(v => !/^Packaging$/i.test(v)) || '';
  const codec = video.find(v => /^Codec:/i.test(v))?.replace(/^Codec:\s*/i, '') || '';
  const vfield = re => (video.find(v => re.test(v)) || '').replace(/^[^:]*:\s*/, '').trim();
  const aspectRatio = vfield(/^Aspect ratio:/i), originalAspectRatio = vfield(/^Original aspect ratio:/i);
  const resolution = vfield(/^Resolution:/i), hdr = vfield(/^HDR:/i);
  if (!title || (!video.length && !audio.length && !subtitles.length)) return null;
  return { id, url, title, image: cover, parentId: (html.match(/href="https:\/\/www\.blu-ray\.com\/[^"\/]+\/(\d+)\/"\s*>\s*<h1>/i) || [])[1] || '', videoCodec: codec, video, aspectRatio, originalAspectRatio, resolution, hdr, audioTracks: audio, subtitles, packaging, source: SITE };
}

const hasFrench = list => (list || []).some(t => /french|fran[cç]ais/i.test(t));
// Autres éditions du même film (même identifiant parent) listées sur la page.
function siblingUrls(html, id, parentId, is4k) {
  const out = new Set();
  const re = /data-globalparentid="(\d+)"[^>]*data-productid="(\d+)"[^>]*href="([^"]+)"/gi;
  let m;
  while ((m = re.exec(html))) {
    if (m[1] !== parentId || m[2] === id) continue;
    const u = decodeURIComponent(m[3].replace(/^.*link\.php\?url=/, '')).replace(/[?#].*$/, '');
    if (!/^https:\/\/www\.blu-ray\.com\/movies\/[a-z0-9%._-]+\/\d+\/$/i.test(u)) continue;
    if (/-4K-Blu-ray\//i.test(u) !== is4k) continue;
    out.add(u);
  }
  return [...out].slice(0, 8);
}
async function fetchPage(url, signal) {
  const r = await fetch(url, { signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MaBluraytheque/1.0)', 'Accept': 'text/html' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return new TextDecoder('iso-8859-1').decode(await r.arrayBuffer());
}
// Fiche française sans piste française : on complète avec une autre édition française du même film.
async function fillFromSiblings(edition, html, signal) {
  if (!/\(France\)/i.test(edition.title) || hasFrench(edition.audioTracks) || !edition.parentId) return edition;
  const is4k = /-4K-Blu-ray\//i.test(edition.url);
  const slug = (edition.url.match(/\/movies\/([^/]+)\//) || [])[1] || '';
  const keyword = edition.title.replace(/\s*(4K\s*)?Blu-ray.*$/i, '').trim();
  let found = [];
  try {
    const params = new URLSearchParams({ quicksearch: '1', quicksearch_country: 'FR', quicksearch_keyword: keyword, section: 'bluraymovies' });
    const sh = await fetchPage(`${SITE}/search/?${params}`, signal);
    found = [...new Set([...sh.matchAll(/href="(?:https:\/\/www\.blu-ray\.com)?(\/movies\/([^/"]+)\/(\d+)\/)"/gi)].filter(m => m[2] === slug && m[3] !== edition.id).map(m => SITE + m[1]))];
  } catch (_) {}
  const urls = [...new Set([...found, ...siblingUrls(html, edition.id, edition.parentId, is4k)])].slice(0, 8);
  const pages = await Promise.all(urls.map(u => fetchPage(u, signal).then(h => parseEdition(h, u, (u.match(/\/(\d+)\/$/) || [])[1])).catch(() => null)));
  const best = pages.filter(e => e && e.parentId === edition.parentId && /\(France\)/i.test(e.title) && hasFrench(e.audioTracks))
    .sort((a, b) => b.audioTracks.length - a.audioTracks.length)[0];
  if (!best) return edition;
  return { ...edition, audioTracks: best.audioTracks, subtitles: best.subtitles.length > edition.subtitles.length ? best.subtitles : edition.subtitles, tracksFrom: best.url };
}

export default async function handler(req, res) {
  if (!allowRequest(req)) { res.setHeader('Cache-Control', 'no-store'); return res.status(429).json({ error: 'Trop de requêtes. Réessayez dans une minute.' }); }
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  let target;
  try {
    target = new URL(String(req.query.url || ''));
    if (target.origin !== SITE || !/^\/(movies|dvd)\/[a-z0-9%._-]+\/\d+\/?$/i.test(target.pathname)) throw new Error('Invalid URL');
  } catch (_) { return res.status(400).json({ error: 'Invalid Blu-ray.com edition URL' }); }
  const id = target.pathname.match(/\/(\d+)\/?$/)[1];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9500);
  try {
    const response = await fetch(target.toString(), { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MaBluraytheque/1.0)', 'Accept': 'text/html' } });
    if (!response.ok) return res.status(502).json({ error: `Blu-ray.com HTTP ${response.status}` });
    const html = new TextDecoder('iso-8859-1').decode(await response.arrayBuffer());
    let edition = parseEdition(html, target.toString(), id);
    if (!edition) return res.status(404).json({ error: 'Edition details unavailable' });
    try { edition = await fillFromSiblings(edition, html, controller.signal); } catch (_) {}
    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800');
    return res.status(200).json(edition);
  } catch (_) { return res.status(502).json({ error: 'Blu-ray.com unavailable' }); }
  finally { clearTimeout(timer); }
}

export { parseEdition };

