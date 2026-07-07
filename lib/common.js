/**
 * Shared utilities: logger, OroConfig, PsqlRunner, helpers.
 */

import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir }                                        from 'node:os';
import { join, resolve }                                 from 'node:path';
import { spawnSync, spawn }                              from 'node:child_process';
import { fileURLToPath }                                 from 'node:url';
import { dirname }                                       from 'node:path';

// ─────────────────────────────────────────────────────────────────────────────
// Logger
// ─────────────────────────────────────────────────────────────────────────────
export const c = {
  reset:  '\x1b[0m',  bold:   '\x1b[1m',  dim:    '\x1b[2m',
  red:    '\x1b[31m', green:  '\x1b[32m', yellow: '\x1b[33m',
  blue:   '\x1b[34m', cyan:   '\x1b[36m', white:  '\x1b[37m',
  bgBlue: '\x1b[44m',
};

export const log = {
  header(title) {
    console.log('');
    console.log(`${c.bgBlue}${c.bold}${c.white}  ${title.padEnd(50)}  ${c.reset}`);
    console.log('');
  },
  info(label, value = '') {
    const lpad = `  ${c.cyan}${String(label).padEnd(14)}${c.reset}`;
    console.log(value ? `${lpad}: ${c.white}${value}${c.reset}` : `  ${c.cyan}${label}${c.reset}`);
  },
  step(msg)  { console.log(`\n${c.blue}▶${c.reset} ${c.bold}${msg}${c.reset}`); },
  ok(msg)    { console.log(`${c.green}  ✓${c.reset} ${msg}`); },
  warn(msg)  { console.log(`${c.yellow}  ⚠${c.reset} ${msg}`); },
  error(msg) { console.error(`${c.red}  ✗${c.reset} ${msg}`); },
  dim(msg)   { console.log(`${c.dim}  ${msg}${c.reset}`); },
  rule(label, items, color = c.dim) {
    if (!items.length) return;
    console.log(`  ${c.cyan}${label}${c.reset}`);
    for (const item of items) console.log(`    ${color}${item}${c.reset}`);
  },
  done() {
    console.log('');
    console.log(`${c.green}${c.bold}  ✓  Done.${c.reset}`);
    console.log('');
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// OroConfig — reads ORO_DB_URL from .env-app* files
// ─────────────────────────────────────────────────────────────────────────────
export class OroConfig {
  #vars = {};

  constructor(projectRoot) {
    this.projectRoot = projectRoot;
    for (const file of ['.env-app', '.env-app.local']) {
      const fullPath = join(projectRoot, file);
      if (existsSync(fullPath)) this.#load(fullPath);
    }
  }

  #load(filePath) {
    for (const raw of readFileSync(filePath, 'utf-8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
      val = val.replace(/\$\{([^}]+)\}/g, (_, ref) => this.#vars[ref] ?? '');
      this.#vars[key] = val;
    }
  }

  get(name)  { return process.env[name] ?? this.#vars[name] ?? null; }

  get dbConfig() {
    const url = this.get('ORO_DB_URL');
    if (!url) throw new Error('ORO_DB_URL not found in .env-app or .env-app.local');
    return OroConfig.parseDbUrl(url);
  }

  static parseDbUrl(url) {
    const m = url.match(
      /^postgres(?:ql)?:\/\/([^:@]+)(?::([^@]*))?@([^:/]+)(?::(\d+))?\/([^?]+)/
    );
    if (!m) throw new Error(`Cannot parse DB URL: ${url}`);
    const [, user, password = '', host, port = '5432', dbname] = m;
    return { host, port, dbname, user, password };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PsqlRunner
// ─────────────────────────────────────────────────────────────────────────────
export class PsqlRunner {
  constructor(cfg, deps = {}) {
    this.cfg        = cfg;
    this._spawnSync = deps.spawnSync ?? spawnSync;
    this._spawn     = deps.spawn     ?? spawn;
  }

  get #env()      { return { ...process.env, PGPASSWORD: this.cfg.password }; }
  get #connArgs() { return ['-h', this.cfg.host, '-p', this.cfg.port, '-U', this.cfg.user, '-d', this.cfg.dbname]; }

  sql(query, { silent = false } = {}) {
    const result = this._spawnSync('psql', [...this.#connArgs, '-c', query], { env: this.#env, encoding: 'utf-8' });
    if (!silent && result.stderr) process.stderr.write(result.stderr);
    return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  copyToFile(table, filePath) {
    const result = this._spawnSync(
      'psql', [...this.#connArgs, '-c', `\\copy "${table}" TO '${filePath}' WITH (FORMAT CSV, HEADER TRUE)`],
      { env: this.#env, encoding: 'utf-8' },
    );
    if (result.status !== 0) throw new Error(`\\copy TO failed for ${table}: ${result.stderr}`);
    return filePath;
  }

  copyFromFile(table, filePath) {
    this.sql(`DELETE FROM "${table}"`, { silent: true });
    const result = this._spawnSync(
      'psql', [...this.#connArgs, '-c', `\\copy "${table}" FROM '${filePath}' WITH (FORMAT CSV, HEADER TRUE)`],
      { env: this.#env, encoding: 'utf-8' },
    );
    if (result.status !== 0) throw new Error(`\\copy FROM failed for ${table}: ${result.stderr}`);
  }

  importDump(dumpPath) {
    return new Promise((resolve, reject) => {
      const isGz  = dumpPath.endsWith('.gz');
      const source = isGz
        ? this._spawn('gunzip', ['-c', dumpPath], { stdio: ['ignore', 'pipe', 'inherit'] })
        : this._spawn('cat',    [dumpPath],        { stdio: ['ignore', 'pipe', 'inherit'] });

      const psql = this._spawn('psql', this.#connArgs, { env: this.#env, stdio: ['pipe', 'inherit', 'inherit'] });
      source.stdout.pipe(psql.stdin);
      source.on('error', reject);
      psql.on('error',   reject);
      psql.on('close',   code => code === 0 ? resolve() : reject(new Error(`psql exited with code ${code}`)));
    });
  }

  maintenanceRunner() {
    return new PsqlRunner({ ...this.cfg, dbname: 'postgres' }, { spawnSync: this._spawnSync, spawn: this._spawn });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────
export function formatBytes(bytes) {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(2)} GB`;
  if (bytes >= 1_048_576)     return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1_024)         return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function timestamp() {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
    '_',
    String(d.getHours()).padStart(2, '0'),
    String(d.getMinutes()).padStart(2, '0'),
    String(d.getSeconds()).padStart(2, '0'),
  ].join('');
}

export function findProjectRoot(startDir) {
  let dir = startDir ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'bin', 'console'))) return dir;
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}
