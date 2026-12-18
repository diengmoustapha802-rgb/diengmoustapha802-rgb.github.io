// Génère catalogue-site.json : la liste légère que la boutique charge d'un seul coup.
// Les photos enregistrées dans la base (espace gérant) deviennent de petits fichiers dans photos/.
// Lancé automatiquement par .github/workflows/catalogue-site.yml — ne rien modifier ici normalement.
import fs from "node:fs";
import crypto from "node:crypto";

const BASE = process.env.BASE_PRODUITS || "https://firestore.googleapis.com/v1/projects/flashboutique-6c/databases/(default)/documents/produits";
const WOO = process.env.BASE_WOO || "https://infinitech.sn/wp-json/wc/store/v1/products";
const SORTIE = "catalogue-site.json", DOSSIER = "photos";
let sharp = null;
try { sharp = (await import("sharp")).default; } catch { console.warn("sharp absent : pas de vignettes"); }

const pause = ms => new Promise(r => setTimeout(r, ms));
async function getJSON(url) {
  let err;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "MyFlash-catalogue/1.0", Accept: "application/json" }, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    } catch (e) { err = e; await pause(3000 * (i + 1)); }
  }
  throw err;
}
const fv = v => !v ? undefined : "stringValue" in v ? v.stringValue : "integerValue" in v ? +v.integerValue : "doubleValue" in v ? +v.doubleValue : "booleanValue" in v ? v.booleanValue : "arrayValue" in v ? (v.arrayValue.values || []).map(fv) : "mapValue" in v ? Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, y]) => [k, fv(y)])) : null;

const utiles = new Set();
const EXT = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp" };
async function photo(u) {
  const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(u || "");
  if (!m) return { url: u, mini: "" };
  if (!EXT[m[1]]) return { url: "", mini: "" };
  const buf = Buffer.from(m[2], "base64"), h = crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16);
  const url = `${DOSSIER}/${h}.${EXT[m[1]]}`, mini = `${DOSSIER}/${h}-s.webp`;
  if (!fs.existsSync(url)) fs.writeFileSync(url, buf);
  utiles.add(url);
  if (sharp && !fs.existsSync(mini)) {
    try { await sharp(buf).rotate().resize({ width: 420, withoutEnlargement: true }).webp({ quality: 74 }).toFile(mini); } catch (e) { console.warn("Vignette impossible", h, e.message); }
  }
  const ok = fs.existsSync(mini); if (ok) utiles.add(mini);
  return { url, mini: ok ? mini : "" };
}

const debut = new Date().toISOString();
let total = 0, depuis = "";
async function gerant() {
  const out = []; let jeton = "";
  do {
    const j = await getJSON(BASE + "?pageSize=20" + (jeton ? "&pageToken=" + encodeURIComponent(jeton) : ""));
    for (const d of j.documents || []) {
      total++; if (d.updateTime > depuis && d.updateTime < debut) depuis = d.updateTime;
      const x = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, fv(v)]));
      if (x.masque) continue; // un produit masqué n'est jamais publié
      const ph = [];
      for (const u of [x.image, ...(Array.isArray(x.autresImages) ? x.autresImages : [])].filter(Boolean)) ph.push(await photo(u));
      const bons = ph.filter(p => p.url);
      out.push({
        id: d.name.split("/").pop(), u: d.updateTime, t: d.createTime, b: x.marque || "", n: x.nom || "", p: +x.prix || 0, o: +x.ancienPrix || 0,
        c: x.categories || [], v: !!x.vedette, img: bons[0]?.url || "", imgs: bons.map(p => p.url), sz: bons.filter(p => p.mini).map(p => [p.url, p.mini, p.url]),
        d: x.description || "", r: x.etat === "reconditionne", col: Array.isArray(x.couleurs) ? x.couleurs : [], h: false
      });
    }
    jeton = j.nextPageToken || "";
  } while (jeton);
  return out;
}

// Les deux requêtes rapides utilisées par la boutique sont-elles autorisées par la base ?
async function testRapide() {
  const poste = async (a, corps) => {
    const r = await fetch(BASE.replace(/\/produits$/, ":" + a), { method: "POST", body: JSON.stringify(corps) });
    if (!r.ok) throw new Error(a + " HTTP " + r.status); return r.json();
  };
  const from = [{ collectionId: "produits" }];
  try {
    const l = await poste("runQuery", { structuredQuery: { from, select: { fields: [{ fieldPath: "nom" }] }, where: { fieldFilter: { field: { fieldPath: "maj" }, op: "GREATER_THAN", value: { timestampValue: depuis } } } } });
    const n = await poste("runAggregationQuery", { structuredAggregationQuery: { structuredQuery: { from }, aggregations: [{ alias: "n", count: {} }] } });
    console.log("Vérification rapide possible :", l.filter(x => x.document).length, "changement(s),", n[0].result.aggregateFields.n.integerValue, "produits");
    return Number.isFinite(+n[0].result.aggregateFields.n.integerValue);
  } catch (e) { console.warn("Vérification rapide impossible :", e.message); return false; }
}

// Catalogue Infinitech : seulement les champs utiles ; le site les met en forme lui-même (deWoo)
async function infinitech() {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const l = await getJSON(`${WOO}?per_page=100&page=${page}`);
    all.push(...l); if (l.length < 100) break;
  }
  return all.filter(x => x.is_in_stock !== false && x.prices).map(x => ({
    slug: x.slug, name: x.name, short_description: x.short_description, description: x.description,
    prices: { price: x.prices.price, regular_price: x.prices.regular_price, currency_minor_unit: x.prices.currency_minor_unit },
    images: (x.images || []).slice(0, 8).map(i => ({ src: i.src, thumbnail: i.thumbnail, srcset: i.srcset }))
  }));
}

fs.mkdirSync(DOSSIER, { recursive: true });
let avant = {}; try { avant = JSON.parse(fs.readFileSync(SORTIE, "utf8")); } catch { }
const [a, b] = await Promise.allSettled([gerant(), infinitech()]);
if (a.status === "rejected" || !a.value.length) { console.error("Espace gérant indisponible : liste non modifiée.", a.reason?.message || ""); process.exit(1); }
if (b.status === "rejected") console.warn("Infinitech indisponible, on garde la liste précédente :", b.reason.message);
const woo = b.status === "fulfilled" && b.value.length ? b.value : avant.woo || [];
a.value.sort((x, y) => x.id < y.id ? -1 : 1);
fs.writeFileSync(SORTIE, JSON.stringify({ depuis, total, rapide: await testRapide(), mine: a.value, woo }));
for (const f of fs.readdirSync(DOSSIER)) if (!utiles.has(`${DOSSIER}/${f}`)) fs.unlinkSync(`${DOSSIER}/${f}`);
console.log(`${a.value.length} produits gérant, ${woo.length} produits Infinitech, ${utiles.size} fichiers photo, liste de ${Math.round(fs.statSync(SORTIE).size / 1024)} Ko`);
