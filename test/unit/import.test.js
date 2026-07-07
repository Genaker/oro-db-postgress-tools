import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

import { DbImporter } from '../../lib/import.js';

// ─────────────────────────────────────────────────────────────────────────────
// Mock PsqlRunner
// ─────────────────────────────────────────────────────────────────────────────
class MockPsqlRunner {
  constructor(overrides = {}, _sharedSqlCalls = null) {
    this.cfg             = { host: 'h', port: '5432', user: 'u', password: 'p', dbname: 'db' };
    this.sqlCalls        = _sharedSqlCalls ?? [];
    this.copyToCalls     = [];
    this.copyFromCalls   = [];
    this.importDumpCalls = [];
    this._overrides      = overrides;
  }

  sql(query, opts = {}) {
    this.sqlCalls.push({ query, opts });
    return this._overrides.sqlResult ?? { ok: true, stdout: '', stderr: '' };
  }

  copyToFile(table, filePath) {
    this.copyToCalls.push({ table, filePath });
    writeFileSync(filePath, `id,name\n1,test\n`);
    return filePath;
  }

  copyFromFile(table, filePath) {
    this.copyFromCalls.push({ table, filePath });
  }

  importDump(dumpPath) {
    this.importDumpCalls.push({ dumpPath });
    return Promise.resolve();
  }

  maintenanceRunner() {
    return new MockPsqlRunner(this._overrides, this.sqlCalls);
  }
}

function mockSpawnSync(result = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { status: 0, stdout: '', stderr: '', ...result };
  };
  fn.calls = calls;
  return fn;
}

function makeImporter(psql, opts = {}) {
  return new DbImporter(psql, {
    preserveTables: ['oro_config', 'oro_config_value'],
    andConfig:      false,
    dropRecreate:   false,
    skipAdmin:      true,
    projectRoot:    '/tmp',
    _spawnSync:     mockSpawnSync(),
    ...opts,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
describe('DbImporter — config backup/restore', () => {
  it('backs up preserved tables before importing', async () => {
    const psql = new MockPsqlRunner();
    await makeImporter(psql).run('/tmp/dump.sql');

    assert.equal(psql.copyToCalls.length, 2);
    const tables = psql.copyToCalls.map(c => c.table);
    assert.ok(tables.includes('oro_config'));
    assert.ok(tables.includes('oro_config_value'));
  });

  it('restores preserved tables after importing', async () => {
    const psql = new MockPsqlRunner();
    await makeImporter(psql).run('/tmp/dump.sql');

    assert.equal(psql.copyFromCalls.length, 2);
    const tables = psql.copyFromCalls.map(c => c.table);
    assert.ok(tables.includes('oro_config'));
    assert.ok(tables.includes('oro_config_value'));
  });

  it('skips backup and restore when andConfig=true', async () => {
    const psql = new MockPsqlRunner();
    await makeImporter(psql, { andConfig: true }).run('/tmp/dump.sql');

    assert.equal(psql.copyToCalls.length,   0, 'no copyToFile calls');
    assert.equal(psql.copyFromCalls.length, 0, 'no copyFromFile calls');
  });

  it('TRUNCATEs tables before copyFromFile to handle FK constraints', async () => {
    const order = [];
    const psql  = new MockPsqlRunner();
    const origSql = psql.sql.bind(psql);
    psql.sql = (query, opts) => {
      if (/TRUNCATE/i.test(query)) order.push('truncate');
      return origSql(query, opts);
    };
    psql.copyFromFile = () => { order.push('copy'); };
    psql.copyToFile   = (t, f) => { writeFileSync(f, 'id,name\n1,x\n'); return f; };

    await makeImporter(psql).run('/tmp/dump.sql');

    assert.ok(order.indexOf('truncate') < order.indexOf('copy'), 'TRUNCATE before copyFromFile');
  });

  it('backup happens before import, restore after', async () => {
    const order = [];
    const psql  = new MockPsqlRunner();
    psql.copyToFile   = (t, f) => { order.push('backup');  writeFileSync(f, 'id,name\n1,x\n'); return f; };
    psql.importDump   = ()     => { order.push('import');  return Promise.resolve(); };
    psql.copyFromFile = ()     => { order.push('restore'); };

    await makeImporter(psql).run('/tmp/dump.sql');
    assert.deepEqual(order, ['backup', 'backup', 'import', 'restore', 'restore']);
  });

  it('continues if backup of one table fails', async () => {
    const psql = new MockPsqlRunner();
    psql.copyToFile = (table, filePath) => {
      if (table === 'oro_config') throw new Error('table not found');
      writeFileSync(filePath, 'id,name\n1,x\n');
      return filePath;
    };
    await assert.doesNotReject(() => makeImporter(psql).run('/tmp/dump.sql'));
    assert.equal(psql.copyFromCalls.length, 1);
    assert.equal(psql.copyFromCalls[0].table, 'oro_config_value');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('DbImporter — drop-recreate', () => {
  it('issues DROP then CREATE when dropRecreate=true', async () => {
    const psql = new MockPsqlRunner();
    await makeImporter(psql, { dropRecreate: true }).run('/tmp/dump.sql');

    const queries = psql.sqlCalls.map(c => c.query);
    assert.ok(queries.some(q => /DROP DATABASE/i.test(q)),   'DROP DATABASE issued');
    assert.ok(queries.some(q => /CREATE DATABASE/i.test(q)), 'CREATE DATABASE issued');
  });

  it('does NOT issue DROP/CREATE when dropRecreate=false', async () => {
    const psql = new MockPsqlRunner();
    await makeImporter(psql, { dropRecreate: false }).run('/tmp/dump.sql');

    const queries = psql.sqlCalls.map(c => c.query);
    assert.ok(!queries.some(q => /DROP DATABASE/i.test(q)));
    assert.ok(!queries.some(q => /CREATE DATABASE/i.test(q)));
  });

  it('throws when DROP DATABASE fails', async () => {
    const psql = new MockPsqlRunner({ sqlResult: { ok: false, stdout: '', stderr: 'permission denied' } });
    await assert.rejects(
      () => makeImporter(psql, { dropRecreate: true }).run('/tmp/dump.sql'),
      /DROP DATABASE failed/,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('DbImporter — admin user seed', () => {
  it('skips admin check when skipAdmin=true', async () => {
    const psql = new MockPsqlRunner();
    const ss   = mockSpawnSync();
    await makeImporter(psql, { skipAdmin: true, _spawnSync: ss }).run('/tmp/dump.sql');
    assert.equal(ss.calls.length, 0);
  });

  it('queries oro_user when skipAdmin=false', async () => {
    const psql = new MockPsqlRunner({
      sqlResult: { ok: true, stdout: ' count \n-------\n     1\n(1 row)\n', stderr: '' },
    });
    const ss = mockSpawnSync({ status: 0, stdout: '$2y$13$fakehash' });
    await makeImporter(psql, { skipAdmin: false, _spawnSync: ss }).run('/tmp/dump.sql');

    const adminQuery = psql.sqlCalls.find(c => /oro_user/i.test(c.query));
    assert.ok(adminQuery, 'SELECT on oro_user was issued');
  });

  it('calls PHP to hash password when admin exists', async () => {
    const psql = new MockPsqlRunner({
      sqlResult: { ok: true, stdout: ' count \n-------\n     1\n(1 row)\n', stderr: '' },
    });
    const ss = mockSpawnSync({ status: 0, stdout: '$2y$13$fakehashvalue' });
    await makeImporter(psql, { skipAdmin: false, _spawnSync: ss }).run('/tmp/dump.sql');

    const phpCall = ss.calls.find(c => c.cmd === 'php');
    assert.ok(phpCall, 'PHP was called');
    assert.ok(phpCall.args.some(a => a.includes('password_hash')));
  });

  it('skips password update when admin does not exist', async () => {
    const psql = new MockPsqlRunner({
      sqlResult: { ok: true, stdout: ' count \n-------\n     0\n(1 row)\n', stderr: '' },
    });
    const ss = mockSpawnSync();
    await makeImporter(psql, { skipAdmin: false, _spawnSync: ss }).run('/tmp/dump.sql');
    assert.equal(ss.calls.length, 0, 'no PHP calls when admin absent');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('DbImporter — local URL patching', () => {
  it('patches URLs when andConfig=true and localUrl is set', async () => {
    const psql = new MockPsqlRunner();
    await makeImporter(psql, { andConfig: true, localUrl: 'http://localhost:8000' }).run('/tmp/dump.sql');

    const updates = psql.sqlCalls.filter(c => /UPDATE oro_config_value/i.test(c.query));
    assert.equal(updates.length, 3, 'three URL fields patched');
    assert.ok(updates.some(c => /application_url/.test(c.query)));
    assert.ok(updates.some(c => c.query.includes('http://localhost:8000')));
  });

  it('patches URLs on first import (empty backup) when localUrl is set', async () => {
    const psql = new MockPsqlRunner();
    psql.copyToFile = (table, filePath) => {
      writeFileSync(filePath, 'id,name\n');
      return filePath;
    };
    await makeImporter(psql, { andConfig: false, localUrl: 'http://localhost:8000' }).run('/tmp/dump.sql');

    const updates = psql.sqlCalls.filter(c => /UPDATE oro_config_value/i.test(c.query));
    assert.equal(updates.length, 3, 'URL patch applied when backup was empty');
  });

  it('does NOT patch URLs when backup was restored and no localUrl', async () => {
    const psql = new MockPsqlRunner();
    await makeImporter(psql, { andConfig: false, localUrl: null }).run('/tmp/dump.sql');

    const updates = psql.sqlCalls.filter(c => /UPDATE oro_config_value/i.test(c.query));
    assert.equal(updates.length, 0, 'no URL patch when no localUrl set');
  });

  it('strips trailing slash from localUrl before writing', async () => {
    const psql = new MockPsqlRunner();
    await makeImporter(psql, { andConfig: true, localUrl: 'http://localhost:8000/' }).run('/tmp/dump.sql');

    const updates = psql.sqlCalls.filter(c => /UPDATE oro_config_value/i.test(c.query));
    assert.ok(updates.every(c => !c.query.includes('localhost:8000/')), 'no trailing slash in SQL');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('DbImporter — import orchestration', () => {
  it('always calls importDump regardless of flags', async () => {
    for (const flags of [
      { andConfig: true,  dropRecreate: false },
      { andConfig: false, dropRecreate: true  },
      { andConfig: true,  dropRecreate: true  },
    ]) {
      const psql = new MockPsqlRunner();
      await makeImporter(psql, flags).run('/tmp/dump.sql');
      assert.equal(psql.importDumpCalls.length, 1, `importDump called with ${JSON.stringify(flags)}`);
    }
  });

  it('passes the dump path to importDump', async () => {
    const psql = new MockPsqlRunner();
    await makeImporter(psql).run('/some/path/dump.sql.gz');
    assert.equal(psql.importDumpCalls[0].dumpPath, '/some/path/dump.sql.gz');
  });
});
