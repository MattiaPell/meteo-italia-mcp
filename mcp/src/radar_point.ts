import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fromArrayBuffer } from "geotiff";
import { toToolResult, latLon } from "./http.js";
import { fetchRadarDownload, fetchRadarLatest, RadarLatest } from "./dpc.js";
import { MeteoError } from "./errors.js";
import { log, errFields } from "./log.js";

// ---------------------------------------------------------------------------
// Radar-DPC nel punto: scarica il GeoTIFF dell'ultimo prodotto e legge il
// pixel delle coordinate. La documentazione DPC non indica proiezione, griglia
// né valore nodata: si leggono dai GeoKey del file. Proiezioni supportate:
// geografiche (lon/lat), Web Mercator (EPSG:3857), UTM WGS84/ETRS89.
// ---------------------------------------------------------------------------

export const RADAR_POINT_PRODUCTS = ["SRI", "SRT1", "VMI", "CUM3", "CUM6", "CUM12", "CUM24"] as const;
export type RadarPointProduct = (typeof RADAR_POINT_PRODUCTS)[number];

const UNITA: Record<RadarPointProduct, string> = {
  SRI: "mm/h",
  SRT1: "mm (ultima ora)",
  VMI: "dBZ",
  CUM3: "mm (3 h)",
  CUM6: "mm (6 h)",
  CUM12: "mm (12 h)",
  CUM24: "mm (24 h)",
};

/** Il GeoTIFF nazionale pesa ~0.5 MB: oltre 20 MB è una risposta anomala. */
const MAX_TIFF_BYTES = 20 * 1024 * 1024;
const TIFF_TIMEOUT_MS = 20_000;

export type Crs = { kind: "geographic" } | { kind: "mercator" } | { kind: "utm"; zone: number; south: boolean };

export interface DecodedRaster {
  width: number;
  height: number;
  originX: number;
  originY: number;
  resX: number;
  resY: number;
  values: ArrayLike<number>;
  nodata: number | null;
  crs: Crs;
}

/** GeoKey → CRS supportato; altrimenti MeteoError con il codice EPSG trovato. */
export function crsFromGeoKeys(keys: Record<string, unknown> | null | undefined): Crs {
  const model = keys?.GTModelTypeGeoKey;
  const projected = Number(keys?.ProjectedCSTypeGeoKey);
  if (model === 2) return { kind: "geographic" };
  if (projected === 3857 || projected === 900913) return { kind: "mercator" };
  if (projected >= 32601 && projected <= 32660) return { kind: "utm", zone: projected - 32600, south: false };
  if (projected >= 32701 && projected <= 32760) return { kind: "utm", zone: projected - 32700, south: true };
  if (projected >= 25828 && projected <= 25838) return { kind: "utm", zone: projected - 25800, south: false };
  throw new MeteoError(
    "UNSUPPORTED_CRS",
    `Proiezione del GeoTIFF radar non supportata (GTModelType=${String(model)}, EPSG=${Number.isFinite(projected) ? projected : "n/d"})`,
  );
}

const A = 6378137;
const F = 1 / 298.257223563;

/** lat/lon WGS84 → coordinate del CRS del raster (gradi o metri). */
export function toCrs(crs: Crs, lat: number, lon: number): [number, number] {
  const phi = (lat * Math.PI) / 180;
  if (crs.kind === "geographic") return [lon, lat];
  if (crs.kind === "mercator") return [(A * lon * Math.PI) / 180, A * Math.log(Math.tan(Math.PI / 4 + phi / 2))];
  // UTM, serie di Snyder (USGS PP 1395, eq. 8-9..8-10): errore < 1 m in zona.
  const k0 = 0.9996;
  const e2 = F * (2 - F);
  const ep2 = e2 / (1 - e2);
  const lon0 = (((crs.zone - 1) * 6 - 180 + 3) * Math.PI) / 180;
  const N = A / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
  const T = Math.tan(phi) ** 2;
  const C = ep2 * Math.cos(phi) ** 2;
  const Ac = Math.cos(phi) * ((lon * Math.PI) / 180 - lon0);
  const M =
    A *
    ((1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256) * phi -
      ((3 * e2) / 8 + (3 * e2 ** 2) / 32 + (45 * e2 ** 3) / 1024) * Math.sin(2 * phi) +
      ((15 * e2 ** 2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * phi) -
      ((35 * e2 ** 3) / 3072) * Math.sin(6 * phi));
  const x =
    k0 * N * (Ac + ((1 - T + C) * Ac ** 3) / 6 + ((5 - 18 * T + T ** 2 + 72 * C - 58 * ep2) * Ac ** 5) / 120) + 500000;
  let y =
    k0 *
    (M +
      N *
        Math.tan(phi) *
        (Ac ** 2 / 2 +
          ((5 - T + 9 * C + 4 * C ** 2) * Ac ** 4) / 24 +
          ((61 - 58 * T + T ** 2 + 600 * C - 330 * ep2) * Ac ** 6) / 720));
  if (crs.south) y += 10_000_000;
  return [x, y];
}

/** Dimensione del pixel in km (est, nord) alla latitudine data. */
function cellKm(r: DecodedRaster, lat: number): [number, number] {
  const cos = Math.cos((lat * Math.PI) / 180);
  if (r.crs.kind === "geographic") return [Math.abs(r.resX) * 111.32 * cos, Math.abs(r.resY) * 110.57];
  // Mercator: il metro di mappa vale cos(lat) metri reali.
  const scale = r.crs.kind === "mercator" ? cos : 1;
  return [(Math.abs(r.resX) * scale) / 1000, (Math.abs(r.resY) * scale) / 1000];
}

function isMmProduct(product: RadarPointProduct): boolean {
  return product !== "VMI";
}

/** Valore utile: non nodata, non sentinella (-9999), non negativo per i prodotti in mm. */
function validValue(v: number, nodata: number | null, product: RadarPointProduct): boolean {
  if (!Number.isFinite(v) || v <= -9990) return false;
  if (nodata != null && v === nodata) return false;
  return !(isMmProduct(product) && v < 0);
}

/** Intensità di pioggia per SRI (mm/h) e SRT1 (mm nell'ultima ora). */
export function rainIntensity(mmh: number): "assente" | "debole" | "moderata" | "forte" | "molto forte" {
  if (mmh < 0.1) return "assente";
  if (mmh < 2) return "debole";
  if (mmh < 10) return "moderata";
  if (mmh < 30) return "forte";
  return "molto forte";
}

const DIREZIONI = ["N", "NE", "E", "SE", "S", "SO", "O", "NO"];

export interface PointSample {
  /** Valore nel pixel del punto; null se nodata o fuori griglia. */
  valore: number | null;
  fuoriGriglia: boolean;
  raggioKm: number;
  /** Massimo entro il raggio, con distanza e direzione dal punto. */
  maxRaggio: { valore: number; distKm: number; direzione: string | null } | null;
  pixelValidi: number;
  pixelTotali: number;
}

export function samplePoint(
  r: DecodedRaster,
  lat: number,
  lon: number,
  raggioKm: number,
  product: RadarPointProduct,
): PointSample {
  const [x, y] = toCrs(r.crs, lat, lon);
  const col = Math.floor((x - r.originX) / r.resX);
  const row = Math.floor((y - r.originY) / r.resY);
  const inside = (c: number, rr: number) => c >= 0 && c < r.width && rr >= 0 && rr < r.height;
  const at = (c: number, rr: number) => r.values[rr * r.width + c];
  const centro = inside(col, row) ? at(col, row) : NaN;
  const [kmX, kmY] = cellKm(r, lat);
  const nC = Math.ceil(raggioKm / kmX);
  const nR = Math.ceil(raggioKm / kmY);
  let max: PointSample["maxRaggio"] = null;
  let validi = 0;
  let totali = 0;
  for (let dr = -nR; dr <= nR; dr++) {
    for (let dc = -nC; dc <= nC; dc++) {
      const east = dc * Math.sign(r.resX) * kmX;
      const north = dr * Math.sign(r.resY) * kmY;
      const dist = Math.hypot(east, north);
      if (dist > raggioKm || !inside(col + dc, row + dr)) continue;
      totali++;
      const v = at(col + dc, row + dr);
      if (!validValue(v, r.nodata, product)) continue;
      validi++;
      if (!max || v > max.valore || (v === max.valore && dist < max.distKm)) {
        const ang = (Math.atan2(east, north) * 180) / Math.PI;
        max = {
          valore: Math.round(v * 10) / 10,
          distKm: Math.round(dist * 10) / 10,
          direzione: dist < 0.5 ? null : DIREZIONI[Math.round((ang + 360) / 45) % 8],
        };
      }
    }
  }
  return {
    valore: validValue(centro, r.nodata, product) ? Math.round(centro * 10) / 10 : null,
    fuoriGriglia: !inside(col, row),
    raggioKm,
    maxRaggio: max,
    pixelValidi: validi,
    pixelTotali: totali,
  };
}

/** Decodifica il primo canale del GeoTIFF con georeferenziazione e CRS. */
export async function decodeRaster(buf: ArrayBuffer): Promise<DecodedRaster> {
  const tiff = await fromArrayBuffer(buf);
  const image = await tiff.getImage();
  const crs = crsFromGeoKeys(image.getGeoKeys() as Record<string, unknown> | null);
  const [originX, originY] = image.getOrigin();
  const [resX, resY] = image.getResolution();
  const rasters = await image.readRasters({ samples: [0] });
  const band = Array.isArray(rasters) ? rasters[0] : rasters;
  if (!band || typeof band === "number") {
    throw new MeteoError("BAD_RESPONSE", "GeoTIFF radar senza dati raster");
  }
  return {
    width: image.getWidth(),
    height: image.getHeight(),
    originX,
    originY,
    resX,
    resY,
    values: band,
    nodata: image.getGDALNoData(),
    crs,
  };
}

async function fetchTiff(url: string): Promise<ArrayBuffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIFF_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": "meteo-italia-mcp/1.0" } });
    if (!res.ok) throw new MeteoError("BAD_RESPONSE", `Download GeoTIFF radar: HTTP ${res.status}`);
    const len = Number(res.headers.get("content-length"));
    if (len > MAX_TIFF_BYTES) throw new MeteoError("TOO_LARGE", `GeoTIFF radar troppo grande (${len} byte)`);
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_TIFF_BYTES) {
      throw new MeteoError("TOO_LARGE", `GeoTIFF radar troppo grande (${buf.byteLength} byte)`);
    }
    return buf;
  } catch (err) {
    if (err instanceof MeteoError) throw err;
    if (controller.signal.aborted) {
      throw new MeteoError("TIMEOUT", `Download GeoTIFF radar oltre ${TIFF_TIMEOUT_MS} ms`, err);
    }
    throw new MeteoError("NETWORK", "Download GeoTIFF radar fallito", err);
  } finally {
    clearTimeout(timer);
  }
}

/** Ultimo raster decodificato per prodotto: un nuovo istante lo sostituisce. */
const rasterCache = new Map<string, { time: number; raster: Promise<DecodedRaster> }>();

function loadRaster(product: RadarPointProduct, time: number): Promise<DecodedRaster> {
  const hit = rasterCache.get(product);
  if (hit?.time === time) return hit.raster;
  const raster = (async () => {
    const dl = await fetchRadarDownload(product, time);
    const url = (dl.data as { url?: unknown } | null)?.url;
    if (!dl.ok || typeof url !== "string") {
      throw new MeteoError("BAD_RESPONSE", `downloadProduct ${product}: ${dl.error ?? "URL GeoTIFF assente"}`);
    }
    return decodeRaster(await fetchTiff(url));
  })();
  rasterCache.set(product, { time, raster });
  // Un errore non resta in cache: il prossimo tentativo riscarica.
  raster.catch(() => {
    if (rasterCache.get(product)?.raster === raster) rasterCache.delete(product);
  });
  return raster;
}

/** Svuota la cache dei raster (test). */
export function clearRadarCache(): void {
  rasterCache.clear();
}

export interface RadarPointResult extends RadarLatest {
  unita: string;
  punto: (PointSample & { intensita?: string }) | null;
  /** Presente se l'ultimo prodotto è noto ma il GeoTIFF non è stato letto. */
  errorePunto?: string;
}

/** Ultimo prodotto radar DPC letto nel punto (valore + massimo entro `raggioKm`). */
export async function radarAtPoint(
  product: RadarPointProduct,
  lat: number,
  lon: number,
  raggioKm = 5,
): Promise<RadarPointResult> {
  const latest = await fetchRadarLatest(product);
  const unita = UNITA[product];
  if (!latest.ok || latest.time == null) {
    return { ...latest, unita, punto: null, errorePunto: latest.error };
  }
  try {
    const raster = await loadRaster(product, latest.time);
    const s = samplePoint(raster, lat, lon, raggioKm, product);
    const intensita =
      (product === "SRI" || product === "SRT1") && s.valore != null ? rainIntensity(s.valore) : undefined;
    return { ...latest, unita, punto: { ...s, ...(intensita ? { intensita } : {}) } };
  } catch (err) {
    log.warn("radar nel punto non disponibile", { product, ...errFields(err) });
    const msg = err instanceof Error ? err.message : String(err);
    return { ...latest, unita, punto: null, errorePunto: msg };
  }
}

export async function handleRadarPunto({
  latitude,
  longitude,
  prodotto,
  raggioKm,
}: {
  latitude: number;
  longitude: number;
  prodotto: RadarPointProduct;
  raggioKm: number;
}) {
  const start = Date.now();
  const r = await radarAtPoint(prodotto, latitude, longitude, raggioKm);
  const ok = r.punto != null;
  return toToolResult({
    ok,
    url: "https://radar-api.protezionecivile.it/downloadProduct",
    status: ok ? 200 : 0,
    data: {
      fonte: "Radar-DPC, Dipartimento Protezione Civile (CC-BY-SA)",
      prodotto: prodotto,
      unita: r.unita,
      time: r.time,
      timeIso: r.timeIso,
      ageMinutes: r.ageMinutes,
      stale: r.ageMinutes != null && r.ageMinutes > 30,
      punto: r.punto,
    },
    ...(ok ? {} : { error: r.errorePunto ?? "radar non disponibile" }),
    elapsedMs: Date.now() - start,
  });
}

export function registerRadarPoint(server: McpServer) {
  server.registerTool(
    "dpc_radar_punto",
    {
      title: "Radar-DPC nel punto (pioggia in corso)",
      description:
        "Legge l'ultimo prodotto Radar-DPC nelle coordinate indicate (scarica e decodifica il GeoTIFF nazionale). Default SRI: intensità di pioggia al suolo in mm/h con classe (assente/debole/moderata/forte/molto forte), più il massimo entro `raggioKm` con distanza e direzione (es. rovescio a 3 km a NE). Altri prodotti: SRT1 (mm ultima ora), VMI (riflettività dBZ), CUM3/6/12/24 (mm cumulati). `valore` null = nessun dato radar nel pixel (fuori copertura o nodata). Dati ogni 5 min, controlla `ageMinutes`.",
      inputSchema: {
        ...latLon,
        prodotto: z.enum(RADAR_POINT_PRODUCTS).default("SRI").describe("Prodotto radar da leggere nel punto"),
        raggioKm: z.coerce
          .number()
          .min(0)
          .max(25)
          .default(5)
          .describe("Raggio (km) in cui cercare il massimo attorno al punto"),
      },
      outputSchema: { ok: z.boolean(), url: z.string(), status: z.number(), data: z.unknown(), elapsedMs: z.number() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    handleRadarPunto,
  );
}
