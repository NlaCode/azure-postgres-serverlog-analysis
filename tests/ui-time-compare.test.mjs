import test from 'node:test';
import assert from 'node:assert/strict';
import { tzOffsetMin, shiftTs, makeClock, spansDays, isLateOnset, offsetLabel, DISPLAY_TZ } from '../src/lib/time.mjs';
import { buildTimelineSeries, bucketRange } from '../src/lib/timeline.mjs';
import { compareAnalyses, changeStatus } from '../src/lib/compare.mjs';
import { coverageOf, azParamCommand, COVERAGE } from '../src/lib/coverage.mjs';

test('fuso: offsets, deslocamento e relógio', () => {
  assert.equal(tzOffsetMin('UTC'), 0);
  assert.equal(tzOffsetMin(''), 0);
  assert.equal(tzOffsetMin('-03'), -180);
  assert.equal(tzOffsetMin('+05:30'), 330);
  assert.equal(tzOffsetMin('BRT'), null);
  assert.equal(offsetLabel(-180), 'UTC−03:00');
  assert.equal(shiftTs('2026-08-10 01:30:05.123', -180), '2026-08-09 22:30:05.123');
  assert.equal(shiftTs('2026-08-10 01:30', -180), '2026-08-09 22:30');
  assert.equal(shiftTs('lixo', -180), 'lixo');
  assert.equal(DISPLAY_TZ.offset, -180);
  const utc = makeClock({ logTz: 'UTC', utc: true });
  assert.equal(utc.fmt('2026-08-10 01:30:05'), '2026-08-10 01:30:05');
  assert.equal(utc.zone, 'UTC');
  // padrão: São Luís (UTC−03:00)
  const br = makeClock({ logTz: 'UTC', utc: false });
  assert.equal(br.shift, -180);
  assert.equal(br.zone, 'UTC−03:00');
  assert.equal(br.fmt('2026-08-10 01:30:05'), '2026-08-09 22:30:05');
  assert.equal(br.short('2026-08-10 01:30:05', false), '22:30:05');
  assert.equal(br.short('2026-08-10 01:30:05', true), '09/08 22:30');
  const fromBr = makeClock({ logTz: '-03', utc: false });
  assert.equal(fromBr.zone, 'UTC−03:00');
  assert.equal(fromBr.shift, 0);
  const fromBrUtc = makeClock({ logTz: '-03', utc: true });
  assert.equal(fromBrUtc.shift, 180);
  assert.equal(fromBrUtc.fmt('2026-08-09 22:30'), '2026-08-10 01:30');
  const unk = makeClock({ logTz: 'BRT', utc: true });
  assert.equal(unk.available, false);
  assert.equal(unk.shift, 0);
  assert.equal(spansDays('2026-08-10 01:00', '2026-08-10 05:00', 0), false);
  assert.equal(spansDays('2026-08-10 01:00', '2026-08-10 05:00', -180), true);
});

test('padrão novo: 1ª ocorrência depois de 25% da janela (janela ≥ 1 h)', () => {
  const span = { first: '2026-08-09 20:00:00', last: '2026-08-09 23:59:00' };
  assert.equal(isLateOnset('2026-08-09 20:10:00', span), false);
  assert.equal(isLateOnset('2026-08-09 22:00:00', span), true);
  assert.equal(isLateOnset('2026-08-09 20:50:00', { first: '2026-08-09 20:00:00', last: '2026-08-09 20:59:00' }), false);
  assert.equal(isLateOnset('', span), false);
});

test('timeline: rótulos no fuso exibido e janela de busca no fuso do log', () => {
  const s = buildTimelineSeries({ buckets: [{ t: '2026-08-10 01:00', error: 1 }, { t: '2026-08-10 01:02', fatal: 2 }] }, -180);
  assert.deepEqual(s.labels, ['22:00', '22:01', '22:02']);
  assert.deepEqual(s.keys, ['2026-08-10 01:00', '2026-08-10 01:01', '2026-08-10 01:02']);
  assert.deepEqual(bucketRange(s, 2), { from: '2026-08-10 01:02', to: '2026-08-10 01:03' });
  const cross = buildTimelineSeries({ buckets: [{ t: '2026-08-10 02:00', error: 1 }, { t: '2026-08-10 04:00', error: 1 }] }, -180);
  assert.equal(cross.withDay, true);   // 23:00 → 01:00 no fuso exibido
});

test('comparar períodos: novos, sumidos, por taxa/hora', () => {
  const g = (level, pattern, count) => ({ level, db: 'app', noise: '', sqlstate: '', pattern, count, samples: [] });
  const A = {
    span: { hours: 2 }, stats: { error: 20, fatal: 0, warning: 0, slow: 0 },
    errorGroups: { a: g('ERROR', 'x', 10), b: g('ERROR', 'some', 6), c: g('ERROR', 'estavel', 4) }
  };
  const B = {
    span: { hours: 1 }, stats: { error: 13, fatal: 1, warning: 0, slow: 0 },
    errorGroups: { a: g('ERROR', 'x', 10), c: g('ERROR', 'estavel', 2), d: g('FATAL', 'novo', 1) }
  };
  const r = compareAnalyses(A, B);
  const by = Object.fromEntries(r.rows.map((x) => [x.pattern, x]));
  assert.equal(by.novo.status, 'new');
  assert.equal(by.some.status, 'gone');
  assert.equal(by.x.status, 'up');          // 5/h → 10/h
  assert.equal(by.estavel.status, 'same');  // 2/h → 2/h
  assert.equal(r.rows[0].pattern, 'novo');
  assert.deepEqual(r.counts, { new: 1, up: 1, gone: 1, down: 0, same: 1 });
  const err = r.kpis.find((k) => k.key === 'error');
  assert.equal(err.aRate, 10);
  assert.equal(err.bRate, 13);
  assert.equal(changeStatus(10, 4, -0.6), 'down');
});

test('cobertura do log: presença por tipo e comando az', () => {
  assert.equal(coverageOf(null), null);
  const c = coverageOf({ slowQueries: true, lockWaits: false });
  assert.equal(c.length, COVERAGE.length);
  assert.equal(c.find((x) => x.key === 'slowQueries').present, true);
  assert.equal(c.find((x) => x.key === 'lockWaits').present, false);
  assert.equal(azParamCommand('log_lock_waits', 'on'),
    'az postgres flexible-server parameter set --resource-group <resource-group> --server-name <servidor> --name log_lock_waits --value on');
});
