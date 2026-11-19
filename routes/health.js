const express = require("express");
const dbService = require("../services/dbService");
const { json, PORTAL, PLANET_WMTS_URL } = require("../lib/common");

const router = express.Router();

router.get("/health", async (_req, res) => {
  const dbStatus = await dbService.testConnection();
  return json(res, 200, {
    ok: true,
    version: "v2",
    portal: PORTAL,
    planet: PLANET_WMTS_URL,
    database: dbStatus,
  });
});

router.get("/health/db", async (_req, res) => {
  const status = await dbService.testConnection();
  const code = status.connected ? 200 : 503;
  return json(res, code, { ok: status.connected, database: "SQL Server", status });
});

if (process.env.NODE_ENV === "development") {
  router.get("/db/dados", async (req, res) => {
    try {
      const tabela = req.query.tabela;
      if (!tabela) {
        return json(res, 400, { erro: "Parametro 'tabela' obrigatorio." });
      }
      const limit = Number(req.query.limit) || 50;
      const dados = await dbService.buscarRegistros(tabela, limit);
      return json(res, 200, dados);
    } catch (e) {
      return json(res, 500, { erro: e.message });
    }
  });
}

module.exports = router;
