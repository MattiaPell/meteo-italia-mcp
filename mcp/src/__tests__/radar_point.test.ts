import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { writeArrayBuffer } from "geotiff";
import { MeteoError } from "../errors.js";

const mocks = vi.hoisted(() => ({
  fetchRadarLatest: vi.fn(),
  fetchRadarDownload: vi.fn(),
}));

vi.mock("../dpc.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../dpc.js")>();
  return { ...actual, fetchRadarLatest: mocks.fetchRadarLatest, fetchRadarDownload: mocks.fetchRadarDownload };
});

import {
  clearRadarCache,
  crsFromGeoKeys,
  decodeRaster,
  radarAtPoint,
  rainIntensity,
  samplePoint,
  toCrs,
  type DecodedRaster,
} from "../radar_point.js";

/** GeoTIFF float32 sintetico. `geo` true → EPSG:4326, altrimenti EPSG proiettato. */
function makeTiff(opts: {
  width: number;
  height: number;
  values: number[];
  originX: number;
  originY: number;
  res: number;
  epsg?: number;
  nodata?: number;
}): ArrayBuffer {
  const geo = opts.epsg == null;
  const meta: Record<string, unknown> = {
    width: opts.width,
    height: opts.height,
    ModelPixelScale: [opts.res, opts.res, 0],
    ModelTiepoint: [0, 0, 0, opts.originX, opts.originY, 0],
    GTModelTypeGeoKey: geo ? 2 : 1,
    GTRasterTypeGeoKey: 1,
    ...(geo ? { GeographicTypeGeoKey: 4326 } : { ProjectedCSTypeGeoKey: opts.epsg }),
    ...(opts.nodata != null ? { GDAL_NODATA: `${opts.nodata}\0` } : {}),
    SampleFormat: [3],
    BitsPerSample: [32],
  };
  return writeArrayBuffer(new Float32Array(opts.values), meta);
}

/** Griglia 0.01° (~1 km) su 9.0–9.4 E, 45.3–45.7 N (Milano ≈ col 19, riga 23). */
const W = 40;
const H = 40;
function milanoGrid(fill: (col: number, row: number) => number) {
  const values: number[] = [];
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) values.push(fill(c, r));
  return makeTiff({ width: W, height: H, values, originX: 9.0, originY: 45.7, res: 0.01, nodata: -9999 });
}
const MILANO = { lat: 45.4642, lon: 9.19 };
const colOf = (lon: number) => Math.floor((lon - 9.0) / 0.01);
const rowOf = (lat: number) => Math.floor((45.7 - lat) / 0.01);

describe("toCrs (riferimento pyproj)", () => {
  it.each([
    [32, false, 45.4642, 9.19, 514853.5, 5034536.8],
    [32, false, 44.4056, 8.9463, 495724.09, 4916924.95],
    [33, false, 41.9028, 12.4964, 292335.31, 4642015.5],
    [33, false, 38.1157, 13.3615, 356365.68, 4219920.19],
    [33, false, 46.4983, 11.3548, 220297.9, 5155872.51],
  ])("UTM %i: (%f, %f) entro 1 m", (zone, south, lat, lon, ex, ey) => {
    const [x, y] = toCrs({ kind: "utm", zone, south }, lat, lon);
    expect(Math.abs(x - ex)).toBeLessThan(1);
    expect(Math.abs(y - ey)).toBeLessThan(1);
  });

  it("Web Mercator e geografico", () => {
    const [x, y] = toCrs({ kind: "mercator" }, 41.9028, 12.4964);
    expect(x).toBeCloseTo(1391092.88, 0);
    expect(y).toBeCloseTo(5146430.46, 0);
    expect(toCrs({ kind: "geographic" }, 41.9, 12.5)).toEqual([12.5, 41.9]);
  });
});

describe("crsFromGeoKeys", () => {
  it("riconosce geografico, 3857, UTM WGS84/ETRS89", () => {
    expect(crsFromGeoKeys({ GTModelTypeGeoKey: 2, GeographicTypeGeoKey: 4326 })).toEqual({ kind: "geographic" });
    expect(crsFromGeoKeys({ GTModelTypeGeoKey: 1, ProjectedCSTypeGeoKey: 3857 })).toEqual({ kind: "mercator" });
    expect(crsFromGeoKeys({ GTModelTypeGeoKey: 1, ProjectedCSTypeGeoKey: 32633 })).toEqual({
      kind: "utm",
      zone: 33,
      south: false,
    });
    expect(crsFromGeoKeys({ GTModelTypeGeoKey: 1, ProjectedCSTypeGeoKey: 25832 })).toMatchObject({ zone: 32 });
  });

  it("proiezione ignota → MeteoError UNSUPPORTED_CRS con l'EPSG", () => {
    let err: unknown;
    try {
      crsFromGeoKeys({ GTModelTypeGeoKey: 1, ProjectedCSTypeGeoKey: 3003 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MeteoError);
    expect((err as MeteoError).code).toBe("UNSUPPORTED_CRS");
    expect((err as MeteoError).message).toContain("EPSG=3003");
  });
});

describe("rainIntensity", () => {
  it("soglie mm/h", () => {
    expect(rainIntensity(0)).toBe("assente");
    expect(rainIntensity(0.5)).toBe("debole");
    expect(rainIntensity(5)).toBe("moderata");
    expect(rainIntensity(15)).toBe("forte");
    expect(rainIntensity(40)).toBe("molto forte");
  });
});

describe("decodeRaster + samplePoint", () => {
  it("geografico: valore nel pixel, massimo nel raggio con distanza e direzione", async () => {
    const c0 = colOf(MILANO.lon);
    const r0 = rowOf(MILANO.lat);
    // 1.5 mm/h sul punto, 25 mm/h 3 pixel a est e 2 a nord (~3.1 km NE), nodata altrove a ovest
    const tiff = milanoGrid((c, r) => {
      if (c === c0 && r === r0) return 1.5;
      if (c === c0 + 3 && r === r0 - 2) return 25;
      return c < 5 ? -9999 : 0;
    });
    const raster = await decodeRaster(tiff);
    expect(raster.crs).toEqual({ kind: "geographic" });
    expect(raster.nodata).toBe(-9999);
    const s = samplePoint(raster, MILANO.lat, MILANO.lon, 5, "SRI");
    expect(s.valore).toBe(1.5);
    expect(s.fuoriGriglia).toBe(false);
    expect(s.maxRaggio?.valore).toBe(25);
    expect(s.maxRaggio?.distKm).toBeGreaterThan(2.5);
    expect(s.maxRaggio?.distKm).toBeLessThan(3.5);
    expect(s.maxRaggio?.direzione).toBe("NE");
    // raggio 1 km: il rovescio è fuori, resta il punto
    expect(samplePoint(raster, MILANO.lat, MILANO.lon, 1, "SRI").maxRaggio?.valore).toBe(1.5);
  });

  it("nodata, valori negativi per prodotti in mm, fuori griglia", async () => {
    const raster = await decodeRaster(milanoGrid((c) => (c < 20 ? -9999 : -1)));
    const s = samplePoint(raster, MILANO.lat, MILANO.lon, 2, "SRI");
    expect(s.valore).toBeNull();
    expect(s.maxRaggio).toBeNull();
    expect(s.pixelValidi).toBe(0);
    // VMI (dBZ): -1 è un valore valido
    expect(samplePoint(raster, MILANO.lat, 9.3, 0, "VMI").valore).toBe(-1);
    const fuori = samplePoint(raster, 41.9, 12.5, 5, "SRI");
    expect(fuori.fuoriGriglia).toBe(true);
    expect(fuori.valore).toBeNull();
  });

  it("UTM 32N, pixel 1 km: legge il pixel di Milano", async () => {
    const [mx, my] = toCrs({ kind: "utm", zone: 32, south: false }, MILANO.lat, MILANO.lon);
    const originX = Math.floor(mx / 1000) * 1000 - 10_000;
    const originY = Math.ceil(my / 1000) * 1000 + 10_000;
    const values: number[] = [];
    for (let r = 0; r < 30; r++) for (let c = 0; c < 30; c++) values.push(c === 10 && r === 10 ? 7 : 0);
    const raster: DecodedRaster = await decodeRaster(
      makeTiff({ width: 30, height: 30, values, originX, originY, res: 1000, epsg: 32632 }),
    );
    expect(raster.crs).toEqual({ kind: "utm", zone: 32, south: false });
    expect(samplePoint(raster, MILANO.lat, MILANO.lon, 0, "SRI").valore).toBe(7);
  });
});

describe("radarAtPoint", () => {
  const fetchSpy = vi.fn();
  const LATEST = {
    ok: true,
    product: "SRI",
    time: 1765350000000,
    timeIso: "2025-12-10T07:00:00.000Z",
    period: "PT5M",
    ageMinutes: 4,
  };

  beforeEach(() => {
    clearRadarCache();
    vi.stubGlobal("fetch", fetchSpy);
    mocks.fetchRadarLatest.mockResolvedValue(LATEST);
    mocks.fetchRadarDownload.mockResolvedValue({
      ok: true,
      url: "x",
      status: 200,
      data: { url: "https://s3.example/sri.tif", key: "SRI/x.tif", expiresSeconds: 300 },
      elapsedMs: 1,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("legge il punto, classifica l'intensità e riusa il raster dello stesso istante", async () => {
    const tiff = milanoGrid(() => 4.2);
    fetchSpy.mockImplementation(() => Promise.resolve(new Response(tiff)));
    const r = await radarAtPoint("SRI", MILANO.lat, MILANO.lon, 3);
    expect(r.ok).toBe(true);
    expect(r.unita).toBe("mm/h");
    expect(r.punto?.valore).toBe(4.2);
    expect(r.punto?.intensita).toBe("moderata");
    expect(fetchSpy).toHaveBeenCalledWith("https://s3.example/sri.tif", expect.anything());
    await radarAtPoint("SRI", 45.5, 9.2, 3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mocks.fetchRadarDownload).toHaveBeenCalledTimes(1);
  });

  it("CRS non supportato → prodotto noto, punto null con errorePunto; errore non resta in cache", async () => {
    const tiff = makeTiff({ width: 2, height: 2, values: [0, 0, 0, 0], originX: 0, originY: 0, res: 1, epsg: 3003 });
    fetchSpy.mockImplementation(() => Promise.resolve(new Response(tiff)));
    const r = await radarAtPoint("SRI", MILANO.lat, MILANO.lon);
    expect(r.ok).toBe(true);
    expect(r.punto).toBeNull();
    expect(r.errorePunto).toContain("EPSG=3003");
    await radarAtPoint("SRI", MILANO.lat, MILANO.lon);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("download HTTP 403 e ultimo prodotto non disponibile", async () => {
    fetchSpy.mockResolvedValue(new Response("denied", { status: 403 }));
    const r = await radarAtPoint("SRI", MILANO.lat, MILANO.lon);
    expect(r.errorePunto).toContain("HTTP 403");
    mocks.fetchRadarLatest.mockResolvedValueOnce({ ...LATEST, ok: false, time: null, error: "giù" });
    const r2 = await radarAtPoint("SRI", MILANO.lat, MILANO.lon);
    expect(r2.ok).toBe(false);
    expect(r2.errorePunto).toBe("giù");
  });
});
