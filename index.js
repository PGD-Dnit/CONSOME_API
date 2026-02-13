// index.js (backend)
// ✔ CORS seguro (sem '*', compatível com credentials)
// ✔ Sem app.options("*") / sem regex em options (evita path-to-regexpError no Node 22)
// ✔ Mantém /oriented-imagery, /features, /planet/*
// ✔ Pronto para DEV / HML / PROD via .env

require("dotenv").config();

// ⚠️ TLS relaxado apenas fora de produção
if (process.env.NODE_ENV !== "production") {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}

const express = require("express");
const cors = require("cors");
const fetch = (...args) =>
  import("node-fetch").then(({ default: fetch }) => fetch(...args));
const { getWaybackItems } = require("@vannizhang/wayback-core");

const app = express();

/* =========================
   CORS (CORRETO E ESTÁVEL)
   ========================= */

const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS ||
  "http://localhost:5173,http://localhost:4173")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const corsOptions = {
  origin: (origin, cb) => {
    // permite chamadas sem Origin (curl, postman)
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error("Not allowed by CORS: " + origin), false);
  },
  credentials: true,
};

app.use(cors(corsOptions));

// ✅ Preflight universal SEM registrar rota "*" / regex (evita path-to-regexp)
app.use((req, res, next) => {
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

/* =========================
   Config & sanity checks
   ========================= */

const PORT = Number(process.env.PORT) || 3001;

const PORTAL = (process.env.ARCGIS_PORTAL || "").replace(/\/+$/, "");
const WAYBACK_TILE_BASE = (process.env.WAYBACK_TILE_BASE ||
  "https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile"
).replace(/\/+$/, "");

const ARCGIS_CLIENT = (process.env.ARCGIS_CLIENT || "requestip").toLowerCase();
const ARCGIS_REFERER = process.env.ARCGIS_REFERER || "http://localhost:5173";

const PLANET_API_KEY = process.env.PLANET_API_KEY || "";
const PLANET_MOSAIC_DEFAULT = process.env.PLANET_MOSAIC_ID || "";
const PLANET_TILES_BASE = (process.env.PLANET_TILES_BASE ||
  "https://tiles.planet.com/basemaps/v1/planet-tiles"
).replace(/\/+$/, "");
const PLANET_WMTS_URL = (process.env.PLANET_WMTS_URL ||
  "https://api.planet.com/basemaps/v1/mosaics/wmts"
).replace(/\/+$/, "");
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL ||
  `http://localhost:${PORT}`).replace(/\/+$/, "");

if (!PORTAL) {
  console.error("❌ ARCGIS_PORTAL não definido");
  process.exit(1);
}
if (!process.env.ARCGIS_USERNAME || !process.env.ARCGIS_PASSWORD) {
  console.error("❌ ARCGIS_USERNAME/ARCGIS_PASSWORD ausentes");
  process.exit(1);
}
if (!PLANET_API_KEY) {
  console.error("❌ PLANET_API_KEY ausente");
  process.exit(1);
}

console.log("🚀 API iniciando");
console.log("🌍 CORS ORIGINS:", ALLOWED_ORIGINS.join(", "));
console.log("🧭 PUBLIC_BASE_URL:", PUBLIC_BASE_URL);

/* =========================
   Token cache ArcGIS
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
    throw new Error(data?.error?.message || "Erro ao gerar token");
  }

  _tokenCache = {
    token: data.token,
    expiresAt: Date.now() + expiration * 60 * 1000 - 60_000,
  };

  return data.token;
}

async function getToken() {
  if (_tokenCache.token && Date.now() < _tokenCache.expiresAt) {
    return _tokenCache.token;
  }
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

const json = (res, status, payload) =>
  res.status(status).set("Cache-Control", "no-store").json(payload);

const sanitizeMosaic = (id) => (id || "").toString().trim();

/* =========================
   Rotas
   ========================= */

app.get("/health", (req, res) =>
  json(res, 200, {
    ok: true,
    portal: PORTAL,
    planet: PLANET_WMTS_URL,
  })
);

app.get("/features", async (req, res) => {
  try {
    const token = await getToken();
    const q = `(tags:"Publico") AND type:"Feature Service"`;
    const num = Math.min(Number(req.query.limit) || 50, 100);

    const params = new URLSearchParams({ q, f: "json", num: String(num), token });
    const url = `${PORTAL}/sharing/rest/search?${params.toString()}`;

    const r = await fetch(url);
    const raw = await r.text();
    const data = safeJsonParse(raw);

    if (!data || !Array.isArray(data.results)) {
      return json(res, 502, { erro: "Resposta inválida do Portal", detalhes: raw.slice(0, 200) });
    }

    return json(
      res,
      200,
      data.results.map((item) => ({
        id: item.id,
        title: item.title,
        featureUrl: item.url ? `${item.url.replace(/\/+$/, "")}/0` : null,
      }))
    );
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});

/* =========================
   PLANET — tiles proxy
   ========================= */

app.get("/planet/tiles/:z/:x/:y.:ext", async (req, res) => {
  try {
    const { z, x, y, ext } = req.params;

    const extLower = String(ext || "png").toLowerCase();
    const realExt = extLower === "jpeg" ? "jpg" : extLower;
    if (!["png", "jpg"].includes(realExt)) {
      return json(res, 400, { erro: "ext inválida (png|jpg|jpeg)" });
    }

    const mosaic = sanitizeMosaic(req.query.mosaic || PLANET_MOSAIC_DEFAULT);
    if (!mosaic) return json(res, 400, { erro: "mosaic ausente" });

    const upstream =
      `${PLANET_TILES_BASE}/${encodeURIComponent(mosaic)}/gmap/${z}/${x}/${y}.${realExt}` +
      `?api_key=${encodeURIComponent(PLANET_API_KEY)}`;

    const r = await fetch(upstream);

    res.status(r.status);
    res.setHeader("Content-Type", r.headers.get("content-type") || `image/${realExt}`);
    res.setHeader("Cache-Control", r.headers.get("cache-control") || "public, max-age=86400");

    if (!r.ok) {
      const body = await r.text();
      return res.end(body);
    }

    r.body.pipe(res);
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});

/* =========================
   PLANET — mosaics
   ========================= */

app.get("/planet/mosaics", async (req, res) => {
  try {
    const r = await fetch(`${PLANET_WMTS_URL}?api_key=${encodeURIComponent(PLANET_API_KEY)}`);
    const xml = await r.text();
    if (!r.ok) return json(res, 500, { erro: "Falha WMTS Planet", status: r.status });

    const layers = [];
    const re = /<Layer>([\s\S]*?)<\/Layer>/g;
    let m;

    while ((m = re.exec(xml))) {
      const id = /<ows:Identifier>(.*?)<\/ows:Identifier>/.exec(m[1])?.[1];
      const title = /<ows:Title>(.*?)<\/ows:Title>/.exec(m[1])?.[1];
      if (!id) continue;

      layers.push({
        id,
        title: title || id,
        tileUrl: `${PUBLIC_BASE_URL}/planet/tiles/{z}/{x}/{y}.png?mosaic=${encodeURIComponent(id)}`,
      });
    }

    return json(res, 200, layers);
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});

/* =========================
   PLANET — mosaics
   ========================= */

// Lista camadas de Oriented Imagery (Image 360)
app.get("/oriented-imagery", async (req, res) => {
  try {
    const token = await getToken();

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

      const thumbnailUrl = item.thumbnail
        ? `${PORTAL}/sharing/rest/content/items/${portalItemId}/info/${item.thumbnail}`
        : null;

      const portalItemUrl = `${PORTAL}/home/item.html?id=${portalItemId}`;

      return {
        id: portalItemId,
        title: item.title,
        descricao: item.snippet,
        tipo: item.type,
        owner: item.owner,
        access: item.access,
        serviceUrl,
        portalItemUrl,
        thumbnailUrl,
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

/* =========================
   (Opcional) Wayback — se você usa
   ========================= */
app.get("/wayback", async (req, res) => {
  try {
    const items = await getWaybackItems();
    return json(res, 200, items || []);
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`✅ API rodando em ${PUBLIC_BASE_URL} (porta ${PORT})`);
});
