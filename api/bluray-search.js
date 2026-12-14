import { parseEdition } from './bluray-edition.js';

// Recherche automatique de la fiche Blu-ray.com d'une édition.
// - mode code  : recherche par code-barres ; seule une fiche qui contient ce code est retenue.
// - mode title : recherche par titre parmi les éditions françaises ; la fiche doit citer l'année du film.
const SITE = 'https://www.blu-ray.com';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36', Accept: 'text/html', 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8' };

export const config = { maxDuration: 20 };

const rateBuckets = new Map();
function allowRequest(req, limit = 30, windowMs = 60000) {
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

async function fetchHtml(url, timeoutMs = 6000) {
  return (await fetchPage(url, timeoutMs)).html;
}

// Page et adresse finale (une recherche par code-barres redirige directement vers la fiche).
async function fetchPage(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: HEADERS });
    if (!response.ok) return { html: '', url: response.url };
    return { html: new TextDecoder('iso-8859-1').decode(await response.arrayBuffer()), url: response.url };
  } catch (_) {
    return { html: '', url };
  } finally {
    clearTimeout(timer);
  }
}

// Liens de fiches d'édition présents dans une page de résultats.
function editionLinks(html) {
  const links = new Set();
  const pattern = /href="((?:https?:\/\/www\.blu-ray\.com)?\/(?:movies|dvd)\/[A-Za-z0-9%._-]+\/\d+\/?)"/gi;
  let match;
  while ((match = pattern.exec(html))) {
    const path = match[1].replace(/^https?:\/\/www\.blu-ray\.com/i, '');
    links.add(`${SITE}${path.endsWith('/') ? path : path + '/'}`);
  }
  return [...links];
}

function searchUrl(keyword, country, dvd = false) {
  const params = new URLSearchParams({ quicksearch: '1', quicksearch_country: country, quicksearch_keyword: keyword, section: dvd ? 'dvdmovies' : 'bluraymovies' });
  return `${SITE}/search/?${params}`;
}

async function loadEdition(url) {
  const html = await fetchHtml(url);
  if (!html) return null;
  const id = url.match(/\/(\d+)\/$/)?.[1] || '';
  const edition = parseEdition(html, url, id);
  return edition ? { edition, html } : null;
}

function barcodeVariants(code) {
  const digits = String(code || '').replace(/\D/g, '');
  const variants = new Set([digits]);
  if (digits.length === 13 && digits.startsWith('0')) variants.add(digits.slice(1));
  if (digits.length === 12) variants.add('0' + digits);
  return [...variants].filter(v => v.length >= 8);
}

async function searchByCode(code, dvd = false) {
  const variants = barcodeVariants(code);
  if (!variants.length) return null;
  // Blu-ray.com cherche le code exact : seule une fiche ouverte directement est fiable
  // (sinon la page de recherche ne contient que des liens sans rapport).
  for (const section of dvd ? [true] : [false, true]) {
    const page = await fetchPage(searchUrl(variants[0], 'all', section));
    const direct = page.url.match(/\/(?:movies|dvd)\/[^/]+\/(\d+)\/?$/);
    if (direct && page.html) {
      const edition = parseEdition(page.html, page.url.endsWith('/') ? page.url : page.url + '/', direct[1]);
      if (edition) return { ...edition, match: 'barcode' };
    }
  }
  return null;
}

const normalize = value => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

async function searchByTitle(titles, year, wants4k, dvd = false) {
  for (const title of titles) {
    const links = editionLinks(await fetchHtml(searchUrl(title, 'FR', dvd))).filter(link => dvd === /\/dvd\//i.test(link));
    if (!links.length) continue;
    // Préférer le format demandé (4K ou Blu-ray classique) d'après l'adresse de la fiche.
    const ranked = links.slice(0, 8).sort((a, b) => Number(/4k/i.test(b) === wants4k) - Number(/4k/i.test(a) === wants4k)).slice(0, 3);
    const pages = await Promise.all(ranked.map(loadEdition));
    const words = normalize(title).split(' ').filter(w => w.length > 2);
    const found = pages.find(page => {
      if (!page) return false;
      if (year && !page.html.includes(String(year))) return false;
      const pageTitle = normalize(page.edition.title);
      return !words.length || words.every(w => pageTitle.includes(w));
    });
    if (found) return { ...found.edition, match: 'title' };
  }
  return null;
}

export default async function handler(req, res) {
  if (!allowRequest(req)) { res.setHeader('Cache-Control', 'no-store'); return res.status(429).json({ error: 'Trop de requêtes. Réessayez dans une minute.' }); }
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const mode = String(req.query.mode || 'code');
  try {
    let edition = null;
    if (mode === 'code') {
      const code = String(req.query.code || '').replace(/\D/g, '');
      if (!/^\d{8,14}$/.test(code)) return res.status(400).json({ error: 'Invalid barcode' });
      edition = await searchByCode(code, String(req.query.format || '') === 'dvd');
    } else if (mode === 'title') {
      const titles = [req.query.title, req.query.originalTitle].map(t => String(t || '').trim().slice(0, 120)).filter(Boolean);
      const unique = [...new Set(titles)];
      if (!unique.length) return res.status(400).json({ error: 'Missing title' });
      const year = /^\d{4}$/.test(String(req.query.year || '')) ? String(req.query.year) : '';
      const format = String(req.query.format || '');
      edition = await searchByTitle(unique, year, format === '4k', format === 'dvd');
    } else {
      return res.status(400).json({ error: 'Invalid mode' });
    }
    if (!edition) { res.setHeader('Cache-Control', 's-maxage=21600'); return res.status(200).json({ found: false }); }
    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800');
    return res.status(200).json({ found: true, ...edition });
  } catch (_) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'Blu-ray.com unavailable' });
  }
}
