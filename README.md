# @genaker/oro-db

OroCommerce database import & export — preset exclusion rules, config preservation, compression, dry-run. Zero npm dependencies.

![node ≥ 18](https://img.shields.io/badge/node-%E2%89%A518-brightgreen)
[![npm](https://img.shields.io/npm/v/@genaker/oro-db)](https://www.npmjs.com/package/@genaker/oro-db)
![MIT](https://img.shields.io/badge/license-MIT-blue)

## Install

```bash
npm install -g @genaker/oro-db
```

## Commands

```bash
oro-db import <dump.sql[.gz]> [options]   # Import a PostgreSQL dump
oro-db export [options]                    # Dump the local database
oro-db help [import|export]                # Per-command help
```

---

## Import

Importing a UAT or production dump into a local OroCommerce instance has a recurring problem: the dump overwrites `oro_config_value` with the remote site's URLs, causing every request to redirect to the cloud host. `oro-db import` solves this by backing up config tables before the import and restoring them after, then patching the three URL fields so the site immediately serves from `localhost`.

### Import flow

1. **Backup config tables** — `\copy TO CSV` for `oro_config` and `oro_config_value`
2. **Drop + recreate** *(optional)* — terminates connections, drops the DB, recreates it clean
3. **Import dump** — streams `.sql` or `.sql.gz` through `gunzip | psql`
4. **Restore config tables** — `TRUNCATE … CASCADE` then `\copy FROM` per table
5. **Ensure installed** — upserts `is_installed` in `oro_config_value`
6. **Patch local URLs** — updates `oro_ui.application_url`, `oro_website.url`, `oro_website.secure_url`
7. **Update admin password** *(opt-in)* — bcrypt hash via PHP written to `oro_user`
8. **Clear cache** — `php bin/console cache:clear --no-warmup`

### Import options

| Flag | Default | Description |
|---|---|---|
| `--and-config` | off | Use config tables from the dump instead of preserving local ones |
| `--preserve <t,t>` | — | Extra tables to preserve, comma-separated |
| `--drop-recreate` | off | Drop + recreate the database before import |
| `--admin-pass [pass]` | not modified | Set the `admin` user's password. Bare flag → `admin123` |
| `--skip-admin` | — | Do not touch the admin password |
| `--local-url <url>` | `http://localhost:8000` | Override application/website URLs |
| `-h, --help` | — | Print usage and exit |

### Import recipes

```bash
# First-ever import — clean slate, default admin password
oro-db import dump.sql.gz --drop-recreate --admin-pass

# Subsequent imports — local config preserved, admin untouched
oro-db import dump.sql.gz

# Replace config from dump, override URLs for local
oro-db import dump.sql.gz --and-config --local-url http://localhost:8000

# Custom password and non-standard local URL
oro-db import dump.sql.gz \
  --drop-recreate \
  --admin-pass=mysecurepass \
  --local-url http://myapp.local:8080

# Preserve extra tables alongside config
oro-db import dump.sql.gz --preserve oro_website,my_custom_table
```

---

## Export

Dumps the local OroCommerce database with configurable exclusion presets. Skip bulk/transient tables (sessions, search index, audit, emails) to keep dumps portable and fast to restore, or go schema-only with just the config tables you care about.

### Presets

| Preset | Description |
|---|---|
| `full` | Complete dump — no exclusions |
| `dev` | Skip data for sessions, queues, audit, search index, and emails (default) |
| `minimal` | Schema only + `oro_config` / `oro_config_value` data — smallest possible dump |

### Export options

| Flag | Default | Description |
|---|---|---|
| `--preset <name>` | `dev` | Exclusion preset: `full` \| `dev` \| `minimal` |
| `--output <file>` | `<dbname>_<timestamp>.sql.gz` | Output file path |
| `--format <fmt>` | `plain` | `plain` (gzip) or `custom` (pg_dump binary) |
| `--schema-only` | off | Dump schema, no data |
| `--data-only` | off | Dump data, no schema |
| `--exclude-data <t,t>` | — | Schema-only for extra tables (comma-separated) |
| `--exclude-table <t,t>` | — | Omit these tables entirely |
| `--no-compress` | off | Write plain `.sql` without gzip |
| `--compress-level <n>` | `6` | Gzip level 1–9 |
| `--dry-run` | off | Print the pg_dump command without executing |
| `--verbose` | off | Pass `--verbose` to pg_dump |
| `-h, --help` | — | Print usage and exit |

### Export recipes

```bash
# Default dev export — excludes transient table data
oro-db export

# Full dump for archiving
oro-db export --preset full --output archive_$(date +%Y%m%d).sql.gz

# Schema only (fastest, for sharing structure)
oro-db export --schema-only --preset full

# Minimal dump — schema + config tables only
oro-db export --preset minimal --output config_snapshot.sql.gz

# Exclude specific extra tables
oro-db export --exclude-data my_cache_table --exclude-table tmp_import

# Preview the pg_dump command without running it
oro-db export --preset dev --dry-run

# pg_dump binary format (for pg_restore, best compression)
oro-db export --format custom --output dump.dump
```

---

## Configuration

Credentials are read from `.env-app` and `.env-app.local` in the project root. `.env-app.local` takes precedence. Shell environment variables override both.

```bash
# .env-app.local
ORO_DB_URL=postgres://oro_user:password@localhost:5432/oro_db?sslmode=disable
```

Format: `postgres[ql]://user:password@host:port/dbname[?opts]`

Supports `${VAR}` substitution within the file, quoted values, and line comments.

---

## Prerequisites

- **Node.js ≥ 18** (uses built-in `node:util` parseArgs and `node:test`)
- **psql** — any version; does not need to match the server version
- **gunzip** — for `.sql.gz` imports (standard on macOS/Linux)
- **pg_dump** — for exports (typically installed with the PostgreSQL client)
- **php** — for bcrypt password hashing (only needed with `--admin-pass`)

---

## Programmatic API

### Common (`@genaker/oro-db/common`)

```js
import { OroConfig, PsqlRunner } from '@genaker/oro-db/common';

const cfg  = new OroConfig('/path/to/project').dbConfig;
const psql = new PsqlRunner(cfg);

psql.sql('SELECT 1');                     // → { ok, stdout, stderr }
psql.copyToFile('oro_config', '/tmp/a.csv');
psql.copyFromFile('oro_config', '/tmp/a.csv');
await psql.importDump('/tmp/dump.sql.gz');
```

#### `OroConfig`

| Member | Description |
|---|---|
| `new OroConfig(projectRoot)` | Reads `.env-app` then `.env-app.local` |
| `.get(name)` | Returns a variable value; shell env wins |
| `.dbConfig` | Parses `ORO_DB_URL` → `{ host, port, dbname, user, password }` |
| `OroConfig.parseDbUrl(url)` | Static parser; accepts `postgres://` and `postgresql://` |

#### `PsqlRunner`

| Member | Description |
|---|---|
| `new PsqlRunner(cfg, deps?)` | `deps` injects `{ spawnSync, spawn }` for testing |
| `.sql(query, { silent? })` | Runs SQL via `psql -c`. Returns `{ ok, stdout, stderr }` |
| `.copyToFile(table, path)` | Client-side backup via `\copy TO CSV` |
| `.copyFromFile(table, path)` | Restore via `\copy FROM CSV` |
| `.importDump(dumpPath)` | Streams `.sql` or `.sql.gz` into psql. Returns Promise. |
| `.maintenanceRunner()` | New runner on `postgres` maintenance DB (for DROP/CREATE) |

### Import (`@genaker/oro-db/import`)

```js
import { DbImporter } from '@genaker/oro-db/import';

const importer = new DbImporter(psql, {
  preserveTables: ['oro_config', 'oro_config_value'],
  andConfig:      false,
  dropRecreate:   true,
  adminPass:      'admin123',   // null = skip
  localUrl:       'http://localhost:8000',
  projectRoot:    '/path/to/project',
});

await importer.run('/path/to/dump.sql.gz');
```

| Option | Type | Description |
|---|---|---|
| `preserveTables` | `string[]` | Tables to back up and restore around the import |
| `andConfig` | `boolean` | Skip backup/restore; use the dump's config |
| `dropRecreate` | `boolean` | Drop + recreate database before import |
| `adminPass` | `string \| null` | Password to set on `admin` user; `null` skips |
| `localUrl` | `string \| null` | URL to patch in `oro_config_value`; `null` skips |
| `projectRoot` | `string` | OroCommerce root directory |

### Export (`@genaker/oro-db/export`)

```js
import { ExclusionRule, PRESETS, resolveRules, DbExporter } from '@genaker/oro-db/export';

const rules    = resolveRules('dev', dbCfg, ['extra_table'], []);
const exporter = new DbExporter(dbCfg, '/tmp/dump.sql.gz', rules, {
  format:       'plain',
  compressLevel: 6,
  schemaOnly:   false,
  dataOnly:     false,
  dryRun:       false,
});

await exporter.run();
```

| Export class | Description |
|---|---|
| `new ExclusionRule(type, pattern, reason?)` | `type`: `'data'` or `'table'`; `.toPgDumpFlag()` returns the pg_dump flag |
| `PRESETS` | Object with `full`, `dev`, `minimal` preset definitions |
| `resolveRules(preset, cfg, extraData, extraTable)` | Returns `ExclusionRule[]` from a preset + CLI overrides |
| `new DumpBuilder(cfg, rules, opts)` | Assembles pg_dump args; `.buildArgs()`, `.dryRunCommand(output)` |
| `new DbExporter(cfg, outputPath, rules, opts)` | Orchestrates the dump; `.run()` returns Promise |

---

## Testing

Uses Node.js built-in `node:test` — no test framework to install.

```bash
# Unit tests — no database required (all shell calls are mocked)
npm test
```

---

## License

MIT — not affiliated with OroInc. Requires `psql`, `gunzip`, and `php` available on `PATH`.
