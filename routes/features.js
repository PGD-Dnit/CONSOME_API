const express = require("express");
const dbService = require("../services/dbService");
const {
  fetchWithTimeout,
  json,
  getToken,
  safeJsonParse,
  chunkArray,
  toProxyUrl,
  formatGuid,
  GUID_REGEX,
  PORTAL,
  ARCGIS_REFERER,
} = require("../lib/common");

const router = express.Router();

async function buscarItensPortal(q, limit, token) {
  const num = Math.min(Number(limit) || 50, 100);
  const params = new URLSearchParams({ q, f: "json", num: String(num), token });
  const r = await fetchWithTimeout(`${PORTAL}/sharing/rest/search?${params.toString()}`, {}, 15_000);
  const raw = await r.text();
  const data = safeJsonParse(raw);

  if (!data || !Array.isArray(data.results)) {
    const err = new Error("Resposta invalida do Portal ArcGIS");
    err.status = 502;
    err.detalhes = raw.slice(0, 200);
    throw err;
  }

  return data.results;
}

router.get("/features", async (req, res) => {
  try {
    const token = await getToken();
    const results = await buscarItensPortal(
      `(tags:"featuresDnit") AND type:"Feature Service"`,
      req.query.limit,
      token
    );

    return json(
      res,
      200,
      results.map((item) => {
        const proxied = toProxyUrl(item.sourceUrl || item.url);
        return {
          id: item.id,
          title: item.title,
          featureUrl: proxied ? `${proxied}/0` : null,
        };
      })
    );
  } catch (e) {
    return json(res, e.status || 500, { erro: e.message, detalhes: e.detalhes });
  }
});

router.get("/features-obras", async (req, res) => {
  try {
    const token = await getToken();
    const results = await buscarItensPortal(
      `(tags:"obras_acompanhamento") AND type:"Feature Service"`,
      req.query.limit,
      token
    );

    return json(
      res,
      200,
      results.map((item) => {
        const proxied = toProxyUrl(item.sourceUrl || item.url);
        return {
          ...item,
          id: item.id,
          title: item.title,
          featureUrl: proxied ? `${proxied}/0` : null,
        };
      })
    );
  } catch (e) {
    return json(res, e.status || 500, { erro: e.message, detalhes: e.detalhes });
  }
});

async function consultarCamadaObra(item, token, normGuidFiltro = null) {
  const rawUrl = item.sourceUrl || item.url;
  const originalUrl = rawUrl ? rawUrl.replace(/\/+$/, "") : null;
  const layer0Url = originalUrl ? `${originalUrl}/0` : null;
  const proxiedBase = toProxyUrl(originalUrl);
  const proxiedLayerUrl = proxiedBase ? `${proxiedBase}/0` : null;

  let fields = [];
  let registros = [];
  let erro = null;

  if (layer0Url) {
    try {
      const rMeta = await fetchWithTimeout(
        `${layer0Url}?f=json&token=${encodeURIComponent(token)}`,
        { headers: { Referer: ARCGIS_REFERER } },
        10_000
      );
      const dMeta = safeJsonParse(await rMeta.text());
      if (dMeta && Array.isArray(dMeta.fields)) {
        fields = dMeta.fields;
      }

      let whereClause = "1=1";
      if (normGuidFiltro) {
        whereClause = `globalid='${normGuidFiltro}' OR globalid='{${normGuidFiltro}}'`;
      }

      const rQuery = await fetchWithTimeout(
        `${layer0Url}/query?where=${encodeURIComponent(whereClause)}&outFields=*&f=json&token=${encodeURIComponent(token)}`,
        { headers: { Referer: ARCGIS_REFERER } },
        10_000
      );
      const dQuery = safeJsonParse(await rQuery.text());
      if (dQuery && Array.isArray(dQuery.features)) {
        registros = dQuery.features.map((f) => f.attributes);
      }

      if (normGuidFiltro) {
        registros = registros.filter(
          (reg) => formatGuid(reg.globalid || reg.GLOBALID || reg.GlobalID) === normGuidFiltro
        );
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
}

async function obterDetalhesFeatures(queryParams = {}) {
  const token = await getToken();
  const idLimpo = queryParams.id ? String(queryParams.id).replace(/[^a-zA-Z0-9_-]/g, "") : "";
  const normGuid = queryParams.globalid ? formatGuid(queryParams.globalid) : null;

  if (normGuid && !GUID_REGEX.test(normGuid)) {
    throw new Error("Parametro 'globalid' invalido.");
  }

  let q = queryParams.q;
  if (idLimpo) {
    q = `id:"${idLimpo}"`;
  } else if (!q) {
    q = `(tags:"obras_acompanhamento") AND type:"Feature Service"`;
  }

  let items = await buscarItensPortal(q, queryParams.limit, token);
  if (idLimpo) {
    items = items.filter((item) => item.id === idLimpo);
  }

  const lotes = chunkArray(items, 10);
  const detalhes = [];
  for (const lote of lotes) {
    const parcial = await Promise.all(
      lote.map((item) => consultarCamadaObra(item, token, normGuid))
    );
    detalhes.push(...parcial);
  }

  return detalhes;
}

router.get("/features-obras/detalhes", async (req, res) => {
  try {
    const detalhes = await obterDetalhesFeatures(req.query);
    return json(res, 200, detalhes);
  } catch (e) {
    return json(res, e.status || 500, { erro: e.message });
  }
});

let syncGlobalEmCurso = null;

async function executarSincronizacaoGlobal(opcoes = {}) {
  if (syncGlobalEmCurso) {
    return syncGlobalEmCurso;
  }

  syncGlobalEmCurso = (async () => {
    const listaDetalhes = await obterDetalhesFeatures({});
    return dbService.sincronizarObrasComBanco(listaDetalhes, {
      permitirExcluirObras: opcoes.permitirExcluirObras !== false,
      permitirDesativarFeatures: opcoes.permitirDesativarFeatures !== false,
    });
  })();

  try {
    return await syncGlobalEmCurso;
  } finally {
    syncGlobalEmCurso = null;
  }
}

function iniciarAgendamentoSincronizacao() {
  const intervaloMin =
    process.env.SYNC_OBRAS_INTERVAL_MINUTES !== undefined
      ? Number(process.env.SYNC_OBRAS_INTERVAL_MINUTES)
      : 60;

  if (!Number.isFinite(intervaloMin) || intervaloMin <= 0) {
    return;
  }

  const rodarCiclo = async (origem) => {
    const t0 = Date.now();
    try {
      const res = await executarSincronizacaoGlobal();
      const segs = ((Date.now() - t0) / 1000).toFixed(1);
      const r = res?.resumo || {};
      console.info(
        `[sync] ciclo (${origem}) concluido em ${segs}s | ` +
        `features: +${r.features?.inseridas || 0} ~${r.features?.atualizadas || 0} -${r.features?.desativadas || 0} | ` +
        `obras: +${r.obras?.inseridas || 0} ~${r.obras?.atualizadas || 0} -${r.obras?.deletadas || 0}`
      );
    } catch (e) {
      console.error(`[sync] falha no ciclo (${origem}):`, e.message);
    }
  };

  setTimeout(() => rodarCiclo("boot"), 3000);
  setInterval(() => rodarCiclo(`${intervaloMin}m`), intervaloMin * 60 * 1000);
  console.info(`[sync] agendamento ativo a cada ${intervaloMin} min`);
}

function extrairOpcoesSync(req) {
  const isEscopoFiltrado = Boolean(
    req.query?.id || req.body?.id || req.query?.globalid || req.body?.globalid
  );
  const temDetalhesNoBody =
    (Array.isArray(req.body) && req.body.length > 0) ||
    (req.body && Array.isArray(req.body.detalhes) && req.body.detalhes.length > 0);

  const permitirExcluirObras =
    req.query?.permitirExcluirObras !== "false" &&
    req.body?.permitirExcluirObras !== false &&
    req.query?.permitirExcluir !== "false" &&
    req.body?.permitirExcluir !== false;

  const permitirDesativarFeatures =
    !isEscopoFiltrado &&
    req.query?.permitirDesativarFeatures !== "false" &&
    req.body?.permitirDesativarFeatures !== false;

  return { isEscopoFiltrado, temDetalhesNoBody, permitirExcluirObras, permitirDesativarFeatures };
}

const handleSincronizar = async (req, res) => {
  try {
    const opts = extrairOpcoesSync(req);

    if (!opts.isEscopoFiltrado && !opts.temDetalhesNoBody) {
      const resultado = await executarSincronizacaoGlobal(opts);
      return json(res, 200, resultado);
    }

    let listaDetalhes;
    if (Array.isArray(req.body) && req.body.length > 0) {
      listaDetalhes = req.body;
    } else if (req.body && Array.isArray(req.body.detalhes) && req.body.detalhes.length > 0) {
      listaDetalhes = req.body.detalhes;
    } else {
      listaDetalhes = await obterDetalhesFeatures({ ...req.body, ...req.query });
    }

    const resultado = await dbService.sincronizarObrasComBanco(listaDetalhes, opts);
    return json(res, 200, resultado);
  } catch (e) {
    console.error("[sync] erro em /features-obras/sincronizar:", e.message);
    return json(res, 500, {
      sucesso: false,
      erro: "Falha ao sincronizar registros com o banco de dados.",
      detalhes: e.message,
    });
  }
};

router.get("/features-obras/sincronizar", handleSincronizar);
router.post("/features-obras/sincronizar", handleSincronizar);

const handleComparar = async (req, res) => {
  try {
    const opts = extrairOpcoesSync(req);
    let listaDetalhes;

    if (Array.isArray(req.body) && req.body.length > 0) {
      listaDetalhes = req.body;
    } else if (req.body && Array.isArray(req.body.detalhes) && req.body.detalhes.length > 0) {
      listaDetalhes = req.body.detalhes;
    } else {
      listaDetalhes = await obterDetalhesFeatures({ ...req.body, ...req.query });
    }

    const resultado = await dbService.compararObrasComBanco(listaDetalhes, opts);
    return json(res, 200, resultado);
  } catch (e) {
    console.error("[sync] erro em /features-obras/comparar:", e.message);
    return json(res, 500, {
      sucesso: false,
      erro: "Falha ao comparar registros com o banco de dados.",
      detalhes: e.message,
    });
  }
};

router.get("/features-obras/comparar", handleComparar);
router.post("/features-obras/comparar", handleComparar);

router.get("/features-obras/consultaObra", async (req, res) => {
  try {
    const { id, globalid, q, limit } = req.query;
    const dbGlobalId = formatGuid(globalid);

    if (!dbGlobalId || !GUID_REGEX.test(dbGlobalId)) {
      return json(res, 400, { erro: "O parametro 'globalid' e obrigatorio e deve ser um GUID valido." });
    }

    const dbProcName = process.env.DB_PROC_OBRAS_DETALHES || "sp_ObterDetalhesObra";

    const [arcgisResult, dbResult] = await Promise.allSettled([
      obterDetalhesFeatures({ id, globalid: dbGlobalId, q, limit }),
      dbService.executarProcedure(dbProcName, { GlobalId: dbGlobalId }),
    ]);

    const dadosArcgis = arcgisResult.status === "fulfilled" ? arcgisResult.value : [];
    const erroArcgis =
      arcgisResult.status === "rejected"
        ? arcgisResult.reason?.message || "Erro ao consultar dados no ArcGIS"
        : null;

    const todosRecordsets =
      dbResult.status === "fulfilled" && Array.isArray(dbResult.value) ? dbResult.value : [];
    const dadosBanco = todosRecordsets.length > 0 ? todosRecordsets[0] : [];
    const erroBanco =
      dbResult.status === "rejected"
        ? dbResult.reason?.message || "Erro ao executar procedure no banco"
        : null;

    return json(res, 200, {
      globalid: String(globalid).trim(),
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

router.iniciarAgendamentoSincronizacao = iniciarAgendamentoSincronizacao;

module.exports = router;
