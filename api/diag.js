export const config = { maxDuration: 30 };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
export default async function handler(req, res) {
  const c = String(req.query.code || '3701432036397');
  const urls = {
    dvdfrSearch: `https://www.dvdfr.com/listeliv.php?base=dvd&mots_recherche=${c}&form_recherche_avancee=ok`,
    dvdfrApi: `https://www.dvdfr.com/api/search.php?gencode=${c}`,
    upc: `https://api.upcitemdb.com/prod/trial/lookup?upc=${c}`,
    bnf: `https://catalogue.bnf.fr/api/SRU?version=1.2&operation=searchRetrieve&query=bib.ean%20all%20%22${c}%22&recordSchema=dublincore&maximumRecords=1`,
    bluray: `https://www.blu-ray.com/search/?quicksearch=1&quicksearch_country=all&quicksearch_keyword=${c}&section=bluraymovies`,
    off: `https://world.openfoodfacts.org/api/v2/product/${c}.json`,
    obf: `https://world.openbeautyfacts.org/api/v2/product/${c}.json`,
    opf: `https://world.openproductsfacts.org/api/v2/product/${c}.json`
  };
  const out = {};
  await Promise.all(Object.entries(urls).map(async ([k, u]) => {
    const t = Date.now();
    try { const r = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9' }, signal: AbortSignal.timeout(9000) }); const tx = await r.text(); out[k] = { s: r.status, ms: Date.now() - t, len: tx.length, head: tx.slice(0, 700) }; }
    catch (e) { out[k] = { err: String(e), ms: Date.now() - t }; }
  }));
  res.status(200).json(out);
}
