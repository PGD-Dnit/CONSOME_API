/* eslint-disable no-console */
require("dotenv").config();
const express = require("express");
const cors = require("cors");

// Node 18+ já tem fetch nativo; se estiver em versão mais antiga, cai no node-fetch
const fetch =
  global.fetch ||
  ((...args) => import("node-fetch").then(({ default: f }) => f(...args)));

const app = express();
app.use(cors());

/* =========================
   Config & sanity checks
   ========================= */
const PORT = Number(process.env.PORT) || 3001;

// Normaliza portal removendo barras finais
const PORTAL = (process.env.ARCGIS_PORTAL || "").replace(/\/+$/, "");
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

console.log(`🔗 ArcGIS Portal: ${PORTAL}`);
console.log(
  `🔐 ArcGIS Client: ${ARCGIS_CLIENT}${
    ARCGIS_CLIENT === "referer" ? ` (referer=${ARCGIS_REFERER})` : ""
  }`
);

// ---------- Planet (tiles/WMTS) ----------
const PLANET_API_KEY = process.env.PLANET_API_KEY || "";
const PLANET_MOSAIC_ID =
  process.env.PLANET_MOSAIC_ID || "global_monthly_2016_01_mosaic";
const PLANET_TILES_BASE = (process.env.PLANET_TILES_BASE ||
  "https://tiles.planet.com/basemaps/v1/planet-tiles").replace(/\/+$/, "");
const PLANET_WMTS_URL = (process.env.PLANET_WMTS_URL ||
  "https://api.planet.com/basemaps/v1/mosaics/wmts").replace(/\/+$/, "");

console.log(`🪐 Planet Mosaic: ${PLANET_MOSAIC_ID}`);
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
    client: ARCGIS_CLIENT, // "requestip" ou "referer"
    f: "json",
    expiration: String(
      Math.min(Math.max(Number(process.env.ARCGIS_TOKEN_MINUTES) || 30, 5), 120)
    ),
  });
  if (ARCGIS_CLIENT === "referer") params.set("referer", ARCGIS_REFERER);

  const resp = await fetch(url, { method: "POST", body: params });
  const raw = await resp.text();

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(
      `Resposta inválida ao gerar token (não é JSON): ${raw.slice(0, 200)}...`
    );
  }

  if (!resp.ok || data.error) {
    const msg = data?.error?.message || `HTTP ${resp.status}`;
    throw new Error(`Erro ao gerar token: ${msg}`);
  }

  const ttlMin = Number(params.get("expiration")) || 30;
  const skewMs = 60 * 1000; // renova 1 min antes
  _tokenCache = {
    token: data.token,
    expiresAt: Date.now() + ttlMin * 60 * 1000 - skewMs,
  };
  return data.token;
}

async function getToken() {
  return _tokenCache.token && Date.now() < _tokenCache.expiresAt
    ? _tokenCache.token
    : gerarTokenNovo();
}

/* =========================
   Helpers
   ========================= */
const safeJsonParse = (t) => {
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
};
const json = (res, status, payload) =>
  res.status(status).set("Cache-Control", "no-store").json(payload);

/* =========================
   Rotas
   ========================= */

// Saúde/diagnóstico rápido
app.get("/health", (_req, res) => {
  return json(res, 200, {
    ok: true,
    portal: PORTAL,
    planetMosaic: PLANET_MOSAIC_ID,
    planetConfigured: Boolean(PLANET_API_KEY),
    tokenCached: Boolean(_tokenCache.token),
    tokenExpiresInSec: _tokenCache.token
      ? Math.max(0, Math.round((_tokenCache.expiresAt - Date.now()) / 1000))
      : 0,
  });
});

// Busca Feature/Map/Tile Services (preferindo item.url)
app.get("/features", async (req, res) => {
  try {
    const token = await getToken();
    const q = `tags:"publico" AND (type:"Map Service" OR type:"Tile Service" OR type:"Feature Service")`;
    const num = Math.min(Number(req.query.limit) || 50, 100);
    const params = new URLSearchParams({ q, f: "json", num: String(num), token });

    const searchUrl = `${PORTAL}/sharing/rest/search?${params.toString()}`;
    const r = await fetch(searchUrl);
    const raw = await r.text();
    if (!r.ok) {
      console.error("❌ ArcGIS search falhou:", r.status, raw.slice(0, 300));
      return json(res, 502, {
        erro: "Falha ao buscar itens no Portal",
        detalhes: raw,
      });
    }

    const data = safeJsonParse(raw);
    if (!data || !Array.isArray(data.results)) {
      console.error("❌ Resposta inesperada do Portal:", raw.slice(0, 300));
      return json(res, 502, { erro: "Resposta inválida do Portal" });
    }

    const resultados = data.results.map((item) => {
      const serviceUrl = item.url || null;
      const base = serviceUrl ? serviceUrl.replace(/\/+$/, "") : null;

      let tileUrl = null;
      let featureUrl = null;

      if (item.type === "Map Service" || item.type === "Tile Service") {
        tileUrl = base
          ? `${base}/tile/{z}/{y}/{x}`
          : `${PORTAL}/rest/services/${encodeURIComponent(
              item.title || ""
            )}/MapServer/tile/{z}/{y}/{x}`;
      }

      if (item.type === "Feature Service") {
        featureUrl = base
          ? /\/\d+$/.test(base)
            ? base
            : `${base}/0`
          : `${PORTAL}/rest/services/${encodeURIComponent(
              item.title || ""
            )}/FeatureServer/0`;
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

/* =========================
   PROXY PLANET (XYZ & WMTS)
   ========================= */

// ✅ XYZ (PNG) — usar no front: `${VITE_API_URL}/planet/tiles/{z}/{x}/{y}.png[?mosaic=...]`
app.get("/planet/tiles/:z/:x/:y.png", async (req, res) => {
  try {
    if (!PLANET_API_KEY) return res.status(500).send("PLANET_API_KEY não configurada");

    const { z, x, y } = req.params;
    const mosaic = (req.query.mosaic || PLANET_MOSAIC_ID).toString();

    // repassa parâmetros extra, exceto 'mosaic'
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query)) {
      if (k === "mosaic") continue;
      if (v != null) qs.set(k, String(v));
    }
    qs.set("api_key", PLANET_API_KEY);

    const upstream = `${PLANET_TILES_BASE}/${encodeURIComponent(
      mosaic
    )}/tiles/${z}/${x}/${y}.png?${qs.toString()}`;

    const r = await fetch(upstream);
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      console.error(
        `❌ Planet PNG: ${r.status} ${r.statusText} - ${upstream} - ${text?.slice(
          0,
          200
        )}`
      );
      return res.status(r.status).send(text || "Erro ao obter tile PNG da Planet");
    }

    res.setHeader("Content-Type", "image/png");
    res.setHeader(
      "Cache-Control",
      "public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=86400"
    );
    r.body.pipe(res);
  } catch (err) {
    console.error("💥 Proxy Planet PNG:", err);
    res.status(500).send("Erro no proxy Planet PNG");
  }
});

// ✅ XYZ (NPY analítico) — apenas se tiver mosaico analítico habilitado
// URL: `${VITE_API_URL}/planet/tiles/{z}/{x}/{y}.npy?mosaic=<id>&format=npy&proc=off&empty=404`
app.get("/planet/tiles/:z/:x/:y.npy", async (req, res) => {
  try {
    if (!PLANET_API_KEY) return res.status(500).send("PLANET_API_KEY não configurada");

    const { z, x, y } = req.params;
    const mosaic = (req.query.mosaic || PLANET_MOSAIC_ID).toString();

    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query)) {
      if (k === "mosaic") continue;
      if (v != null) qs.set(k, String(v));
    }
    if (!qs.has("format")) qs.set("format", "npy");
    if (!qs.has("proc")) qs.set("proc", "off");
    if (!qs.has("empty")) qs.set("empty", "404");
    qs.set("api_key", PLANET_API_KEY);

    const upstream = `${PLANET_TILES_BASE}/${encodeURIComponent(
      mosaic
    )}/tiles/${z}/${x}/${y}.npy?${qs.toString()}`;

    const r = await fetch(upstream);
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      console.error(
        `❌ Planet NPY: ${r.status} ${r.statusText} - ${upstream} - ${text?.slice(
          0,
          200
        )}`
      );
      return res.status(r.status).send(text || "Erro ao obter tile NPY da Planet");
    }

    res.setHeader(
      "Content-Type",
      r.headers.get("content-type") || "application/octet-stream"
    );
    res.setHeader(
      "Cache-Control",
      "public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=86400"
    );
    r.body.pipe(res);
  } catch (err) {
    console.error("💥 Proxy Planet NPY:", err);
    res.status(500).send("Erro no proxy Planet NPY");
  }
});

// ✅ WMTS (GetCapabilities) — útil para descobrir <Identifier> (mosaic IDs)
app.get("/planet/wmts", async (req, res) => {
  try {
    if (!PLANET_API_KEY) return res.status(500).send("PLANET_API_KEY não configurada");

    const qs = new URLSearchParams(req.query);
    if (!qs.has("SERVICE")) qs.set("SERVICE", "WMTS");
    if (!qs.has("REQUEST")) qs.set("REQUEST", "GetCapabilities");
    qs.set("api_key", PLANET_API_KEY);

    const upstream = `${PLANET_WMTS_URL}?${qs.toString()}`;
    const r = await fetch(upstream);

    const body = await r.text(); // <- sempre lê como texto p/ debug
    const ctype = r.headers.get("content-type") || "text/plain; charset=utf-8";

    // Log útil para investigar
    console.error(`WMTS upstream -> ${r.status} ${r.statusText} | ${ctype} | ${upstream}`);
    if (!r.ok) {
      console.error(body.slice(0, 400));
    }

    // Devolve exatamente o que veio
    res.status(r.status).set("Content-Type", ctype).send(body);
  } catch (err) {
    console.error("💥 Proxy WMTS Planet:", err);
    res.status(500).send("Erro no proxy WMTS Planet");
  }
});


/* =========================
   (Opcional) Wayback – mantenha comentado se não for usar
   ========================= */
// const { getWaybackItems } = require("@vannizhang/wayback-core");
// app.get("/wayback", async (_req, res) => {
//   try {
//     const items = await getWaybackItems();
//     const resultados = (items || []).map((it) => ({
//       id: it.itemID,
//       title: it.itemTitle,
//       releaseDate: it.releaseDateLabel,
//       releaseNum: it.releaseNum,
//       tileUrl:
//         "https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/" +
//         it.releaseNum +
//         "/{z}/{y}/{x}",
//     }));
//     return json(res, 200, resultados);
//   } catch (err) {
//     console.error("💥 /wayback:", err);
//     return json(res, 500, { erro: "Erro ao buscar Wayback", detalhes: err.message });
//   }
// });

app.listen(PORT, () => {
  console.log(`🚀 API rodando em http://localhost:${PORT}`);
});


/* 
require("dotenv").config();
const express = require("express");
const cors = require("cors");

// fetch compat (Node 18+ já tem global.fetch; mantendo compat com node-fetch)
const fetch = (...args) => import("node-fetch").then(({ default: f }) => f(...args));

// Se não for usar mais, pode remover a dependência @vannizhang/wayback-core e a rota /wayback
// const { getWaybackItems } = require("@vannizhang/wayback-core");

const app = express();
app.use(cors());

const PORT  = process.env.PORT || 3001;
const PORTAL = (process.env.ARCGIS_PORTAL || "").replace(/\/+$/, "");

// Planet
const PLANET_API_KEY    = process.env.PLANET_API_KEY || "";
const PLANET_MOSAIC_ID  = process.env.PLANET_MOSAIC_ID || "global_monthly_2016_01_mosaic";
const PLANET_TILES_BASE = (process.env.PLANET_TILES_BASE || "https://tiles.planet.com/basemaps/v1/planet-tiles").replace(/\/+$/, "");
const PLANET_WMTS_URL   = (process.env.PLANET_WMTS_URL || "https://api.planet.com/basemaps/v1/mosaics/wmts").replace(/\/+$/, "");

console.log(`🔗 Conectando ao portal ArcGIS: ${PORTAL}`);
console.log(`🪐 Planet Mosaic: ${PLANET_MOSAIC_ID}`);
console.log(`🧩 Planet Tiles Base: ${PLANET_TILES_BASE}`);
console.log(`🧭 Planet WMTS URL: ${PLANET_WMTS_URL}`);

// ---------- Utilitário: gerar token do Portal (mantido p/ sua /webmaps) ----------
async function gerarToken() {
  const url = `${PORTAL}/sharing/rest/generateToken`;

  const params = new URLSearchParams({
    username: process.env.ARCGIS_USERNAME,
    password: process.env.ARCGIS_PASSWORD,
    client: "requestip",
    f: "json",
  });

  const r = await fetch(url, { method: "POST", body: params });
  const data = await r.json();

  if (!r.ok || data.error) {
    const msg = data?.error?.message || `HTTP ${r.status}`;
    throw new Error(`Erro ao gerar token: ${msg}`);
  }
  return data.token;
}

// ---------- /webmaps (mantida, como no seu código) ----------
app.get("/webmaps", async (req, res) => {
  try {
    if (!PORTAL) throw new Error("ARCGIS_PORTAL não configurado no .env");
    const token = await gerarToken();

    const searchUrl = `${PORTAL}/sharing/rest/search?q=tags:"publico" AND (type:"Map Service" OR type:"Tile Service" OR type:"Feature Service")&f=json&token=${encodeURIComponent(token)}`;
    const r = await fetch(searchUrl);
    if (!r.ok) throw new Error(`Falha na busca: HTTP ${r.status}`);

    const data = await r.json();
    if (!data?.results) throw new Error("Resposta inválida da API de busca.");

    const resultados = data.results.map((item) => {
      let tileUrl = null;
      let featureUrl = null;

      if (item.type === "Map Service" || item.type === "Tile Service") {
        tileUrl = `${PORTAL}/rest/services/${item.title}/MapServer/tile/{z}/{y}/{x}`;
      }
      if (item.type === "Feature Service") {
        featureUrl = `${PORTAL}/rest/services/${item.title}/FeatureServer/0`;
      }

      return {
        id: item.id,
        title: item.title,
        descricao: item.snippet,
        tipo: item.type,
        owner: item.owner,
        access: item.access,
        tileUrl,
        featureUrl,
      };
    });

    res.json(resultados);
  } catch (err) {
    console.error("💥 /webmaps:", err);
    res.status(500).json({ erro: "Erro ao buscar WebMaps", detalhes: err.message });
  }
});

// ---------- [OPCIONAL] /wayback (removida; descomente se quiser manter) ----------
// app.get("/wayback", async (_req, res) => {
//   try {
//     const items = await getWaybackItems();
//     const resultados = items.map((item) => ({
//       id: item.itemID,
//       title: item.itemTitle,
//       releaseDate: item.releaseDateLabel,
//       releaseNum: item.releaseNum,
//       tileUrl: `https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/${item.releaseNum}/{z}/{y}/{x}`,
//     }));
//     res.json(resultados);
//   } catch (err) {
//     console.error("💥 /wayback:", err);
//     res.status(500).json({ erro: "Erro ao buscar Wayback Imagery", detalhes: err.message });
//   }
// });

// ============================
//        PROXY PLANET
// ============================

// ✅ XYZ (PNG) — use no front: `${VITE_API_URL}/planet/tiles/{z}/{x}/{y}.png[?mosaic=...]`
app.get("/planet/tiles/:z/:x/:y.png", async (req, res) => {
  try {
    if (!PLANET_API_KEY) return res.status(500).send("PLANET_API_KEY não configurada");

    const { z, x, y } = req.params;
    const mosaic = (req.query.mosaic || PLANET_MOSAIC_ID).toString();

    // repassa parâmetros extras (exceto 'mosaic')
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query)) {
      if (k === "mosaic") continue;
      if (v != null) qs.set(k, String(v));
    }
    // injeta api_key
    qs.set("api_key", PLANET_API_KEY);

    const upstream = `${PLANET_TILES_BASE}/${encodeURIComponent(mosaic)}/tiles/${z}/${x}/${y}.png?${qs.toString()}`;
    const r = await fetch(upstream);

    if (!r.ok) {
      const text = await r.text().catch(() => "");
      console.error(`❌ Planet PNG: ${r.status} ${r.statusText} - ${upstream} - ${text?.slice(0,200)}`);
      return res.status(r.status).send(text || "Erro ao obter tile PNG da Planet");
    }

    res.setHeader("Content-Type", "image/png");
    // cache simples (30 dias)
    res.setHeader("Cache-Control", "public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=86400");

    r.body.pipe(res);
  } catch (err) {
    console.error("💥 Proxy Planet PNG:", err);
    res.status(500).send("Erro no proxy Planet PNG");
  }
});

// ✅ XYZ (NPY analítico) — opcional; use somente se tiver mosaico analítico habilitado
// URL: `${VITE_API_URL}/planet/tiles/{z}/{x}/{y}.npy?mosaic=<id>&format=npy&proc=off&empty=404`
app.get("/planet/tiles/:z/:x/:y.npy", async (req, res) => {
  try {
    if (!PLANET_API_KEY) return res.status(500).send("PLANET_API_KEY não configurada");

    const { z, x, y } = req.params;
    const mosaic = (req.query.mosaic || PLANET_MOSAIC_ID).toString();

    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query)) {
      if (k === "mosaic") continue;
      if (v != null) qs.set(k, String(v));
    }
    // defaults úteis p/ analítico (ajuste se quiser)
    if (!qs.has("format")) qs.set("format", "npy");
    if (!qs.has("proc"))   qs.set("proc", "off");
    if (!qs.has("empty"))  qs.set("empty", "404");

    qs.set("api_key", PLANET_API_KEY);

    const upstream = `${PLANET_TILES_BASE}/${encodeURIComponent(mosaic)}/tiles/${z}/${x}/${y}.npy?${qs.toString()}`;
    const r = await fetch(upstream);

    if (!r.ok) {
      const text = await r.text().catch(() => "");
      console.error(`❌ Planet NPY: ${r.status} ${r.statusText} - ${upstream} - ${text?.slice(0,200)}`);
      return res.status(r.status).send(text || "Erro ao obter tile NPY da Planet");
    }

    res.setHeader("Content-Type", r.headers.get("content-type") || "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=86400");

    r.body.pipe(res);
  } catch (err) {
    console.error("💥 Proxy Planet NPY:", err);
    res.status(500).send("Erro no proxy Planet NPY");
  }
});

// ✅ WMTS (GetCapabilities) — útil para descobrir <Identifier> (mosaic IDs)
app.get("/planet/wmts", async (req, res) => {
  try {
    if (!PLANET_API_KEY) return res.status(500).send("PLANET_API_KEY não configurada");

    const qs = new URLSearchParams(req.query);
    if (!qs.has("SERVICE")) qs.set("SERVICE", "WMTS");
    if (!qs.has("REQUEST")) qs.set("REQUEST", "GetCapabilities");
    qs.set("api_key", PLANET_API_KEY);

    const upstream = `${PLANET_WMTS_URL}?${qs.toString()}`;
    const r = await fetch(upstream);

    if (!r.ok) {
      const text = await r.text().catch(() => "");
      console.error(`❌ WMTS: ${r.status} ${r.statusText} - ${upstream} - ${text?.slice(0,200)}`);
      return res.status(r.status).send(text || "Erro no WMTS Planet");
    }

    res.setHeader("Content-Type", r.headers.get("content-type") || "application/xml");
    r.body.pipe(res);
  } catch (err) {
    console.error("💥 Proxy WMTS Planet:", err);
    res.status(500).send("Erro no proxy WMTS Planet");
  }
});

app.listen(PORT, () => {
  console.log(`🚀 API rodando em http://localhost:${PORT}`);
});

 */