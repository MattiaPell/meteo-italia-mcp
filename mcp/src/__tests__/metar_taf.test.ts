import { describe, it, expect, vi, beforeEach } from "vitest";
import { handleCheckwxMetarTaf, summarizeTaf } from "../italian_sources.js";

// Senza CHECKWX_API_KEY si va direttamente sul fallback aviationweather.gov.
const mocks = vi.hoisted(() => ({ apiGet: vi.fn() }));
vi.mock("../http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../http.js")>();
  return { ...actual, apiGet: mocks.apiGet, CHECKWX_API_KEY: undefined };
});

const TAF_AW = [
  {
    icaoId: "LIRF",
    rawTAF: "TAF LIRF 100500Z 1006/1112 VRB05KT 9999 SCT030",
    issueTime: "2026-12-10T05:00:00Z",
    validTimeFrom: 1796882400,
    validTimeTo: 1796990400,
  },
];

describe("summarizeTaf", () => {
  it("normalizza aviationweather (epoch) e CheckWX (timestamp ISO)", () => {
    expect(summarizeTaf(TAF_AW[0])).toEqual({
      icao: "LIRF",
      raw: "TAF LIRF 100500Z 1006/1112 VRB05KT 9999 SCT030",
      emissione: "2026-12-10T05:00:00Z",
      validoDa: new Date(1796882400 * 1000).toISOString(),
      validoA: new Date(1796990400 * 1000).toISOString(),
    });
    expect(
      summarizeTaf({
        icao: "LIML",
        raw_text: "TAF LIML ...",
        timestamp: { issued: "2026-12-10T05:00:00", from: "2026-12-10T06:00:00", to: "2026-12-11T12:00:00" },
      }),
    ).toEqual({
      icao: "LIML",
      raw: "TAF LIML ...",
      emissione: "2026-12-10T05:00:00",
      validoDa: "2026-12-10T06:00:00",
      validoA: "2026-12-11T12:00:00",
    });
  });
});

describe("handleCheckwxMetarTaf fallback", () => {
  beforeEach(() => {
    mocks.apiGet.mockReset();
    mocks.apiGet.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        url,
        status: 200,
        data: url.endsWith("/taf") ? TAF_AW : [{ icaoId: "LIRF", temp: 8 }],
        elapsedMs: 1,
      }),
    );
  });

  it("type=taf senza chiave usa l'endpoint TAF di aviationweather", async () => {
    const r = await handleCheckwxMetarTaf({ icao: "lirf", type: "taf" });
    expect(mocks.apiGet).toHaveBeenCalledWith("https://aviationweather.gov/api/data/taf", {
      ids: "LIRF",
      format: "json",
    });
    const data = r.structuredContent.data as { tafs: Array<{ icao: string; raw: string }>; source: string };
    expect(data.source).toBe("aviationweather_fallback");
    expect(data.tafs[0].icao).toBe("LIRF");
    expect(data.tafs[0].raw).toContain("TAF LIRF");
  });

  it("type=metar resta sull'endpoint METAR", async () => {
    const r = await handleCheckwxMetarTaf({ icao: "LIRF", type: "metar" });
    expect(mocks.apiGet.mock.calls[0][0]).toBe("https://aviationweather.gov/api/data/metar");
    const data = r.structuredContent.data as { stations: Array<{ icao: string; tempC: number }> };
    expect(data.stations[0]).toMatchObject({ icao: "LIRF", tempC: 8 });
  });
});
