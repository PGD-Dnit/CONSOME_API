require("dotenv").config();

const fetch = globalThis.fetch
  ? (...args) => globalThis.fetch(...args)
  : (...args) => import("node-fetch").then(({ default: f }) => f(...args));

const PORT = Number(process.env.PORT) || 3001;
const PORTAL = (process.env.ARCGIS_PORTAL || "").replace(/\/+$/, "");
const WAYBACK_TILE_BASE = (
  process.env.WAYBACK_TILE_BASE ||
  "https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile"
).replace(/\/+$/, "");

const ARCGIS_CLIENT = (process.env.ARCGIS_CLIENT || "referer").toLowerCase();
const ARCGIS_REFERER = process.env.ARCGIS_REFERER || "https://sig.dnit.gov.br";

const PLANET_API_KEY = process.env.PLANET_API_KEY || "";
const PLANET_MOSAIC_DEFAULT = process.env.PLANET_MOSAIC_ID || "";
const PLANET_TILES_BASE = (
  process.env.PLANET_TILES_BASE || "https://tiles.planet.com/basemaps/v1/planet-tiles"
).replace(/\/+$/, "");
const PLANET_WMTS_URL = (
  process.env.PLANET_WMTS_URL || "https://api.planet.com/basemaps/v1/mosaics/wmts"
).replace(/\/+$/, "");
const PUBLIC_BASE_URL = (
  process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`
).replace(/\/+$/, "");

const GUID_REGEX = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

const formatGuid = (val) =>
  val ? String(val).replace(/[{}]/g, "").trim().toUpperCase() : "";

const toProxyUrl = (rawUrl) => {
  if (!rawUrl) return null;
  return String(rawUrl)
    .replace(/\/+$/, "")
    .replace(/^https?:\/\/sig\.dnit\.gov\.br/, `${PUBLIC_BASE_URL}/dnit-proxy`);
};

let tokenCache = { token: null, expiresAt: 0 };
let tokenInFlight = null;

async function requestPortalToken() {
  const url = `${PORTAL}/sharing/rest/generateToken`;
  const expMinutes = Math.min(Math.max(Number(process.env.ARCGIS_TOKEN_MINUTES) || 30, 5), 120);

  const params = new URLSearchParams({
    username: process.env.ARCGIS_USERNAME,
    password: process.env.ARCGIS_PASSWORD,
    client: ARCGIS_CLIENT,
    f: "json",
    expiration: String(expMinutes),
  });

  if (ARCGIS_CLIENT === "referer") {
    params.set("referer", ARCGIS_REFERER);
  }

  const resp = await fetch(url, { method: "POST", body: params });
  const raw = await resp.text();
  const data = safeJsonParse(raw);

  if (! data) {
    throw new Error(`Resposta invalida ao gerar token ArcGIS: ${raw.slice(0, 160)}`);
  }
  if (!resp.ok || data.error) {
    throw new Error(data?.error?.message || "Erro ao gerar token ArcGIS");
  }

  const token = data.token;
  const expires = Number(data.expires || 0);
  if (!token || !expires) {
    throw new Error("Token ArcGIS ausente na resposta do Portal");
  }

  tokenCache = { token, expiresAt: expires - 60_000 };
  return token;
}

async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }
  if (!tokenInFlight) {
    tokenInFlight = requestPortalToken().finally(() => {
      tokenInFlight = null;
    });
  }
  return tokenInFlight;
}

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

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

function extractServiceName(serviceUrl) {
  if (!serviceUrl) return null;
  const cleanUrl = String(serviceUrl).replace(/\/+$/, "");
  return cleanUrl.split("/services/")[1]?.split("/MapServer")[0] || null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchServiceMetadata(serviceUrl, token) {
  const baseEmpty = {
    ok: false,
    serviceName: extractServiceName(serviceUrl),
    mapName: null,
    fullExtent: null,
    initialExtent: null,
    spatialReference: null,
    serviceDescription: null,
    documentInfo: null,
    layers: [],
    units: null,
    supportsDynamicLayers: false,
  };

  if (!serviceUrl) {
    return { ...baseEmpty, metadataError: "serviceUrl ausente" };
  }

  try {
    const cleanUrl = String(serviceUrl).replace(/\/+$/, "");
    const url = `${cleanUrl}?f=json&token=${encodeURIComponent(token)}`;
    const resp = await fetchWithTimeout(url, {}, 10_000);
    const data = safeJsonParse(await resp.text());

    if (!resp.ok || !data || data.error) {
      return {
        ...baseEmpty,
        serviceName: extractServiceName(cleanUrl),
        metadataError: data?.error?.message || `Falha ao consultar MapServer (${resp.status})`,
      };
    }

    return {
      ok: true,
      serviceName: extractServiceName(cleanUrl),
      mapName: data.mapName || null,
      fullExtent: data.fullExtent || null,
      initialExtent: data.initialExtent || null,
      spatialReference: data.spatialReference || null,
      serviceDescription: data.serviceDescription || null,
      documentInfo: data.documentInfo || null,
      layers: Array.isArray(data.layers) ? data.layers : [],
      units: data.units || null,
      supportsDynamicLayers: Boolean(data.supportsDynamicLayers),
      metadataError: null,
    };
  } catch (err) {
    return { ...baseEmpty, metadataError: err.message };
  }
}

module.exports = {
  PORT,
  PORTAL,
  WAYBACK_TILE_BASE,
  ARCGIS_CLIENT,
  ARCGIS_REFERER,
  PLANET_API_KEY,
  PLANET_MOSAIC_DEFAULT,
  PLANET_TILES_BASE,
  PLANET_WMTS_URL,
  PUBLIC_BASE_URL,
  GUID_REGEX,
  formatGuid,
  toProxyUrl,
  fetch,
  fetchWithTimeout,
  getToken,
  safeJsonParse,
  json,
  sanitizeMosaic,
  chunkArray,
  extractServiceName,
  fetchServiceMetadata,
};
