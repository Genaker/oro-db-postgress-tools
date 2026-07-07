/**
 * Import logic: ConfigTableManager, post-import steps, DbImporter orchestrator.
 */

import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir }                            from 'node:os';
import { join }                              from 'node:path';
import { spawnSync }                         from 'node:child_process';
import { c, log as defaultLog }              from './common.js';

// ─────────────────────────────────────────────────────────────────────────────
// ConfigTableManager
// ─────────────────────────────────────────────────────────────────────────────
export class ConfigTableManager {
  #psql;
  #tables;
  #log;
  #tmpDir = null;

  constructor(psql, tables, logger = defaultLog) {
    this.#psql   = psql;
    this.#tables = tables;
    this.#log    = logger;
  }

  backup() {
    this.#tmpDir = mkdtempSync(join(tmpdir(), 'oro-config-'));
    const files  = {};
    for (const table of this.#tables) {
      const file = join(this.#tmpDir, `${table}.csv`);
      try {
        this.#psql.copyToFile(table, file);
        files[table] = file;
        this.#log.ok(`backed up ${c.cyan}${table}${c.reset}`);
      } catch (err) {
        this.#log.warn(`skipping ${table}: ${err.message}`);
      }
    }
    return files;
  }

  restore(files) {
    const toRestore = [];
    for (const [table, file] of Object.entries(files)) {
      let hasDataRows = false;
      try {
        const lines = readFileSync(file, 'utf-8').trim().split('\n').filter(l => l.trim());
        hasDataRows = lines.length > 1;
      } catch { /* unreadable — skip */ }

      if (hasDataRows) {
        toRestore.push([table, file]);
      } else {
        this.#log.dim(`${c.cyan}${table}${c.reset} backup was empty — keeping dump data`);
      }
    }

    if (toRestore.length === 0) { this.#cleanup(); return false; }

    const tableList = toRestore.map(([t]) => `"${t}"`).join(', ');
    const trunc     = this.#psql.sql(`TRUNCATE TABLE ${tableList} CASCADE`, { silent: true });
    if (!trunc.ok) this.#log.warn(`TRUNCATE failed: ${trunc.stderr.trim()} — restore may be incomplete`);

    let anyRestored = false;
    for (const [table, file] of toRestore) {
      try {
        this.#psql.copyFromFile(table, file);
        this.#log.ok(`restored  ${c.cyan}${table}${c.reset}`);
        anyRestored = true;
      } catch (err) {
        this.#log.warn(`restore failed for ${table}: ${err.message}`);
      }
    }

    this.#cleanup();
    return anyRestored;
  }

  #cleanup() {
    if (this.#tmpDir) { rmSync(this.#tmpDir, { recursive: true, force: true }); this.#tmpDir = null; }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Post-import steps
// ─────────────────────────────────────────────────────────────────────────────
export class EnsureInstalledStep {
  constructor(psql, logger = defaultLog) { this.#psql = psql; this.#log = logger; }
  #psql; #log;

  run() {
    const nullVal = 'Tjs=';
    this.#psql.sql(
      `INSERT INTO oro_config (entity, record_id) SELECT 'app', NULL
       WHERE NOT EXISTS (SELECT 1 FROM oro_config WHERE entity = 'app')`,
      { silent: true },
    );
    const result = this.#psql.sql(`
      INSERT INTO oro_config_value
        (config_id, name, section, text_value, object_value, array_value, type, created_at, updated_at)
      SELECT id, 'is_installed', 'oro_distribution', '1',
             '${nullVal}', '${nullVal}', 'scalar', NOW(), NOW()
      FROM   oro_config WHERE entity = 'app' LIMIT 1
      ON CONFLICT (name, section, config_id)
      DO UPDATE SET text_value = '1', updated_at = NOW()
    `, { silent: true });

    result.ok
      ? this.#log.ok('application marked as installed')
      : this.#log.warn(`could not set is_installed flag: ${result.stderr.trim()}`);
  }
}

export class PatchUrlsStep {
  static #URL_CONFIGS = [
    { name: 'application_url', section: 'oro_ui' },
    { name: 'url',             section: 'oro_website' },
    { name: 'secure_url',      section: 'oro_website' },
  ];

  constructor(psql, url, logger = defaultLog) {
    this.#psql = psql;
    this.#url  = url.replace(/\/+$/, '');
    this.#log  = logger;
  }
  #psql; #url; #log;

  run() {
    this.#log.step('Patching URLs for local environment');
    const escaped = this.#url.replace(/'/g, "''");
    let patched   = 0;
    for (const { name, section } of PatchUrlsStep.#URL_CONFIGS) {
      const result = this.#psql.sql(
        `UPDATE oro_config_value SET text_value = '${escaped}', updated_at = NOW()
         WHERE name = '${name}' AND section = '${section}'`, { silent: true }
      );
      if (result.ok && /UPDATE [1-9]/.test(result.stdout)) {
        this.#log.ok(`set ${section}.${name} → ${this.#url}`);
        patched++;
      }
    }
    if (patched === 0) this.#log.warn('no URL rows found in oro_config_value — patch had no effect');
  }
}

export class EnsureAdminStep {
  constructor(psql, password, spawnSyncFn, logger = defaultLog) {
    this.#psql = psql; this.#password = password;
    this.#spawnSync = spawnSyncFn; this.#log = logger;
  }
  #psql; #password; #spawnSync; #log;

  run() {
    this.#log.step('Checking admin user');
    const check  = this.#psql.sql(`SELECT COUNT(*) FROM oro_user WHERE username = 'admin'`, { silent: true });
    const exists = check.ok && /^\s*1\s*$/m.test(check.stdout);
    if (!exists) { this.#log.warn('admin user not found — skipping password seed'); return; }

    this.#log.dim('admin user found — generating bcrypt hash via PHP');
    const safePwd    = this.#password.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const hashResult = this.#spawnSync(
      'php', ['-r', `echo password_hash('${safePwd}', PASSWORD_BCRYPT, ['cost' => 13]);`],
      { encoding: 'utf-8' }
    );
    if (hashResult.status !== 0 || !hashResult.stdout.trim()) {
      this.#log.warn('PHP not available to hash password — skipping'); return;
    }
    const hash   = hashResult.stdout.trim().replace(/'/g, "''");
    const update = this.#psql.sql(
      `UPDATE oro_user SET password = '${hash}', salt = '' WHERE username = 'admin'`, { silent: true }
    );
    update.ok
      ? this.#log.ok(`admin password set to ${this.#password}`)
      : this.#log.warn(`password update failed: ${update.stderr.trim()}`);
  }
}

export class ClearCacheStep {
  constructor(projectRoot, spawnSyncFn, logger = defaultLog) {
    this.#projectRoot = projectRoot; this.#spawnSync = spawnSyncFn; this.#log = logger;
  }
  #projectRoot; #spawnSync; #log;

  run() {
    this.#log.step('Clearing application cache');
    const consolePath = join(this.#projectRoot, 'bin', 'console');
    if (!existsSync?.(consolePath)) {
      this.#log.warn('bin/console not found — run "php bin/console cache:clear" manually'); return;
    }
    const result = this.#spawnSync(
      'php', [consolePath, 'cache:clear', '--no-warmup', '--no-interaction'],
      { cwd: this.#projectRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    result.status === 0
      ? this.#log.ok('cache cleared')
      : this.#log.warn('cache:clear failed — run manually: php bin/console cache:clear');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// DbImporter — orchestrator
// ─────────────────────────────────────────────────────────────────────────────
export class DbImporter {
  constructor(psql, { preserveTables, andConfig, dropRecreate, skipAdmin, adminPass, projectRoot, localUrl, _spawnSync }, logger = defaultLog) {
    this.psql         = psql;
    this.preserve     = preserveTables;
    this.andConfig    = andConfig;
    this.dropRecreate = dropRecreate;
    this.adminPass    = skipAdmin ? null : (adminPass === undefined ? 'admin123' : adminPass);
    this.projectRoot  = projectRoot;
    this.localUrl     = localUrl ?? null;
    this._log         = logger;
    this._spawnSync   = _spawnSync ?? spawnSync;
  }

  #dropAndRecreate() {
    const { dbname, user } = this.psql.cfg;
    const maint = this.psql.maintenanceRunner();
    this._log.dim(`terminating connections to ${dbname}…`);
    maint.sql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbname}' AND pid <> pg_backend_pid()`, { silent: true });
    this._log.dim(`dropping ${dbname}…`);
    const drop = maint.sql(`DROP DATABASE IF EXISTS "${dbname}"`, { silent: false });
    if (!drop.ok) throw new Error('DROP DATABASE failed');
    this._log.dim(`creating ${dbname}…`);
    const create = maint.sql(`CREATE DATABASE "${dbname}" OWNER "${user}"`, { silent: false });
    if (!create.ok) throw new Error('CREATE DATABASE failed');
    this._log.ok(`database recreated: ${c.cyan}${dbname}${c.reset}`);
  }

  #buildPostImportSteps() {
    const steps = [new EnsureInstalledStep(this.psql, this._log)];
    if (this.localUrl)       steps.push(new PatchUrlsStep(this.psql, this.localUrl, this._log));
    if (this.adminPass !== null) steps.push(new EnsureAdminStep(this.psql, this.adminPass, this._spawnSync, this._log));
    steps.push(new ClearCacheStep(this.projectRoot, this._spawnSync, this._log));
    return steps;
  }

  async run(dumpPath) {
    const configMgr = new ConfigTableManager(this.psql, this.preserve, this._log);
    let backupFiles = {};

    if (!this.andConfig && this.preserve.length > 0) {
      this._log.step('Backing up preserved tables');
      backupFiles = configMgr.backup();
    }
    if (this.dropRecreate) {
      this._log.step('Dropping and recreating database');
      this.#dropAndRecreate();
    }
    this._log.step(`Importing ${dumpPath}`);
    await this.psql.importDump(dumpPath);

    if (!this.andConfig && Object.keys(backupFiles).length > 0) {
      this._log.step('Restoring preserved tables');
      configMgr.restore(backupFiles);
    }
    for (const step of this.#buildPostImportSteps()) step.run();
  }
}
