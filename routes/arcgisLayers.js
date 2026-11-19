const express = require("express");
const {
  fetchWithTimeout,
  json,
  getToken,
  safeJsonParse,
  chunkArray,
  fetchServiceMetadata,
  toProxyUrl,
  PORTAL,
} = require("../lib/common");

const router = express.Router();

async function buscarCamadasPortal(q, limit, token) {
  const num = Math.min(Number(limit) || 50, 100);
  const params = new URLSearchParams({ q, f: "json", num: String(num), token });
  const searchUrl = `${PORTAL}/sharing/rest/search?${params.toString()}`;

  const resp = await fetchWithTimeout(searchUrl, {}, 15_000);
  const raw = await resp.text();

  if (!resp.ok) {
    const err = new Error("Falha ao buscar camadas no Portal ArcGIS");
    err.status = 502;
    err.detalhes = raw;
    throw err;
  }

  const data = safeJsonParse(raw);
  if (!data || !Array.isArray(data.results)) {
    const err = new Error("Resposta invalida do Portal ArcGIS");
    err.status = 502;
    throw err;
  }

  return data.results;
}

function mapearItemPortal(item) {
  const portalItemId = item.id;
  const originalServiceUrl = item.url || null;
  const serviceUrl = toProxyUrl(originalServiceUrl);
  const thumbnailUrl = item.thumbnail
    ? `${PORTAL}/sharing/rest/content/items/${portalItemId}/info/${item.thumbnail}`
    : null;

  return {
    id: portalItemId,
    title: item.title,
    descricao: item.snippet || item.description || null,
    tipo: item.type,
    owner: item.owner,
    access: item.access,
    originalServiceUrl,
    serviceUrl,
    portalItemUrl: `${PORTAL}/home/item.html?id=${portalItemId}`,
    thumbnailUrl,
  };
}

router.get("/oriented-imagery", async (req, res) => {
  try {
    const token = await getToken();
    const results = await buscarCamadasPortal(
      `(tags:"360") AND type:"Feature Service"`,
      req.query.limit,
      token
    );

    const itens = results.map((item) => {
      const { originalServiceUrl, ...dados } = mapearItemPortal(item);
      return dados;
    });

    return json(res, 200, itens);
  } catch (err) {
    console.error("[arcgis] /oriented-imagery:", err.message);
    return json(res, err.status || 500, {
      erro: "Erro ao buscar camadas Oriented Imagery",
      detalhes: err.detalhes || err.message,
    });
  }
});

router.get("/point-layer", async (req, res) => {
  try {
    const token = await getToken();
    const results = await buscarCamadasPortal(
      `(tags:"fotos-obras") AND type:"Feature Service"`,
      req.query.limit,
      token
    );

    const itens = results.map((item) => {
      const { originalServiceUrl, ...dados } = mapearItemPortal(item);
      return dados;
    });

    return json(res, 200, itens);
  } catch (err) {
    console.error("[arcgis] /point-layer:", err.message);
    return json(res, err.status || 500, {
      erro: "Erro ao buscar camadas point-layer",
      detalhes: err.detalhes || err.message,
    });
  }
});

router.get("/map-image-layers", async (req, res) => {
  try {
    const token = await getToken();
    const results = await buscarCamadasPortal(
      `(tags:"drone") AND type:"Map Service"`,
      req.query.limit,
      token
    );

    const baseItems = results.map((item) => ({
      ...mapearItemPortal(item),
      tags: item.tags || [],
      created: item.created || null,
      modified: item.modified || null,
    }));

    const batches = chunkArray(baseItems, 10);
    const resultados = [];

    for (const batch of batches) {
      const enriched = await Promise.all(
        batch.map(async (item) => {
          const meta = await fetchServiceMetadata(item.originalServiceUrl || item.serviceUrl, token);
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

      resultados.push(...enriched);
    }

    return json(res, 200, resultados);
  } catch (err) {
    console.error("[arcgis] /map-image-layers:", err.message);
    return json(res, err.status || 500, {
      erro: "Erro ao buscar Map Image Layers",
      detalhes: err.detalhes || err.message,
    });
  }
});

module.exports = router;
