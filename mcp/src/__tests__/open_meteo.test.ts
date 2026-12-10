import { describe, it, expect, vi, beforeEach } from "vitest";
import { checkTriggers, handleOpenMeteoForecast, forecastSchema } from "../open_meteo.js";

const mocks = vi.hoisted(() => ({ apiGet: vi.fn() }));
vi.mock("../http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../http.js")>();
  return { ...actual, apiGet: mocks.apiGet };
});

describe("checkTriggers", () => {
  it("riconosce i trigger con un solo modello (chiavi senza suffisso)", () => {
    expect(checkTriggers({ hourly: { cape: [100, 800] } })).toBe(true);
    expect(checkTriggers({ hourly: { cape: [100, 200] } })).toBe(false);
  });

  it("riconosce i trigger con più modelli (chiavi suffissate per modello)", () => {
    const hourly = {
      weather_code_ecmwf_ifs025: [0, 1],
      weather_code_icon_seamless: [3, 95],
      precipitation_probability_icon_seamless: [90, 90],
    };
    expect(checkTriggers({ hourly }, ["ecmwf_ifs025", "icon_seamless"])).toBe(true);
  });

  it("non confonde precipitation con precipitation_probability", () => {
    const hourly = { precipitation_icon_seamless: [0, 1], precipitation_probability_icon_seamless: [80, 90] };
    expect(checkTriggers({ hourly }, ["icon_seamless", "gfs_seamless"])).toBe(false);
  });
});

describe("handleOpenMeteoForecast livello auto", () => {
  beforeEach(() => {
    mocks.apiGet.mockReset();
  });

  it("con più modelli e CAPE alta passa al livello 2", async () => {
    mocks.apiGet.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        url,
        status: 200,
        data: { hourly: { cape_ecmwf_ifs025: [100], cape_icon_seamless: [1200] } },
        elapsedMs: 1,
      }),
    );
    const args = forecastSchema.parse({ latitude: 45, longitude: 9, models: "ecmwf_ifs025,icon_seamless" });
    const r = await handleOpenMeteoForecast(args);
    const data = r.structuredContent.data as { levelUsed: string; triggerActivated: boolean };
    expect(data.triggerActivated).toBe(true);
    expect(data.levelUsed).toBe("2");
    expect(mocks.apiGet).toHaveBeenCalledTimes(2);
  });

  it("rispetta past_days/forecast_days espliciti ai livelli 2 e 3", async () => {
    mocks.apiGet.mockImplementation((url: string) =>
      Promise.resolve({ ok: true, url, status: 200, data: { hourly: {} }, elapsedMs: 1 }),
    );
    await handleOpenMeteoForecast(forecastSchema.parse({ latitude: 45, longitude: 9, level: "2", past_days: 1 }));
    expect(mocks.apiGet.mock.calls[1][1]).toMatchObject({ past_days: 1, forecast_days: 7 });
    mocks.apiGet.mockClear();
    await handleOpenMeteoForecast(forecastSchema.parse({ latitude: 45, longitude: 9, level: "3", forecast_days: 3 }));
    expect(mocks.apiGet.mock.calls[1][1]).toMatchObject({ past_days: 0, forecast_days: 3 });
    mocks.apiGet.mockClear();
    await handleOpenMeteoForecast(forecastSchema.parse({ latitude: 45, longitude: 9, level: "3" }));
    expect(mocks.apiGet.mock.calls[1][1]).toMatchObject({ forecast_days: 16 });
  });

  it("se il livello 2 fallisce restituisce i dati del livello 1", async () => {
    mocks.apiGet
      .mockResolvedValueOnce({ ok: true, url: "l1", status: 200, data: { hourly: { cape: [900] } }, elapsedMs: 1 })
      .mockResolvedValueOnce({ ok: false, url: "l2", status: 400, data: "", error: "HTTP 400: bad var", elapsedMs: 1 });
    const r = await handleOpenMeteoForecast(forecastSchema.parse({ latitude: 45, longitude: 9 }));
    expect(r.isError).toBe(false);
    const data = r.structuredContent.data as { levelUsed: string; upgradeError: string; raw: unknown };
    expect(data.levelUsed).toBe("1");
    expect(data.upgradeError).toContain("HTTP 400");
    expect(data.raw).toEqual({ hourly: { cape: [900] } });
  });
});
