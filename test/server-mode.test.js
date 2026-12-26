/*
 * The app talking to its own server. The server refuses a save based on an old
 * version, so the app must never have two of its own saves under way at once.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { boot, sqlEngine } from './helpers/app.js';

function slowServer(delay) {
  const s = { version: 0, file: null, active: 0, most: 0, refused: 0 };
  s.fetch = async (url, opts = {}) => {
    const answer = (status, body) => ({ status, ok: status < 400, json: async () => body,
      headers: { get: () => String(s.version) } });
    if (url === 'api/db/meta') return answer(200, { storage: 'umbrel', version: s.version, size: 0 });
    s.most = Math.max(s.most, ++s.active);
    await new Promise(r => setTimeout(r, delay()));
    s.active--;
    if (s.file && opts.headers['If-Match'] !== String(s.version)) { s.refused++; return answer(409, {}); }
    s.file = Buffer.from(opts.body);
    return answer(200, { version: ++s.version });
  };
  return s;
}

describe('server mode', () => {
  test('changes made during a slow save follow it and are not refused', async () => {
    let wait = 0;
    const server = slowServer(() => wait);
    const h = await boot({ fetch: server.fetch, gate: true });
    const d = h.document;
    const add = material => {
      d.getElementById('f_brand').value = 'Bambu';
      d.getElementById('f_material').value = material;
      d.getElementById('f_save').dispatchEvent(new h.window.Event('click'));
    };
    assert.equal(server.version, 1, 'first run seeds the server');

    wait = 1500;
    add('ASA');  await h.tick(700);      // first save is under way
    add('PC');   await h.tick(700);      // second one comes due meanwhile
    add('PA-CF');
    await h.tick(5000);

    assert.equal(server.most, 1, 'never two saves at once');
    assert.equal(server.refused, 0);
    const SQL = await sqlEngine();
    const saved = new SQL.Database(new Uint8Array(server.file))
      .exec('SELECT material FROM filaments')[0].values.flat();
    ['ASA', 'PC', 'PA-CF'].forEach(m => assert.ok(saved.includes(m), m + ' is on the server'));
    const leave = new h.window.Event('beforeunload', { cancelable: true });
    h.window.dispatchEvent(leave);
    assert.equal(leave.defaultPrevented, false, 'nothing left unsaved');
  });
});
