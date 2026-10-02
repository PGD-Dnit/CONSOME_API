// config/database.js
const sql = require("mssql");

const dbConfig = {
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  server: process.env.DB_SERVER || "localhost",
  database: process.env.DB_NAME,
  port: Number(process.env.DB_PORT) || 1433,
  options: {
    encrypt: process.env.DB_ENCRYPT === "true",
    trustServerCertificate: process.env.DB_TRUST_SERVER_CERTIFICATE !== "false", // padrão true para dev/local
  },
  pool: {
    max: 10,
    min: 0,
    idleTimeoutMillis: 30000,
  },
};

// Singleton pool promise
let poolPromise = null;

function getPool() {
  if (!poolPromise) {
    console.log(`🔌 Conectando ao Banco de Dados SQL Server (${dbConfig.server}:${dbConfig.port}/${dbConfig.database})...`);
    
    poolPromise = new sql.ConnectionPool(dbConfig)
      .connect()
      .then((pool) => {
        console.log("✅ Conexão com o Banco de Dados SQL Server estabelecida com sucesso!");
        return pool;
      })
      .catch((err) => {
        console.error("❌ Erro ao conectar no Banco de Dados SQL Server:", err.message);
        poolPromise = null; // Permite tentar reconectar na próxima chamada se falhar
        throw err;
      });
  }
  return poolPromise;
}

module.exports = {
  sql,
  getPool,
};
