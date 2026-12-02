import type { StationConnection, StationData } from '../game/stationInference.ts';

type CompactStationRowV2 = [
  id: string,
  name: string,
  lat: number,
  lng: number,
  pref: number | null,
  lineIndices: number[],
  next: Array<[number, string]>,
  kana?: string,
];

export interface CompactStationsDatasetV2 {
  v: 2;
  lines: string[];
  stations: CompactStationRowV2[];
}

export function encodeCompactStationsV2(stations: readonly StationData[]): CompactStationsDatasetV2 {
  const lineIndexByName = new Map<string, number>();
  const lines: string[] = [];
  const getLineIndex = (lineName: string): number => {
    const existing = lineIndexByName.get(lineName);
    if (existing !== undefined) return existing;
    const idx = lines.length;
    lines.push(lineName);
    lineIndexByName.set(lineName, idx);
    return idx;
  };

  const compactRows: CompactStationRowV2[] = stations.map(station => {
    const lineIndices = (station.lines ?? []).map(getLineIndex);
    const nextEdges: Array<[number, string]> = (station.next ?? []).map(conn => [
      getLineIndex(conn.line),
      conn.to,
    ]);
    const row: CompactStationRowV2 = [
      station.id,
      station.name,
      station.lat,
      station.lng,
      typeof station.pref === 'number' ? station.pref : null,
      lineIndices,
      nextEdges,
    ];
    if (station.kana) {
      row.push(station.kana);
    }
    return row;
  });

  return {
    v: 2,
    lines,
    stations: compactRows,
  };
}

export function decodeStationsDataset(raw: unknown): StationData[] {
  if (Array.isArray(raw)) {
    return raw as StationData[];
  }
  if (
    raw
    && typeof raw === 'object'
    && (raw as { v?: unknown }).v === 2
    && Array.isArray((raw as { lines?: unknown }).lines)
    && Array.isArray((raw as { stations?: unknown }).stations)
  ) {
    const dataset = raw as CompactStationsDatasetV2;
    const { lines, stations } = dataset;
    return stations.map(row => {
      const [id, name, lat, lng, pref, lineIndices, nextEdges, kana] = row;
      const decodedLines = Array.isArray(lineIndices)
        ? lineIndices.map(idx => lines[idx] ?? '').filter(Boolean)
        : [];
      const decodedNext: StationConnection[] = Array.isArray(nextEdges)
        ? nextEdges.map(([lineIdx, to]) => ({ line: lines[lineIdx] ?? '', to }))
        : [];
      return {
        id,
        name,
        lat,
        lng,
        ...(typeof pref === 'number' ? { pref } : {}),
        ...(kana ? { kana } : {}),
        lines: decodedLines,
        next: decodedNext,
      };
    });
  }
  throw new Error('Invalid station data format');
}

let cachedStations: StationData[] | null = null;
let inFlightPromise: Promise<StationData[]> | null = null;

export function getCachedStations(): StationData[] | null {
  return cachedStations;
}

export function loadStations(): Promise<StationData[]> {
  if (cachedStations) {
    return Promise.resolve(cachedStations);
  }
  if (inFlightPromise) {
    return inFlightPromise;
  }

  inFlightPromise = fetch('/data/stations.json')
    .then(async response => {
      if (!response.ok) {
        throw new Error(`Failed to fetch station data (${response.status})`);
      }
      const raw = await response.json();
      const data = decodeStationsDataset(raw);
      cachedStations = data;
      return data;
    })
    .catch(error => {
      inFlightPromise = null;
      throw error;
    });

  return inFlightPromise;
}
