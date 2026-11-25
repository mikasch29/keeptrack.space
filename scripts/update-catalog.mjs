#!/usr/bin/env node
/**
 * Fetch orbital elements (TLE) and SATCAT metadata from CelesTrak,
 * merge them by NORAD catalog ID, and write the compact KeepTrack
 * catalog JSON (`public/tle/tle.json` by default).
 *
 * Usage:
 *   node scripts/update-catalog.mjs
 *   node scripts/update-catalog.mjs --groups=active,stations,weather
 *   CELESTRAK_GROUPS=active,resource node scripts/update-catalog.mjs
 */

import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const DEFAULT_OUT_PATH = resolve(ROOT_DIR, 'public', 'tle', 'tle.json');
const SATCAT_URL = 'https://celestrak.org/pub/satcat.csv';
const GP_TLE_BASE_URL = 'https://celestrak.org/NORAD/elements/gp.php';
const USER_AGENT = 'KeepTrack-Standalone-Updater/1.0 (+https://celestrak.org/)';

const MIB = 1024 * 1024;
const CLOUDFLARE_MAX_BYTES = 25 * MIB;
const DANGER_ZONE_BYTES = 22 * MIB;

/** Maps SATCAT OBJECT_TYPE to @ootk SpaceObjectType numeric enum values. */
const SATCAT_TYPE_MAP = {
  PAY: 1, // SpaceObjectType.PAYLOAD
  'R/B': 2, // SpaceObjectType.ROCKET_BODY
  DEB: 3, // SpaceObjectType.DEBRIS
};

/** Valid @ootk PayloadStatus codes from SATCAT OPS_STATUS_CODE. */
const VALID_STATUS_CODES = new Set(['+', '-', 'P', 'B', 'S', 'X', 'D', '?']);

/** Alpha-5 leading letter table (A-Z excluding I and O -> 10..33). */
const ALPHA5_PREFIX = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

/**
 * Convert a 5-char TLE catalog number (numeric or Alpha-5) into a canonical
 * numeric string without leading zeros, matching SATCAT NORAD_CAT_ID.
 */
function canonicalNoradId(rawId) {
  const trimmed = String(rawId ?? '').trim().toUpperCase();

  if (!trimmed) {
    return null;
  }

  if (/^\d+$/u.test(trimmed)) {
    return trimmed.replace(/^0+(?=\d)/u, '');
  }

  if (/^[A-HJ-NP-Z]\d{4}$/u.test(trimmed)) {
    const idx = ALPHA5_PREFIX.indexOf(trimmed[0]);

    if (idx !== -1) {
      const prefix = String(10 + idx);

      return `${prefix}${trimmed.slice(1)}`.replace(/^0+(?=\d)/u, '');
    }
  }

  return null;
}

/** Parse CLI flags (`--groups=...`, `--out=...`) and env defaults. */
function parseOptions(argv) {
  let groupsRaw = process.env.CELESTRAK_GROUPS || 'active';
  let outPath = DEFAULT_OUT_PATH;

  for (const arg of argv) {
    if (arg.startsWith('--groups=')) {
      groupsRaw = arg.slice('--groups='.length);
    } else if (arg.startsWith('--out=')) {
      outPath = resolve(process.cwd(), arg.slice('--out='.length));
    }
  }

  const groups = groupsRaw
    .split(',')
    .map((g) => g.trim().toLowerCase())
    .filter(Boolean);

  if (groups.length === 0) {
    throw new Error('At least one CelesTrak group must be specified (e.g. --groups=active).');
  }

  return { groups, outPath };
}

/** Fetch text from a URL with a descriptive error on failure. */
async function fetchText(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/plain, text/csv, */*',
    },
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} while fetching ${url}`);
  }

  return res.text();
}

/** Parse a CelesTrak 3-line TLE text response into normalized records. */
function parseTleFeed(text) {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/\r$/u, ''))
    .filter((line) => line.trim().length > 0);

  const entries = [];
  let i = 0;

  while (i < lines.length) {
    const line0 = lines[i];
    const line1 = lines[i + 1];
    const line2 = lines[i + 2];

    // Standard 3-line element set: Name, Line 1, Line 2
    if (line1?.startsWith('1 ') && line2?.startsWith('2 ') && line1.length >= 68 && line2.length >= 68) {
      const noradId = canonicalNoradId(line1.slice(2, 7));

      if (noradId) {
        entries.push({
          noradId,
          name: line0.trim(),
          tle1: line1.slice(0, 69),
          tle2: line2.slice(0, 69),
        });
      }
      i += 3;
      continue;
    }

    // Fallback: 2-line element set without a name line
    if (line0.startsWith('1 ') && line1?.startsWith('2 ') && line0.length >= 68 && line1.length >= 68) {
      const noradId = canonicalNoradId(line0.slice(2, 7));

      if (noradId) {
        entries.push({
          noradId,
          name: '',
          tle1: line0.slice(0, 69),
          tle2: line1.slice(0, 69),
        });
      }
      i += 2;
      continue;
    }

    i += 1;
  }

  return entries;
}

/** Parse a single RFC-4180 CSV line into an array of field strings. */
function parseCsvRow(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }

  fields.push(current);

  return fields;
}

/** Parse CelesTrak satcat.csv into a Map keyed by canonical NORAD_CAT_ID. */
function parseSatcatCsv(csvText) {
  const lines = csvText.split(/\r?\n/u);
  const headerLine = lines.shift();

  if (!headerLine) {
    throw new Error('Empty satcat.csv response');
  }

  const headers = parseCsvRow(headerLine).map((h) => h.trim());
  const idx = {
    name: headers.indexOf('OBJECT_NAME'),
    norad: headers.indexOf('NORAD_CAT_ID'),
    type: headers.indexOf('OBJECT_TYPE'),
    status: headers.indexOf('OPS_STATUS_CODE'),
    owner: headers.indexOf('OWNER'),
    launchDate: headers.indexOf('LAUNCH_DATE'),
    launchSite: headers.indexOf('LAUNCH_SITE'),
    rcs: headers.indexOf('RCS'),
  };

  if (idx.norad === -1 || idx.type === -1 || idx.owner === -1) {
    throw new Error(`Unexpected satcat.csv header: ${headerLine}`);
  }

  const satcat = new Map();

  for (const line of lines) {
    if (!line) {
      continue;
    }
    const cols = parseCsvRow(line);
    const noradId = canonicalNoradId(cols[idx.norad]);

    if (!noradId) {
      continue;
    }

    satcat.set(noradId, {
      objectName: (cols[idx.name] ?? '').trim(),
      objectType: (cols[idx.type] ?? '').trim(),
      opsStatus: (cols[idx.status] ?? '').trim(),
      owner: (cols[idx.owner] ?? '').trim(),
      launchDate: (cols[idx.launchDate] ?? '').trim(),
      launchSite: (cols[idx.launchSite] ?? '').trim(),
      rcs: (cols[idx.rcs] ?? '').trim(),
    });
  }

  return satcat;
}

/** Build a KeepTrackTLEFile entry by merging a TLE record with SATCAT metadata. */
function toKeepTrackEntry(tle, meta) {
  const entry = {
    tle1: tle.tle1,
    tle2: tle.tle2,
    name: tle.name || meta?.objectName || `NORAD ${tle.noradId}`,
    type: SATCAT_TYPE_MAP[meta?.objectType ?? ''] ?? 0,
    source: 'celestrak',
  };

  if (meta?.owner) {
    entry.country = meta.owner;
  }
  if (meta?.opsStatus && VALID_STATUS_CODES.has(meta.opsStatus)) {
    entry.status = meta.opsStatus;
  }
  if (meta?.launchDate) {
    entry.launchDate = meta.launchDate;
  }
  if (meta?.launchSite) {
    entry.launchSite = meta.launchSite;
  }
  if (meta?.rcs) {
    entry.rcs = meta.rcs;
  }

  return entry;
}

async function main() {
  const { groups, outPath } = parseOptions(process.argv.slice(2));

  console.log(`[update-catalog] Fetching CelesTrak groups: ${groups.join(', ')}`);

  const satMap = new Map();
  const tlePromises = groups.map(async (group) => {
    const url = `${GP_TLE_BASE_URL}?GROUP=${encodeURIComponent(group)}&FORMAT=tle`;
    const text = await fetchText(url);
    const parsed = parseTleFeed(text);

    if (parsed.length === 0) {
      throw new Error(`No TLE entries returned for CelesTrak group "${group}"`);
    }

    console.log(`[update-catalog] Group "${group}": ${parsed.length} TLEs`);

    return parsed;
  });

  const [groupResults, satcatCsv] = await Promise.all([Promise.all(tlePromises), fetchText(SATCAT_URL)]);

  for (const list of groupResults) {
    for (const tle of list) {
      if (!satMap.has(tle.noradId)) {
        satMap.set(tle.noradId, tle);
      }
    }
  }

  const satcat = parseSatcatCsv(satcatCsv);

  console.log(`[update-catalog] SATCAT loaded: ${satcat.size} records`);

  if (groups.includes('active') && satMap.size < 1000) {
    throw new Error(`Unexpectedly small "active" catalog (${satMap.size} entries); aborting overwrite.`);
  }

  let matchedSatcat = 0;
  const catalog = [];

  for (const tle of satMap.values()) {
    const meta = satcat.get(tle.noradId);

    if (meta) {
      matchedSatcat += 1;
    }
    catalog.push(toKeepTrackEntry(tle, meta));
  }

  const json = JSON.stringify(catalog);
  const byteLength = Buffer.byteLength(json, 'utf8');
  const sizeMib = (byteLength / MIB).toFixed(2);

  if (byteLength >= CLOUDFLARE_MAX_BYTES) {
    throw new Error(`Generated catalog (${sizeMib} MiB) exceeds Cloudflare Pages' 25 MiB per-file limit.`);
  }
  if (byteLength >= DANGER_ZONE_BYTES) {
    console.warn(`[update-catalog] Warning: catalog size (${sizeMib} MiB) is approaching Cloudflare's 25 MiB limit.`);
  }

  await mkdir(dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp`;

  await writeFile(tmpPath, json, 'utf8');
  await rename(tmpPath, outPath);

  const fileStat = await stat(outPath);

  console.log(
    `[update-catalog] Wrote ${catalog.length} satellites (${matchedSatcat} matched SATCAT) to ${outPath} (${(fileStat.size / MIB).toFixed(2)} MiB)`
  );
}

main().catch((err) => {
  console.error(`[update-catalog] Failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
