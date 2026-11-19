const express = require("express");
const dbService = require("../services/dbService");
const { json, GUID_REGEX, formatGuid } = require("../lib/common");

const router = express.Router();

const handleErro = (res, rota, e) => {
  console.error(`[obras-contratos] ${rota}:`, e.message);
  return json(res, 500, { sucesso: false, erro: e.message });
};

router.get("/contratos", async (_req, res) => {
  try {
    const recordsets = await dbService.executarProcedure("sp_ListarContratos");
    return json(res, 200, recordsets[0] || []);
  } catch (e) {
    return handleErro(res, "GET /contratos", e);
  }
});

router.get("/obras/selecao", async (_req, res) => {
  try {
    const recordsets = await dbService.executarProcedure("sp_ListarObrasParaSelecao");
    return json(res, 200, recordsets[0] || []);
  } catch (e) {
    return handleErro(res, "GET /obras/selecao", e);
  }
});

router.get("/obras/associadas", async (_req, res) => {
  try {
    const recordsets = await dbService.executarProcedure("sp_ListarObrasAssociadasContratos");
    return json(res, 200, recordsets[0] || []);
  } catch (e) {
    return handleErro(res, "GET /obras/associadas", e);
  }
});

router.post("/associar", async (req, res) => {
  const contratoId = Number(req.body?.contratoId);
  const globalId = formatGuid(req.body?.globalId);

  if (!Number.isInteger(contratoId) || contratoId <= 0) {
    return json(res, 400, { erro: "'contratoId' deve ser um inteiro positivo." });
  }
  if (!globalId || !GUID_REGEX.test(globalId)) {
    return json(res, 400, { erro: "'globalId' obrigatorio e deve ser um GUID valido." });
  }

  try {
    const recordsets = await dbService.executarProcedure("sp_AssociarObraContrato", {
      GlobalId: globalId,
      ContratoId: contratoId,
    });

    return json(res, 201, {
      sucesso: true,
      mensagem: "Obra associada ao contrato com sucesso.",
      vinculo: recordsets[0]?.[0] || null,
    });
  } catch (e) {
    if (/já está vinculada/i.test(e.message)) {
      return json(res, 409, { sucesso: false, erro: e.message });
    }
    return handleErro(res, "POST /associar", e);
  }
});

router.delete("/vinculos/:vinculoId", async (req, res) => {
  const vinculoId = Number(req.params.vinculoId);
  if (!Number.isInteger(vinculoId) || vinculoId <= 0) {
    return json(res, 400, { erro: "'vinculoId' deve ser um inteiro positivo." });
  }

  try {
    const recordsets = await dbService.executarProcedure("sp_DesassociarObraContrato", {
      VinculoId: vinculoId,
    });
    const linhasAfetadas = recordsets[0]?.[0]?.LinhasAfetadas ?? 0;

    if (linhasAfetadas === 0) {
      return json(res, 404, { sucesso: false, erro: "Vinculo nao encontrado." });
    }

    return json(res, 200, {
      sucesso: true,
      mensagem: "Obra desvinculada do contrato com sucesso.",
      linhasAfetadas,
    });
  } catch (e) {
    return handleErro(res, "DELETE /vinculos/:vinculoId", e);
  }
});

module.exports = router;
