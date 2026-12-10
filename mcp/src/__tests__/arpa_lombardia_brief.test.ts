import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  filterSensors,
  handleArpaLombardiaOsservazioni,
  latestBySensor,
  nearestStations,
  parseStation,
  runBriefArpa,
} from "../regioni/arpa-lombardia.js";

const mocks = vi.hoisted(() => ({ apiGet: vi.fn() }));
vi.mock("../http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../http.js")>();
  return { ...actual, apiGet: mocks.apiGet };
});

const row = (idsensore: string, idstazione: string, tipologia: string, lat: number, lon: number) => ({
  idsensore,
  tipologia,
  unit_dimisura: tipologia === "Temperatura" ? "°C" : "mm",
  idstazione,
  nomestazione: `Stazione ${idstazione}`,
  quota: "120",
  provincia: "MI",
  lat: String(lat),
  lng: String(lon),
});

// Milano ~ (45.464, 9.19). A: vicinissima ma solo idrometrica; B: vicina con T e pioggia; C: lontana con T.
const ROWS = [
  row("1", "A", "Livello Idrometrico", 45.465, 9.19),
  row("2", "B", "Temperatura", 45.48, 9.2),
  row("3", "B", "Precipitazione", 45.48, 9.2),
  row("4", "C", "Temperatura", 45.7, 9.67),
];
const SENSORS = ROWS.map(parseStation);

describe("nearestStations (ARPA Lombardia)", () => {
  it("raggruppa i sensori per stazione e preferisce quelle con temperatura", () => {
    const r = nearestStations(SENSORS, 45.464, 9.19, 3);
    expect(r.map((g) => g.idstazione)).toEqual(["B", "C"]);
    expect(r[0].sensori.map((s) => s.idsensore)).toEqual(["2", "3"]);
    expect(r[0].distKm).toBeLessThan(3);
  });
});

describe("latestBySensor (ARPA Lombardia)", () => {
  it("tiene l'ultima misura valida per sensore e scarta -999", () => {
    const obs = [
      { idsensore: "2", data: "2026-12-10T08:00:00.000", valore: "5.1", stato: "VA" },
      { idsensore: "2", data: "2026-12-10T08:10:00.000", valore: "5.4", stato: "VA" },
      { idsensore: "3", data: "2026-12-10T08:10:00.000", valore: "-999", stato: "NV" },
      { idsensore: "99", data: "2026-12-10T08:20:00.000", valore: "1", stato: "VA" },
    ];
    expect(
      latestBySensor(
        obs,
        SENSORS.filter((s) => s.idstazione === "B"),
      ),
    ).toEqual([{ tipologia: "Temperatura", unita: "°C", valore: 5.4, data: "2026-12-10T08:10:00.000", stato: "VA" }]);
  });
});

describe("runBriefArpa (ARPA Lombardia)", () => {
  beforeEach(() => {
    mocks.apiGet.mockReset();
  });

  function setObs(obs: unknown[]) {
    mocks.apiGet.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        url,
        status: 200,
        data: url.includes("nf78-nj6b") ? ROWS : obs,
        elapsedMs: 1,
      }),
    );
  }

  it("interroga solo i sensori delle stazioni vicine e riporta le loro misure", async () => {
    setObs([{ idsensore: "2", data: "2026-12-10T08:10:00.000", valore: "5.4", stato: "VA" }]);
    const r = await runBriefArpa(45.464, 9.19);
    const obsCall = mocks.apiGet.mock.calls.find(([url]) => String(url).includes("647i-nhxk"));
    expect(obsCall?.[1].$where).toMatch(/^idsensore in\('2','3','4'\) AND data >= '/);
    expect(r.ok).toBe(true);
    expect((r.stazioneVicina as { idstazione: string }).idstazione).toBe("B");
    expect(r.osservazioniRecenti).toHaveLength(1);
  });

  it("se la stazione più vicina non ha dati recenti passa alla successiva", async () => {
    setObs([{ idsensore: "4", data: "2026-12-10T08:10:00.000", valore: "3.2", stato: "VA" }]);
    const r = await runBriefArpa(45.464, 9.19);
    expect((r.stazioneVicina as { idstazione: string }).idstazione).toBe("C");
  });

  it("nessuna misura recente: ok=false con errore esplicito", async () => {
    setObs([]);
    const r = await runBriefArpa(45.464, 9.19);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Nessuna misura/);
  });
});

describe("filterSensors (ARPA Lombardia)", () => {
  it("filtra per provincia (sigla) e tipologia (prefisso, case-insensitive)", () => {
    expect(filterSensors(SENSORS, "mi", "temperatura").map((s) => s.idsensore)).toEqual(["2", "4"]);
    expect(filterSensors(SENSORS, "BS")).toEqual([]);
    expect(filterSensors(SENSORS)).toHaveLength(4);
  });
});

describe("handleArpaLombardiaOsservazioni", () => {
  beforeEach(() => {
    mocks.apiGet.mockReset();
  });

  const OBS = [
    { idsensore: "2", data: "2026-12-10T08:00:00.000", valore: "0", stato: "VA" },
    { idsensore: "4", data: "2026-12-10T08:10:00.000", valore: "3.2", stato: "VA" },
    { idsensore: "3", data: "2026-12-10T08:10:00.000", valore: "-999", stato: "NV" },
    { idsensore: "999", data: "2026-12-10T08:20:00.000", valore: "7", stato: "VA" },
  ];
  function setObs() {
    mocks.apiGet.mockImplementation((url: string) =>
      Promise.resolve({ ok: true, url, status: 200, data: url.includes("nf78-nj6b") ? ROWS : OBS, elapsedMs: 1 }),
    );
  }
  type Out = { osservazioni: Array<{ idsensore: string; valore: unknown }>; stazioniRiferimento: unknown[] };
  const obsCalls = () => mocks.apiGet.mock.calls.filter(([url]) => String(url).includes("647i-nhxk"));

  it("con filtro interroga solo i sensori selezionati e li ordina dal più recente", async () => {
    setObs();
    const r = await handleArpaLombardiaOsservazioni({ tipologia: "Temperatura" });
    expect(obsCalls()).toHaveLength(1);
    expect(obsCalls()[0][1].$where).toMatch(/^idsensore in\('2','4'\) AND data >= '/);
    const data = r.structuredContent.data as Out;
    expect(data.osservazioni.map((o) => [o.idsensore, o.valore])).toEqual([
      ["4", 3.2],
      ["2", 0],
    ]);
    expect(data.stazioniRiferimento).toHaveLength(2);
  });

  it("senza filtro usa solo il filtro temporale e scarta sensori fuori anagrafica e -999", async () => {
    setObs();
    const r = await handleArpaLombardiaOsservazioni({ limit: 10 });
    expect(obsCalls()[0][1].$where).toMatch(/^data >= '/);
    const data = r.structuredContent.data as Out;
    expect(data.osservazioni.map((o) => o.idsensore)).toEqual(["4", "2"]);
  });

  it("provincia senza sensori: errore senza interrogare le osservazioni", async () => {
    setObs();
    const r = await handleArpaLombardiaOsservazioni({ provincia: "BS" });
    expect(r.isError).toBe(true);
    expect(obsCalls()).toHaveLength(0);
  });
});
