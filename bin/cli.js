#!/usr/bin/env node
/**
 * oro-db — OroCommerce database import / export tool.
 *
 * Usage:
 *   oro-db import <dump.sql[.gz]> [options]
 *   oro-db export [options]
 *   oro-db help [import|export]
 */

import { existsSync }          from 'node:fs';
import { parseArgs }           from 'node:util';
import { fileURLToPath }       from 'node:url';
import { OroConfig, PsqlRunner, findProjectRoot, log, c } from '../lib/common.js';
import { DbImporter }          from '../lib/import.js';
import { DbExporter, PRESETS, resolveRules } from '../lib/export.js';
import { timestamp }           from '../lib/common.js';

// ─────────────────────────────────────────────────────────────────────────────
// Help text
// ─────────────────────────────────────────────────────────────────────────────
const HELP = {
  root: `
Usage: oro-db <command> [options]

Commands:
  import <dump.sql[.gz]>   Import a PostgreSQL dump into the local OroCommerce DB
  export                   Dump the local OroCommerce DB to a file
  help [command]           Show help for a command

Run "oro-db help import" or "oro-db help export" for command-specific options.
`.trim(),

  import: `
Usage: oro-db import <dump.sql[.gz]> [options]

Options:
  --and-config           Replace config tables from dump (default: preserve them)
  --preserve <t,t>       Extra tables to preserve, comma-separated
  --drop-recreate        Drop + recreate DB before import (clean slate)
  --admin-pass [pass]    Set admin user password (bare flag = admin123)
  --skip-admin           Do not touch the admin password
  --local-url <url>      Override application/website URLs  (default: http://localhost:8000)
  -h, --help
`.trim(),

  export: `
Usage: oro-db export [options]

Options:
  --preset <name>          Exclusion preset: full | dev | minimal  (default: dev)
  --output <file>          Output path  (default: <dbname>_<timestamp>.sql.gz)
  --format <fmt>           plain (gzip) | custom (pg_dump binary)  (default: plain)
  --schema-only            Dump schema, no data
  --data-only              Dump data, no schema
  --exclude-data <t,t>     Schema-only for extra tables (comma-separated)
  --exclude-table <t,t>    Omit these tables entirely (comma-separated)
  --no-compress            Write plain .sql without gzip
  --compress-level <n>     Gzip level 1–9  (default: 6)
  --dry-run                Print pg_dump command without executing
  --verbose                Pass --verbose to pg_dump
  -h, --help

Presets:
  full     Complete dump — no exclusions
  dev      Skip data for sessions, queues, audit, search index, emails (default)
  minimal  Schema only + oro_config / oro_config_value data
`.trim(),
};

// ─────────────────────────────────────────────────────────────────────────────
// Sub-command: import
// ─────────────────────────────────────────────────────────────────────────────
async function cmdImport(argv) {
  // Pre-process --admin-pass bare flag
  const processedArgv = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--admin-pass') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) { processedArgv.push('--admin-pass=admin123'); }
      else { processedArgv.push(arg, next); i++; }
    } else {
      processedArgv.push(arg);
    }
  }

  const { values: flags, positionals } = parseArgs({
    args: processedArgv,
    options: {
      'and-config':    { type: 'boolean', default: false },
      'preserve':      { type: 'string' },
      'drop-recreate': { type: 'boolean', default: false },
      'admin-pass':    { type: 'string' },
      'skip-admin':    { type: 'boolean', default: false },
      'local-url':     { type: 'string', default: 'http://localhost:8000' },
      'help':          { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  if (flags.help) { console.log(HELP.import); return; }

  const [dumpPath] = positionals;
  if (!dumpPath)          { console.error('Error: no dump file specified.\n\n' + HELP.import); process.exit(1); }
  if (!existsSync(dumpPath)) { console.error(`Error: file not found: ${dumpPath}`);          process.exit(1); }

  const projectRoot    = findProjectRoot();
  const dbCfg          = new OroConfig(projectRoot).dbConfig;
  const preserveTables = ['oro_config', 'oro_config_value',
    ...(flags.preserve ? flags.preserve.split(',').map(t => t.trim()).filter(Boolean) : [])];
  const adminPass = flags['skip-admin'] ? null : (flags['admin-pass'] ?? null);

  log.header('OroCommerce DB Import');
  log.info('Host',    `${dbCfg.host}:${dbCfg.port}`);
  log.info('DB',       dbCfg.dbname);
  log.info('File',     dumpPath);
  log.info('Config',   flags['and-config'] ? 'replaced from dump' : `preserved (${preserveTables.join(', ')})`);
  log.info('Mode',     flags['drop-recreate'] ? 'drop-recreate' : 'incremental');
  log.info('Admin',    adminPass ? `password: ${adminPass}` : 'not modified');
  if (flags['local-url']) log.info('Local URL', flags['local-url']);

  const psql     = new PsqlRunner(dbCfg);
  const importer = new DbImporter(psql, {
    preserveTables, andConfig: flags['and-config'], dropRecreate: flags['drop-recreate'],
    adminPass, localUrl: flags['local-url'], projectRoot,
  });

  await importer.run(dumpPath);
  log.done();
}

// ─────────────────────────────────────────────────────────────────────────────
// Sub-command: export
// ─────────────────────────────────────────────────────────────────────────────
async function cmdExport(argv) {
  const { values: flags } = parseArgs({
    args: argv,
    options: {
      'preset':         { type: 'string',  default: 'dev' },
      'output':         { type: 'string' },
      'format':         { type: 'string',  default: 'plain' },
      'schema-only':    { type: 'boolean', default: false },
      'data-only':      { type: 'boolean', default: false },
      'exclude-data':   { type: 'string' },
      'exclude-table':  { type: 'string' },
      'no-compress':    { type: 'boolean', default: false },
      'compress-level': { type: 'string',  default: '6' },
      'dry-run':        { type: 'boolean', default: false },
      'verbose':        { type: 'boolean', default: false },
      'help':           { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
    strict: true,
  });

  if (flags.help) { console.log(HELP.export); return; }

  if (!['plain', 'custom'].includes(flags.format)) {
    console.error(`Error: --format must be 'plain' or 'custom', got: ${flags.format}`); process.exit(1);
  }
  if (flags['schema-only'] && flags['data-only']) {
    console.error('Error: --schema-only and --data-only are mutually exclusive'); process.exit(1);
  }
  if (!PRESETS[flags.preset]) {
    console.error(`Error: unknown preset '${flags.preset}'. Choose: ${Object.keys(PRESETS).join(', ')}`); process.exit(1);
  }

  const projectRoot       = findProjectRoot();
  const dbCfg             = new OroConfig(projectRoot).dbConfig;
  const extraExcludeData  = flags['exclude-data']  ? flags['exclude-data'].split(',').map(t => t.trim()).filter(Boolean)  : [];
  const extraExcludeTable = flags['exclude-table']  ? flags['exclude-table'].split(',').map(t => t.trim()).filter(Boolean) : [];
  const compressLevel     = Math.max(1, Math.min(9, parseInt(flags['compress-level'], 10) || 6));
  const isCustom          = flags.format === 'custom';
  const outputExt         = isCustom ? '.dump' : (flags['no-compress'] ? '.sql' : '.sql.gz');
  const outputPath        = flags.output ?? `${dbCfg.dbname}_${timestamp()}${outputExt}`;
  const preset            = PRESETS[flags.preset];

  log.header('OroCommerce DB Export');
  log.info('Host',     `${dbCfg.host}:${dbCfg.port}`);
  log.info('Database', dbCfg.dbname);
  log.info('Output',   outputPath);
  log.info('Preset',   `${flags.preset} — ${preset.description}`);
  log.info('Format',   isCustom ? 'pg_dump custom (binary)' : `plain SQL${flags['no-compress'] ? '' : ` + gzip -${compressLevel}`}`);
  if (flags['schema-only']) log.info('Mode', 'schema only');
  if (flags['data-only'])   log.info('Mode', 'data only');

  const rules      = resolveRules(flags.preset, dbCfg, extraExcludeData, extraExcludeTable);
  const dataRules  = rules.filter(r => r.type === 'data');
  const tableRules = rules.filter(r => r.type === 'table');
  if (dataRules.length)  log.rule(`Exclude data (${dataRules.length} tables):`,  dataRules.map(r => r.pattern));
  if (tableRules.length) log.rule(`Exclude table (${tableRules.length} tables):`, tableRules.map(r => r.pattern));

  const exporter = new DbExporter(dbCfg, outputPath, rules, {
    format: flags.format, schemaOnly: flags['schema-only'], dataOnly: flags['data-only'],
    verbose: flags.verbose, compressLevel, noCompress: flags['no-compress'], dryRun: flags['dry-run'],
  });

  await exporter.run();
  if (!flags['dry-run']) log.done();
}

// ─────────────────────────────────────────────────────────────────────────────
// Dispatch
// ─────────────────────────────────────────────────────────────────────────────
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  if (!cmd || cmd === 'help') {
    const topic = rest[0];
    if (topic === 'import') { console.log(HELP.import); process.exit(0); }
    if (topic === 'export') { console.log(HELP.export); process.exit(0); }
    console.log(HELP.root);
    process.exit(0);
  }

  try {
    if (cmd === 'import') { await cmdImport(rest); }
    else if (cmd === 'export') { await cmdExport(rest); }
    else {
      console.error(`Unknown command: ${cmd}\n\n${HELP.root}`);
      process.exit(1);
    }
  } catch (err) {
    log.error(err.message);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
