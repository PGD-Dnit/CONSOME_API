USE [obras360]
GO
SET ANSI_NULLS ON
GO
SET QUOTED_IDENTIFIER ON
GO

/*
  Carrega o estado atual das tabelas usadas na sincronização ArcGIS -> Banco.
  Retorna 3 recordsets (ordem importa, consumidos por dbService.carregarEstadoAtualBanco):
    [0] TB_FEATURE
    [1] RegistrosObras
    [2] tb_RegistrosObras_contrato
  Filtros opcionais. A API chama SEM filtros para obter o estado completo.
*/
CREATE OR ALTER PROCEDURE dbo.sp_CarregarEstadoSincronizacao
  @IdFeature VARCHAR(100)      = NULL,
  @GlobalId  UNIQUEIDENTIFIER  = NULL
AS
BEGIN
  SET NOCOUNT ON;

  SELECT Id, IdFeature, NomeCamada, DataCarga, Ativo
  FROM dbo.TB_FEATURE
  WHERE @IdFeature IS NULL OR IdFeature = @IdFeature;

  SELECT GlobalId, IdFeature, ObjectId, NomeObra, Status, DataCriacao, DataAtualizacao
  FROM dbo.RegistrosObras
  WHERE (@IdFeature IS NULL OR IdFeature = @IdFeature)
    AND (@GlobalId  IS NULL OR GlobalId  = @GlobalId);

  SELECT v.Id, v.GlobalId, v.ContratoId, v.DataVinculo, v.Ativo
  FROM dbo.tb_RegistrosObras_contrato v
  WHERE @GlobalId IS NULL OR v.GlobalId = @GlobalId;
END
GO
