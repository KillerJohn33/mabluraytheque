const UPC_ENDPOINT = 'https://api.upcitemdb.com/prod/trial/lookup';
const BNF_ENDPOINT = 'https://catalogue.bnf.fr/api/SRU';
const GO_UPC_ENDPOINT = 'https://go-upc.com/api/v1/code/';
const BLURAY_SITE = 'https://www.blu-ray.com';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

export const config = { maxDuration: 20 };

const rateBuckets = new Map();

function allowRequest(req, limit = 120, windowMs = 60000) {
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

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function decodeXml(value = '') {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}

async function lookupUpcItemDb(code) {
  const response = await fetchWithTimeout(`${UPC_ENDPOINT}?upc=${encodeURIComponent(code)}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'MaBluraytheque/1.0' }
  });
  if (!response.ok) return null;
  const data = await response.json();
  const item = Array.isArray(data.items) ? data.items[0] : null;
  if (!item) return null;
  return {
    title: item.title || '',
    description: item.description || '',
    brand: item.brand || '',
    category: item.category || '',
    offerTitles: Array.isArray(item.offers) ? item.offers.map(offer => offer && offer.title).filter(Boolean).slice(0, 8) : [],
    source: 'UPCitemdb'
  };
}

async function lookupBnf(code) {
  const params = new URLSearchParams({
    version: '1.2',
    operation: 'searchRetrieve',
    query: `bib.ean all "${code}"`,
    recordSchema: 'dublincore',
    maximumRecords: '3'
  });
  const response = await fetchWithTimeout(`${BNF_ENDPOINT}?${params}`, {
    headers: { Accept: 'application/xml,text/xml', 'User-Agent': 'MaBluraytheque/1.0' }
  });
  if (!response.ok) return null;
  const xml = await response.text();
  const recordCount = Number((xml.match(/<srw:numberOfRecords>(\d+)<\/srw:numberOfRecords>/i) || [])[1] || 0);
  const title = decodeXml((xml.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i) || [])[1] || '').replace(/<[^>]+>/g, '').trim();
  if (!recordCount || !title) return null;
  const publisher = decodeXml((xml.match(/<dc:publisher[^>]*>([\s\S]*?)<\/dc:publisher>/i) || [])[1] || '').replace(/<[^>]+>/g, '').trim();
  const format = decodeXml((xml.match(/<dc:format[^>]*>([\s\S]*?)<\/dc:format>/i) || [])[1] || '').replace(/<[^>]+>/g, '').trim();
  return { title, description: format, brand: publisher, category: 'Vidéo', offerTitles: [], source: 'BnF' };
}

// Blu-ray.com : la recherche par code-barres ouvre directement la fiche de l'édition,
// qui donne le titre, l'année et l'identifiant IMDb (identification exacte du film).
async function blurayHtml(url) {
  const response = await fetchWithTimeout(url, { headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html', 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8' } }, 8000);
  if (!response.ok) return null;
  return { url: response.url, html: new TextDecoder('iso-8859-1').decode(await response.arrayBuffer()) };
}

function blurayProduct(page) {
  const { html, url } = page;
  const h1 = decodeXml((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '').replace(/<[^>]+>/g, '').trim();
  const pageTitle = decodeXml((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '').trim();
  const imdbId = (html.match(/imdb\.com\/title\/(tt\d{5,10})/i) || [])[1] || '';
  if (!h1 || !/\/(movies|dvd)\/[^/]+\/\d+\/?$/i.test(url)) return null;
  const title = h1.replace(/\s+(4K\s+)?(\+\s*3D\s+)?(Blu-ray|DVD)(\s+3D)?$/i, '').replace(/\s+4K$/i, '').trim();
  return { title, description: pageTitle, brand: '', category: 'Vidéo', offerTitles: [pageTitle].filter(Boolean), imdbId, url, source: 'Blu-ray.com' };
}

async function lookupBluray(code) {
  for (const section of ['bluraymovies', 'dvdmovies']) {
    const params = new URLSearchParams({ quicksearch: '1', quicksearch_country: 'all', quicksearch_keyword: code, section });
    const page = await blurayHtml(`${BLURAY_SITE}/search/?${params}`).catch(() => null);
    if (!page) continue;
    const product = blurayProduct(page);
    if (product) return product;
  }
  return null;
}

async function lookupGoUpc(code) {
  const key = process.env.GO_UPC_API_KEY;
  if (!key) return null;
  const response = await fetchWithTimeout(`${GO_UPC_ENDPOINT}${code}`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${key}` }
  });
  if (!response.ok) return null;
  const data = await response.json();
  const product = data?.product;
  if (!product?.name) return null;
  return {
    title: product.name,
    description: product.description || '',
    brand: product.brand || '',
    category: product.category || '',
    offerTitles: [],
    source: 'Go-UPC'
  };
}

export default async function handler(req, res) {
  if (!allowRequest(req)) { res.setHeader('Cache-Control', 'no-store'); return res.status(429).json({ error: 'Trop de requêtes. Réessayez dans une minute.' }); }
  if (req.method !== 'GET') return res.status(405).json({ error: 'Méthode non autorisée.' });
  const code = String(req.query.code || '').replace(/\D/g, '');
  if (!/^\d{8,14}$/.test(code)) return res.status(400).json({ error: 'Code-barres invalide.' });

  try {
    const firstProduct = promise => promise.then(product => {
      if (!product) throw new Error('Produit absent');
      return product;
    });
    let product = null;
    if (req.query.source === 'go-upc') {
      product = await lookupGoUpc(code).catch(() => null);
    } else {
      try {
        // Blu-ray.com d'abord (identification exacte) ; les catalogues génériques en secours.
        const bluray = lookupBluray(code).catch(() => null);
        const others = Promise.any([firstProduct(lookupBnf(code)), firstProduct(lookupUpcItemDb(code))]).catch(() => null);
        product = await bluray;
        if (!product) product = await others;
      } catch (_) {
        // Les deux catalogues gratuits ne connaissent pas cet EAN.
      }
      if (!product) product = await lookupGoUpc(code).catch(() => null);
    }

    if (!product) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ found: false, code });
    }
    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800');
    return res.status(200).json({ found: true, code, product });
  } catch (error) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'Catalogues produit inaccessibles.' });
  }
}
