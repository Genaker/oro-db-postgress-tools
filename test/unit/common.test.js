import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { EventEmitter } from 'node:events';

import { OroConfig, PsqlRunner } from '../../lib/common.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES   = resolve(__dirname, '../fixtures');

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────
function tmpProject(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oro-config-test-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

function mockSpawnSync(overrides = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { status: 0, stdout: overrides.stdout ?? '', stderr: overrides.stderr ?? '', ...overrides };
  };
  fn.calls = calls;
  return fn;
}

function fakeProcess(exitCode = 0) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stdout.pipe = () => {};
  proc.stdin  = { end: () => {} };
  setImmediate(() => proc.emit('close', exitCode));
  return proc;
}

const TEST_CFG = { host: 'testhost', port: '5432', user: 'testuser', password: 'testpass', dbname: 'testdb' };

function runner(spawnSyncMock, spawnMock) {
  return new PsqlRunner(TEST_CFG, { spawnSync: spawnSyncMock, spawn: spawnMock ?? (() => fakeProcess()) });
}

// ─────────────────────────────────────────────────────────────────────────────
describe('OroConfig — env file loading', () => {
  it('reads ORO_DB_URL from .env-app', () => {
    const dir = tmpProject({ '.env-app': 'ORO_DB_URL=postgres://u:p@host:5432/db\n' });
    try {
      assert.equal(new OroConfig(dir).get('ORO_DB_URL'), 'postgres://u:p@host:5432/db');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('.env-app.local overrides .env-app', () => {
    const dir = tmpProject({
      '.env-app':       'ORO_DB_URL=postgres://base:pass@base:5432/original\n',
      '.env-app.local': 'ORO_DB_URL=postgres://local:pass@local:5433/override\n',
    });
    try {
      assert.equal(new OroConfig(dir).get('ORO_DB_URL'), 'postgres://local:pass@local:5433/override');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('ignores comment lines and blank lines', () => {
    const dir = tmpProject({ '.env-app': '# comment\n\nFOO=bar\n  # another\nBAZ=qux\n' });
    try {
      const cfg = new OroConfig(dir);
      assert.equal(cfg.get('FOO'), 'bar');
      assert.equal(cfg.get('BAZ'), 'qux');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('strips surrounding quotes from values', () => {
    const dir = tmpProject({ '.env-app': "KEY1=\"double\"\nKEY2='single'\n" });
    try {
      const cfg = new OroConfig(dir);
      assert.equal(cfg.get('KEY1'), 'double');
      assert.equal(cfg.get('KEY2'), 'single');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('expands ${VAR} references within the same file', () => {
    const dir = tmpProject({ '.env-app': 'BASE=postgres://u:p@host:5432/db\nORO_DB_DSN=${BASE}\n' });
    try {
      assert.equal(new OroConfig(dir).get('ORO_DB_DSN'), 'postgres://u:p@host:5432/db');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('returns null for a missing key', () => {
    const dir = tmpProject({ '.env-app': 'EXISTING=yes\n' });
    try {
      assert.equal(new OroConfig(dir).get('MISSING'), null);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('throws when ORO_DB_URL is absent', () => {
    const dir = tmpProject({ '.env-app': 'OTHER=value\n' });
    try {
      const cfg = new OroConfig(dir);
      assert.throws(() => cfg.dbConfig, /ORO_DB_URL not found/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('works with the fixture files (.env-app.local wins)', () => {
    const cfg = new OroConfig(FIXTURES);
    assert.equal(cfg.get('ORO_DB_URL'), 'postgres://local_user:local_pass@local_host:5433/local_db?sslmode=disable');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('OroConfig.parseDbUrl', () => {
  const parse = OroConfig.parseDbUrl.bind(OroConfig);

  it('parses a full postgres:// URL', () => {
    const result = parse('postgres://myuser:mypass@myhost:5433/mydb?sslmode=disable');
    assert.deepEqual(result, { host: 'myhost', port: '5433', dbname: 'mydb', user: 'myuser', password: 'mypass' });
  });

  it('parses a postgresql:// URL', () => {
    const result = parse('postgresql://u:p@h:5432/d');
    assert.equal(result.host,   'h');
    assert.equal(result.dbname, 'd');
  });

  it('defaults port to 5432 when omitted', () => {
    assert.equal(parse('postgres://u:p@h/d').port, '5432');
  });

  it('handles an empty password', () => {
    const result = parse('postgres://user:@host:5432/db');
    assert.equal(result.user,     'user');
    assert.equal(result.password, '');
  });

  it('strips query-string options from dbname', () => {
    assert.equal(parse('postgres://u:p@h:5432/dbname?sslmode=disable&charset=utf8').dbname, 'dbname');
  });

  it('throws on an unparseable URL', () => {
    assert.throws(() => parse('not-a-url'), /Cannot parse DB URL/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PsqlRunner.sql()', () => {
  it('calls psql with all connection args and the query', () => {
    const ss = mockSpawnSync();
    runner(ss).sql('SELECT 1');

    assert.equal(ss.calls.length, 1);
    const { cmd, args } = ss.calls[0];
    assert.equal(cmd, 'psql');
    assert.ok(args.includes('-h') && args.includes('testhost'));
    assert.ok(args.includes('-p') && args.includes('5432'));
    assert.ok(args.includes('-U') && args.includes('testuser'));
    assert.ok(args.includes('-d') && args.includes('testdb'));
    assert.ok(args.includes('-c') && args.includes('SELECT 1'));
  });

  it('returns ok:true when exit status is 0', () => {
    const result = runner(mockSpawnSync({ status: 0, stdout: ' 1 \n(1 row)\n' })).sql('SELECT 1');
    assert.equal(result.ok, true);
    assert.ok(result.stdout.includes('1'));
  });

  it('returns ok:false when exit status is non-zero', () => {
    const result = runner(mockSpawnSync({ status: 1, stderr: 'error' })).sql('BAD SQL', { silent: true });
    assert.equal(result.ok, false);
  });

  it('sets PGPASSWORD in the env', () => {
    const ss = mockSpawnSync();
    runner(ss).sql('SELECT 1');
    assert.equal(ss.calls[0].opts.env.PGPASSWORD, 'testpass');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PsqlRunner.copyToFile()', () => {
  it('builds the \\copy TO command with table name, file path, and CSV format', () => {
    const ss = mockSpawnSync();
    runner(ss).copyToFile('oro_config', '/tmp/backup.csv');

    const args = ss.calls[0].args;
    const copyCmd = args[args.indexOf('-c') + 1];
    assert.ok(copyCmd.includes('oro_config'),      'table name in command');
    assert.ok(copyCmd.includes('/tmp/backup.csv'), 'file path in command');
    assert.ok(copyCmd.includes('CSV'),             'CSV format specified');
  });

  it('returns the file path on success', () => {
    assert.equal(runner(mockSpawnSync()).copyToFile('tbl', '/tmp/out.csv'), '/tmp/out.csv');
  });

  it('throws when psql exits non-zero', () => {
    const ss = mockSpawnSync({ status: 1, stderr: 'relation not found' });
    assert.throws(
      () => runner(ss).copyToFile('missing_table', '/tmp/x.csv'),
      /\\copy TO failed for missing_table/,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PsqlRunner.copyFromFile()', () => {
  it('first DELETEs the table then runs \\copy FROM', () => {
    const ss = mockSpawnSync();
    runner(ss).copyFromFile('oro_config', '/tmp/backup.csv');

    const deleteCmd = ss.calls[0].args[ss.calls[0].args.indexOf('-c') + 1];
    assert.ok(deleteCmd.includes('DELETE FROM'));

    const copyCmd = ss.calls[1].args[ss.calls[1].args.indexOf('-c') + 1];
    assert.ok(copyCmd.includes('\\copy') && copyCmd.includes('oro_config') && copyCmd.includes('FROM'));
  });

  it('throws when \\copy FROM fails', () => {
    let callIndex = 0;
    const ss = () => {
      callIndex++;
      return callIndex === 1
        ? { status: 0, stdout: '', stderr: '' }
        : { status: 1, stderr: 'copy failed', stdout: '' };
    };
    assert.throws(() => runner(ss).copyFromFile('tbl', '/tmp/x.csv'), /\\copy FROM failed for tbl/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PsqlRunner.maintenanceRunner()', () => {
  it('returns a new PsqlRunner with dbname set to "postgres"', () => {
    assert.equal(runner(mockSpawnSync()).maintenanceRunner().cfg.dbname, 'postgres');
  });

  it('preserves all other connection fields', () => {
    const maint = runner(mockSpawnSync()).maintenanceRunner();
    assert.equal(maint.cfg.host,     TEST_CFG.host);
    assert.equal(maint.cfg.port,     TEST_CFG.port);
    assert.equal(maint.cfg.user,     TEST_CFG.user);
    assert.equal(maint.cfg.password, TEST_CFG.password);
  });

  it('passes the same spawnSync dep to the maintenance runner', () => {
    const ss = mockSpawnSync();
    runner(ss).maintenanceRunner().sql('SELECT 1');
    assert.equal(ss.calls.length, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('PsqlRunner.importDump()', () => {
  it('resolves when psql exits 0', async () => {
    const spawnCalls = [];
    const mockSpawn  = (cmd, args) => { spawnCalls.push({ cmd, args }); return fakeProcess(0); };
    const psql = new PsqlRunner(TEST_CFG, { spawnSync: mockSpawnSync(), spawn: mockSpawn });
    await assert.doesNotReject(() => psql.importDump('/tmp/dump.sql'));
    assert.ok(spawnCalls.some(c => c.cmd === 'cat'));
    assert.ok(spawnCalls.some(c => c.cmd === 'psql'));
  });

  it('uses gunzip for .gz files', async () => {
    const spawnCalls = [];
    const mockSpawn  = (cmd, args) => { spawnCalls.push({ cmd, args }); return fakeProcess(0); };
    const psql = new PsqlRunner(TEST_CFG, { spawnSync: mockSpawnSync(), spawn: mockSpawn });
    await psql.importDump('/tmp/dump.sql.gz');
    assert.ok(spawnCalls.some(c => c.cmd === 'gunzip'));
  });

  it('rejects when psql exits non-zero', async () => {
    const mockSpawn = (cmd) => fakeProcess(cmd === 'psql' ? 1 : 0);
    const psql = new PsqlRunner(TEST_CFG, { spawnSync: mockSpawnSync(), spawn: mockSpawn });
    await assert.rejects(() => psql.importDump('/tmp/dump.sql'), /psql exited with code 1/);
  });
});
