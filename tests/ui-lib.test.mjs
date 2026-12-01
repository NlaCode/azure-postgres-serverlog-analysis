import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { csvCell, buildCsv, fmt, fmtDowntime, fmtSize, hostOf } from '../src/lib/format.mjs';
import { fileHourKey, sortedLogNames, missingHours } from '../src/lib/files.mjs';
import { tsToMinute, buildTimelineSeries } from '../src/lib/timeline.mjs';
import { createMasker } from '../src/lib/mask.mjs';
import { sortErrorGroups, sortConnStats, levelTone } from '../src/lib/sorting.mjs';

const require = createRequire(import.meta.url);
const Core = require('../js/pglog-core.js');

test('csvCell neutraliza fórmula e escapa aspas', () => {
  assert.equal(csvCell('=1+1'), '"\'=1+1"');
  assert.equal(csvCell('  -2'), '"\'  -2"');
  assert.equal(csvCell('\tx'), '"\'\tx"');
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell(null), '""');
  assert.ok(buildCsv([['a', 'b'], [1, 2]]).startsWith('﻿"a","b"\r\n'));
});

test('fmt / fmtDowntime / fmtSize / hostOf', () => {
  assert.equal(fmt(null), '—');
  assert.equal(fmt('x'), '—');
  assert.equal(fmtDowntime(59.6), '1 min 0 s');
  assert.equal(fmtDowntime(42), '42 s');
  assert.equal(fmtDowntime(undefined), '—');
  assert.equal(fmtSize(2048), '2 KB');
  assert.equal(hostOf('https://www.postgresql.org/docs/'), 'postgresql.org');
  assert.equal(hostOf('nada'), '');
});

test('arquivos horários: ordem pela hora do nome, depois 1º ts, depois nome', () => {
  const files = { 'b.log': { meta: { first: '2024-01-01 00:00:00' } }, 'a.log': { meta: { first: '2024-01-02 00:00:00' } } };
  const names = ['a.log', 'postgresql_2024_01_01_10_00_00.txt', 'b.log', 'postgresql_2024_01_01_09_00_00.txt'];
  assert.deepEqual(sortedLogNames(names, files), [
    'postgresql_2024_01_01_09_00_00.txt', 'postgresql_2024_01_01_10_00_00.txt', 'b.log', 'a.log'
  ]);
  assert.equal(fileHourKey('x.log'), null);
  assert.deepEqual(missingHours(['postgresql_2024_01_01_09_00_00.txt', 'postgresql_2024_01_01_12_00_00.txt']),
    ['2024-01-01 10:00', '2024-01-01 11:00']);
  assert.deepEqual(missingHours(['a.log']), []);
});

test('timeline: preenche buracos e rótulos de hora', () => {
  const s = buildTimelineSeries({ buckets: [
    { t: '2024-01-01 10:00', error: 2, fatal: 1, conn: 3 },
    { t: '2024-01-01 10:03', error: 1, fatal: 0, conn: 0 }
  ] });
  assert.equal(s.n, 4);
  assert.deepEqual(s.error, [2, 0, 0, 1]);
  assert.deepEqual(s.labels, ['10:00', '10:01', '10:02', '10:03']);   // um dia só: sem data
  const s2 = buildTimelineSeries({ buckets: [{ t: '2024-01-01 23:59', error: 1 }, { t: '2024-01-02 00:01', fatal: 1 }] });
  assert.equal(s2.withDay, true);
  assert.deepEqual([s2.labels[0], s2.labels[2]], ['01/01 23:59', '02/01 00:01']);
  assert.equal(buildTimelineSeries({ buckets: [] }), null);
  assert.equal(tsToMinute('lixo'), null);});

test('máscara: pseudônimos estáveis, nomes de sistema mantidos, desligada não altera', () => {
  const m = createMasker(Core.maskText);
  const on = m.bind(true);
  const off = m.bind(false);
  assert.equal(on.pseudo('user', 'joao'), 'user1');
  assert.equal(on.pseudo('user', 'maria'), 'user2');
  assert.equal(on.pseudo('user', 'joao'), 'user1');
  assert.equal(on.pseudo('db', 'postgres'), 'postgres');
  assert.equal(off.pseudo('user', 'joao'), 'joao');
  const txt = 'connection authorized: user=joao database=vendas client=10.0.0.5';
  assert.equal(off.shown(txt), txt);
  const masked = on.shown(txt);
  assert.ok(masked.includes('user=user1'));
  assert.ok(!masked.includes('vendas'));
  assert.ok(!masked.includes('10.0.0.5'));
  assert.ok(on.shown('relation "clientes" does not exist').includes('"obj1"'));
});

test('ordenação: dbs de sistema primeiro; conexões por coluna', () => {
  const g = sortErrorGroups({
    a: { db: 'zeta', count: 1 }, b: { db: 'azure_sys', count: 1 }, c: { db: 'alfa', count: 5 }, d: { db: 'alfa', count: 9 }
  });
  assert.deepEqual(g.map((x) => x.db + x.count), ['azure_sys1', 'alfa9', 'alfa5', 'zeta1']);
  const c = sortConnStats({
    a: { db: 'x', conn: 1, disconn: 0, sslerr: 3 }, b: { db: 'y', conn: 5, disconn: 1, sslerr: 0 }
  }, 'sslerr', false);
  assert.equal(c[0].db, 'x');
  assert.equal(levelTone('ERROR'), 'error');
  assert.equal(levelTone('PANIC'), 'fatal');
});
