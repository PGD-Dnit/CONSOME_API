// index.js
require("dotenv").config();
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const express = require("express");
const cors = require("cors");
const fetch = (...args) =>
  import("node-fetch").then(({ default: fetch }) => fetch(...args));
const { getWaybackItems } = require("@vannizhang/wayback-core");

const app = express();
app.use(cors());

/* =========================
   Config & sanity checks
   ========================= */
const PORT = Number(process.env.PORT) || 3001;

const PORTAL = (process.env.ARCGIS_PORTAL || "").replace(/\/+$/, "");
const WAYBACK_TILE_BASE = (process.env.WAYBACK_TILE_BASE ||
  "https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile"
).replace(/\/+$/, "");

// ArcGIS token config
const ARCGIS_CLIENT = (process.env.ARCGIS_CLIENT || "requestip").toLowerCase();
const ARCGIS_REFERER = process.env.ARCGIS_REFERER || "http://localhost:5173";

// Planet config
const PLANET_API_KEY = process.env.PLANET_API_KEY || "";
const PLANET_MOSAIC_DEFAULT = process.env.PLANET_MOSAIC_ID || "";
const PLANET_TILES_BASE = (process.env.PLANET_TILES_BASE ||
  "https://tiles.planet.com/basemaps/v1/planet-tiles"
).replace(/\/+$/, "");
const PLANET_WMTS_URL = (process.env.PLANET_WMTS_URL ||
  "https://api.planet.com/basemaps/v1/mosaics/wmts"
).replace(/\/+$/, "");
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");

if (!PORTAL) {
  console.error("❌ ARCGIS_PORTAL não definido no .env");
  process.exit(1);
}
if (!process.env.ARCGIS_USERNAME || !process.env.ARCGIS_PASSWORD) {
  console.error("❌ ARCGIS_USERNAME/ARCGIS_PASSWORD ausentes no .env");
  process.exit(1);
}
if (!PLANET_API_KEY) {
  console.error("❌ PLANET_API_KEY ausente no .env");
  process.exit(1);
}

console.log(`🔗 Conectando ao portal ArcGIS: ${PORTAL}`);
console.log(`🌐 Wayback Base: ${WAYBACK_TILE_BASE}`);
console.log(
  `🔐 Client: ${ARCGIS_CLIENT}${
    ARCGIS_CLIENT === "referer" ? ` (referer=${ARCGIS_REFERER})` : ""
  }`
);
console.log(
  `🪐 Planet Mosaic (default): ${
    PLANET_MOSAIC_DEFAULT || "(defina PLANET_MOSAIC_ID ou use ?mosaic=...)"
  }`
);
console.log(`🧩 Planet Tiles Base: ${PLANET_TILES_BASE}`);
console.log(`🧭 Planet WMTS URL: ${PLANET_WMTS_URL}`);
console.log(`🌍 PUBLIC_BASE_URL: ${PUBLIC_BASE_URL}`);

/* =========================
   Token cache simples (ArcGIS)
   ========================= */
let _tokenCache = { token: null, expiresAt: 0 };

async function gerarTokenNovo() {
  const url = `${PORTAL}/sharing/rest/generateToken`;
  const expiration = Math.min(
    Math.max(Number(process.env.ARCGIS_TOKEN_MINUTES) || 30, 5),
    120
  );

  const params = new URLSearchParams({
    username: process.env.ARCGIS_USERNAME,
    password: process.env.ARCGIS_PASSWORD,
    client: ARCGIS_CLIENT,
    f: "json",
    expiration: String(expiration),
  });
  if (ARCGIS_CLIENT === "referer") {
    params.set("referer", ARCGIS_REFERER);
  }

  const resp = await fetch(url, { method: "POST", body: params });
  const raw = await resp.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Resposta inválida ao gerar token: ${raw.slice(0, 200)}...`);
  }
  if (!resp.ok || data.error) {
    const msg = data?.error?.message || `HTTP ${resp.status}`;
    throw new Error(`Erro ao gerar token: ${msg}`);
  }

  const skewMs = 60 * 1000;
  _tokenCache = {
    token: data.token,
    expiresAt: Date.now() + expiration * 60 * 1000 - skewMs,
  };
  return data.token;
}
async function getToken() {
  if (_tokenCache.token && Date.now() < _tokenCache.expiresAt)
    return _tokenCache.token;
  return gerarTokenNovo();
}

/* =========================
   Helpers
   ========================= */
function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
function json(res, status, payload) {
  res.status(status).set("Cache-Control", "no-store").json(payload);
}
function sanitizeMosaic(id) {
  return (id || "").toString().trim();
}

/* =========================
   Rotas
   ========================= */

// Saúde
app.get("/health", (req, res) => {
  return json(res, 200, {
    ok: true,
    portal: PORTAL,
    waybackBase: WAYBACK_TILE_BASE,
    planetTilesBase: PLANET_TILES_BASE,
    planetWMTS: PLANET_WMTS_URL,
    planetMosaicDefault: PLANET_MOSAIC_DEFAULT || null,
    tokenCached: Boolean(_tokenCache.token),
    tokenExpiresInSec: _tokenCache.token
      ? Math.max(0, Math.round((_tokenCache.expiresAt - Date.now()) / 1000))
      : 0,
  });
});

// Busca Feature/Map/Tile Services no Portal
app.get("/features", async (req, res) => {
  try {
    const token = await getToken();
    //const q = `tags:"publico" AND (type:"Map Service" OR type:"Tile Service" OR type:"Feature Service")`;
    const q = `(tags:"Publico") AND (type:"Feature Service")`;
    const num = Math.min(Number(req.query.limit) || 50, 100);
    const params = new URLSearchParams({ q, f: "json", num: String(num), token });

    const searchUrl = `${PORTAL}/sharing/rest/search?${params.toString()}`;//montar a URL de busca com query string
    console.log("searchUrl:",searchUrl);
    console.log("🔎 /features params:", Object.fromEntries(params.entries()));
    console.log("🔎 /features URL:", searchUrl);

    const resp = await fetch(searchUrl);//chamar a URL
    const raw = await resp.text();//ler o corpo da resposta como texto bruto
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
        tileUrl = base
          ? `${base}/tile/{z}/{y}/{x}`
          : `${PORTAL}/rest/services/${encodeURIComponent(item.title || "")}/MapServer/tile/{z}/{y}/{x}`;
      }
      if (item.type === "Feature Service") {
        featureUrl = base
          ? (/\/\d+$/.test(base) ? base : `${base}/0`)
          : `${PORTAL}/rest/services/${encodeURIComponent(item.title || "")}/FeatureServer/0`;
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

// Lista camadas de Oriented Imagery (Image 360)
app.get("/oriented-imagery", async (req, res) => {
  try {
    const token = await getToken();

    // Filtra por tipo "Oriented Imagery Layer"
    // e, opcionalmente, por tags (ajuste conforme sua taxonomia)
    const q = `(tags:"360") AND type:"Feature Service"`;

    const num = Math.min(Number(req.query.limit) || 50, 100);

    const params = new URLSearchParams({
      q,
      f: "json",
      num: String(num),
      token,
    });

    const searchUrl = `${PORTAL}/sharing/rest/search?${params.toString()}`;
    console.log("🔎 /oriented-imagery params:", Object.fromEntries(params.entries()));
    console.log("🔎 /oriented-imagery URL:", searchUrl);

    const resp = await fetch(searchUrl);
    const raw = await resp.text();

    if (!resp.ok) {
      console.error("❌ ArcGIS search falhou (/oriented-imagery):", resp.status, raw.slice(0, 300));
      return json(res, 502, {
        erro: "Falha ao buscar camadas Oriented Imagery no Portal",
        detalhes: raw,
      });
    }

    const data = safeJsonParse(raw);
    if (!data || !Array.isArray(data.results)) {
      console.error("❌ Resposta inesperada do Portal (/oriented-imagery):", raw.slice(0, 300));
      return json(res, 502, { erro: "Resposta inválida do Portal" });
    }

    const resultados = data.results.map((item) => {
      const portalItemId = item.id;
      const serviceUrl = item.url || null;

      // thumbnail do item no Portal (se existir)
      const thumbnailUrl = item.thumbnail
        ? `${PORTAL}/sharing/rest/content/items/${portalItemId}/info/${item.thumbnail}`
        : null;

      // URL “humana” pra abrir o item no Portal (caso queira no front)
      const portalItemUrl = `${PORTAL}/home/item.html?id=${portalItemId}`;

      return {
        id: portalItemId,
        title: item.title,
        descricao: item.snippet,
        tipo: item.type,          // deve ser "Oriented Imagery Layer"
        owner: item.owner,
        access: item.access,
        serviceUrl,               // URL do serviço OIV
        portalItemUrl,            // link pra abrir no Portal
        thumbnailUrl,             // ícone/preview da camada
      };
    });

    return json(res, 200, resultados);
  } catch (err) {
    console.error("💥 Erro ao buscar oriented imagery:", err);
    return json(res, 500, {
      erro: "Erro ao buscar camadas Oriented Imagery",
      detalhes: err.message,
    });
  }
});


// Wayback Imagery → releases com template XYZ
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
      tileUrl: `${WAYBACK_TILE_BASE}/${item.releaseNum}/{z}/{y}/{x}`,
    }));
    return json(res, 200, resultados);
  } catch (err) {
    console.error("💥 Erro ao buscar Wayback Imagery:", err);
    return json(res, 500, { erro: "Erro ao buscar Wayback Imagery", detalhes: err.message });
  }
});

/* =========================
   PLANET — tiles proxy (XYZ)
   ========================= */

// Proxy de tiles: /planet/tiles/:z/:x/:y.png[?mosaic=<id>]
app.get("/planet/tiles/:z/:x/:y.:ext", async (req, res) => {
  try {
    const z = Number(req.params.z);
    const x = Number(req.params.x);
    const y = Number(req.params.y);
    const extRaw = String(req.params.ext || "png").toLowerCase();
    const ext = extRaw === "jpeg" ? "jpg" : extRaw;

    if (!Number.isFinite(z) || !Number.isFinite(x) || !Number.isFinite(y)) {
      return json(res, 400, { error: "parâmetros z/x/y inválidos" });
    }
    if (!["png", "jpg"].includes(ext)) {
      return json(res, 400, { error: "extensão inválida (use png ou jpg/jpeg)" });
    }

    const mosaic = sanitizeMosaic(req.query.mosaic || PLANET_MOSAIC_DEFAULT);
    if (!mosaic) {
      return json(res, 400, { error: "mosaic id ausente; use ?mosaic=<id> ou configure PLANET_MOSAIC_ID" });
    }

    const upstreamUrl =
      `${PLANET_TILES_BASE}/${encodeURIComponent(mosaic)}/gmap/${z}/${x}/${y}.${ext}` +
      `?api_key=${encodeURIComponent(PLANET_API_KEY)}`;

    const planetResp = await fetch(upstreamUrl);

    res.status(planetResp.status);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", planetResp.headers.get("cache-control") || "public, max-age=86400");
    res.setHeader("Content-Type", planetResp.headers.get("content-type") || `image/${ext}`);

    if (!planetResp.ok) {
      const body = await planetResp.text();
      return res.end(body);
    }
    planetResp.body.pipe(res);
  } catch (err) {
    console.error("💥 Erro no proxy de tiles:", err);
    return json(res, 500, { error: "Erro no proxy de tiles", detail: err.message });
  }
});

/* =========================
   PLANET — modo diagnóstico (JSON)
   ========================= */
app.get("/planet/debug/:z/:x/:y", async (req, res) => {
  try {
    const z = Number(req.params.z);
    const x = Number(req.params.x);
    const y = Number(req.params.y);
    const ext =
      (req.query.ext || "png").toString().toLowerCase() === "jpeg" ? "jpg" : (req.query.ext || "png");

    if (!Number.isFinite(z) || !Number.isFinite(x) || !Number.isFinite(y)) {
      return json(res, 400, { error: "parâmetros z/x/y inválidos" });
    }
    if (!["png", "jpg"].includes(ext)) {
      return json(res, 400, { error: "ext inválida (png|jpg|jpeg)" });
    }

    const mosaic = sanitizeMosaic(req.query.mosaic || PLANET_MOSAIC_DEFAULT);
    if (!mosaic) {
      return json(res, 400, { error: "mosaic id ausente; use ?mosaic=<id> ou configure PLANET_MOSAIC_ID" });
    }

    const upstreamUrl =
      `${PLANET_TILES_BASE}/${encodeURIComponent(mosaic)}/gmap/${z}/${x}/${y}.${ext}` +
      `?api_key=${encodeURIComponent(PLANET_API_KEY)}`;

    const r = await fetch(upstreamUrl);
    const ab = await r.arrayBuffer();
    const buf = Buffer.from(ab);

    return json(res, 200, {
      upstreamUrl,
      ok: r.ok,
      status: r.status,
      statusText: r.statusText,
      headers: {
        "content-type": r.headers.get("content-type"),
        "cache-control": r.headers.get("cache-control"),
      },
      contentLength: buf.length,
      sampleHex: buf.subarray(0, 32).toString("hex"),
    });
  } catch (err) {
    console.error("💥 Erro no debug de tiles:", err);
    return json(res, 500, { error: "Erro no debug de tiles", detail: err.message });
  }
});

/* =========================
   PLANET — proxy WMTS (GetCapabilities)
   ========================= */
app.get("/planet/wmts", async (req, res) => {
  try {
    const wmtsUrl = `${PLANET_WMTS_URL}?api_key=${encodeURIComponent(PLANET_API_KEY)}`;
    const upstream = await fetch(wmtsUrl);
    const xml = await upstream.text();

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/xml");
    res.status(upstream.status).send(xml);
  } catch (err) {
    console.error("💥 Erro no proxy WMTS Planet:", err);
    res.status(500).type("text/plain").send("Erro no proxy WMTS Planet");
  }
});

/* =========================
   PLANET — lista de mosaics (SEGURA)
   retorna tileUrl do SEU PROXY e (quando possível) captured + bbox
   ========================= */
app.get("/planet/mosaics", async (req, res) => {
  try {
    const apiKey = PLANET_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ erro: "PLANET_API_KEY ausente no .env" });
    }

    const url = `${PLANET_WMTS_URL}?api_key=${encodeURIComponent(apiKey)}`;
    console.log("##############teste url mosaics: ", url);
    const r = await fetch(url, { method: "GET" });
    const xml = await r.text();

    if (!r.ok) {
      return res
        .status(r.status)
        .json({ erro: "Falha ao obter WMTS", status: r.status, corpo: xml.slice(0, 400) });
    }

    // ---- helpers locais ----
    const buildProxyTemplate = (mosaicId, ext = "png") =>
      `${PUBLIC_BASE_URL}/planet/tiles/{z}/{x}/{y}.${ext}?mosaic=${encodeURIComponent(mosaicId)}`;

    const extractCaptured = (id) => {
      const m = /global_monthly_(\d{4})_(\d{2})_mosaic/i.exec(id);
      return m ? `${m[1]}-${m[2]}` : undefined;
    };

    const extractBBox = (layerXml) => {
      // WGS84BoundingBox (ows:LowerCorner / ows:UpperCorner)
      const lower = (layerXml.match(/<ows:LowerCorner>([\s\S]*?)<\/ows:LowerCorner>/) || [])[1];
      const upper = (layerXml.match(/<ows:UpperCorner>([\s\S]*?)<\/ows:UpperCorner>/) || [])[1];
      if (!lower || !upper) return undefined;
      const [minX, minY] = lower.trim().split(/\s+/).map(Number);
      const [maxX, maxY] = upper.trim().split(/\s+/).map(Number);
      if ([minX, minY, maxX, maxY].some((v) => !Number.isFinite(v))) return undefined;
      return [minX, minY, maxX, maxY];
    };

    const layers = [];
    const layerRegex = /<Layer>([\s\S]*?)<\/Layer>/g;
    let m;
    while ((m = layerRegex.exec(xml)) !== null) {
      const layerXml = m[1];

      const title = (layerXml.match(/<ows:Title>([\s\S]*?)<\/ows:Title>/) || [])[1]?.trim() || null;
      const id = (layerXml.match(/<ows:Identifier>([\s\S]*?)<\/ows:Identifier>/) || [])[1]?.trim() || null;
      const format = (layerXml.match(/<Format>([\s\S]*?)<\/Format>/) || [])[1]?.trim() || null;

      if (!id) continue;

      const ext = /png/i.test(format || "") ? "png" : "jpg";
      const bbox = extractBBox(layerXml);
      const captured = extractCaptured(id);

      layers.push({
        id,
        title: title || id,
        format: format || "image/png",
        // IMPORTANTE: template do PROXY (sem api_key no front)
        tileUrl: buildProxyTemplate(id, ext), // /planet/tiles/{z}/{x}/{y}.ext?mosaic=<id>
        captured,                             // ex.: "2016-08"
        bbox,                                  // [minX,minY,maxX,maxY] WGS84
      });
    }

    // filtros/limite opcionais
    const q = (req.query.q || "").toString().toLowerCase();
    const limit = Math.min(Number(req.query.limit) || layers.length, layers.length);
    const filtered = q
      ? layers.filter(
          (it) =>
            (it.id && it.id.toLowerCase().includes(q)) ||
            (it.title && it.title.toLowerCase().includes(q))
        )
      : layers;

    // ordena por captured (desc) quando existir
    filtered.sort((a, b) => {
      const da = a.captured ? Date.parse(a.captured) : -Infinity;
      const db = b.captured ? Date.parse(b.captured) : -Infinity;
      return db - da;
    });

    return res.status(200).set("Cache-Control", "no-store").json(filtered.slice(0, limit));
  } catch (err) {
    console.error("💥 Erro em /planet/mosaics:", err);
    return res.status(500).json({ erro: "Erro ao montar lista de mosaics Planet", detalhes: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`🚀 API rodando em ${PUBLIC_BASE_URL} (porta ${PORT})`);
});
