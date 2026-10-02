// services/dbService.js
const { sql, getPool } = require("../config/database");

/**
 * Testa a conexão com o banco de dados SQL Server
 */
async function testConnection() {
  try {
    const pool = await getPool();
    const result = await pool.request().query("SELECT 1 AS status, GETDATE() AS serverTime");
    return {
      connected: true,
      serverTime: result.recordset[0]?.serverTime,
    };
  } catch (error) {
    return {
      connected: false,
      error: error.message,
    };
  }
}

/**
 * Executa uma consulta SQL customizada com suporte a parâmetros seguros
 * @param {string} queryText - Instrução SQL (ex: "SELECT * FROM Obras WHERE id = @id")
 * @param {Object} [params={}] - Objeto com os parâmetros { id: 10, status: 'Ativo' }
 */
async function executarQuery(queryText, params = {}) {
  try {
    const pool = await getPool();
    const request = pool.request();

    // Adiciona os parâmetros com tratamento seguro contra SQL Injection
    Object.entries(params).forEach(([key, value]) => {
      request.input(key, value);
    });

    const result = await request.query(queryText);
    return result.recordset;
  } catch (error) {
    console.error("💥 Erro ao executar query no DB:", error.message);
    throw error;
  }
}

/**
 * Executa uma Stored Procedure no SQL Server
 * @param {string} procedureName - Nome da Procedure
 * @param {Object} [params={}] - Parâmetros da Procedure
 */
async function executarProcedure(procedureName, params = {}) {
  try {
    const pool = await getPool();
    const request = pool.request();

    Object.entries(params).forEach(([key, value]) => {
      request.input(key, value);
    });

    const result = await request.execute(procedureName);
    return result.recordsets;
  } catch (error) {
    console.error(`💥 Erro ao executar Stored Procedure ${procedureName}:`, error.message);
    throw error;
  }
}

/**
 * Exemplo de função de negócio: Buscar registros de uma tabela
 * Substitua pelo nome de suas tabelas reais (ex: Obras, Rodovias, Medicoes)
 */
async function buscarRegistros(tabela, limite = 50) {
  // Higieniza o nome da tabela (evita caracteres inválidos)
  const tabelaSanitizada = tabela.replace(/[^a-zA-Z0-9_.]/g, "");
  const query = `SELECT TOP (@limite) * FROM ${tabelaSanitizada}`;

  return await executarQuery(query, { limite: Number(limite) || 50 });
}

/**
 * Consulta a tabela TB_FEATURE e RegistrosObras no banco de dados,
 * compara com os dados de detalhes recebidos da API (JSON de /features-obras/detalhes),
 * e insere os registros que estão ausentes.
 *
 * @param {Array} listaDetalhes - Array de objetos obtido de /features-obras/detalhes
 * @returns {Object} Relatório detalhado das comparações e inserções realizadas
 */
async function sincronizarObrasComBanco(listaDetalhes) {
  if (!Array.isArray(listaDetalhes)) {
    throw new Error("O parâmetro 'listaDetalhes' deve ser um Array de camadas/features.");
  }

  const pool = await getPool();

  // 1. Consulta os registros atuais no banco de dados
  const queryTBFeature = `
    SELECT TOP (1000) [Id]
          ,[IdFeature]
          ,[NomeCamada]
          ,[DataCarga]
      FROM [obras360].[dbo].[TB_FEATURE]
  `;

  const queryRegistrosObras = `
    SELECT TOP (1000) [GlobalId]
          ,[IdFeature]
          ,[ObjectId]
          ,[NomeObra]
          ,[Status]
          ,[DataCriacao]
          ,[DataAtualizacao]
      FROM [obras360].[dbo].[RegistrosObras]
  `;

  const resFeaturesDB = await pool.request().query(queryTBFeature);
  const featuresDB = resFeaturesDB.recordset || [];

  const resRegistrosDB = await pool.request().query(queryRegistrosObras);
  const registrosDB = resRegistrosDB.recordset || [];

  // 2. Monta Sets para busca rápida de itens existentes
  const formatGuid = (guid) => (guid ? String(guid).replace(/[{}]/g, "").trim().toUpperCase() : "");

  const existingFeatureIds = new Set(
    featuresDB
      .filter((f) => f.IdFeature)
      .map((f) => String(f.IdFeature).trim().toLowerCase())
  );

  const existingGlobalIds = new Set(
    registrosDB
      .filter((r) => r.GlobalId)
      .map((r) => formatGuid(r.GlobalId))
  );

  const existingFeatureGlobalKeys = new Set(
    registrosDB
      .filter((r) => r.IdFeature && r.GlobalId)
      .map((r) => `${String(r.IdFeature).trim().toLowerCase()}_${formatGuid(r.GlobalId)}`)
  );

  const featuresInseridas = [];
  const registrosInseridos = [];
  let totalFeaturesExistentes = 0;
  let totalRegistrosExistentes = 0;

  // 3. Compara cada camada e seus registros com o banco e insere os ausentes
  for (const item of listaDetalhes) {
    const idFeature = item.id ? String(item.id).trim() : null;
    const nomeCamada = item.title ? String(item.title).trim() : null;

    if (!idFeature) continue;

    const featureIdNorm = idFeature.toLowerCase();

    // 3.1 Verificar e Inserir Feature na TB_FEATURE
    if (!existingFeatureIds.has(featureIdNorm)) {
      const reqInsertFeature = pool.request();
      reqInsertFeature.input("IdFeature", sql.VarChar(100), idFeature);
      reqInsertFeature.input("NomeCamada", sql.VarChar(255), nomeCamada);

      await reqInsertFeature.query(`
        INSERT INTO [obras360].[dbo].[TB_FEATURE] ([IdFeature], [NomeCamada], [DataCarga])
        VALUES (@IdFeature, @NomeCamada, GETDATE())
      `);

      existingFeatureIds.add(featureIdNorm);
      featuresInseridas.push({
        idFeature,
        nomeCamada,
        dataCarga: new Date().toISOString(),
      });
    } else {
      totalFeaturesExistentes++;
    }

    // 3.2 Verificar e Inserir Registros na RegistrosObras
    const registros = Array.isArray(item.registros) ? item.registros : [];

    for (const reg of registros) {
      const globalIdRaw = reg.globalid || reg.GlobalId || reg.GLOBALID || reg.GlobalID || null;
      const rawObjectId = reg.objectid ?? reg.ObjectId ?? reg.OBJECTID ?? null;
      const objectId = rawObjectId !== null && rawObjectId !== undefined ? Number(rawObjectId) : null;
      const nomeObra = reg.nome_obra || reg.NomeObra || reg.nomeObra || null;
      const statusObra = reg.status || reg.Status || null;

      const normGid = formatGuid(globalIdRaw);
      if (!normGid) continue;

      const featureGlobalKey = `${featureIdNorm}_${normGid}`;

      if (!existingGlobalIds.has(normGid) && !existingFeatureGlobalKeys.has(featureGlobalKey)) {
        const reqInsertReg = pool.request();
        reqInsertReg.input("GlobalId", sql.VarChar(100), globalIdRaw);
        reqInsertReg.input("IdFeature", sql.VarChar(100), idFeature);
        reqInsertReg.input("ObjectId", sql.Int, objectId);
        reqInsertReg.input("NomeObra", sql.VarChar(255), nomeObra);
        reqInsertReg.input("Status", sql.VarChar(100), statusObra);

        await reqInsertReg.query(`
          INSERT INTO [obras360].[dbo].[RegistrosObras]
            ([GlobalId], [IdFeature], [ObjectId], [NomeObra], [Status], [DataCriacao], [DataAtualizacao])
          VALUES
            (@GlobalId, @IdFeature, @ObjectId, @NomeObra, @Status, GETDATE(), GETDATE())
        `);

        existingGlobalIds.add(normGid);
        existingFeatureGlobalKeys.add(featureGlobalKey);

        registrosInseridos.push({
          globalId: globalIdRaw,
          idFeature,
          objectId,
          nomeObra,
          status: statusObra,
          dataCriacao: new Date().toISOString(),
        });
      } else {
        totalRegistrosExistentes++;
      }
    }
  }

  return {
    sucesso: true,
    mensagem: `Sincronização concluída. ${featuresInseridas.length} nova(s) feature(s) e ${registrosInseridos.length} novo(s) registro(s) inseridos.`,
    resumo: {
      totalFeaturesProcessadas: listaDetalhes.length,
      featuresInseridasCount: featuresInseridas.length,
      featuresExistentesCount: totalFeaturesExistentes,
      registrosInseridosCount: registrosInseridos.length,
      registrosExistentesCount: totalRegistrosExistentes,
    },
    inseridos: {
      features: featuresInseridas,
      registros: registrosInseridos,
    },
  };
}

/**
 * Consulta a tabela TB_FEATURE e RegistrosObras no banco de dados
 * e compara com os dados de detalhes recebidos da API (JSON de /features-obras/detalhes)
 * SEM realizar inserções (modo visualização / dry-run).
 *
 * @param {Array} listaDetalhes - Array de objetos obtido de /features-obras/detalhes
 * @returns {Object} Comparação com itens presentes e ausentes no banco
 */
async function compararObrasComBanco(listaDetalhes) {
  if (!Array.isArray(listaDetalhes)) {
    throw new Error("O parâmetro 'listaDetalhes' deve ser um Array de camadas/features.");
  }

  const pool = await getPool();

  const queryTBFeature = `
    SELECT TOP (1000) [Id]
          ,[IdFeature]
          ,[NomeCamada]
          ,[DataCarga]
      FROM [obras360].[dbo].[TB_FEATURE]
  `;

  const queryRegistrosObras = `
    SELECT TOP (1000) [GlobalId]
          ,[IdFeature]
          ,[ObjectId]
          ,[NomeObra]
          ,[Status]
          ,[DataCriacao]
          ,[DataAtualizacao]
      FROM [obras360].[dbo].[RegistrosObras]
  `;

  const resFeaturesDB = await pool.request().query(queryTBFeature);
  const featuresDB = resFeaturesDB.recordset || [];

  const resRegistrosDB = await pool.request().query(queryRegistrosObras);
  const registrosDB = resRegistrosDB.recordset || [];

  const formatGuid = (guid) => (guid ? String(guid).replace(/[{}]/g, "").trim().toUpperCase() : "");

  const existingFeatureIds = new Set(
    featuresDB
      .filter((f) => f.IdFeature)
      .map((f) => String(f.IdFeature).trim().toLowerCase())
  );

  const existingGlobalIds = new Set(
    registrosDB
      .filter((r) => r.GlobalId)
      .map((r) => formatGuid(r.GlobalId))
  );

  const existingFeatureGlobalKeys = new Set(
    registrosDB
      .filter((r) => r.IdFeature && r.GlobalId)
      .map((r) => `${String(r.IdFeature).trim().toLowerCase()}_${formatGuid(r.GlobalId)}`)
  );

  const featuresAusentes = [];
  const featuresExistentes = [];
  const registrosAusentes = [];
  const registrosExistentes = [];

  for (const item of listaDetalhes) {
    const idFeature = item.id ? String(item.id).trim() : null;
    const nomeCamada = item.title ? String(item.title).trim() : null;

    if (!idFeature) continue;

    const featureIdNorm = idFeature.toLowerCase();

    if (!existingFeatureIds.has(featureIdNorm)) {
      featuresAusentes.push({ idFeature, nomeCamada });
    } else {
      featuresExistentes.push({ idFeature, nomeCamada });
    }

    const registros = Array.isArray(item.registros) ? item.registros : [];

    for (const reg of registros) {
      const globalIdRaw = reg.globalid || reg.GlobalId || reg.GLOBALID || reg.GlobalID || null;
      const rawObjectId = reg.objectid ?? reg.ObjectId ?? reg.OBJECTID ?? null;
      const objectId = rawObjectId !== null && rawObjectId !== undefined ? Number(rawObjectId) : null;
      const nomeObra = reg.nome_obra || reg.NomeObra || reg.nomeObra || null;
      const statusObra = reg.status || reg.Status || null;

      const normGid = formatGuid(globalIdRaw);
      if (!normGid) continue;

      const featureGlobalKey = `${featureIdNorm}_${normGid}`;

      if (!existingGlobalIds.has(normGid) && !existingFeatureGlobalKeys.has(featureGlobalKey)) {
        registrosAusentes.push({
          globalId: globalIdRaw,
          idFeature,
          objectId,
          nomeObra,
          status: statusObra,
        });
      } else {
        registrosExistentes.push({
          globalId: globalIdRaw,
          idFeature,
          objectId,
          nomeObra,
          status: statusObra,
        });
      }
    }
  }

  return {
    sucesso: true,
    resumo: {
      totalFeaturesAnalisadas: listaDetalhes.length,
      featuresAusentesCount: featuresAusentes.length,
      featuresExistentesCount: featuresExistentes.length,
      totalRegistrosAnalisados: registrosAusentes.length + registrosExistentes.length,
      registrosAusentesCount: registrosAusentes.length,
      registrosExistentesCount: registrosExistentes.length,
    },
    ausentes: {
      features: featuresAusentes,
      registros: registrosAusentes,
    },
    existentes: {
      features: featuresExistentes,
      registros: registrosExistentes,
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


