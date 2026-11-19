const express = require("express");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { fetchWithTimeout, json } = require("../lib/common");

const router = express.Router();

function toNodeReadable(body) {
  if (!body) return null;
  if (typeof body.pipe === "function") return body;
  if (typeof Readable.fromWeb === "function") return Readable.fromWeb(body);
  return null;
}

router.all(/^\/dnit-proxy\/(.+)/, async (req, res) => {
  if (!["GET", "POST", "HEAD"].includes(req.method)) {
    return json(res, 405, { erro: "Metodo nao permitido no proxy." });
  }

  try {
    const rastroPath = req.params[0];
    const queryParams = new URLSearchParams(req.query).toString();
    const upstreamUrl = `https://sig.dnit.gov.br/${rastroPath}${queryParams ? "?" + queryParams : ""}`;

    const fetchOptions = {
      method: req.method,
      headers: {
        Accept: req.headers["accept"] || "*/*",
        "Content-Type": req.headers["content-type"] || "application/x-www-form-urlencoded",
      },
    };

    if (req.method === "POST" && req.body !== undefined) {
      fetchOptions.body = typeof req.body === "object" ? JSON.stringify(req.body) : req.body;
    }

    const r = await fetchWithTimeout(upstreamUrl, fetchOptions, 20_000);

    res.status(r.status);
    if (r.headers.get("content-type")) res.setHeader("Content-Type", r.headers.get("content-type"));
    if (r.headers.get("cache-control")) res.setHeader("Cache-Control", r.headers.get("cache-control"));

    if (!r.ok) {
      return res.end(await r.text());
    }

    const stream = toNodeReadable(r.body);
    if (!stream) {
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    await pipeline(stream, res);
  } catch (e) {
    if (!res.headersSent) {
      console.error("[proxy-dnit]", e.message);
      return json(res, 502, { erro: "Falha ao comunicar com sig.dnit.gov.br", detalhes: e.message });
    }
  }
});

module.exports = router;
