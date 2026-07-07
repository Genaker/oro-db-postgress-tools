import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ExclusionRule, PRESETS, DumpBuilder, resolveRules } from '../../lib/export.js';

const TEST_CFG = { host: 'h', port: '5432', user: 'u', password: 'p', dbname: 'testdb' };

// ─────────────────────────────────────────────────────────────────────────────
describe('ExclusionRule', () => {
  it('creates a data-exclusion rule', () => {
    const rule = new ExclusionRule('data', 'oro_session', 'sessions');
    assert.equal(rule.type,    'data');
    assert.equal(rule.pattern, 'oro_session');
    assert.equal(rule.reason,  'sessions');
  });

  it('creates a table-exclusion rule', () => {
    const rule = new ExclusionRule('table', 'tmp_import');
    assert.equal(rule.type,    'table');
    assert.equal(rule.pattern, 'tmp_import');
  });

  it('defaults reason to empty string', () => {
    assert.equal(new ExclusionRule('data', 'x').reason, '');
  });

  it('throws on unknown type', () => {
    assert.throws(() => new ExclusionRule('invalid', 'x'), /Unknown rule type/);
  });

  it('toPgDumpFlag() returns --exclude-table-data for data rules', () => {
    assert.equal(new ExclusionRule('data', 'oro_session').toPgDumpFlag(), '--exclude-table-data=oro_session');
  });

  it('toPgDumpFlag() returns --exclude-table for table rules', () => {
    assert.equal(new ExclusionRule('table', 'tmp_junk').toPgDumpFlag(), '--exclude-table=tmp_junk');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PRESETS', () => {
  it('defines full, dev, and minimal presets', () => {
    assert.ok('full'    in PRESETS);
    assert.ok('dev'     in PRESETS);
    assert.ok('minimal' in PRESETS);
  });

  it('full preset has no exclusions', () => {
    assert.deepEqual(PRESETS.full.excludeData,  []);
    assert.deepEqual(PRESETS.full.excludeTable, []);
  });

  it('dev preset excludes oro_session data', () => {
    assert.ok(PRESETS.dev.excludeData.includes('oro_session'));
  });

  it('dev preset excludes audit tables', () => {
    assert.ok(PRESETS.dev.excludeData.includes('oro_audit'));
    assert.ok(PRESETS.dev.excludeData.includes('oro_audit_field'));
  });

  it('dev preset excludes email tables', () => {
    assert.ok(PRESETS.dev.excludeData.includes('oro_email'));
    assert.ok(PRESETS.dev.excludeData.includes('oro_email_body'));
  });

  it('minimal preset has dataOnlyTables with config tables', () => {
    const tables = PRESETS.minimal.dataOnlyTables ?? [];
    assert.ok(tables.includes('oro_config'));
    assert.ok(tables.includes('oro_config_value'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('DumpBuilder', () => {
  it('includes connection args', () => {
    const builder = new DumpBuilder(TEST_CFG, []);
    const args = builder.buildArgs();
    assert.ok(args.includes('-h') && args.includes('h'));
    assert.ok(args.includes('-p') && args.includes('5432'));
    assert.ok(args.includes('-U') && args.includes('u'));
    assert.ok(args.includes('testdb'));
  });

  it('includes --no-owner --no-privileges --if-exists by default', () => {
    const args = new DumpBuilder(TEST_CFG, []).buildArgs();
    assert.ok(args.includes('--no-owner'));
    assert.ok(args.includes('--no-privileges'));
    assert.ok(args.includes('--if-exists'));
  });

  it('uses -F p for plain format', () => {
    const args = new DumpBuilder(TEST_CFG, [], { format: 'plain' }).buildArgs();
    const fIdx = args.indexOf('-F');
    assert.ok(fIdx !== -1);
    assert.equal(args[fIdx + 1], 'p');
  });

  it('uses -F c for custom format with --compress', () => {
    const args = new DumpBuilder(TEST_CFG, [], { format: 'custom', compressLevel: 7 }).buildArgs();
    const fIdx = args.indexOf('-F');
    assert.ok(fIdx !== -1);
    assert.equal(args[fIdx + 1], 'c');
    assert.ok(args.some(a => a.startsWith('--compress=')));
  });

  it('adds --schema-only when schemaOnly=true', () => {
    const args = new DumpBuilder(TEST_CFG, [], { schemaOnly: true }).buildArgs();
    assert.ok(args.includes('--schema-only'));
  });

  it('adds --data-only when dataOnly=true', () => {
    const args = new DumpBuilder(TEST_CFG, [], { dataOnly: true }).buildArgs();
    assert.ok(args.includes('--data-only'));
  });

  it('adds --verbose when verbose=true', () => {
    const args = new DumpBuilder(TEST_CFG, [], { verbose: true }).buildArgs();
    assert.ok(args.includes('--verbose'));
  });

  it('translates ExclusionRules to pg_dump flags', () => {
    const rules = [
      new ExclusionRule('data',  'oro_session'),
      new ExclusionRule('table', 'tmp_junk'),
    ];
    const args = new DumpBuilder(TEST_CFG, rules).buildArgs();
    assert.ok(args.includes('--exclude-table-data=oro_session'));
    assert.ok(args.includes('--exclude-table=tmp_junk'));
  });

  it('dryRunCommand() contains PGPASSWORD=*** (masked)', () => {
    const cmd = new DumpBuilder(TEST_CFG, []).dryRunCommand('/out/dump.sql.gz');
    assert.ok(cmd.includes('PGPASSWORD=***'));
    assert.ok(!cmd.includes('testpass'));
  });

  it('dryRunCommand() includes pipe to gzip for plain format', () => {
    const cmd = new DumpBuilder(TEST_CFG, [], { format: 'plain', compressLevel: 9 }).dryRunCommand('/out/dump.sql.gz');
    assert.ok(cmd.includes('gzip -9'));
    assert.ok(cmd.includes('/out/dump.sql.gz'));
  });

  it('dryRunCommand() uses redirect (no gzip) for custom format', () => {
    const cmd = new DumpBuilder(TEST_CFG, [], { format: 'custom' }).dryRunCommand('/out/dump.dump');
    assert.ok(!cmd.includes('gzip'));
    assert.ok(cmd.includes('> "/out/dump.dump"'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('resolveRules()', () => {
  it('throws for an unknown preset name', () => {
    assert.throws(() => resolveRules('nonexistent', TEST_CFG), /Unknown preset/);
  });

  it('returns empty rules for full preset', () => {
    const rules = resolveRules('full', TEST_CFG);
    assert.equal(rules.length, 0);
  });

  it('returns data rules for dev preset', () => {
    const rules = resolveRules('dev', TEST_CFG);
    assert.ok(rules.length > 0);
    assert.ok(rules.every(r => r instanceof ExclusionRule));
    assert.ok(rules.some(r => r.type === 'data' && r.pattern === 'oro_session'));
  });

  it('appends extra exclude-data rules from CLI args', () => {
    const rules = resolveRules('full', TEST_CFG, ['my_custom_table'], []);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].type,    'data');
    assert.equal(rules[0].pattern, 'my_custom_table');
    assert.equal(rules[0].reason,  'cli --exclude-data');
  });

  it('appends extra exclude-table rules from CLI args', () => {
    const rules = resolveRules('full', TEST_CFG, [], ['drop_me']);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].type,    'table');
    assert.equal(rules[0].pattern, 'drop_me');
    assert.equal(rules[0].reason,  'cli --exclude-table');
  });

  it('combines preset rules and extra CLI rules', () => {
    const rules = resolveRules('dev', TEST_CFG, ['extra_data'], ['extra_table']);
    const extraData  = rules.filter(r => r.pattern === 'extra_data');
    const extraTable = rules.filter(r => r.pattern === 'extra_table');
    assert.equal(extraData.length,  1);
    assert.equal(extraTable.length, 1);
  });
});
