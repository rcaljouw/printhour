/*
 * The server's one promise: a save either lands whole on top of the version it
 * was based on, or is refused. Runs the shipped server.js as its own process.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from './helpers/app.js';

const freePort = () => new Promise(done => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => done(port)); });
});
/** Anything starting with the SQLite magic passes the server's check. */
const db = (text, size = 0) =>
  Buffer.concat([Buffer.from('SQLite format 3\0' + text), Buffer.alloc(size)]);

let base, port, dir, child;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'printhour-'));
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  // As in the image: server.js on its own, away from this repo's package.json,
  // whose "type": "module" would keep the CommonJS file from starting.
  const app = path.join(dir, 'server.js');
  fs.copyFileSync(path.join(ROOT, 'server', 'server.js'), app);
  child = spawn(process.execPath, [app], {
    env: { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 'data', 'printhour.sqlite') }, stdio: 'ignore'
  });
  for (let i = 0; ; i++) {
    try { await fetch(base + '/api/health'); break; }
    catch (e) { if (i > 100) throw e; await new Promise(r => setTimeout(r, 50)); }
  }
});
afterEach(async () => {
  if (child.exitCode === null) {
    const gone = new Promise(r => child.once('exit', r));
    child.kill('SIGKILL'); await gone;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const save = (body, version) => fetch(base + '/api/db', {
  method: 'PUT', body, headers: version === undefined ? {} : { 'If-Match': String(version) }
});
const load = async () => {
  const r = await fetch(base + '/api/db');
  return { version: r.headers.get('X-DB-Version'), body: Buffer.from(await r.arrayBuffer()) };
};

describe('saving on the server', () => {
  test('the first save needs no version, every later one does', async () => {
    assert.equal((await save(db('one'))).status, 200);
    assert.equal((await save(db('two'))).status, 428);
    assert.equal((await save(db('two'), '')).status, 428);
    assert.equal((await save(db('two'), 1)).status, 200);
    assert.deepEqual((await load()).body, db('two'));
  });

  test('of simultaneous saves on one version exactly one wins', async () => {
    await save(db('start'));
    const bodies = Array.from({ length: 8 }, (_, i) => db('writer ' + i, 300_000 + i));
    const answers = await Promise.all(bodies.map(b => save(b, 1)));
    const codes = answers.map(r => r.status);
    assert.deepEqual([...codes].sort(), [200, 409, 409, 409, 409, 409, 409, 409]);
    const now = await load();
    assert.equal(now.version, '2');
    assert.deepEqual(now.body, bodies[codes.indexOf(200)], 'the stored file is the winner\'s, whole');
  });

  test('two first saves on an empty server do not overwrite each other', async () => {
    const codes = (await Promise.all([save(db('a'), 0), save(db('b'), 0)])).map(r => r.status).sort();
    assert.deepEqual(codes, [200, 409]);
  });

  test('a version that went stale during a slow upload is refused', async () => {
    await save(db('start'));
    const slow = db('slow', 100_000);
    const answer = new Promise((done, fail) => {
      const req = http.request({ port, path: '/api/db', method: 'PUT',
        headers: { 'If-Match': '1', 'Content-Length': slow.length } }, r => { r.resume(); done(r.statusCode); });
      req.on('error', fail);
      req.write(slow.subarray(0, 50_000));
      setTimeout(async () => {
        try { assert.equal((await save(db('quick'), 1)).status, 200); req.end(slow.subarray(50_000)); }
        catch (e) { fail(e); }
      }, 100);
    });
    assert.equal(await answer, 409);
    assert.deepEqual((await load()).body, db('quick'));
  });

  test('a refused or broken save leaves the database and the queue intact', async () => {
    await save(db('good'));
    assert.equal((await save(Buffer.from('not a database'), 1)).status, 400);
    assert.deepEqual((await load()).body, db('good'));
    assert.equal((await save(db('next'), 1)).status, 200);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'data')).filter(f => f.endsWith('.tmp')), []);
  });
});
