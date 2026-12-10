import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { apiGet, toToolResult } from "../http.js";
import { haversine } from "../geo.js";
import type { ArpaBriefResult } from "./types.js";

// ---------------------------------------------------------------------------
// ARPA Lombardia — osservazioni stazioni meteo (Socrata Open Data API)
// https://www.dati.lombardia.it/Ambiente/Dati-sensori-meteo/647i-nhxk
// https://www.dati.lombardia.it/Ambiente/Stazioni-Idro-Nivo-Meteorologiche/nf78-nj6b
// Licenza: CC BY 4.0
// ---------------------------------------------------------------------------

const STAZIONI_URL = "https://www.dati.lombardia.it/resource/nf78-nj6b.json";
const OSSERVAZIONI_URL = "https://www.dati.lombardia.it/resource/647i-nhxk.json";

export interface ArpaLombardiaStation {
  idsensore: string;
  tipologia: string;
  unitaMisura: string;
  idstazione: string;
  nomeStazione: string;
  quota: number | null;
  provincia: string;
  lat: number;
  lon: number;
}

export interface ArpaLombardiaObs {
  idsensore: string;
  data: string;
  valore: string;
  stato: string;
}

/** Riga grezza dell'anagrafica stazioni (Socrata): tutti i valori sono stringhe. */
export interface LombardiaStationRow {
  idsensore?: string;
  tipologia?: string;
  unit_dimisura?: string;
  idstazione?: string;
  nomestazione?: string;
  quota?: string;
  provincia?: string;
  lat?: string;
  lng?: string;
}

/** Parse station from Socrata row. */
export function parseStation(row: LombardiaStationRow): ArpaLombardiaStation {
  return {
    idsensore: row.idsensore ?? "",
    tipologia: row.tipologia ?? "",
    unitaMisura: row.unit_dimisura ?? "",
    idstazione: row.idstazione ?? "",
    nomeStazione: row.nomestazione ?? "",
    quota: parseFloat(row.quota ?? "") || null,
    provincia: row.provincia ?? "",
    lat: parseFloat(row.lat ?? "") || 0,
    lon: parseFloat(row.lng ?? "") || 0,
  };
}

let cachedStazioniPromise: Promise<LombardiaStationRow[]> | null = null;

/** Anagrafica completa dei sensori (una riga per sensore): senza $limit Socrata ne restituisce solo 1000. */
async function getStationsCached(): Promise<LombardiaStationRow[]> {
  if (cachedStazioniPromise !== null) {
    return cachedStazioniPromise;
  }

  cachedStazioniPromise = (async () => {
    try {
      const stazioniR = await apiGet(STAZIONI_URL, { $limit: "20000" });
      if (stazioniR.ok) {
        return (stazioniR.data as LombardiaStationRow[]) ?? [];
      } else {
        cachedStazioniPromise = null;
        return [];
      }
    } catch (e) {
      cachedStazioniPromise = null;
      throw e;
    }
  })();

  return cachedStazioniPromise;
}

// --- Adapter per brief.ts (Lombardia) --------------------------------------

/** Stazione (idstazione) con i suoi sensori e la distanza dal punto. */
export interface LombardiaStationGroup {
  idstazione: string;
  nome: string;
  provincia: string;
  quota: number | null;
  lat: number;
  lon: number;
  distKm: number;
  sensori: ArpaLombardiaStation[];
}

/** Quante stazioni vicine interrogare: la più vicina può non avere dati recenti. */
const BRIEF_CANDIDATE_STATIONS = 3;
/** Finestra delle osservazioni per il brief (ore). */
const BRIEF_OBS_HOURS = 6;

/**
 * Raggruppa i sensori per stazione e restituisce le `n` stazioni più vicine.
 * Preferisce le stazioni con un sensore di temperatura (le idrometriche pure
 * servono poco al brief); se non ce ne sono usa tutte.
 */
export function nearestStations(
  sensors: ArpaLombardiaStation[],
  lat: number,
  lon: number,
  n: number,
): LombardiaStationGroup[] {
  const groups = new Map<string, LombardiaStationGroup>();
  for (const s of sensors) {
    if (!s.idstazione || !s.lat || !s.lon) continue;
    let g = groups.get(s.idstazione);
    if (!g) {
      g = {
        idstazione: s.idstazione,
        nome: s.nomeStazione,
        provincia: s.provincia,
        quota: s.quota,
        lat: s.lat,
        lon: s.lon,
        distKm: Math.round(haversine({ lat, lon }, { lat: s.lat, lon: s.lon }) * 10) / 10,
        sensori: [],
      };
      groups.set(s.idstazione, g);
    }
    g.sensori.push(s);
  }
  const all = [...groups.values()];
  const conTemp = all.filter((g) => g.sensori.some((s) => s.tipologia.toLowerCase().startsWith("temperatura")));
  return (conTemp.length ? conTemp : all).sort((a, b) => a.distKm - b.distKm).slice(0, n);
}

/** Ultima misura valida per ogni sensore della stazione, in ordine di tipologia. */
export function latestBySensor(
  obs: ArpaLombardiaObs[],
  sensori: ArpaLombardiaStation[],
): Array<{ tipologia: string; unita: string; valore: number | string; data: string; stato: string }> {
  const out = [];
  for (const s of sensori) {
    const last = obs
      .filter((o) => o.idsensore === s.idsensore && o.valore !== "-999")
      .reduce<ArpaLombardiaObs | null>((best, o) => (!best || o.data > best.data ? o : best), null);
    if (last) {
      const v = parseFloat(last.valore);
      out.push({
        tipologia: s.tipologia,
        unita: s.unitaMisura,
        valore: Number.isFinite(v) ? v : last.valore,
        data: last.data,
        stato: last.stato,
      });
    }
  }
  return out.sort((a, b) => a.tipologia.localeCompare(b.tipologia));
}

const AGENZIA = "ARPA Lombardia (dati.lombardia.it)";

export async function runBriefArpa(lat: number, lon: number): Promise<ArpaBriefResult> {
  const candidate = nearestStations((await getStationsCached()).map(parseStation), lat, lon, BRIEF_CANDIDATE_STATIONS);
  if (!candidate.length) return { ok: false, agenzia: AGENZIA, error: "anagrafica stazioni non disponibile" };

  // Solo id alfanumerici nella clausola SoQL (valori dall'anagrafica upstream).
  const ids = candidate.flatMap((g) => g.sensori.map((s) => s.idsensore)).filter((id) => /^[0-9A-Za-z_-]+$/.test(id));
  const from = new Date(Date.now() - BRIEF_OBS_HOURS * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "");
  const obsR = await apiGet(OSSERVAZIONI_URL, {
    $where: `idsensore in(${ids.map((id) => `'${id}'`).join(",")}) AND data >= '${from}'`,
    $order: "data DESC",
    $limit: String(ids.length * BRIEF_OBS_HOURS * 6 + 50),
  });
  if (!obsR.ok) return { ok: false, agenzia: AGENZIA, error: obsR.error ?? `HTTP ${obsR.status}` };
  const obs = (obsR.data as ArpaLombardiaObs[] | null) ?? [];

  // Prima stazione (per distanza) con almeno una misura recente.
  for (const g of candidate) {
    const misure = latestBySensor(obs, g.sensori);
    if (!misure.length) continue;
    return {
      ok: true,
      agenzia: AGENZIA,
      stazioneVicina: {
        idstazione: g.idstazione,
        nome: g.nome,
        provincia: g.provincia,
        quota: g.quota,
        lat: g.lat,
        lon: g.lon,
        distKm: g.distKm,
      },
      osservazioniRecenti: misure,
    };
  }
  return {
    ok: false,
    agenzia: AGENZIA,
    error: `Nessuna misura nelle ultime ${BRIEF_OBS_HOURS}h dalle ${candidate.length} stazioni più vicine`,
  };
}

export async function handleArpaLombardiaStazioni({
  provincia,
  tipologia,
  limit,
}: {
  provincia?: string;
  tipologia?: string;
  limit?: number;
}) {
  const params: Record<string, string> = {};
  if (provincia) params.provincia = provincia.toUpperCase();
  if (tipologia) params.tipologia = tipologia;
  if (limit) params.$limit = String(limit);
  else params.$limit = "200";

  const r = await apiGet(STAZIONI_URL, params);
  if (!r.ok) return toToolResult(r);

  const rows = (r.data as LombardiaStationRow[]) ?? [];
  const stations = rows.map(parseStation);

  return toToolResult({
    ...r,
    data: {
      fonte: "ARPA Lombardia — CC BY 4.0",
      totale: stations.length,
      stazioni: stations,
    },
  });
}

/** Id sensore per clausola SoQL `in(...)`: max per richiesta, per restare entro la lunghezza URL. */
const SOQL_IN_BATCH = 100;

/** Filtra l'anagrafica per provincia (sigla) e tipologia (prefisso, case-insensitive). */
export function filterSensors(
  sensors: ArpaLombardiaStation[],
  provincia?: string,
  tipologia?: string,
): ArpaLombardiaStation[] {
  const prov = provincia?.trim().toUpperCase();
  const tip = tipologia?.trim().toLowerCase();
  return sensors.filter(
    (s) => (!prov || s.provincia.toUpperCase() === prov) && (!tip || s.tipologia.toLowerCase().startsWith(tip)),
  );
}

export async function handleArpaLombardiaOsservazioni({
  provincia,
  tipologia,
  minuti,
  limit,
}: {
  provincia?: string;
  tipologia?: string;
  minuti?: number;
  limit?: number;
}) {
  const start = Date.now();
  const maxRisultati = limit ?? 100;
  const maxMinuti = minuti ?? 120; // default ultime 2h

  // Step 1: anagrafica completa (cache), filtrata localmente.
  const sensors = filterSensors((await getStationsCached()).map(parseStation), provincia, tipologia);
  if (!sensors.length) {
    return toToolResult({
      ok: false,
      url: STAZIONI_URL,
      status: 200,
      data: null,
      error: provincia ? `Nessuna stazione trovata in provincia ${provincia}` : "Nessuna stazione trovata",
      elapsedMs: Date.now() - start,
    });
  }

  // Step 2: osservazioni recenti. Con un filtro la query è ristretta ai sensori
  // selezionati (a lotti, per la lunghezza dell'URL); senza filtro tutti i
  // sensori sono in anagrafica e basta il filtro temporale.
  const fromDate = new Date(Date.now() - maxMinuti * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "");
  const dateClause = `data >= '${fromDate}'`;
  const clauses: string[] = [];
  if (provincia || tipologia) {
    // Solo id alfanumerici nella clausola SoQL (valori dall'anagrafica upstream).
    const ids = sensors.map((s) => s.idsensore).filter((id) => /^[0-9A-Za-z_-]+$/.test(id));
    for (let i = 0; i < ids.length; i += SOQL_IN_BATCH) {
      const batch = ids.slice(i, i + SOQL_IN_BATCH).map((id) => `'${id}'`);
      clauses.push(`idsensore in(${batch.join(",")}) AND ${dateClause}`);
    }
  } else {
    clauses.push(dateClause);
  }
  const responses = await Promise.all(
    clauses.map((where) =>
      apiGet(OSSERVAZIONI_URL, { $where: where, $order: "data DESC", $limit: String(maxRisultati) }),
    ),
  );
  const failed = responses.find((r) => !r.ok);
  if (failed) return toToolResult(failed);

  const obs = responses.flatMap((r) => (r.data as ArpaLombardiaObs[] | null) ?? []);

  // Join con l'anagrafica, più recenti prima.
  const stationMap = new Map(sensors.map((s) => [s.idsensore, s]));
  const enriched = obs
    .filter((o) => stationMap.has(o.idsensore) && o.valore !== "-999")
    .sort((a, b) => (a.data < b.data ? 1 : a.data > b.data ? -1 : 0))
    .slice(0, maxRisultati)
    .map((o) => {
      const st = stationMap.get(o.idsensore)!;
      const v = parseFloat(o.valore);
      return {
        idsensore: o.idsensore,
        stazione: st.nomeStazione,
        provincia: st.provincia,
        tipologia: st.tipologia,
        unita: st.unitaMisura,
        data: o.data,
        valore: Number.isFinite(v) ? v : o.valore,
        stato: o.stato,
      };
    });
  const usati = new Set(enriched.map((o) => o.idsensore));

  return toToolResult({
    ok: true,
    url: responses[0].url,
    status: responses[0].status,
    elapsedMs: Date.now() - start,
    data: {
      fonte: "ARPA Lombardia (CC BY 4.0) — dati.lombardia.it",
      intervallo: `ultimi ${maxMinuti} minuti`,
      totale: enriched.length,
      osservazioni: enriched,
      stazioniRiferimento: sensors
        .filter((s) => usati.has(s.idsensore))
        .map((s) => ({
          id: s.idsensore,
          nome: s.nomeStazione,
          provincia: s.provincia,
          tipologia: s.tipologia,
          quota: s.quota,
        })),
    },
  });
}

export function registerArpaLombardia(server: McpServer) {
  // --- ARPA Lombardia stazioni --------------------------------------------
  server.registerTool(
    "arpa_lombardia_stazioni",
    {
      title: "ARPA Lombardia Stazioni Meteorologiche",
      description:
        "Elenco delle stazioni idro-nivo-meteorologiche di ARPA Lombardia con coordinate, quota, provincia e tipologia sensori. Fonte: dati.lombardia.it (CC BY 4.0).",
      inputSchema: {
        provincia: z
          .string()
          .optional()
          .describe("Sigla provincia (BG, BS, CO, CR, LC, LO, MI, MN, PV, SO, VA). Omesso = tutte."),
        tipologia: z
          .string()
          .optional()
          .describe("Tipo sensore: Temperatura, Precipitazione, Vento, Umidita, etc. Omesso = tutti."),
        limit: z.coerce.number().int().min(1).max(2000).optional().describe("Max risultati (default: 200)"),
      },
      outputSchema: { ok: z.boolean(), url: z.string(), status: z.number(), data: z.unknown(), elapsedMs: z.number() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    handleArpaLombardiaStazioni,
  );

  // --- ARPA Lombardia osservazioni ----------------------------------------
  server.registerTool(
    "arpa_lombardia_osservazioni",
    {
      title: "ARPA Lombardia Osservazioni Meteo",
      description:
        "Ultime osservazioni orarie delle stazioni ARPA Lombardia (temperatura, precipitazione, vento, umidità, pressione, radiazione). I dati sono aggiornati in tempo reale dalla rete regionale. Filtra per provincia e tipo sensore.",
      inputSchema: {
        provincia: z.string().optional().describe("Sigla provincia (BG, BS, CO, CR, LC, LO, MI, MN, PV, SO, VA)."),
        tipologia: z
          .string()
          .optional()
          .describe(
            "Tipo sensore: Temperatura, Precipitazione, Vento, Livello Idrometrico, Umidita, etc. Omesso = tutte.",
          ),
        minuti: z.coerce
          .number()
          .int()
          .min(10)
          .max(1440)
          .optional()
          .describe("Intervallo in minuti per dati recenti (default: 120, max 1440 = 24h)"),
        limit: z.coerce.number().int().min(1).max(1000).optional().describe("Max risultati (default: 100)"),
      },
      outputSchema: { ok: z.boolean(), url: z.string(), status: z.number(), data: z.unknown(), elapsedMs: z.number() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    handleArpaLombardiaOsservazioni,
  );
}
