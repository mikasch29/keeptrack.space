# KeepTrack Standalone Setup (CelesTrak + Static Hosting)

Dieses Setup betreibt KeepTrack komplett unabhängig von `api.keeptrack.space`. Die Satellitendaten (`public/tle/tle.json`) werden direkt aus CelesTrak (GP TLE + SATCAT CSV) erzeugt, lokal ausgeliefert und per GitHub Action automatisch täglich aktualisiert.

---

## Voraussetzungen

- **Node.js** `>= 24` (siehe `.nvmrc`)
- **pnpm** `>= 10` (`pnpm@10.33.0`)
- **Git**

---

## 1. Lokales Setup

Nur das öffentliche Submodule `src/engine/ootk` initialisieren (das private `src/plugins-pro` wird übersprungen):

```bash
git submodule update --init --recursive --depth 1 -- src/engine/ootk
pnpm install
```

---

## 2. Satellitenkatalog aktualisieren (CelesTrak)

Das Skript `scripts/update-catalog.mjs` lädt aktuelle TLEs von CelesTrak sowie die Metadaten aus `satcat.csv`, verknüpft beide über die NORAD-ID und schreibt `public/tle/tle.json`.

Standard-Update (`GROUP=active`):

```bash
pnpm run update-catalog
```

Weitere CelesTrak-Gruppen hinzufügen (z. B. `stations`, `weather`, `resource`):

```bash
node scripts/update-catalog.mjs --groups=active,stations,weather
```

Alternativ über die Umgebungsvariable `CELESTRAK_GROUPS`:

```bash
CELESTRAK_GROUPS=active,stations,resource pnpm run update-catalog
```

> **Hinweis zu Cloudflare Pages:** Einzelne Dateien in `dist/` dürfen maximal **25 MiB** groß sein. Das Skript prüft dieses Limit automatisch (`active` liegt typischerweise bei ~4–5 MiB).

---

## 3. Lokal starten (Dev-Server)

```bash
pnpm start
```

Der Dev-Server baut das OSS-Profil mit Watch-Modus und stellt die App standardmäßig unter `http://localhost:5544` bereit (Port per `KEEPTRACK_DEV_PORT` überschreibbar).

---

## 4. Production-Build (`dist/`)

```bash
pnpm run build
```

Der fertige statische Output liegt anschließend vollständig in `dist/` (inklusive `dist/tle/tle.json`).

---

## 5. Automatisches Update via GitHub Actions

Der Workflow [`.github/workflows/update-tle.yml`](.github/workflows/update-tle.yml) läuft:
- täglich automatisch um **04:00 UTC** (`cron: '0 4 * * *'`)
- jederzeit manuell über **Actions → Update CelesTrak TLE Catalog → Run workflow**

Bei Änderungen an `public/tle/tle.json` committet und pusht der Workflow automatisch ins Repository.

---

## 6. Deployment (Static Hosting)

Alle Pfade in der App sind relativ konfiguriert (keine fest codierten `localhost`-URLs oder Ports).

### Cloudflare Pages
- **Build command:** `git submodule update --init --recursive --depth 1 -- src/engine/ootk && pnpm run build`
- **Build output directory:** `dist`
- **Environment variable:** `NODE_VERSION = 24`

### Vercel
- **Framework Preset:** Other
- **Install Command:** `git submodule update --init --recursive --depth 1 -- src/engine/ootk && pnpm install --frozen-lockfile`
- **Build Command:** `pnpm run build`
- **Output Directory:** `dist`
- **Node.js Version:** `24.x`

### Hostinger / beliebiger Webspace (Apache / Nginx)
1. Lokal (oder via CI) `pnpm run build` ausführen.
2. Den gesamten Inhalt des Ordners `dist/` per FTP/SFTP/SSH ins Webroot (`public_html/`) oder ein beliebiges Unterverzeichnis hochladen.
