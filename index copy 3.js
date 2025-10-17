// index.js
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { getWaybackItems } = require("@vannizhang/wayback-core");

// Node 18+ já tem fetch nativo
const fetch = global.fetch;

const app = express();
app.use(cors());

/* =========================
   Config & sanity checks
   ========================= */
const PORT = Number(process.env.PORT) || 3001;

// Normaliza portal e bases, removendo barras finais
const PORTAL = (process.env.ARCGIS_PORTAL || "").replace(/\/+$/, "");
const WAYBACK_TILE_BASE = (
  process.env.WAYBACK_TILE_BASE ||
  "https://wayback.maptiles.arcgis.com"
).replace(/\/+$/, "");

// Regras de cliente para generateToken
const ARCGIS_CLIENT = (process.env.ARCGIS_CLIENT || "requestip").toLowerCase();
const ARCGIS_REFERER = process.env.ARCGIS_REFERER || "http://localhost:5173";

if (!PORTAL) {
  console.error("❌ ARCGIS_PORTAL não definido no .env");
  process.exit(1);
}
if (!process.env.ARCGIS_USERNAME || !process.env.ARCGIS_PASSWORD) {
  console.error("❌ ARCGIS_USERNAME/ARCGIS_PASSWORD ausentes no .env");
  process.exit(1);
}

// PLANET env
const PLANET_API_KEY = (process.env.PLANET_API_KEY || "").trim();
const PLANET_MOSAIC_ID = (process.env.PLANET_MOSAIC_ID || "").trim();
const PLANET_TILES_BASE = (
  process.env.PLANET_TILES_BASE || "https://tiles.planet.com/basemaps/v1/planet-tiles"
).replace(/\/+$/, "");
const PLANET_WMTS_URL = (
  process.env.PLANET_WMTS_URL || "https://api.planet.com/basemaps/v1/mosaics/wmts"
).replace(/\/+$/, "");

if (!PLANET_API_KEY) {
  console.warn("⚠️  PLANET_API_KEY não definido no .env (necessário para tiles/WMTS).");
}

console.log(`🔗 Conectando ao portal ArcGIS: ${PORTAL}`);
console.log(`🌐 Wayback Base: ${WAYBACK_TILE_BASE}`);
console.log(
  `🔐 Client: ${ARCGIS_CLIENT}${ARCGIS_CLIENT === "referer" ? ` (referer=${ARCGIS_REFERER})` : ""}`
);
console.log(`🪐 Planet Mosaic (default): ${PLANET_MOSAIC_ID || "(use ?mosaic=...)"}`);
console.log(`🧩 Planet Tiles Base: ${PLANET_TILES_BASE}`);
console.log(`🧭 Planet WMTS URL: ${PLANET_WMTS_URL}`);

/* =========================
   Token cache simples (ArcGIS)
   ========================= */
let _tokenCache = { token: null, expiresAt: 0 };

async function gerarTokenNovo() {
  const url = `${PORTAL}/sharing/rest/generateToken`;
  const params = new URLSearchParams({
    username: process.env.ARCGIS_USERNAME,
    password: process.env.ARCGIS_PASSWORD,
    client: ARCGIS_CLIENT, // requestip ou referer
    f: "json",
    expiration: String(Math.min(Math.max(Number(process.env.ARCGIS_TOKEN_MINUTES) || 30, 5), 120)),
  });
  if (ARCGIS_CLIENT === "referer") params.set("referer", ARCGIS_REFERER);

  const resp = await fetch(url, { method: "POST", body: params });
  const raw = await resp.text();
  let data;
  try { data = JSON.parse(raw); } catch {
    throw new Error(`Resposta inválida ao gerar token (não é JSON): ${raw.slice(0, 200)}...`);
  }
  if (!resp.ok || data.error) {
    const msg = data?.error?.message || `HTTP ${resp.status}`;
    throw new Error(`Erro ao gerar token: ${msg}`);
  }

  const ttlMin = Number(params.get("expiration")) || 30;
  const skewMs = 60 * 1000; // renova 1 min antes
  const expiresAt = Date.now() + ttlMin * 60 * 1000 - skewMs;
  _tokenCache = { token: data.token, expiresAt };
  return data.token;
}

async function getToken() {
  if (_tokenCache.token && Date.now() < _tokenCache.expiresAt) return _tokenCache.token;
  return gerarTokenNovo();
}

/* =========================
   Helpers
   ========================= */
function safeJsonParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}
function json(res, status, payload) {
  res.status(status).set("Cache-Control", "no-store").json(payload);
}

/* =========================
   Rotas ArcGIS
   ========================= */
app.get("/health", (req, res) => {
  return json(res, 200, {
    ok: true,
    portal: PORTAL,
    waybackBase: WAYBACK_TILE_BASE,
    tokenCached: Boolean(_tokenCache.token),
    tokenExpiresInSec: _tokenCache.token ? Math.max(0, Math.round((_tokenCache.expiresAt - Date.now()) / 1000)) : 0,
    planet: {
      wmtsUrl: PLANET_WMTS_URL,
      tilesBase: PLANET_TILES_BASE,
      hasApiKey: Boolean(PLANET_API_KEY),
      defaultMosaic: PLANET_MOSAIC_ID || null,
    },
  });
});

app.get("/features", async (req, res) => {
  try {
    const token = await getToken();
    const q = `tags:"publico" AND (type:"Map Service" OR type:"Tile Service" OR type:"Feature Service")`;
    const num = Math.min(Number(req.query.limit) || 50, 100);
    const params = new URLSearchParams({ q, f: "json", num: String(num), token });
    const searchUrl = `${PORTAL}/sharing/rest/search?${params.toString()}`;
    const resp = await fetch(searchUrl);
    const raw = await resp.text();
    if (!resp.ok) {
      console.error("❌ ArcGIS search falhou:", resp.status, raw.slice(0, 300));
      return json(res, 502, { erro: "Falha ao buscar itens no Portal", detalhes: raw });
    }
    const data = safeJsonParse(raw);
    if (!data || !Array.isArray(data.results)) {
      console.error("❌ Resposta inesperada do Portal:", raw.slice(0, 300));
      return json(res, 502, { erro: "Resposta inválida do Portal" });
    }

    const resultados = data.results.map((item) => {
      const serviceUrl = item.url || null;
      const base = serviceUrl ? serviceUrl.replace(/\/+$/, "") : null;
      let tileUrl = null, featureUrl = null;

      if (item.type === "Map Service" || item.type === "Tile Service") {
        tileUrl = base ? `${base}/tile/{z}/{y}/{x}` :
          `${PORTAL}/rest/services/${encodeURIComponent(item.title || "")}/MapServer/tile/{z}/{y}/{x}`;
      }
      if (item.type === "Feature Service") {
        featureUrl = base ? ( /\/\d+$/.test(base) ? base : `${base}/0` ) :
          `${PORTAL}/rest/services/${encodeURIComponent(item.title || "")}/FeatureServer/0`;
      }

      return {
        id: item.id,
        title: item.title,
        descricao: item.snippet,
        tipo: item.type,
        owner: item.owner,
        access: item.access,
        serviceUrl,
        tileUrl,
        featureUrl,
      };
    });

    return json(res, 200, resultados);
  } catch (err) {
    console.error("💥 Erro ao buscar features:", err);
    return json(res, 500, { erro: "Erro ao buscar features", detalhes: err.message });
  }
});

app.get("/wayback", async (req, res) => {
  try {
    const items = await getWaybackItems();
    const total = Array.isArray(items) ? items.length : 0;
    console.log(`🛰️ Wayback releases disponíveis: ${total}`);
    if (!Array.isArray(items) || total === 0) return json(res, 200, []);
    const limit = Math.min(Number(req.query.limit) || total, total);
    const resultados = items.slice(0, limit).map((item) => ({
      id: item.itemID,
      title: item.itemTitle,
      releaseDate: item.releaseDateLabel,
      releaseNum: item.releaseNum,
      tileUrl: `${WAYBACK_TILE_BASE}/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/${item.releaseNum}/{z}/{y}/{x}`,
    }));
    return json(res, 200, resultados);
  } catch (err) {
    console.error("💥 Erro ao buscar Wayback Imagery:", err);
    return json(res, 500, { erro: "Erro ao buscar Wayback Imagery", detalhes: err.message });
  }
});

/* =========================
   Rotas Planet (WMTS + Tiles + Debug)
   ========================= */
function buildUpstreamUrl({ z, x, y, ext, mosaic }) {
  const m = encodeURIComponent(mosaic || PLANET_MOSAIC_ID);
  return `${PLANET_TILES_BASE}/${m}/gmap/${z}/${x}/${y}.${ext}?api_key=${encodeURIComponent(PLANET_API_KEY)}`;
}

app.get("/planet/wmts", async (req, res) => {
  try {
    if (!PLANET_API_KEY) return res.status(400).type("text/plain").send("Faltou PLANET_API_KEY no .env");
    const url = `${PLANET_WMTS_URL}?api_key=${encodeURIComponent(PLANET_API_KEY)}`;
    console.log("📄 Planet WMTS:", url);
    const r = await fetch(url);
    const body = await r.arrayBuffer();
    if (!r.ok) {
      const text = Buffer.from(body).toString("utf8");
      return res.status(r.status).type("text/plain").send(`Upstream ${r.status} ${r.statusText}\n${text.slice(0, 1200)}`);
    }
    res.set("Content-Type", r.headers.get("content-type") || "application/xml");
    res.set("Cache-Control", "public, max-age=3600");
    return res.send(Buffer.from(body));
  } catch (err) {
    console.error("💥 Erro no proxy WMTS Planet:", err);
    return res.status(502).type("text/plain").send(`Erro no proxy WMTS Planet: ${err?.name || ""} ${err?.message || ""}`);
  }
});

// Diagnóstico de tile
app.get("/planet/debug/:z/:x/:y", async (req, res) => {
  try {
    const { z, x, y } = req.params;
    const mosaic = (req.query.mosaic || PLANET_MOSAIC_ID).trim();
    if (!PLANET_API_KEY) return res.status(400).json({ error: "Faltou PLANET_API_KEY no .env" });
    if (!mosaic) return res.status(400).json({ error: "Faltou ?mosaic= ou PLANET_MOSAIC_ID no .env" });

    const url = buildUpstreamUrl({ z, x, y, ext: "png", mosaic });
    const r = await fetch(url);
    const buf = Buffer.from(await r.arrayBuffer());
    res.status(200).json({
      upstreamUrl: url,
      ok: r.ok,
      status: r.status,
      statusText: r.statusText,
      contentType: r.headers.get("content-type"),
      contentLength: buf.length,
      sampleHex: buf.subarray(0, 32).toString("hex"),
    });
  } catch (err) {
    res.status(502).json({
      error: "Falha ao consultar a Planet",
      name: err?.name,
      message: err?.message,
      stackTop: err?.stack?.split("\n").slice(0, 2).join("\n"),
    });
  }
});

// ⚠️ AQUI está a correção: sem regex no path
app.get("/planet/tiles/:z/:x/:y.:ext", async (req, res) => {
  try {
    const { z, x, y, ext } = req.params;
    const mosaic = (req.query.mosaic || PLANET_MOSAIC_ID).trim();

    if (!PLANET_API_KEY) return res.status(400).type("text/plain").send("Faltou PLANET_API_KEY no .env");
    if (!mosaic) return res.status(400).type("text/plain").send("Faltou ?mosaic= na URL ou PLANET_MOSAIC_ID no .env");

    // valida extensão aqui (evita path-to-regexp quebrar)
    const e = (ext || "").toLowerCase();
    if (!["png", "jpg", "jpeg"].includes(e)) {
      return res.status(400).type("text/plain").send("Extensão inválida. Use .png, .jpg ou .jpeg");
    }

    const upstreamUrl = buildUpstreamUrl({ z, x, y, ext: e === "jpeg" ? "jpg" : e, mosaic });
    console.log("🛰️  Proxy Planet:", upstreamUrl);

    const upstream = await fetch(upstreamUrl);
    if (!upstream.ok) {
      const text = await upstream.text();
      return res.status(upstream.status).type("text/plain")
        .send(`Upstream ${upstream.status} ${upstream.statusText}\n${text.slice(0, 800)}`);
    }

    const ab = await upstream.arrayBuffer();
    const buf = Buffer.from(ab);
    const ct = upstream.headers.get("content-type") || (e === "png" ? "image/png" : "image/jpeg");

    res.set("Content-Type", ct);
    res.set("Cache-Control", "public, max-age=86400");
    return res.send(buf);
  } catch (err) {
    console.error("💥 Erro no proxy Planet:", err);
    return res.status(502).type("text/plain").send(`Erro no proxy Planet: ${err?.name || ""} ${err?.message || ""}`);
  }
});

/* =========================
   Start server
   ========================= */
app.listen(PORT, () => {
  console.log(`🚀 API rodando em http://localhost:${PORT}`);
  console.log(`   WMTS Planet:  http://localhost:${PORT}/planet/wmts`);
  console.log(
    `   Tile Planet:  http://localhost:${PORT}/planet/tiles/7/46/69.png${PLANET_MOSAIC_ID ? "" : "?mosaic=global_monthly_2016_08_mosaic"}`
  );
  console.log(`   Debug tile:   http://localhost:${PORT}/planet/debug/7/46/69`);
});
