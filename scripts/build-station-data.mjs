import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { encodeCompactStationsV2 } from '../src/lib/stationsLoader.ts';

const PINNED_COMMIT_SHA = '3eec2ed2f83275350e9e41045015b6e95dda3a4b';
const TARBALL_URL = `https://api.github.com/repos/Seo-4d696b75/station_database/tarball/${PINNED_COMMIT_SHA}`;
const OUTPUT_FILE = path.resolve('public/data/stations.json');

function parseCsv(csvText) {
  const lines = csvText.split(/\r?\n/).filter(line => line.trim().length > 0);
  const header = lines[0].split(',');
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(',');
    if (parts.length >= header.length) {
      const obj = Object.create(null);
      for (let h = 0; h < header.length; h++) {
        obj[header[h]] = parts[h];
      }
      rows.push(obj);
    }
  }
  return rows;
}

// Well-known circular lines that loop between first and last station
const LOOP_LINE_CODES = new Set([
  11302, // JR山手線
  11602, // JR大阪環状線
  24004, // 名古屋市営名城線
]);

async function main() {
  console.log(`Downloading and extracting station_database tarball (${PINNED_COMMIT_SHA})...`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-db-'));
  try {
    const response = await fetch(TARBALL_URL, {
      headers: { 'User-Agent': 'transit-tag-game-build-station-data' },
    });
    if (!response.ok) {
      throw new Error(`Failed to download tarball: ${response.status} ${response.statusText}`);
    }
    const tarPath = path.join(tmpDir, 'station_db.tar.gz');
    const extractDir = path.join(tmpDir, 'src');
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(tarPath, Buffer.from(await response.arrayBuffer()));
    execFileSync('tar', ['-xzf', tarPath, '--strip-components=1', '-C', extractDir], { stdio: 'inherit' });

    const stationCsvPath = path.join(extractDir, 'src/station.csv');
    const lineDir = path.join(extractDir, 'src/line');

  console.log('Reading line files...');
  // stationCode -> Set of lineNames
  const stationLinesMap = new Map();
  // stationCode -> Map of connectionKey to { line, to }
  const stationConnectionsMap = new Map();

  const lineFiles = fs.readdirSync(lineDir).filter(f => f.endsWith('.json'));
  for (const f of lineFiles) {
    try {
      const lineCode = Number(f.replace('.json', ''));
      const content = JSON.parse(fs.readFileSync(path.join(lineDir, f), 'utf-8'));
      const lineName = content.name;
      const list = content.station_list || [];
      const isLoop = LOOP_LINE_CODES.has(lineCode);

      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const code = Number(item.code);
        if (!stationLinesMap.has(code)) {
          stationLinesMap.set(code, new Set());
        }
        stationLinesMap.get(code).add(lineName);

        if (!stationConnectionsMap.has(code)) {
          stationConnectionsMap.set(code, new Map());
        }

        // Previous station on line
        if (i > 0) {
          const prevCode = String(list[i - 1].code);
          stationConnectionsMap.get(code).set(`${lineName}_${prevCode}`, { line: lineName, to: prevCode });
        } else if (isLoop && list.length > 2) {
          const lastCode = String(list[list.length - 1].code);
          stationConnectionsMap.get(code).set(`${lineName}_${lastCode}`, { line: lineName, to: lastCode });
        }

        // Next station on line
        if (i < list.length - 1) {
          const nextCode = String(list[i + 1].code);
          stationConnectionsMap.get(code).set(`${lineName}_${nextCode}`, { line: lineName, to: nextCode });
        } else if (isLoop && list.length > 2) {
          const firstCode = String(list[0].code);
          stationConnectionsMap.get(code).set(`${lineName}_${firstCode}`, { line: lineName, to: firstCode });
        }
      }
    } catch (e) {
      console.warn(`Failed to parse line file ${f}:`, e.message);
    }
  }

  console.log('Reading station.csv...');
  const stationCsv = fs.readFileSync(stationCsvPath, 'utf-8');
  const stationRows = parseCsv(stationCsv);

  const stations = [];
  for (const row of stationRows) {
    if (row.closed !== '0') continue;
    const code = Number(row.code);
    const lat = Number(row.lat);
    const lng = Number(row.lng);
    const name = row.name;
    const pref = Number(row.prefecture) || 0;

    if (!name || Number.isNaN(lat) || Number.isNaN(lng)) continue;

    const lines = Array.from(stationLinesMap.get(code) || []);
    if (lines.length === 0) continue;

    const next = Array.from(stationConnectionsMap.get(code)?.values() || []);

    stations.push({
      id: String(code),
      name,
      lat: Math.round(lat * 1000000) / 1000000,
      lng: Math.round(lng * 1000000) / 1000000,
      pref,
      lines,
      next,
    });
  }

  const validStationIds = new Set(stations.map(s => s.id));
  let prunedConnections = 0;
  for (const station of stations) {
    const filteredNext = station.next.filter(conn => validStationIds.has(conn.to));
    prunedConnections += station.next.length - filteredNext.length;
    station.next = filteredNext;
  }

  console.log(`Generated ${stations.length} stations with verified lines & connections (pruned ${prunedConnections} dangling links).`);

    fs.mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(encodeCompactStationsV2(stations)));
    const stats = fs.statSync(OUTPUT_FILE);
    console.log(`Output written to ${OUTPUT_FILE} (${(stats.size / 1024).toFixed(1)} KB)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
