'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Core = require('../js/pglog-core.js');
const Engine = require('../js/pglog-engine.js');

const fx = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

// Engine síncrona de teste: devolve uma função request(msg) → Promise da resposta final.
function makeEngine() {
  const waiting = new Map();
  const progress = [];
  const eng = Engine.createEngine(Core, (m) => {
    if (m.type === 'progress') { progress.push(m.pct); return; }
    const w = waiting.get(m.reqId);
    waiting.delete(m.reqId);
    if (m.type === 'error') w.reject(new Error(m.message)); else w.resolve(m);
  });
  let next = 1;
  const request = (msg) => new Promise((resolve, reject) => {
    msg.reqId = next++;
    waiting.set(msg.reqId, { resolve, reject });
    eng.handle(msg);
  });
  return { request, progress };
}

test('engine: factorySource é autocontida e recria a API', () => {
  const api = (0, eval)('(' + Engine.factorySource + ')')();
  assert.equal(typeof api.createEngine, 'function');
});

test('engine: load devolve meta sem entries e analyze/search usam o arquivo', async () => {
  const { request, progress } = makeEngine();
  const blob = new Blob([fx('azure-crash.log')]);
  const r = await request({ cmd: 'load', fileId: 'f1', file: blob, prefix: '', chunkSize: 512 });
  assert.equal(r.type, 'result');
  assert.ok(!('entries' in r.meta));
  assert.ok(r.meta.count > 0);
  assert.ok(r.meta.first && r.meta.last);
  assert.ok(progress.length > 0);

  const a = await request({ cmd: 'analyze', fileIds: ['f1'] });
  assert.equal(a.all.analysis.stats.total, r.meta.count);
  assert.ok(a.noise && typeof a.noise.monitoring === 'number');

  const s = await request({ cmd: 'search', fileIds: ['f1'], text: 'signal 9', level: 'ALL', noiseMode: 'show', limit: 10 });
  assert.ok(s.total >= 1);
  assert.ok(s.entries.every((e) => e.raw.toLowerCase().includes('signal 9')));

  const tail = await request({ cmd: 'search', fileIds: ['f1'], text: '', level: 'ALL', noiseMode: 'show', limit: 3, tail: true });
  assert.equal(tail.entries.length, Math.min(3, tail.total));
});

test('engine: filtro FATAL inclui PANIC e unload libera o arquivo', async () => {
  const { request } = makeEngine();
  await request({ cmd: 'load', fileId: 'f1', file: new Blob([fx('azure-crash.log')]), prefix: '' });
  const fatal = await request({ cmd: 'search', fileIds: ['f1'], text: '', level: 'FATAL', noiseMode: 'show', limit: 5000 });
  const all = await request({ cmd: 'search', fileIds: ['f1'], text: '', level: 'ALL', noiseMode: 'show', limit: 5000 });
  assert.ok(fatal.total <= all.total);
  await request({ cmd: 'unload', fileId: 'f1' });
  const after = await request({ cmd: 'search', fileIds: ['f1'], text: '', level: 'ALL', noiseMode: 'show', limit: 10 });
  assert.equal(after.total, 0);
});

test('engine: comando desconhecido vira erro', async () => {
  const { request } = makeEngine();
  await assert.rejects(request({ cmd: 'xpto' }), /comando desconhecido/);
});

test('engine: search filtra por janela [from, to) e pelo nível ERRORS', async () => {
  const { request } = makeEngine();
  await request({ cmd: 'load', fileId: 'f1', file: new Blob([fx('azure-crash.log')]), prefix: '', chunkSize: 4096 });
  const an = await request({ cmd: 'analyze', fileIds: ['f1'] });
  const a = an.all.analysis;
  const all = await request({ cmd: 'search', fileIds: ['f1'], text: '', level: 'ERRORS', noiseMode: 'show', limit: 100000 });
  assert.equal(all.total, a.stats.error + a.stats.fatal);
  const bk = a.timeline.buckets.find((b) => b.error + b.fatal > 0);
  assert.ok(bk, 'fixture tem minuto com erro');
  const next = new Date(Date.parse(bk.t.replace(' ', 'T') + ':00Z') + 60000).toISOString().slice(0, 16).replace('T', ' ');
  const win = await request({ cmd: 'search', fileIds: ['f1'], text: '', level: 'ERRORS', noiseMode: 'show', limit: 100000, from: bk.t, to: next });
  assert.equal(win.total, bk.error + bk.fatal);
  const none = await request({ cmd: 'search', fileIds: ['f1'], text: '', level: 'ALL', noiseMode: 'show', limit: 10, from: '1999-01-01 00:00', to: '1999-01-01 00:01' });
  assert.equal(none.total, 0);
});
