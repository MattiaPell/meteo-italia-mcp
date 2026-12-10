import { describe, it, expect } from "vitest";
import { parseRawMetar } from "../italian_sources.js";
import { inferModels } from "../summaries.js";
import { normalizeModelId } from "../reference_tools.js";

describe("parseRawMetar", () => {
  it("parses 4-digit visibility in meters", () => {
    const m = parseRawMetar("LIRF 201500Z 12015KT 6000 SCT020 BKN030 15/11");
    expect(m.visibility_statute_mi).toBeCloseTo(6000 / 1609.34, 2);
    expect(m.wind_speed_kt).toBe(15);
    expect(m.wind_dir_degrees).toBe(120);
  });

  it("CAVOK → visibilità ≥10 km", () => {
    const m = parseRawMetar("LIML 201500Z 24010KT CAVOK 18/12");
    expect(m.cavok).toBe(true);
    expect(m.visibility_statute_mi).toBeCloseTo(10000 / 1609.34, 2);
  });

  it("temperature negative con prefisso M", () => {
    expect(parseRawMetar("LIMC 100550Z 00000KT 0800 FG M02/M03 Q1030").temp_c).toBe(-2);
    expect(parseRawMetar("LIPE 100550Z 27004KT 9999 FEW030 05/M01 Q1025").temp_c).toBe(5);
    expect(parseRawMetar("LIMF 100550Z 18003KT 9999 NSC M10/M15 Q1031").temp_c).toBe(-10);
  });

  it("vento variabile VRB: velocità sì, direzione null; visibilità letta", () => {
    const m = parseRawMetar("LIRF 100550Z VRB03KT 4000 BR SCT010 08/07 Q1022");
    expect(m.wind_speed_kt).toBe(3);
    expect(m.wind_dir_degrees).toBeNull();
    expect(m.visibility_statute_mi).toBeCloseTo(4000 / 1609.34, 2);
  });

  it("gruppo di direzione variabile prima della visibilità", () => {
    const m = parseRawMetar("LIRF 101050Z 36008G20KT 330V040 7000 FEW030 14/06 Q1018");
    expect(m.wind_dir_degrees).toBe(360);
    expect(m.wind_gust_kt).toBe(20);
    expect(m.visibility_statute_mi).toBeCloseTo(7000 / 1609.34, 2);
  });

  it("ignora gruppi dopo RMK/TEMPO", () => {
    const m = parseRawMetar("LIPZ 101050Z 05010KT 9999 FEW020 12/08 Q1020 TEMPO 3000 RA");
    expect(m.visibility_statute_mi).toBeCloseTo(9999 / 1609.34, 1);
    expect(m.temp_c).toBe(12);
  });

  it("does NOT treat wind digits as visibility", () => {
    const m = parseRawMetar("LIPE 201500Z 35022KT 9999 BKN020 21/15");
    expect(m.wind_speed_kt).toBe(22);
    expect(m.visibility_statute_mi).toBeCloseTo(9999 / 1609.34, 1);
  });

  it("passes nwpTempC through so decodedVsNwp can compute the delta", () => {
    const m = parseRawMetar("LIRF 201500Z 12015KT 6000 SCT020 BKN030 15/11", 13.5);
    expect(m.temp_c).toBe(15);
  });
});

describe("inferModels", () => {
  it("handles multi-underscore ids without truncation", () => {
    const daily = { temperature_2m_max_metno_nve: [1], precipitation_sum_ukmo_seamless: [0] };
    const found = inferModels(daily, {});
    expect(found).toContain("metno_nve");
    expect(found).toContain("ukmo_seamless");
  });

  it("matches known Open-Meteo ids", () => {
    const hourly = { temperature_2m_ecmwf_ifs025: [1], wind_gusts_10m_icon_d2: [1] };
    const found = inferModels({}, hourly);
    expect(found).toEqual(expect.arrayContaining(["ecmwf_ifs025", "icon_d2"]));
  });
});

describe("normalizeModelId", () => {
  it("unifies dash and underscore", () => {
    expect(normalizeModelId("icon-EU")).toBe("icon_eu");
    expect(normalizeModelId("meteo-France-AROME")).toBe("meteo_france_arome");
  });
});
