const express = require("express");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { fetchWithTimeout, json, WAYBACK_TILE_BASE } = require("../lib/common");

const router = express.Router();

router.get("/wayback/tile/:level/:row/:col", async (req, res) => {
  try {
    const { level, row, col } = req.params;
    if (!/^\d+$/.test(level) || !/^\d+$/.test(row) || !/^\d+$/.test(col)) {
      return json(res, 400, { erro: "Parametros de tile invalidos" });
    }

    const upstream = `${WAYBACK_TILE_BASE}/${level}/${row}/${col}`;
    const r = await fetchWithTimeout(upstream, {}, 15_000);

    res.status(r.status);
    res.setHeader("Content-Type", r.headers.get("content-type") || "image/jpeg");
    res.setHeader("Cache-Control", r.headers.get("cache-control") || "public, max-age=86400");

    if (!r.ok) {
      return res.end(await r.text());
    }

    const stream = typeof r.body?.pipe === "function" ? r.body : Readable.fromWeb(r.body);
    await pipeline(stream, res);
  } catch (e) {
    if (!res.headersSent) {
      return json(res, 500, { erro: e.message });
    }
  }
});

module.exports = router;
