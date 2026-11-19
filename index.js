require("dotenv").config();

if (process.env.NODE_ENV === "development") {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}

const express = require("express");
const cors = require("cors");
const { PORT, PORTAL, PLANET_API_KEY, json } = require("./lib/common");

if (!PORTAL || !process.env.ARCGIS_USERNAME || !process.env.ARCGIS_PASSWORD || !PLANET_API_KEY) {
  console.error("[boot] variaveis obrigatorias ausentes no .env (ARCGIS_PORTAL, ARCGIS_USERNAME, ARCGIS_PASSWORD, PLANET_API_KEY)");
  process.exit(1);
}

const app = express();
const router = express.Router();

const allowedOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, cb) {
      if (!origin || !allowedOrigins.length || allowedOrigins.includes(origin)) {
        return cb(null, true);
      }
      return cb(new Error(`Origem nao permitida pelo CORS: ${origin}`));
    },
    credentials: true,
  })
);

app.use((req, res, next) => {
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json());

const featuresRouter = require("./routes/features");

router.use(require("./routes/health"));
router.use(featuresRouter);
router.use(require("./routes/planet"));
router.use(require("./routes/arcgisLayers"));
router.use(require("./routes/wayback"));
router.use(require("./routes/dnitProxy"));
router.use("/auth", require("./routes/auth").router);
router.use("/obras-contratos", require("./routes/obrasContratos"));

app.use("/", router);
app.use("/consumeapi", router);

app.use((err, _req, res, _next) => {
  console.error("[http]", err.message);
  return json(res, 403, { sucesso: false, erro: err.message || "Requisicao bloqueada" });
});

app.listen(PORT, () => {
  console.info(`[api] ouvindo na porta ${PORT} (portal: ${PORTAL})`);
  featuresRouter.iniciarAgendamentoSincronizacao();
});
