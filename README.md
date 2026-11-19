# CONSOME_API — Obras x Contratos (DNIT)

API Node.js/Express que integra o **Portal ArcGIS**, o **SQL Server** (Stored Procedures), **Planet**, **Esri Wayback** e o **SIG DNIT** para o módulo Obras x Contratos.

## Execução

```bash
npm install
npm start          # ou: node index.js
```

Todas as rotas são expostas em dois prefixos equivalentes:

- `http://localhost:{PORT}/...`
- `http://localhost:{PORT}/consumeapi/...`

> Uma coleção Postman pronta está em [`docs/CONSOME_API.postman_collection.json`](docs/CONSOME_API.postman_collection.json).

## Variáveis de ambiente (`.env`)

| Variável | Descrição |
|---|---|
| `PORT` | Porta HTTP da API |
| `NODE_ENV` | `production` habilita validação TLS estrita |
| `CORS_ORIGINS` | Origens permitidas, separadas por vírgula (vazio = todas) |
| `PUBLIC_BASE_URL` | URL pública da API (usada para montar URLs de tiles) |
| `ARCGIS_PORTAL` | URL do Portal ArcGIS (**obrigatório**) |
| `ARCGIS_USERNAME` / `ARCGIS_PASSWORD` | Credenciais do Portal (**obrigatório**) |
| `ARCGIS_CLIENT` / `ARCGIS_REFERER` / `ARCGIS_TOKEN_MINUTES` | Parâmetros de geração do token |
| `PLANET_API_KEY` / `PLANET_MOSAIC_ID` / `PLANET_TILES_BASE` / `PLANET_WMTS_URL` | Integração Planet |
| `WAYBACK_TILE_BASE` | URL base dos tiles Esri Wayback |
| `DB_PROC_OBRAS_DETALHES` | Procedure de detalhes da obra (padrão `sp_ObterDetalhesObra`) |
| Variáveis de banco | Ver [`config/database.js`](config/database.js) |

---

## Endpoints

### 1. Health — `routes/health.js`

| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | Status da API |
| GET | `/health/db` | Testa a conexão com o banco |
| GET | `/db/dados` | Lista registros de uma tabela |

**`/db/dados`** — query: `tabela` (obrigatório), `limit` (padrão 50).

---

### 2. Features / Obras (ArcGIS + BD) — `routes/features.js`

| Método | Rota | Descrição |
|---|---|---|
| GET | `/features` | Busca Feature Services no Portal |
| GET | `/features-obras` | Busca Feature Services de obras (tag `obras_acompanhamento`) |
| GET | `/features-obras/detalhes` | Detalhes das camadas e registros das obras |
| GET/POST | `/features-obras/sincronizar` | Sincroniza Portal → Banco |
| GET/POST | `/features-obras/comparar` | Simula a sincronização (plano de diferenças, sem gravar) |
| GET | `/features-obras/consultaObra` | Consulta uma obra no Banco + Portal |

Query comum de busca: `limit` (padrão 50, máx. 100).

#### Parâmetros de `sincronizar` e `comparar` (query ou body)

| Parâmetro | Tipo | Padrão | Descrição |
|---|---|---|---|
| `id` | string | — | Restringe a uma camada (IdFeature) |
| `globalid` | GUID | — | Restringe a uma obra |
| `permitirExcluirObras` | bool | `true` | `false` = somente INSERT/UPDATE em RegistrosObras |
| `permitirExcluir` | bool | `true` | Alias de `permitirExcluirObras` |
| `permitirDesativarFeatures` | bool | `true` | Em escopo global, marca `Ativo = 0` em camadas ausentes no Portal (e seus vínculos); reativa as que voltarem |
| body (array) ou `body.detalhes` | array | — | Fornece os dados das camadas diretamente, sem consultar o Portal |

Exemplo:

```http
POST /features-obras/sincronizar
Content-Type: application/json

{ "id": "abc123", "permitirExcluirObras": false }
```

#### `consultaObra`

| Parâmetro | Obrigatório | Descrição |
|---|---|---|
| `globalid` | Sim | GUID da obra (com ou sem chaves) |
| `id` | — | Id do item no Portal |
| `q` | — | Query customizada no Portal |
| `limit` | — | Padrão 50, máx. 100 |

Retorna `400` se `globalid` não for informado.

---

### 3. Associação Obras x Contratos — `routes/obrasContratos.js`

Prefixo: **`/obras-contratos`**

| Método | Rota | Procedure | Descrição |
|---|---|---|---|
| GET | `/obras-contratos/contratos` | `sp_ListarContratos` | Lista contratos |
| GET | `/obras-contratos/obras/selecao` | `sp_ListarObrasParaSelecao` | Obras disponíveis para seleção |
| GET | `/obras-contratos/obras/associadas` | `sp_ListarObrasAssociadasContratos` | Obras com ao menos um contrato |
| POST | `/obras-contratos/associar` | `sp_AssociarObraContrato` | Associa obra a contrato |
| DELETE | `/obras-contratos/vinculos/:vinculoId` | `sp_DesassociarObraContrato` | Remove um vínculo |

**POST `/associar`**

```json
{ "contratoId": 123, "globalId": "3FDCE908-FAFF-4A15-8DBE-3EE5CE552374" }
```

O `globalId` é normalizado (sem chaves, caixa alta) e validado como GUID.

Erros retornam `{ "sucesso": false, "erro": "..." }`.

---

### 4. Camadas ArcGIS — `routes/arcgisLayers.js`

| Método | Rota | Descrição |
|---|---|---|
| GET | `/oriented-imagery` | Camadas Oriented Imagery (imagens 360°) |
| GET | `/point-layer` | Camadas de pontos ( fotos das obras) |
| GET | `/map-image-layers` | Map Image Layers (drone) |

Query: `limit` (padrão 50, máx. 100).

---

### 5. Imagens de satélite

| Método | Rota | Descrição |
|---|---|---|
| GET | `/planet/mosaics` | Lista mosaicos Planet disponíveis |
| GET | `/planet/tiles/:z/:x/:y.:ext` | Tile Planet (query opcional `mosaic`) |
| GET | `/wayback/tile/:level/:row/:col` | Tile histórico Esri Wayback |

---

### 6. Proxy DNIT — `routes/dnitProxy.js`

| Método | Rota | Descrição |
|---|---|---|
| ALL | `/dnit-proxy/{caminho}` | Proxy reverso para `https://sig.dnit.gov.br/{caminho}` (evita CORS) |

Repassa método, query string, `Accept`, `Content-Type` e body.

Exemplo: `GET /dnit-proxy/server/rest/services?f=json` → `https://sig.dnit.gov.br/server/rest/services?f=json`
