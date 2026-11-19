const { sql, getPool } = require("../config/database");
const { formatGuid } = require("../lib/common");

const ATIVO = 1;
const INATIVO = 0;
const isInativo = (v) => v !== null && v !== undefined && Number(v) === INATIVO;

async function testConnection() {
  try {
    const pool = await getPool();
    const res = await pool.request().query("SELECT 1 AS status, GETDATE() AS serverTime");
    return { connected: true, serverTime: res.recordset[0]?.serverTime };
  } catch (err) {
    return { connected: false, error: err.message };
  }
}

async function executarQuery(queryText, params = {}) {
  try {
    const pool = await getPool();
    const req = pool.request();
    for (const [k, v] of Object.entries(params)) {
      req.input(k, v);
    }
    const res = await req.query(queryText);
    return res.recordset;
  } catch (err) {
    console.error("[db] erro em query:", err.message);
    throw err;
  }
}

async function executarProcedure(procedureName, params = {}) {
  try {
    const pool = await getPool();
    const req = pool.request();
    for (const [k, v] of Object.entries(params)) {
      req.input(k, v);
    }
    const res = await req.execute(procedureName);
    return res.recordsets;
  } catch (err) {
    console.error(`[db] erro na procedure ${procedureName}:`, err.message);
    throw err;
  }
}

async function buscarRegistros(tabela, limite = 50) {
  const nomeLimpo = String(tabela || "").replace(/[^a-zA-Z0-9_]/g, "");
  if (!nomeLimpo) throw new Error("Nome de tabela invalido");
  return executarQuery(`SELECT TOP (@limite) * FROM [dbo].[${nomeLimpo}]`, {
    limite: Number(limite) || 50,
  });
}

function extrairCamposObra(reg) {
  if (!reg || typeof reg !== "object") return null;

  const globalIdRaw = reg.globalid || reg.GlobalId || reg.GLOBALID || reg.GlobalID || null;
  const normGid = formatGuid(globalIdRaw);
  if (!normGid) return null;

  const rawOid = reg.objectid ?? reg.ObjectId ?? reg.OBJECTID ?? reg.ObjectID ?? null;
  const objectId = rawOid !== null && rawOid !== undefined && !isNaN(Number(rawOid)) ? Number(rawOid) : null;
  const nome = reg.nome_obra ?? reg.NomeObra ?? reg.nomeObra ?? reg.NM_OBRA ?? reg.Nome_Obra ?? null;
  const status = reg.status ?? reg.Status ?? reg.STATUS ?? reg.ds_status ?? null;

  return {
    globalIdRaw,
    globalIdNorm: normGid,
    objectId,
    nomeObra: nome !== null && nome !== undefined ? String(nome).trim() : null,
    statusObra: status !== null && status !== undefined ? String(status).trim() : null,
  };
}

async function carregarEstadoAtualBanco(pool) {
  const [resFeatures, resObras, resVinculos] = await Promise.all([
    pool.request().query("SELECT [Id], [IdFeature], [NomeCamada], [DataCarga], [Ativo] FROM [dbo].[TB_FEATURE]"),
    pool.request().query("SELECT [GlobalId], [IdFeature], [ObjectId], [NomeObra], [Status], [DataCriacao], [DataAtualizacao] FROM [dbo].[RegistrosObras]"),
    pool.request().query("SELECT [Id], [GlobalId], [ContratoId], [DataVinculo], [Ativo] FROM [dbo].[tb_RegistrosObras_contrato]"),
  ]);

  const featuresDB = resFeatures.recordset || [];
  const obrasDB = resObras.recordset || [];
  const vinculosDB = resVinculos.recordset || [];

  const mapFeaturesDB = new Map();
  for (const f of featuresDB) {
    if (f.IdFeature) {
      mapFeaturesDB.set(String(f.IdFeature).trim().toLowerCase(), f);
    }
  }

  const mapObrasDB = new Map();
  for (const o of obrasDB) {
    const normGid = formatGuid(o.GlobalId);
    if (normGid) {
      mapObrasDB.set(normGid, {
        ...o,
        GlobalIdNorm: normGid,
        IdFeatureNorm: o.IdFeature ? String(o.IdFeature).trim().toLowerCase() : "",
      });
    }
  }

  const mapVinculosDB = new Map();
  for (const v of vinculosDB) {
    const normGid = formatGuid(v.GlobalId);
    if (!normGid) continue;
    const arr = mapVinculosDB.get(normGid) || [];
    arr.push(v);
    mapVinculosDB.set(normGid, arr);
  }

  return { mapFeaturesDB, mapObrasDB, mapVinculosDB, featuresDB, obrasDB, vinculosDB };
}

function calcularDiferencasSincronizacao(listaDetalhes, estadoBanco, opcoes = {}) {
  const { mapFeaturesDB, mapObrasDB, mapVinculosDB } = estadoBanco;
  const permitirExcluirObras = opcoes.permitirExcluirObras !== false;
  const permitirDesativarFeatures = Boolean(opcoes.permitirDesativarFeatures);

  const plano = {
    features: { inserir: [], atualizar: [], desativar: [], reativar: [], inalteradas: [] },
    obras: { inserir: [], atualizar: [], deletar: [], inalteradas: [] },
    vinculosAfetadosPorDelecao: [],
    camadasComErroArcgis: [],
  };

  const arcgisFeatureIds = new Set();

  for (const item of listaDetalhes) {
    const idFeature = item.id ? String(item.id).trim() : null;
    const nomeCamada = item.title ? String(item.title).trim() : null;
    if (!idFeature) continue;

    const featureIdNorm = idFeature.toLowerCase();
    arcgisFeatureIds.add(featureIdNorm);

    if (item.erro) {
      plano.camadasComErroArcgis.push({ idFeature, nomeCamada, erro: item.erro });
      continue;
    }

    if (!mapFeaturesDB.has(featureIdNorm)) {
      plano.features.inserir.push({ idFeature, nomeCamada });
    } else {
      const dbFeature = mapFeaturesDB.get(featureIdNorm);
      if (isInativo(dbFeature.Ativo)) {
        plano.features.reativar.push({ idFeature, nomeCamada });
      }

      const nomeDB = dbFeature.NomeCamada ? String(dbFeature.NomeCamada).trim() : "";
      const nomeArcgis = nomeCamada || "";

      if (nomeDB !== nomeArcgis) {
        plano.features.atualizar.push({
          idFeature,
          nomeCamadaAnterior: dbFeature.NomeCamada,
          nomeCamadaNovo: nomeCamada,
        });
      } else {
        plano.features.inalteradas.push({ idFeature, nomeCamada });
      }
    }

    const registros = Array.isArray(item.registros) ? item.registros : [];
    const gidsCamada = new Set();

    for (const reg of registros) {
      const parsed = extrairCamposObra(reg);
      if (!parsed) continue;

      gidsCamada.add(parsed.globalIdNorm);

      if (!mapObrasDB.has(parsed.globalIdNorm)) {
        plano.obras.inserir.push({
          globalId: parsed.globalIdRaw,
          globalIdNorm: parsed.globalIdNorm,
          idFeature,
          objectId: parsed.objectId,
          nomeObra: parsed.nomeObra,
          status: parsed.statusObra,
        });
        continue;
      }

      const dbObra = mapObrasDB.get(parsed.globalIdNorm);
      const nomeDB = dbObra.NomeObra !== null && dbObra.NomeObra !== undefined ? String(dbObra.NomeObra).trim() : null;
      const statusDB = dbObra.Status !== null && dbObra.Status !== undefined ? String(dbObra.Status).trim() : null;
      const oidDB = dbObra.ObjectId !== null && dbObra.ObjectId !== undefined ? Number(dbObra.ObjectId) : null;
      const featDB = dbObra.IdFeatureNorm || "";

      const diffNome = nomeDB !== parsed.nomeObra;
      const diffStatus = statusDB !== parsed.statusObra;
      const diffOid = oidDB !== parsed.objectId;
      const diffFeat = featDB !== featureIdNorm;

      if (diffNome || diffStatus || diffOid || diffFeat) {
        plano.obras.atualizar.push({
          globalId: dbObra.GlobalId,
          globalIdNorm: parsed.globalIdNorm,
          idFeature,
          objectId: parsed.objectId,
          nomeObra: parsed.nomeObra,
          status: parsed.statusObra,
          alteracoes: {
            ...(diffNome ? { nomeObra: { anterior: dbObra.NomeObra, novo: parsed.nomeObra } } : {}),
            ...(diffStatus ? { status: { anterior: dbObra.Status, novo: parsed.statusObra } } : {}),
            ...(diffOid ? { objectId: { anterior: dbObra.ObjectId, novo: parsed.objectId } } : {}),
            ...(diffFeat ? { idFeature: { anterior: dbObra.IdFeature, novo: idFeature } } : {}),
          },
        });
      } else {
        plano.obras.inalteradas.push({
          globalId: dbObra.GlobalId,
          globalIdNorm: parsed.globalIdNorm,
          idFeature,
          nomeObra: dbObra.NomeObra,
          status: dbObra.Status,
        });
      }
    }

    if (permitirExcluirObras) {
      for (const [gid, dbObra] of mapObrasDB.entries()) {
        if (dbObra.IdFeatureNorm === featureIdNorm && !gidsCamada.has(gid)) {
          const vinculos = mapVinculosDB.get(gid) || [];
          plano.obras.deletar.push({
            globalId: dbObra.GlobalId,
            globalIdNorm: gid,
            idFeature: dbObra.IdFeature,
            nomeObra: dbObra.NomeObra,
            status: dbObra.Status,
            totalVinculosContratos: vinculos.length,
            vinculosContratos: vinculos,
          });
          if (vinculos.length > 0) {
            plano.vinculosAfetadosPorDelecao.push(...vinculos);
          }
        }
      }
    }
  }

  if (permitirDesativarFeatures && arcgisFeatureIds.size > 0) {
    for (const [featureIdNorm, dbFeature] of mapFeaturesDB.entries()) {
      if (arcgisFeatureIds.has(featureIdNorm) || isInativo(dbFeature.Ativo)) continue;

      const vinculosAtivos = [];
      for (const [gid, dbObra] of mapObrasDB.entries()) {
        if (dbObra.IdFeatureNorm !== featureIdNorm) continue;
        for (const v of mapVinculosDB.get(gid) || []) {
          if (!isInativo(v.Ativo)) vinculosAtivos.push(v);
        }
      }

      plano.features.desativar.push({
        idFeature: dbFeature.IdFeature,
        nomeCamada: dbFeature.NomeCamada,
        totalVinculosDesativados: vinculosAtivos.length,
        vinculosDesativados: vinculosAtivos,
      });
    }
  }

  return plano;
}

let syncLock = Promise.resolve();

async function sincronizarObrasComBanco(listaDetalhes, opcoes = {}) {
  const run = syncLock.then(() => aplicarSincronizacao(listaDetalhes, opcoes));
  syncLock = run.catch(() => {});
  return run;
}

async function aplicarSincronizacao(listaDetalhes, opcoes = {}) {
  if (!Array.isArray(listaDetalhes)) {
    throw new Error("O parametro 'listaDetalhes' deve ser um Array.");
  }

  const pool = await getPool();
  const estadoBanco = await carregarEstadoAtualBanco(pool);
  const plano = calcularDiferencasSincronizacao(listaDetalhes, estadoBanco, opcoes);

  const tx = new sql.Transaction(pool);
  await tx.begin();

  try {
    for (const f of plano.features.inserir) {
      const req = new sql.Request(tx);
      req.input("IdFeature", sql.VarChar(50), f.idFeature);
      req.input("NomeCamada", sql.VarChar(255), f.nomeCamada);
      await req.query(
        "INSERT INTO [dbo].[TB_FEATURE] ([IdFeature], [NomeCamada], [DataCarga]) VALUES (@IdFeature, @NomeCamada, GETDATE())"
      );
    }

    for (const f of plano.features.atualizar) {
      const req = new sql.Request(tx);
      req.input("IdFeature", sql.VarChar(50), f.idFeature);
      req.input("NomeCamada", sql.VarChar(255), f.nomeCamadaNovo);
      await req.query(
        "UPDATE [dbo].[TB_FEATURE] SET [NomeCamada] = @NomeCamada WHERE LOWER([IdFeature]) = LOWER(@IdFeature)"
      );
    }

    for (const o of plano.obras.inserir) {
      const req = new sql.Request(tx);
      req.input("GlobalId", sql.UniqueIdentifier, o.globalIdNorm);
      req.input("IdFeature", sql.VarChar(50), o.idFeature);
      req.input("ObjectId", sql.Int, o.objectId);
      req.input("NomeObra", sql.NVarChar(255), o.nomeObra);
      req.input("Status", sql.NVarChar(100), o.status);
      await req.query(`
        INSERT INTO [dbo].[RegistrosObras]
          ([GlobalId], [IdFeature], [ObjectId], [NomeObra], [Status], [DataCriacao], [DataAtualizacao])
        VALUES
          (@GlobalId, @IdFeature, @ObjectId, @NomeObra, @Status, GETDATE(), GETDATE())
      `);
    }

    for (const o of plano.obras.atualizar) {
      const req = new sql.Request(tx);
      req.input("GlobalId", sql.UniqueIdentifier, o.globalIdNorm);
      req.input("IdFeature", sql.VarChar(50), o.idFeature);
      req.input("ObjectId", sql.Int, o.objectId);
      req.input("NomeObra", sql.NVarChar(255), o.nomeObra);
      req.input("Status", sql.NVarChar(100), o.status);
      await req.query(`
        UPDATE [dbo].[RegistrosObras]
        SET [IdFeature] = @IdFeature,
            [ObjectId] = @ObjectId,
            [NomeObra] = @NomeObra,
            [Status] = @Status,
            [DataAtualizacao] = GETDATE()
        WHERE [GlobalId] = @GlobalId
      `);
    }

    for (const o of plano.obras.deletar) {
      const reqVinc = new sql.Request(tx);
      reqVinc.input("GlobalId", sql.UniqueIdentifier, o.globalIdNorm);
      await reqVinc.query("DELETE FROM [dbo].[tb_RegistrosObras_contrato] WHERE [GlobalId] = @GlobalId");

      const reqObra = new sql.Request(tx);
      reqObra.input("GlobalId", sql.UniqueIdentifier, o.globalIdNorm);
      await reqObra.query("DELETE FROM [dbo].[RegistrosObras] WHERE [GlobalId] = @GlobalId");
    }

    for (const f of plano.features.desativar) {
      const reqVinc = new sql.Request(tx);
      reqVinc.input("IdFeature", sql.VarChar(50), f.idFeature);
      reqVinc.input("Inativo", sql.Bit, INATIVO);
      await reqVinc.query(`
        UPDATE [dbo].[tb_RegistrosObras_contrato]
        SET [Ativo] = @Inativo
        WHERE [GlobalId] IN (
          SELECT [GlobalId] FROM [dbo].[RegistrosObras] WHERE LOWER([IdFeature]) = LOWER(@IdFeature)
        )
      `);

      const reqFeat = new sql.Request(tx);
      reqFeat.input("IdFeature", sql.VarChar(50), f.idFeature);
      reqFeat.input("Inativo", sql.Bit, INATIVO);
      await reqFeat.query(
        "UPDATE [dbo].[TB_FEATURE] SET [Ativo] = @Inativo WHERE LOWER([IdFeature]) = LOWER(@IdFeature)"
      );
    }

    for (const f of plano.features.reativar) {
      const reqFeat = new sql.Request(tx);
      reqFeat.input("IdFeature", sql.VarChar(50), f.idFeature);
      reqFeat.input("Ativo", sql.Bit, ATIVO);
      await reqFeat.query(
        "UPDATE [dbo].[TB_FEATURE] SET [Ativo] = @Ativo WHERE LOWER([IdFeature]) = LOWER(@IdFeature)"
      );

      const reqVinc = new sql.Request(tx);
      reqVinc.input("IdFeature", sql.VarChar(50), f.idFeature);
      reqVinc.input("Ativo", sql.Bit, ATIVO);
      await reqVinc.query(`
        UPDATE [dbo].[tb_RegistrosObras_contrato]
        SET [Ativo] = @Ativo
        WHERE [GlobalId] IN (
          SELECT [GlobalId] FROM [dbo].[RegistrosObras] WHERE LOWER([IdFeature]) = LOWER(@IdFeature)
        )
      `);
    }

    await tx.commit();
  } catch (err) {
    await tx.rollback();
    console.error("[sync] falha na transacao:", err.message);
    throw err;
  }

  return {
    sucesso: true,
    mensagem: "Sincronizacao concluida com sucesso no Banco de Dados.",
    resumo: {
      totalCamadasProcessadas: listaDetalhes.length,
      camadasComErroArcgisCount: plano.camadasComErroArcgis.length,
      features: {
        inseridas: plano.features.inserir.length,
        atualizadas: plano.features.atualizar.length,
        desativadas: plano.features.desativar.length,
        reativadas: plano.features.reativar.length,
        inalteradas: plano.features.inalteradas.length,
      },
      obras: {
        inseridas: plano.obras.inserir.length,
        atualizadas: plano.obras.atualizar.length,
        deletadas: plano.obras.deletar.length,
        inalteradas: plano.obras.inalteradas.length,
      },
      vinculosContratosRemovidosCount: plano.vinculosAfetadosPorDelecao.length,
    },
    alteracoes: {
      features: {
        inseridas: plano.features.inserir,
        atualizadas: plano.features.atualizar,
        desativadas: plano.features.desativar,
        reativadas: plano.features.reativar,
      },
      obras: {
        inseridas: plano.obras.inserir,
        atualizadas: plano.obras.atualizar,
        deletadas: plano.obras.deletar,
      },
      vinculosContratosRemovidos: plano.vinculosAfetadosPorDelecao,
      camadasComErroArcgis: plano.camadasComErroArcgis,
    },
  };
}

async function compararObrasComBanco(listaDetalhes, opcoes = {}) {
  if (!Array.isArray(listaDetalhes)) {
    throw new Error("O parametro 'listaDetalhes' deve ser um Array.");
  }

  const pool = await getPool();
  const estadoBanco = await carregarEstadoAtualBanco(pool);
  const plano = calcularDiferencasSincronizacao(listaDetalhes, estadoBanco, opcoes);

  return {
    sucesso: true,
    modo: "dry-run (apenas comparacao, sem modificacao no banco)",
    resumo: {
      totalCamadasAnalisadas: listaDetalhes.length,
      camadasComErroArcgisCount: plano.camadasComErroArcgis.length,
      features: {
        inserir: plano.features.inserir.length,
        atualizar: plano.features.atualizar.length,
        desativar: plano.features.desativar.length,
        reativar: plano.features.reativar.length,
        inalteradas: plano.features.inalteradas.length,
      },
      obras: {
        inserir: plano.obras.inserir.length,
        atualizar: plano.obras.atualizar.length,
        deletar: plano.obras.deletar.length,
        inalteradas: plano.obras.inalteradas.length,
      },
      vinculosContratosRemovidosCount: plano.vinculosAfetadosPorDelecao.length,
    },
    plano: {
      features: {
        inserir: plano.features.inserir,
        atualizar: plano.features.atualizar,
        desativar: plano.features.desativar,
        reativar: plano.features.reativar,
        inalteradas: plano.features.inalteradas,
      },
      obras: {
        inserir: plano.obras.inserir,
        atualizar: plano.obras.atualizar,
        deletar: plano.obras.deletar,
        inalteradas: plano.obras.inalteradas,
      },
      vinculosAfetadosPorDelecao: plano.vinculosAfetadosPorDelecao,
      camadasComErroArcgis: plano.camadasComErroArcgis,
    },
  };
}

module.exports = {
  testConnection,
  executarQuery,
  executarProcedure,
  buscarRegistros,
  sincronizarObrasComBanco,
  compararObrasComBanco,
};
