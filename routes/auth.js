const express = require("express");
const crypto = require("crypto");
const dbService = require("../services/dbService");
const { autenticarNoAD } = require("../services/adService");
const { json } = require("../lib/common");

const router = express.Router();

const COOKIE_NAME = "auth_token";
const JWT_EXPIRES_SECONDS = Number(process.env.JWT_EXPIRES_SECONDS) || 8 * 60 * 60;

// Chave efemera gerada por processo caso JWT_SECRET nao esteja no .env local
const fallbackSecret = crypto.randomBytes(32).toString("hex");

function getJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (process.env.NODE_ENV === "production") {
    throw new Error("JWT_SECRET obrigatorio em producao");
  }
  return fallbackSecret;
}

function b64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function b64UrlDecode(str) {
  let b64 = String(str).replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  return Buffer.from(b64, "base64").toString("utf8");
}

function assinarJwt(payload, ttlSeconds = JWT_EXPIRES_SECONDS) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64UrlEncode(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const data = `${header}.${body}`;
  const sig = crypto.createHmac("sha256", getJwtSecret()).update(data).digest();
  return `${data}.${b64UrlEncode(sig)}`;
}

function verificarJwt(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const data = `${headerB64}.${payloadB64}`;
  const expectedSig = b64UrlEncode(
    crypto.createHmac("sha256", getJwtSecret()).update(data).digest()
  );

  const a = Buffer.from(sigB64);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const payload = JSON.parse(b64UrlDecode(payloadB64));
    if (payload.exp && Math.floor(Date.now() / 1000) >= payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const raw = req.headers?.cookie;
  const out = {};
  if (!raw) return out;

  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function extrairTokenRequisicao(req) {
  const authHeader = req.headers?.authorization;
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, "").trim();
  }
  const cookies = parseCookies(req);
  return cookies[COOKIE_NAME] || null;
}

const tentativasLogin = new Map();
const JANELA_MS = 15 * 60 * 1000;
const MAX_FALHAS = 10;

function checarRateLimit(chave) {
  const agora = Date.now();
  if (tentativasLogin.size > 1000) {
    for (const [k, v] of tentativasLogin.entries()) {
      if (agora - v.inicio > JANELA_MS) tentativasLogin.delete(k);
    }
  }

  const reg = tentativasLogin.get(chave);
  if (!reg) return { bloqueado: false };
  if (agora - reg.inicio > JANELA_MS) {
    tentativasLogin.delete(chave);
    return { bloqueado: false };
  }
  if (reg.falhas >= MAX_FALHAS) {
    return {
      bloqueado: true,
      segundosRestantes: Math.ceil((JANELA_MS - (agora - reg.inicio)) / 1000),
    };
  }
  return { bloqueado: false };
}

function registrarFalha(chave) {
  const agora = Date.now();
  const reg = tentativasLogin.get(chave);
  if (!reg || agora - reg.inicio > JANELA_MS) {
    tentativasLogin.set(chave, { falhas: 1, inicio: agora });
  } else {
    reg.falhas += 1;
  }
}

async function validarUsuarioNoBanco(login) {
  const procName = process.env.DB_PROC_VALIDAR_USUARIO || "SP_ValidarUsuarioAcesso";
  const recordsets = await dbService.executarProcedure(procName, { login });
  const row = recordsets?.[0]?.[0] || null;
  if (!row) return null;

  const isAtivo = row.ativo === true || row.ativo === 1 || String(row.ativo) === "1";
  if (!isAtivo) return null;

  return {
    id: row.id,
    login: row.login,
    nome_completo: row.nome_completo,
    role: String(row.role || "").trim().toLowerCase(),
    ativo: true,
  };
}

router.post("/login", async (req, res) => {
  const usuarioInput = req.body?.usuario ?? req.body?.login ?? req.body?.username ?? "";
  const senhaInput = req.body?.senha ?? req.body?.password ?? "";
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  const chaveRate = `${ip}:${String(usuarioInput).trim().toLowerCase()}`;

  const statusRate = checarRateLimit(chaveRate);
  if (statusRate.bloqueado) {
    return json(res, 429, {
      sucesso: false,
      erro: `Muitas tentativas de login. Aguarde ${statusRate.segundosRestantes}s.`,
    });
  }

  try {
    if (!String(usuarioInput).trim() || !String(senhaInput)) {
      return json(res, 400, { sucesso: false, erro: "Informe 'usuario' e 'senha'." });
    }

    const resAD = await autenticarNoAD(usuarioInput, senhaInput);
    if (!resAD.autenticado) {
      registrarFalha(chaveRate);
      return json(res, 401, {
        sucesso: false,
        etapa: "AD",
        erro: resAD.motivo || "Credenciais invalidas no Active Directory.",
      });
    }

    const usuarioDB = await validarUsuarioNoBanco(resAD.login);
    if (!usuarioDB) {
      return json(res, 403, {
        sucesso: false,
        etapa: "BANCO",
        erro: `Usuario '${resAD.login}' autenticado no AD, mas sem permissao ativa no sistema.`,
      });
    }

    tentativasLogin.delete(chaveRate);

    const payload = {
      id: usuarioDB.id,
      login: usuarioDB.login,
      nome_completo: usuarioDB.nome_completo,
      role: usuarioDB.role,
    };

    const token = assinarJwt(payload, JWT_EXPIRES_SECONDS);

    res.cookie(COOKIE_NAME, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: JWT_EXPIRES_SECONDS * 1000,
      path: "/",
    });

    return json(res, 200, {
      sucesso: true,
      mensagem: "Login realizado com sucesso.",
      token,
      usuario: payload,
    });
  } catch (e) {
    console.error("[auth] erro no login:", e.message);
    return json(res, 500, {
      sucesso: false,
      erro: "Erro ao processar login.",
      detalhes: process.env.NODE_ENV === "development" ? e.message : undefined,
    });
  }
});

router.get("/me", autenticar, async (req, res) => {
  try {
    const usuarioDB = await validarUsuarioNoBanco(req.usuario.login);
    if (!usuarioDB) {
      res.clearCookie(COOKIE_NAME, { path: "/" });
      return json(res, 403, {
        sucesso: false,
        autenticado: false,
        erro: "Usuario inativo ou removido.",
      });
    }

    return json(res, 200, {
      sucesso: true,
      autenticado: true,
      usuario: usuarioDB,
    });
  } catch {
    return json(res, 500, { sucesso: false, erro: "Falha ao validar sessao." });
  }
});

router.post("/logout", (_req, res) => {
  res.clearCookie(COOKIE_NAME, { path: "/" });
  return json(res, 200, { sucesso: true, mensagem: "Sessao encerrada." });
});

function autenticar(req, res, next) {
  const token = extrairTokenRequisicao(req);
  if (!token) {
    return json(res, 401, { sucesso: false, erro: "Nao autenticado." });
  }

  const payload = verificarJwt(token);
  if (!payload) {
    return json(res, 401, { sucesso: false, erro: "Sessao invalida ou expirada." });
  }

  req.usuario = payload;
  next();
}

function exigirRole(...rolesPermitidas) {
  const permitidas = rolesPermitidas.map((r) => String(r).trim().toLowerCase());
  return (req, res, next) => {
    if (!req.usuario) {
      return json(res, 401, { sucesso: false, erro: "Nao autenticado." });
    }
    const roleAtual = String(req.usuario.role || "").trim().toLowerCase();
    if (!permitidas.includes(roleAtual)) {
      return json(res, 403, {
        sucesso: false,
        erro: `Acesso restrito ao perfil: ${permitidas.join(" ou ")}.`,
      });
    }
    next();
  };
}

module.exports = { router, autenticar, exigirRole };
