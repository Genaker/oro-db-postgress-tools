/**
 * Export logic: ExclusionRule, PRESETS, TableLister, DumpBuilder, DbExporter.
 */

import { statSync }             from 'node:fs';
import { createWriteStream }    from 'node:fs';
import { createGzip }           from 'node:zlib';
import { pipeline }             from 'node:stream/promises';
import { spawnSync, spawn }     from 'node:child_process';
import { c, log as defaultLog, formatBytes } from './common.js';

// ─────────────────────────────────────────────────────────────────────────────
// ExclusionRule
// ─────────────────────────────────────────────────────────────────────────────
export class ExclusionRule {
  /**
   * @param {'data'|'table'} type
   * @param {string}         pattern  table name or pg_dump glob
   * @param {string}         [reason] shown in dry-run / header
   */
  constructor(type, pattern, reason = '') {
    if (type !== 'data' && type !== 'table') throw new TypeError(`Unknown rule type: ${type}`);
    this.type    = type;
    this.pattern = pattern;
    this.reason  = reason;
  }

  toPgDumpFlag() {
    return this.type === 'data'
      ? `--exclude-table-data=${this.pattern}`
      : `--exclude-table=${this.pattern}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Presets
// ─────────────────────────────────────────────────────────────────────────────
export const PRESETS = {
  full: {
    description:  'Complete dump — no exclusions',
    excludeData:  [],
    excludeTable: [],
  },

  dev: {
    description: 'Dev-friendly — exclude data for large/transient tables',
    excludeData: [
      'oro_session',
      'oro_message_queue', 'oro_message_queue_job', 'oro_message_queue_job_unique',
      'oro_audit', 'oro_audit_field',
      'oro_search_item', 'oro_search_item_integer', 'oro_search_item_decimal',
      'oro_search_item_datetime', 'oro_search_item_text',
      'oro_website_search_item', 'oro_website_search_integer', 'oro_website_search_decimal',
      'oro_website_search_datetime', 'oro_website_search_text',
      'oro_navigation_history', 'oro_navigation_item', 'oro_navigation_item_pinbar',
      'oro_email', 'oro_email_body', 'oro_email_attachment',
      'oro_email_attachment_content', 'oro_email_folder', 'oro_email_origin', 'oro_email_user',
    ],
    excludeTable: [],
  },

  minimal: {
    description:    'Schema + config only — smallest possible dump',
    dataOnlyTables: ['oro_config', 'oro_config_value'],
    excludeData:    [],   // resolved dynamically via TableLister
    excludeTable:   [],
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// TableLister
// ─────────────────────────────────────────────────────────────────────────────
export class TableLister {
  constructor(dbCfg) { this.cfg = dbCfg; }

  listAll() {
    const result = spawnSync('psql', [
      '-h', this.cfg.host, '-p', this.cfg.port, '-U', this.cfg.user, '-d', this.cfg.dbname,
      '-t', '-A',
      '-c', "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    ], { env: { ...process.env, PGPASSWORD: this.cfg.password }, encoding: 'utf-8' });

    if (result.status !== 0) throw new Error(`Could not list tables: ${result.stderr}`);
    return result.stdout.split('\n').map(l => l.trim()).filter(Boolean);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// DumpBuilder
// ─────────────────────────────────────────────────────────────────────────────
export class DumpBuilder {
  constructor(dbCfg, rules, opts = {}) {
    this.cfg   = dbCfg;
    this.rules = rules;
    this.opts  = { format: 'plain', schemaOnly: false, dataOnly: false, verbose: false, compressLevel: 6, ...opts };
  }

  buildArgs() {
    const { format, schemaOnly, dataOnly, verbose, compressLevel } = this.opts;
    const args = [
      '-h', this.cfg.host, '-p', this.cfg.port, '-U', this.cfg.user,
      '--no-owner', '--no-privileges', '--if-exists',
    ];

    if (format === 'custom') {
      args.push('-F', 'c', `--compress=${compressLevel}`);
    } else {
      args.push('-F', 'p');
    }

    if (schemaOnly) args.push('--schema-only');
    if (dataOnly)   args.push('--data-only');
    if (verbose)    args.push('--verbose');

    for (const rule of this.rules) args.push(rule.toPgDumpFlag());

    args.push(this.cfg.dbname);
    return args;
  }

  dryRunCommand(outputPath) {
    const args  = this.buildArgs();
    const cmd   = `PGPASSWORD=*** pg_dump ${args.map(a => /\s/.test(a) ? `'${a}'` : a).join(' ')}`;
    const pipes = this.opts.format === 'plain'
      ? ` | gzip -${this.opts.compressLevel} > "${outputPath}"`
      : ` > "${outputPath}"`;
    return cmd + pipes;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// DbExporter
// ─────────────────────────────────────────────────────────────────────────────
export class DbExporter {
  constructor(dbCfg, outputPath, rules, opts = {}, logger = defaultLog, deps = {}) {
    this.dbCfg      = dbCfg;
    this.outputPath = outputPath;
    this.rules      = rules;
    this.opts       = opts;
    this._log       = logger;
    this._spawn     = deps.spawn ?? spawn;
    this.builder    = new DumpBuilder(dbCfg, rules, opts);
  }

  async run() {
    const { dryRun, noCompress, format } = this.opts;
    const usePipe = format !== 'custom' && !noCompress;

    if (dryRun) {
      this._log.step('Dry run — pg_dump command:');
      console.log('');
      console.log(`  ${c.yellow}${this.builder.dryRunCommand(this.outputPath)}${c.reset}`);
      console.log('');
      return;
    }

    this._log.step(`Dumping → ${this.outputPath}`);
    const startMs = Date.now();
    const pgArgs  = this.builder.buildArgs();
    const pgEnv   = { ...process.env, PGPASSWORD: this.dbCfg.password };

    if (usePipe) {
      await this.#runWithGzipPipe(pgArgs, pgEnv);
    } else {
      await this.#runDirect(pgArgs, pgEnv);
    }

    const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
    const bytes   = statSync(this.outputPath).size;
    this._log.ok(`written to ${c.cyan}${this.outputPath}${c.reset}`);
    this._log.ok(`size: ${c.white}${formatBytes(bytes)}${c.reset}  time: ${c.white}${elapsed}s${c.reset}`);
  }

  async #runWithGzipPipe(pgArgs, pgEnv) {
    const pg  = this._spawn('pg_dump', pgArgs, { env: pgEnv, stdio: ['ignore', 'pipe', 'inherit'] });
    const gz  = createGzip({ level: this.opts.compressLevel ?? 6 });
    const out = createWriteStream(this.outputPath);
    pg.on('error', err => { throw err; });
    await pipeline(pg.stdout, gz, out);
    await new Promise((res, rej) => pg.on('close', code => code === 0 ? res() : rej(new Error(`pg_dump exited ${code}`))));
  }

  async #runDirect(pgArgs, pgEnv) {
    const out = createWriteStream(this.outputPath);
    const pg  = this._spawn('pg_dump', pgArgs, { env: pgEnv, stdio: ['ignore', 'pipe', 'inherit'] });
    pg.on('error', err => { throw err; });
    await pipeline(pg.stdout, out);
    await new Promise((res, rej) => pg.on('close', code => code === 0 ? res() : rej(new Error(`pg_dump exited ${code}`))));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule resolver
// ─────────────────────────────────────────────────────────────────────────────
export function resolveRules(presetName, dbCfg, extraExcludeData = [], extraExcludeTable = []) {
  const preset = PRESETS[presetName];
  if (!preset) throw new Error(`Unknown preset: ${presetName}. Use: ${Object.keys(PRESETS).join(', ')}`);

  const rules = [];

  if (presetName === 'minimal') {
    const keep = new Set(preset.dataOnlyTables ?? []);
    for (const table of new TableLister(dbCfg).listAll()) {
      if (!keep.has(table)) rules.push(new ExclusionRule('data', table, 'minimal preset'));
    }
  } else {
    for (const t of preset.excludeData)  rules.push(new ExclusionRule('data',  t, `${presetName} preset`));
    for (const t of preset.excludeTable) rules.push(new ExclusionRule('table', t, `${presetName} preset`));
  }

  for (const t of extraExcludeData)  rules.push(new ExclusionRule('data',  t, 'cli --exclude-data'));
  for (const t of extraExcludeTable) rules.push(new ExclusionRule('table', t, 'cli --exclude-table'));

  return rules;
}
