const net = require("net");
const tls = require("tls");

function berLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x100) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function berNode(tag, body) {
  return Buffer.concat([Buffer.from([tag]), berLen(body.length), body]);
}

function buildBindPacket(principal, password) {
  const msgId = berNode(0x02, Buffer.from([0x01]));
  const version = berNode(0x02, Buffer.from([0x03]));
  const dn = berNode(0x04, Buffer.from(String(principal), "utf8"));
  const auth = berNode(0x80, Buffer.from(String(password), "utf8"));
  const bindReq = berNode(0x60, Buffer.concat([version, dn, auth]));
  return berNode(0x30, Buffer.concat([msgId, bindReq]));
}

const UNBIND_PACKET = Buffer.from([0x30, 0x05, 0x02, 0x01, 0x02, 0x42, 0x00]);

function readLen(buf, offset) {
  if (offset >= buf.length) return null;
  const b = buf[offset];
  if ((b & 0x80) === 0) return { length: b, bytesRead: 1 };
  const count = b & 0x7f;
  if (count === 0 || offset + 1 + count > buf.length) return null;
  let len = 0;
  for (let i = 0; i < count; i++) {
    len = (len << 8) | buf[offset + 1 + i];
  }
  return { length: len, bytesRead: 1 + count };
}

function parseBindReply(buf) {
  if (!buf || buf.length < 7 || buf[0] !== 0x30) return null;

  const seq = readLen(buf, 1);
  if (!seq || buf.length < 1 + seq.bytesRead + seq.length) return null;

  let pos = 1 + seq.bytesRead;
  if (buf[pos] !== 0x02) return { error: "Pacote LDAP invalido (msgId)" };
  const idLen = readLen(buf, pos + 1);
  if (!idLen) return null;
  pos += 1 + idLen.bytesRead + idLen.length;

  if (buf[pos] !== 0x61) return { error: "Resposta inesperada no bind LDAP" };
  const bindLen = readLen(buf, pos + 1);
  if (!bindLen) return null;
  pos += 1 + bindLen.bytesRead;

  if (buf[pos] !== 0x0a) return { error: "BindResponse sem resultCode" };
  const rcLen = readLen(buf, pos + 1);
  if (!rcLen) return null;
  const resultCode = buf[pos + 1 + rcLen.bytesRead];
  pos += 1 + rcLen.bytesRead + rcLen.length;

  let diagnosticMessage = "";
  if (pos < buf.length && buf[pos] === 0x04) {
    const matchedLen = readLen(buf, pos + 1);
    if (matchedLen) pos += 1 + matchedLen.bytesRead + matchedLen.length;
  }
  if (pos < buf.length && buf[pos] === 0x04) {
    const diagLen = readLen(buf, pos + 1);
    if (diagLen) {
      const start = pos + 1 + diagLen.bytesRead;
      diagnosticMessage = buf.slice(start, start + diagLen.length).toString("utf8");
    }
  }

  return { resultCode, diagnosticMessage };
}

const AD_ERRORS = {
  "525": "Usuario nao encontrado no AD",
  "52e": "Usuario ou senha invalidos",
  "530": "Restricao de horario para login no AD",
  "531": "Restricao de estacao de trabalho no AD",
  "532": "Senha do Windows expirada",
  "533": "Conta desativada no AD",
  "701": "Conta expirada no AD",
  "773": "Necessario alterar a senha no proximo logon",
  "775": "Conta bloqueada temporariamente no AD",
};

function parseAdDiag(msg = "") {
  const m = msg.match(/data\s+([0-9a-fA-F]{3,4})/i);
  const subcode = m ? m[1].toLowerCase() : null;
  return {
    subcode,
    motivo: (subcode && AD_ERRORS[subcode]) || "Credenciais recusadas pelo Active Directory",
  };
}

function ldapBind(ldapUrl, principal, password, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const u = new URL(ldapUrl);
    const isTls = u.protocol === "ldaps:";
    const host = u.hostname;
    const port = Number(u.port) || (isTls ? 636 : 389);

    let done = false;
    let chunks = Buffer.alloc(0);

    const finish = (err, res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch { }
      if (err) reject(err);
      else resolve(res);
    };

    const onConnect = () => {
      try {
        sock.write(buildBindPacket(principal, password));
      } catch (e) {
        finish(e);
      }
    };

    const sock = isTls
      ? tls.connect({ host, port, rejectUnauthorized: process.env.LDAP_TLS_VERIFY === "true" }, onConnect)
      : net.connect({ host, port }, onConnect);

    const timer = setTimeout(() => {
      finish(new Error(`Timeout no servidor AD (${host}:${port})`));
    }, timeoutMs);

    sock.on("data", (data) => {
      chunks = Buffer.concat([chunks, data]);
      const reply = parseBindReply(chunks);
      if (!reply) return;

      try {
        sock.write(UNBIND_PACKET);
      } catch { }

      if (reply.error) return finish(new Error(reply.error));
      finish(null, reply);
    });

    sock.on("error", (err) => finish(new Error(`Falha de rede AD (${host}:${port}): ${err.message}`)));
    sock.on("close", () => {
      if (!done) finish(new Error(`Conexao fechada pelo AD (${host}:${port})`));
    });
  });
}

function normalizarLoginUsuario(input) {
  let s = String(input || "").trim();
  if (!s) return "";
  if (s.includes("\\")) s = s.split("\\").pop().trim();
  if (s.includes("@")) s = s.split("@")[0].trim();
  return s.toLowerCase();
}

async function autenticarNoAD(usuarioInput, senha) {
  const login = normalizarLoginUsuario(usuarioInput);
  if (!login || !senha || String(senha).length === 0) {
    return { autenticado: false, login, motivo: "Usuario e senha sao obrigatorios." };
  }

  const rawUrls =
    process.env.LDAP_URL ||
    "ldap://intra.dnit:389,ldap://SEDEDF107BSA.intra.dnit:389,ldap://SEDEDF106BSA.intra.dnit:389";

  const urls = rawUrls.split(",").map((x) => x.trim()).filter(Boolean);
  const upn = (process.env.LDAP_UPN_SUFFIX || "dnit.gov.br").replace(/^@/, "").trim();
  const dom = (process.env.LDAP_DOMAIN || "intra.dnit").replace(/^@/, "").trim();
  const netbios = (process.env.LDAP_NETBIOS || "INTRA").replace(/\\$/, "").trim();

  const principals = Array.from(new Set([`${login}@${upn}`, `${login}@${dom}`, `${netbios}\\${login}`]));
  let lastErr = null;

  for (const url of urls) {
    try {
      for (const principal of principals) {
        const res = await ldapBind(url, principal, senha);
        if (res.resultCode === 0) {
          return { autenticado: true, login, principalUsado: principal, servidorAD: url };
        }

        const diag = parseAdDiag(res.diagnosticMessage);
        if (diag.subcode && diag.subcode !== "525" && diag.subcode !== "52e") {
          return { autenticado: false, login, subcode: diag.subcode, motivo: diag.motivo };
        }
      }

      return { autenticado: false, login, motivo: "Usuario ou senha do Windows invalidos." };
    } catch (err) {
      console.warn(`[ad] falha em ${url}: ${err.message}`);
      lastErr = err;
    }
  }

  throw new Error(
    lastErr ? `Falha de comunicacao com o Active Directory: ${lastErr.message}` : "LDAP_URL nao configurado."
  );
}

module.exports = { autenticarNoAD, normalizarLoginUsuario };
