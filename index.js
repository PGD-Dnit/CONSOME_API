// index.js
// ✔ CORS seguro
// ✔ Token ArcGIS com cache
// ✔ /features
// ✔ /oriented-imagery
// ✔ /map-image-layers enriquecido com metadata do MapServer
// ✔ /planet/mosaics
// ✔ /planet/tiles

require("dotenv").config();

// ⚠️ TLS relaxado apenas fora de produção
if (process.env.NODE_ENV !== "production") {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}

const express = require("express");
const cors = require("cors");
const fetch = (...args) =>
  import("node-fetch").then(({ default: fetch }) => fetch(...args));

const dbService = require("./services/dbService");

const app = express();
const router = express.Router();

/* =========================
   CORS
   ========================= */

const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const corsOptions = {
  origin(origin, cb) {
    // permite chamadas server-to-server / sem origin
    if (!origin) return cb(null, true);

    if (!ALLOWED_ORIGINS.length || ALLOWED_ORIGINS.includes(origin)) {
      return cb(null, true);
    }

    return cb(new Error(`CORS bloqueado para origin: ${origin}`));
  },
  credentials: true,
};

app.use(cors(corsOptions));

// ✅ Preflight universal SEM registrar rota "*" / regex
app.use((req, res, next) => {
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json());

/* =========================
   Config & sanity checks
   ========================= */

const PORT = Number(process.env.PORT) || 3001;

const PORTAL = (process.env.ARCGIS_PORTAL || "").replace(/\/+$/, "");
const WAYBACK_TILE_BASE = (
  process.env.WAYBACK_TILE_BASE ||
  "https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile"
).replace(/\/+$/, "");

const ARCGIS_CLIENT = (process.env.ARCGIS_CLIENT || "referer").toLowerCase();
const ARCGIS_REFERER =
  process.env.ARCGIS_REFERER || "https://sig.dnit.gov.br";

const PLANET_API_KEY = process.env.PLANET_API_KEY || "";
const PLANET_MOSAIC_DEFAULT = process.env.PLANET_MOSAIC_ID || "";
const PLANET_TILES_BASE = (
  process.env.PLANET_TILES_BASE ||
  "https://tiles.planet.com/basemaps/v1/planet-tiles"
).replace(/\/+$/, "");
const PLANET_WMTS_URL = (
  process.env.PLANET_WMTS_URL ||
  "https://api.planet.com/basemaps/v1/mosaics/wmts"
).replace(/\/+$/, "");
const PUBLIC_BASE_URL = (
  process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`
).replace(/\/+$/, "");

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
console.log("🗺️ PORTAL:", PORTAL);
console.log("🪐 PLANET_WMTS_URL:", PLANET_WMTS_URL);
console.log("🛰️ WAYBACK_TILE_BASE:", WAYBACK_TILE_BASE);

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

  const token = data.token;
  const expires = Number(data.expires || 0);

  if (!token || !expires) {
    throw new Error("Token ArcGIS inválido");
  }

  _tokenCache = {
    token,
    // margem de segurança de 60s
    expiresAt: expires - 60 * 1000,
  };

  return token;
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

async function fetchServiceMetadata(serviceUrl, token) {
  if (!serviceUrl) {
    return {
      ok: false,
      serviceName: null,
      mapName: null,
      fullExtent: null,
      initialExtent: null,
      spatialReference: null,
      serviceDescription: null,
      documentInfo: null,
      layers: [],
      units: null,
      supportsDynamicLayers: false,
      metadataError: "serviceUrl ausente",
    };
  }

  try {
    const cleanUrl = String(serviceUrl).replace(/\/+$/, "");
    const url = `${cleanUrl}?f=json&token=${encodeURIComponent(token)}`;

    // Timeout de 10s para não bloquear o lote caso o MapServer trave
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10_000);

    let resp;
    try {
      resp = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }

    const raw = await resp.text();
    const data = safeJsonParse(raw);

    if (!resp.ok || !data || data.error) {
      return {
        ok: false,
        serviceName: extractServiceName(cleanUrl),
        mapName: null,
        fullExtent: null,
        initialExtent: null,
        spatialReference: null,
        serviceDescription: null,
        documentInfo: null,
        layers: [],
        units: null,
        supportsDynamicLayers: false,
        metadataError:
          data?.error?.message ||
          `Falha ao consultar MapServer (${resp.status})`,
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
      supportsDynamicLayers: !!data.supportsDynamicLayers,
      metadataError: null,
    };
  } catch (err) {
    return {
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
      metadataError: err.message,
    };
  }
}

/* =========================
   Rotas
   ========================= */

router.get("/health", async (req, res) => {
  const dbStatus = await dbService.testConnection();
  return json(res, 200, {
    ok: true,
    version: "v2",
    portal: PORTAL,
    planet: PLANET_WMTS_URL,
    database: dbStatus,
  });
});

/* =========================
   BANCO DE DADOS (SQL Server)
   ========================= */

// Verificação isolada de saúde do Banco de Dados
router.get("/health/db", async (req, res) => {
  const status = await dbService.testConnection();
  if (status.connected) {
    return json(res, 200, { ok: true, database: "SQL Server", status });
  } else {
    return json(res, 503, { ok: false, database: "SQL Server", status });
  }
});

// Consulta genérica a uma tabela (exemplo: /db/dados?tabela=MinhaTabela&limit=20)
router.get("/db/dados", async (req, res) => {
  try {
    const tabela = req.query.tabela;
    if (!tabela) {
      return json(res, 400, {
        erro: "Parâmetro 'tabela' é obrigatório (exemplo: /db/dados?tabela=NomeDaTabela)",
      });
    }
    const limit = Number(req.query.limit) || 50;
    const dados = await dbService.buscarRegistros(tabela, limit);
    return json(res, 200, dados);
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});

/* =========================
   FEATURES
   ========================= */

router.get("/features", async (req, res) => {
  try {
    const token = await getToken();
    const q = `(tags:"featuresDnit") AND type:"Feature Service"`;
    const num = Math.min(Number(req.query.limit) || 50, 100);

    const params = new URLSearchParams({
      q,
      f: "json",
      num: String(num),
      token,
    });

    const url = `${PORTAL}/sharing/rest/search?${params.toString()}`;

    // Timeout de 15s para não bloquear se o Portal travar
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);
    let r;
    try {
      r = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }

    const raw = await r.text();
    const data = safeJsonParse(raw);

    if (!data || !Array.isArray(data.results)) {
      return json(res, 502, {
        erro: "Resposta inválida do Portal",
        detalhes: raw.slice(0, 200),
      });
    }

    return json(
      res,
      200,
      data.results.map((item) => {
        const rawUrl = item.sourceUrl || item.url;
        const originalUrl = rawUrl ? rawUrl.replace(/\/+$/, "") : null;

        // 💡 PADRONIZADO: redireciona sig.dnit.gov.br pelo proxy reverso,
        // igual ao padrão de /map-image-layers, /oriented-imagery e /point-layer.
        // Sem isso o ArcGIS SDK faz a requisição direto do browser e leva CORS.
        const proxiedUrl = originalUrl
          ? originalUrl.replace(/^https?:\/\/sig\.dnit\.gov\.br/, `${PUBLIC_BASE_URL}/dnit-proxy`)
          : null;

        return {
          id: item.id,
          title: item.title,
          featureUrl: proxiedUrl ? `${proxiedUrl}/0` : null,
        };
      })
    );
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});

/* =========================
   FEATURES OBRAS 
   ========================= */

router.get("/features-obras", async (req, res) => {
  try {
    const token = await getToken();
    const q = `(tags:"obras_acompanhamento") AND type:"Feature Service"`;
    const num = Math.min(Number(req.query.limit) || 50, 100);

    const params = new URLSearchParams({
      q,
      f: "json",
      num: String(num),
      token,
    });

    const url = `${PORTAL}/sharing/rest/search?${params.toString()}`;

    // Timeout de 15s para não bloquear se o Portal travar
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);
    let r;
    try {
      r = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }

    const raw = await r.text();
    const data = safeJsonParse(raw);

    if (!data || !Array.isArray(data.results)) {
      return json(res, 502, {
        erro: "Resposta inválida do Portal",
        detalhes: raw.slice(0, 200),
      });
    }

    return json(
      res,
      200,
      data.results.map((item) => {
        const rawUrl = item.sourceUrl || item.url;
        const originalUrl = rawUrl ? rawUrl.replace(/\/+$/, "") : null;

        // 💡 PADRONIZADO: redireciona sig.dnit.gov.br pelo proxy reverso,
        // igual ao padrão de /map-image-layers, /oriented-imagery e /point-layer.
        // Sem isso o ArcGIS SDK faz a requisição direto do browser e leva CORS.
        const proxiedUrl = originalUrl
          ? originalUrl.replace(/^https?:\/\/sig\.dnit\.gov\.br/, `${PUBLIC_BASE_URL}/dnit-proxy`)
          : null;

        return {
          ...item,
          id: item.id,
          title: item.title,
          featureUrl: proxiedUrl ? `${proxiedUrl}/0` : null,
        };
      })
    );
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});

/* =========================
   FEATURES OBRAS - DETALHES & SINCRONIZAÇÃO BANCO DE DADOS
   ========================= */

/**
 * Função auxiliar para buscar a lista de detalhes das features no Portal ArcGIS
 */
async function obterDetalhesFeatures(queryParams = {}) {
  const token = await getToken();
  const { id, globalid } = queryParams;

  let q = queryParams.q;
  if (id) {
    q = `id:"${id.trim()}"`;
  } else if (!q) {
    q = `(tags:"obras_acompanhamento") AND type:"Feature Service"`;
  }

  const num = Math.min(Number(queryParams.limit) || 50, 100);

  const params = new URLSearchParams({
    q,
    f: "json",
    num: String(num),
    token,
  });

  const searchUrl = `${PORTAL}/sharing/rest/search?${params.toString()}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  let r;
  try {
    r = await fetch(searchUrl, { signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }

  const raw = await r.text();
  const data = safeJsonParse(raw);

  if (!data || !Array.isArray(data.results)) {
    throw new Error(`Resposta inválida do Portal ArcGIS: ${raw.slice(0, 200)}`);
  }

  let items = data.results;
  if (id) {
    items = items.filter((item) => item.id === id.trim());
  }

  const detalhes = await Promise.all(
    items.map(async (item) => {
      const rawUrl = item.sourceUrl || item.url;
      const originalUrl = rawUrl ? rawUrl.replace(/\/+$/, "") : null;
      const layer0Url = originalUrl ? `${originalUrl}/0` : null;

      const proxiedLayerUrl = originalUrl
        ? `${originalUrl.replace(/^https?:\/\/sig\.dnit\.gov\.br/, `${PUBLIC_BASE_URL}/dnit-proxy`)}/0`
        : null;

      let fields = [];
      let registros = [];
      let erro = null;

      if (layer0Url) {
        try {
          // Consulta os metadados da camada (fields)
          const metaCtrl = new AbortController();
          const metaTimeout = setTimeout(() => metaCtrl.abort(), 10_000);
          let rMeta;
          try {
            rMeta = await fetch(`${layer0Url}?f=json&token=${token}`, {
              signal: metaCtrl.signal,
              headers: { Referer: ARCGIS_REFERER },
            });
          } finally {
            clearTimeout(metaTimeout);
          }
          const dMeta = safeJsonParse(await rMeta.text());
          if (dMeta && Array.isArray(dMeta.fields)) {
            fields = dMeta.fields;
          }

          // Consulta os registros reais da camada (/query)
          let whereClause = "1=1";
          if (globalid) {
            const cleanGid = globalid.trim();
            whereClause = `globalid='${cleanGid}' OR globalid='{${cleanGid.replace(/[{}]/g, "")}}'`;
          }

          const queryCtrl = new AbortController();
          const queryTimeout = setTimeout(() => queryCtrl.abort(), 10_000);
          let rQuery;
          try {
            rQuery = await fetch(
              `${layer0Url}/query?where=${encodeURIComponent(whereClause)}&outFields=*&f=json&token=${token}`,
              {
                signal: queryCtrl.signal,
                headers: { Referer: ARCGIS_REFERER },
              }
            );
          } finally {
            clearTimeout(queryTimeout);
          }
          const dQuery = safeJsonParse(await rQuery.text());
          if (dQuery && Array.isArray(dQuery.features)) {
            registros = dQuery.features.map((f) => f.attributes);
          }

          // Filtro adicional em memória
          if (globalid) {
            const normTargetGid = globalid.trim().replace(/[{}]/g, "").toLowerCase();
            registros = registros.filter((reg) => {
              const regGid = String(reg.globalid || reg.GLOBALID || reg.GlobalID || "")
                .trim()
                .replace(/[{}]/g, "")
                .toLowerCase();
              return regGid === normTargetGid;
            });
          }
        } catch (e) {
          erro = e.message;
        }
      }

      return {
        id: item.id,
        title: item.title,
        featureUrl: proxiedLayerUrl,
        fields,
        totalRegistros: registros.length,
        registros,
        erro,
      };
    })
  );

  return detalhes;
}

// Rota GET /features-obras/detalhes
const handleDetalhes = async (req, res) => {
  try {
    const detalhes = await obterDetalhesFeatures(req.query);
    return json(res, 200, detalhes);
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
};
router.get("/features-obras/detalhes", handleDetalhes);
app.get("/features-obras/detalhes", handleDetalhes);

// Handler reutilizável para Sincronização (GET / POST)
const handleSincronizar = async (req, res) => {
  try {
    let listaDetalhes;

    if (Array.isArray(req.body) && req.body.length > 0) {
      listaDetalhes = req.body;
    } else if (req.body && Array.isArray(req.body.detalhes) && req.body.detalhes.length > 0) {
      listaDetalhes = req.body.detalhes;
    } else {
      listaDetalhes = await obterDetalhesFeatures(req.query || {});
    }

    const resultado = await dbService.sincronizarObrasComBanco(listaDetalhes);
    return json(res, 200, resultado);
  } catch (e) {
    console.error("💥 Erro na rota /features-obras/sincronizar:", e.message);
    return json(res, 500, {
      sucesso: false,
      erro: "Falha ao sincronizar registros com o banco de dados.",
      detalhes: e.message,
    });
  }
};

// Rota GET/POST /features-obras/sincronizar
router.get("/features-obras/sincronizar", handleSincronizar);
router.post("/features-obras/sincronizar", handleSincronizar);
app.get("/features-obras/sincronizar", handleSincronizar);
app.post("/features-obras/sincronizar", handleSincronizar);

// Handler reutilizável para Comparação (GET / POST)
const handleComparar = async (req, res) => {
  try {
    let listaDetalhes;

    if (Array.isArray(req.body) && req.body.length > 0) {
      listaDetalhes = req.body;
    } else if (req.body && Array.isArray(req.body.detalhes) && req.body.detalhes.length > 0) {
      listaDetalhes = req.body.detalhes;
    } else {
      listaDetalhes = await obterDetalhesFeatures(req.query || {});
    }

    const resultado = await dbService.compararObrasComBanco(listaDetalhes);
    return json(res, 200, resultado);
  } catch (e) {
    console.error("💥 Erro na rota /features-obras/comparar:", e.message);
    return json(res, 500, {
      sucesso: false,
      erro: "Falha ao comparar registros com o banco de dados.",
      detalhes: e.message,
    });
  }
};

// Rota GET/POST /features-obras/comparar
router.get("/features-obras/comparar", handleComparar);
router.post("/features-obras/comparar", handleComparar);
app.get("/features-obras/comparar", handleComparar);
app.post("/features-obras/comparar", handleComparar);





/* =========================
   FEATURES OBRAS - CONSULTA OBRA UNIFICADA (ArcGIS + Stored Procedure SQL Server)
   ========================= */

router.get("/features-obras/consultaObra", async (req, res) => {
  try {
    const { id, globalid } = req.query;

    if (!globalid || !globalid.trim()) {
      return json(res, 400, {
        erro: "O parâmetro 'globalid' é obrigatório.",
      });
    }

    const cleanGlobalId = globalid.trim();
    // No banco de dados, o GUID é armazenado sem chaves e em caixa alta (ex: 3FDCE908-FAFF-4A15-8DBE-3EE5CE552374)
    const dbGlobalId = cleanGlobalId.replace(/[{}]/g, "").toUpperCase();

    // Nome da Procedure obtido do .env ou padrão sp_ObterDetalhesObra
    const dbProcName = process.env.DB_PROC_OBRAS_DETALHES || "sp_ObterDetalhesObra";

    // 1. Consulta ao Banco de Dados (Stored Procedure)
    // Passamos exatamente 1 parâmetro 'GlobalId' exigido pela Stored Procedure (@GlobalId)
    const dbPromise = dbService.executarProcedure(dbProcName, {
      GlobalId: dbGlobalId,
    });

    // 2. Consulta ao Portal ArcGIS
    const token = await getToken();
    let q = req.query.q;
    if (id) {
      q = `id:"${id.trim()}"`;
    } else if (!q) {
      q = `(tags:"obras_acompanhamento") AND type:"Feature Service"`;
    }

    const num = Math.min(Number(req.query.limit) || 50, 100);
    const params = new URLSearchParams({
      q,
      f: "json",
      num: String(num),
      token,
    });

    const searchUrl = `${PORTAL}/sharing/rest/search?${params.toString()}`;

    const arcgisPromise = (async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15_000);
      let r;
      try {
        r = await fetch(searchUrl, { signal: controller.signal });
      } finally {
        clearTimeout(timeoutId);
      }

      const raw = await r.text();
      const data = safeJsonParse(raw);

      if (!data || !Array.isArray(data.results)) {
        throw new Error("Resposta inválida do Portal ArcGIS");
      }

      let items = data.results;
      if (id) {
        items = items.filter((item) => item.id === id.trim());
      }

      return Promise.all(
        items.map(async (item) => {
          const rawUrl = item.sourceUrl || item.url;
          const originalUrl = rawUrl ? rawUrl.replace(/\/+$/, "") : null;
          const layer0Url = originalUrl ? `${originalUrl}/0` : null;

          const proxiedLayerUrl = originalUrl
            ? `${originalUrl.replace(/^https?:\/\/sig\.dnit\.gov\.br/, `${PUBLIC_BASE_URL}/dnit-proxy`)}/0`
            : null;

          let fields = [];
          let registros = [];
          let erro = null;

          if (layer0Url) {
            try {
              // Metadados da camada (fields)
              const metaCtrl = new AbortController();
              const metaTimeout = setTimeout(() => metaCtrl.abort(), 10_000);
              let rMeta;
              try {
                rMeta = await fetch(`${layer0Url}?f=json&token=${token}`, {
                  signal: metaCtrl.signal,
                  headers: { Referer: ARCGIS_REFERER },
                });
              } finally {
                clearTimeout(metaTimeout);
              }
              const dMeta = safeJsonParse(await rMeta.text());
              if (dMeta && Array.isArray(dMeta.fields)) {
                fields = dMeta.fields;
              }

              // Consulta os registros da camada (/query)
              const whereClause = `globalid='${cleanGlobalId}' OR globalid='{${dbGlobalId}}' OR globalid='${dbGlobalId}'`;

              const queryCtrl = new AbortController();
              const queryTimeout = setTimeout(() => queryCtrl.abort(), 10_000);
              let rQuery;
              try {
                rQuery = await fetch(
                  `${layer0Url}/query?where=${encodeURIComponent(whereClause)}&outFields=*&f=json&token=${token}`,
                  {
                    signal: queryCtrl.signal,
                    headers: { Referer: ARCGIS_REFERER },
                  }
                );
              } finally {
                clearTimeout(queryTimeout);
              }
              const dQuery = safeJsonParse(await rQuery.text());
              if (dQuery && Array.isArray(dQuery.features)) {
                registros = dQuery.features.map((f) => f.attributes);
              }

              // Filtro em memória garantindo tratamento insensível a chaves e maiúsculas/minúsculas
              const normTargetGid = dbGlobalId.toLowerCase();
              registros = registros.filter((reg) => {
                const regGid = String(reg.globalid || reg.GLOBALID || reg.GlobalID || "")
                  .trim()
                  .replace(/[{}]/g, "")
                  .toLowerCase();
                return regGid === normTargetGid;
              });
            } catch (e) {
              erro = e.message;
            }
          }

          return {
            id: item.id,
            title: item.title,
            featureUrl: proxiedLayerUrl,
            fields,
            totalRegistros: registros.length,
            registros,
            erro,
          };
        })
      );
    })();

    // Executa ambas as buscas em paralelo
    const [arcgisResult, dbResult] = await Promise.allSettled([arcgisPromise, dbPromise]);

    let dadosArcgis = [];
    let erroArcgis = null;
    if (arcgisResult.status === "fulfilled") {
      dadosArcgis = arcgisResult.value;
    } else {
      erroArcgis = arcgisResult.reason?.message || "Erro ao consultar dados no ArcGIS";
    }

    let dadosBanco = [];
    let todosRecordsets = [];
    let erroBanco = null;
    if (dbResult.status === "fulfilled") {
      // dbResult.value é o array de recordsets retornado pelo driver mssql
      todosRecordsets = Array.isArray(dbResult.value) ? dbResult.value : [];
      dadosBanco = todosRecordsets.length > 0 ? todosRecordsets[0] : [];
    } else {
      erroBanco = dbResult.reason?.message || "Erro ao executar Stored Procedure no Banco";
    }

    return json(res, 200, {
      globalid: cleanGlobalId,
      globalidFormatadoDB: dbGlobalId,
      arcgis: {
        sucesso: !erroArcgis,
        erro: erroArcgis,
        camadas: dadosArcgis,
      },
      banco: {
        sucesso: !erroBanco,
        procedure: dbProcName,
        erro: erroBanco,
        totalRegistros: dadosBanco.length,
        registros: dadosBanco,
        ...(todosRecordsets.length > 1 ? { recordsets: todosRecordsets } : {}),
      },
    });
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});



/* =========================
   PLANET — tiles proxy
   ========================= */

router.get("/planet/tiles/:z/:x/:y.:ext", async (req, res) => {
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
    res.setHeader(
      "Content-Type",
      r.headers.get("content-type") || `image/${realExt}`
    );
    res.setHeader(
      "Cache-Control",
      r.headers.get("cache-control") || "public, max-age=86400"
    );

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

router.get("/planet/mosaics", async (req, res) => {
  try {
    const r = await fetch(
      `${PLANET_WMTS_URL}?api_key=${encodeURIComponent(PLANET_API_KEY)}`
    );
    const xml = await r.text();

    if (!r.ok) {
      return json(res, 500, { erro: "Falha WMTS Planet", status: r.status });
    }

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
        tileUrl: `${PUBLIC_BASE_URL}/planet/tiles/{z}/{x}/{y}.png?mosaic=${encodeURIComponent(
          id
        )}`,
      });
    }

    return json(res, 200, layers);
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});

/* =========================
   ORIENTED IMAGERY (Versão Padronizada com Proxy CORS)
   ========================= */

router.get("/oriented-imagery", async (req, res) => {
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
    console.log(
      "🔎 /oriented-imagery params:",
      Object.fromEntries(params.entries())
    );
    console.log("🔎 /oriented-imagery URL:", searchUrl);

    // Timeout de 15s para não bloquear se o Portal travar
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);
    let resp;
    try {
      resp = await fetch(searchUrl, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }

    const raw = await resp.text();

    if (!resp.ok) {
      console.error(
        "❌ ArcGIS search falhou (/oriented-imagery):",
        resp.status,
        raw.slice(0, 300)
      );
      return json(res, 502, {
        erro: "Falha ao buscar camadas Oriented Imagery no Portal",
        detalhes: raw,
      });
    }

    const data = safeJsonParse(raw);
    if (!data || !Array.isArray(data.results)) {
      console.error(
        "❌ Resposta inesperada do Portal (/oriented-imagery):",
        raw.slice(0, 300)
      );
      return json(res, 502, { erro: "Resposta inválida do Portal" });
    }

    const resultados = data.results.map((item) => {
      const portalItemId = item.id;
      const originalServiceUrl = item.url || null;

      // 💡 PADRONIZADO: Mesma Regex utilizada no map-image-layers e point-layer.
      // Suporta http/https de forma dinâmica e evita problemas com a rota do proxy.
      const serviceUrl = originalServiceUrl
        ? originalServiceUrl.replace(/^https?:\/\/sig\.dnit\.gov\.br/, `${PUBLIC_BASE_URL}/dnit-proxy`)
        : null;

      const thumbnailUrl = item.thumbnail
        ? `${PORTAL}/sharing/rest/content/items/${portalItemId}/info/${item.thumbnail}`
        : null;

      const portalItemUrl = `${PORTAL}/home/item.html?id=${portalItemId}`;

      return {
        id: portalItemId,
        title: item.title,
        descricao: item.snippet || item.description || null,
        tipo: item.type,
        owner: item.owner,
        access: item.access,
        serviceUrl, // 👈 Agora o frontend React consumirá as imagens 360 através do seu proxy seguro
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
   POINT LAYER (Versão Padronizada)
   ========================= */

router.get("/point-layer", async (req, res) => {
  try {
    const token = await getToken();

    const q = `(tags:"obras") AND type:"Feature Service"`;
    const num = Math.min(Number(req.query.limit) || 50, 100);

    const params = new URLSearchParams({
      q,
      f: "json",
      num: String(num),
      token,
    });

    const searchUrl = `${PORTAL}/sharing/rest/search?${params.toString()}`;
    console.log(
      "🔎 /point-layer params:",
      Object.fromEntries(params.entries())
    );
    console.log("🔎 /point-layer URL:", searchUrl);

    // Timeout de 15s para não bloquear se o Portal travar
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);
    let resp;
    try {
      resp = await fetch(searchUrl, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }

    const raw = await resp.text();

    if (!resp.ok) {
      console.error(
        "❌ ArcGIS search falhou (/point-layer):",
        resp.status,
        raw.slice(0, 300)
      );
      return json(res, 502, {
        erro: "Falha ao buscar camadas point-layer no Portal",
        detalhes: raw,
      });
    }

    const data = safeJsonParse(raw);
    if (!data || !Array.isArray(data.results)) {
      console.error(
        "❌ Resposta inesperada do Portal (/point-layer):",
        raw.slice(0, 300)
      );
      return json(res, 502, { erro: "Resposta inválida do Portal" });
    }

    const resultados = data.results.map((item) => {
      const portalItemId = item.id;
      const originalServiceUrl = item.url || null;

      // 💡 IDÊNTICO AO MAP IMAGE LAYERS: Suporta http/https e evita barras duplicadas no proxy
      const serviceUrl = originalServiceUrl
        ? originalServiceUrl.replace(/^https?:\/\/sig\.dnit\.gov\.br/, `${PUBLIC_BASE_URL}/dnit-proxy`)
        : null;

      const thumbnailUrl = item.thumbnail
        ? `${PORTAL}/sharing/rest/content/items/${portalItemId}/info/${item.thumbnail}`
        : null;

      const portalItemUrl = `${PORTAL}/home/item.html?id=${portalItemId}`;

      return {
        id: portalItemId,
        title: item.title,
        descricao: item.snippet || item.description || null,
        tipo: item.type,
        owner: item.owner,
        access: item.access,
        serviceUrl, // Enviado perfeitamente formatado para o proxy reverso com RegExp
        portalItemUrl,
        thumbnailUrl,
      };
    });

    return json(res, 200, resultados);
  } catch (err) {
    console.error("💥 Erro ao buscar point-layer:", err);
    return json(res, 500, {
      erro: "Erro ao buscar camadas point-layer",
      detalhes: err.message,
    });
  }
});

/* =========================
   MAP IMAGE LAYERS
   ========================= */

// Lista serviços do tipo Map Image Layer (Map Service)
// e hidrata cada serviceUrl com o JSON do próprio MapServer.
router.get("/map-image-layers", async (req, res) => {
  try {
    const token = await getToken();

    const q = `(tags:"drone") AND type:"Map Service"`;
    const num = Math.min(Number(req.query.limit) || 50, 100);

    const params = new URLSearchParams({
      q,
      f: "json",
      num: String(num),
      token,
    });

    const searchUrl = `${PORTAL}/sharing/rest/search?${params.toString()}`;
    console.log(
      "🔎 /map-image-layers params:",
      Object.fromEntries(params.entries())
    );
    console.log("🔎 /map-image-layers URL:", searchUrl);

    // Timeout de 15s para não bloquear se o Portal travar
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);
    let resp;
    try {
      resp = await fetch(searchUrl, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }

    const raw = await resp.text();

    if (!resp.ok) {
      console.error(
        "❌ ArcGIS search falhou (/map-image-layers):",
        resp.status,
        raw.slice(0, 300)
      );
      return json(res, 502, {
        erro: "Falha ao buscar Map Image Layers no Portal",
        detalhes: raw,
      });
    }

    const data = safeJsonParse(raw);
    if (!data || !Array.isArray(data.results)) {
      console.error(
        "❌ Resposta inesperada do Portal (/map-image-layers):",
        raw.slice(0, 300)
      );
      return json(res, 502, { erro: "Resposta inválida do Portal" });
    }

    const baseItems = data.results.map((item) => {
      const portalItemId = item.id;
      const originalServiceUrl = item.url || null;

      // Substitui a URL do DNIT pela URL do Proxy do Backend (suporta http e https)
      const serviceUrl = originalServiceUrl
        ? originalServiceUrl.replace(/^https?:\/\/sig\.dnit\.gov\.br/, `${PUBLIC_BASE_URL}/dnit-proxy`)
        : null;

      const thumbnailUrl = item.thumbnail
        ? `${PORTAL}/sharing/rest/content/items/${portalItemId}/info/${item.thumbnail}`
        : null;

      const portalItemUrl = `${PORTAL}/home/item.html?id=${portalItemId}`;

      return {
        id: portalItemId,
        title: item.title,
        descricao: item.snippet || item.description || null,
        tipo: item.type,
        owner: item.owner,
        access: item.access,
        tags: item.tags || [],
        created: item.created || null,
        modified: item.modified || null,
        originalServiceUrl, // temporário — usado em fetchServiceMetadata (server-to-server)
        serviceUrl,         // mascarado — enviado ao React via proxy
        portalItemUrl,
        thumbnailUrl,
      };
    });

    // Lotes para não abrir requests demais ao mesmo tempo
    const batches = chunkArray(baseItems, 10);
    const resultados = [];

    for (const batch of batches) {
      const enrichedBatch = await Promise.all(
        batch.map(async (item) => {
          // 💡 IMPORTANTE: Passamos originalServiceUrl para o metadado rodar direto server-to-server
          const meta = await fetchServiceMetadata(item.originalServiceUrl || item.serviceUrl, token);

          // Removemos a propriedade temporária para limpar o payload enviado ao React
          const { originalServiceUrl, ...cleanItem } = item;

          return {
            ...cleanItem,
            serviceName: meta.serviceName,
            mapName: meta.mapName,
            fullExtent: meta.fullExtent,
            initialExtent: meta.initialExtent,
            spatialReference: meta.spatialReference,
            serviceDescription: meta.serviceDescription,
            documentInfo: meta.documentInfo || null,
            layers: meta.layers || [],
            units: meta.units || null,
            supportsDynamicLayers: meta.supportsDynamicLayers || false,
            metadataError: meta.metadataError,
          };
        })
      );

      resultados.push(...enrichedBatch);
    }

    return json(res, 200, resultados);
  } catch (err) {
    console.error("💥 Erro ao buscar Map Image Layers:", err);
    return json(res, 500, {
      erro: "Erro ao buscar Map Image Layers",
      detalhes: err.message,
    });
  }
});


/* =========================
   WAYBACK (opcional)
   ========================= */

router.get("/wayback/tile/:level/:row/:col", async (req, res) => {
  try {
    const { level, row, col } = req.params;
    const upstream = `${WAYBACK_TILE_BASE}/${level}/${row}/${col}`;

    const r = await fetch(upstream);

    res.status(r.status);
    res.setHeader(
      "Content-Type",
      r.headers.get("content-type") || "image/jpeg"
    );
    res.setHeader(
      "Cache-Control",
      r.headers.get("cache-control") || "public, max-age=86400"
    );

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
   DNIT CORS PROXY REVERSO
   ========================= */

// Usando RegExp nativa para evitar incompatibilidades de versão do path-to-regexp
router.all(/^\/dnit-proxy\/(.+)/, async (req, res) => {
  try {
    const rastroPath = req.params[0]; // Pega o resto da URL capturado pelo (.+)
    const queryParams = new URLSearchParams(req.query).toString();

    // Reconstrói a URL apontando para o servidor do DNIT
    const upstreamUrl = `https://sig.dnit.gov.br/${rastroPath}${queryParams ? "?" + queryParams : ""}`;

    const fetchOptions = {
      method: req.method,
      headers: {
        "Accept": req.headers["accept"] || "*/*",
        "Content-Type": req.headers["content-type"] || "application/x-www-form-urlencoded"
      }
    };

    if (["POST", "PUT"].includes(req.method)) {
      fetchOptions.body = typeof req.body === "object" ? JSON.stringify(req.body) : req.body;
    }

    const r = await fetch(upstreamUrl, fetchOptions);

    res.status(r.status);

    if (r.headers.get("content-type")) res.setHeader("Content-Type", r.headers.get("content-type"));
    if (r.headers.get("cache-control")) res.setHeader("Cache-Control", r.headers.get("cache-control"));

    if (!r.ok) {
      const body = await r.text();
      return res.end(body);
    }

    r.body.pipe(res);

  } catch (e) {
    console.error("💥 Erro no proxy do DNIT:", e.message);
    return json(res, 500, { erro: "Falha ao tunelar requisição para o DNIT", detalhes: e.message });
  }
});
/* =========================
   Mount
   ========================= */

app.use("/", router);
app.use("/consumeapi", router);

/* =========================
   Start
   ========================= */

app.listen(PORT, () => {
  console.log(`✅ API ouvindo em http://0.0.0.0:${PORT}`);
});