const express = require("express");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const {
  fetchWithTimeout,
  json,
  sanitizeMosaic,
  PLANET_API_KEY,
  PLANET_MOSAIC_DEFAULT,
  PLANET_TILES_BASE,
  PLANET_WMTS_URL,
  PUBLIC_BASE_URL,
} = require("../lib/common");

const router = express.Router();

router.get("/planet/tiles/:z/:x/:y.:ext", async (req, res) => {
  try {
    const { z, x, y, ext } = req.params;
    if (!/^\d+$/.test(z) || !/^\d+$/.test(x) || !/^\d+$/.test(y)) {
      return json(res, 400, { erro: "Coordenadas de tile invalidas" });
    }

    const extLower = String(ext || "png").toLowerCase();
    const realExt = extLower === "jpeg" ? "jpg" : extLower;

    if (!["png", "jpg"].includes(realExt)) {
      return json(res, 400, { erro: "ext invalida (png|jpg|jpeg)" });
    }

    const mosaic = sanitizeMosaic(req.query.mosaic || PLANET_MOSAIC_DEFAULT);
    if (!mosaic) return json(res, 400, { erro: "mosaic ausente" });

    const upstream =
      `${PLANET_TILES_BASE}/${encodeURIComponent(mosaic)}/gmap/${z}/${x}/${y}.${realExt}` +
      `?api_key=${encodeURIComponent(PLANET_API_KEY)}`;

    const r = await fetchWithTimeout(upstream, {}, 15_000);

    res.status(r.status);
    res.setHeader("Content-Type", r.headers.get("content-type") || `image/${realExt}`);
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

router.get("/planet/mosaics", async (_req, res) => {
  try {
    const r = await fetchWithTimeout(
      `${PLANET_WMTS_URL}?api_key=${encodeURIComponent(PLANET_API_KEY)}`,
      {},
      15_000
    );
    const xml = await r.text();

    if (!r.ok) {
      return json(res, 500, { erro: "Falha WMTS Planet", status: r.status });
    }

    const layers = [];
    const re = /<Layer>([\s\S]*?)<\/Layer>/g;
    let m;

    while ((m = re.exec(xml))) {
      const id = /<ows:Identifier>(.*?)<\/ows:Identifier>/.exec(m[1])?.[1];
      const title = /<ows:Title>(.*?)<\/ows:Title>/.exec(m[1])?.[1];
      if (!id) continue;

      layers.push({
        id,
        title: title || id,
        tileUrl: `${PUBLIC_BASE_URL}/planet/tiles/{z}/{x}/{y}.png?mosaic=${encodeURIComponent(id)}`,
      });
    }

    return json(res, 200, layers);
  } catch (e) {
    return json(res, 500, { erro: e.message });
  }
});

module.exports = router;
