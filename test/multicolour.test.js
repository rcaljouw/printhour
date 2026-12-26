/* Products printed in more than one colour: cost, stock, form and storage. */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { boot, set, choose, click, text, schema, sqlEngine } from './helpers/app.js';

// The app's arrays come from jsdom's own realm; compare plain copies.
const same = (a, b) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b);
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, `${m || ''} ${a} vs ${b}`);

function fillRow(h, i, spoolId, grams) {
  const row = h.document.querySelectorAll('#p_colors .colorrow')[i];
  const sel = row.querySelector('select'), g = row.querySelector('input');
  sel.value = spoolId; sel.dispatchEvent(new h.window.Event('change'));
  g.value = grams; g.dispatchEvent(new h.window.Event('input'));
}
/** 100 g of the first spool, 40 g of the second, 10% purge. */
async function twoColours() {
  const h = await boot(), d = h.document, [a, b] = h.app().DB.filaments;
  choose(d, 'p_filament', a.id);
  d.getElementById('p_name').value = 'Pompoen';
  set(d, 'p_grams', 100); set(d, 'p_waste', 10);
  click(d, 'p_addColor');
  fillRow(h, 0, b.id, 40);
  click(d, 'p_save');
  await h.tick();
  return h;
}
async function quoteFor(h, qty) {
  const d = h.document;
  if (!d.getElementById('ql_product')) { click(d, 'q_new'); await h.tick(); }
  const sel = d.getElementById('ql_product');
  sel.value = [...sel.options].find(o => /Pompoen/.test(o.textContent)).value;
  sel.dispatchEvent(new h.window.Event('change'));
  set(d, 'ql_qty', qty); click(d, 'ql_add');
  await h.tick();
}

describe('products in several colours', () => {
  test('material cost adds up per colour', async () => {
    const h = await twoColours(), p = h.app().DB.products[0], [a, b] = h.app().DB.filaments;
    near(h.app().productCost(p).material, (100 * a.price / a.weight + 40 * b.price / b.weight) * 1.1);
    assert.equal(p.grams, 140, 'the product keeps its total weight');
    assert.match(text(h.document, 'p_list'), /2 kleuren/);
  });

  test('deducting takes each colour from its own spool', async () => {
    const h = await twoColours(), [a, b] = h.app().DB.filaments, was = [a.stock, b.stock];
    await quoteFor(h, 2);
    click(h.document, 'qe_deduct');
    near(was[0] - a.stock, 220); near(was[1] - b.stock, 88);
  });

  test('a shortage of the second colour is reported', async () => {
    const h = await twoColours();
    await quoteFor(h, 30);
    h.app().DB.filaments[0].stock = 1e6;
    click(h.document, 'qe_deduct');
    assert.match(text(h.document, 'qe_msg'), /PETG.*320 g tekort/);
  });

  test('a calculator line is deducted next to a product line', async () => {
    const h = await twoColours(), [a, b] = h.app().DB.filaments, was = [a.stock, b.stock];
    const waste = h.app().DB.settings.waste;
    await quoteFor(h, 1);
    const q = h.app().DB.quotes[0];
    q.lines.push({ name: 'Los', qty: 3, cost: 1, price: 2 });
    q.filamentId = b.id; q.grams = 10;
    click(h.document, 'qe_deduct');
    near(was[0] - a.stock, 110); near(was[1] - b.stock, 44 + 30 * (1 + waste / 100));
  });

  test('colours survive storage, editing and removal', async () => {
    const h = await twoColours(), d = h.document;
    h.app().sync(); h.app().load();
    const ids = h.app().DB.filaments.map(f => f.id);
    let p = h.app().DB.products[0];
    same(p.filaments.map(x => x.grams), [100, 40]);

    [...d.querySelectorAll('#p_list button')].find(b => /edit/i.test(b.textContent)).click();
    assert.equal(d.getElementById('p_grams').value, '100', 'the form shows the first colour, not the total');
    const row = d.querySelector('#p_colors .colorrow');
    assert.ok(ids.includes(row.querySelector('select').value));
    row.querySelector('button').click();
    click(d, 'p_save'); await h.tick();
    h.app().sync(); h.app().load();
    p = h.app().DB.products[0];
    assert.equal(p.filaments.length, 1); assert.equal(p.grams, 100);
  });

  test('a colour without a filament is not saved', async () => {
    const h = await boot(), d = h.document;
    d.getElementById('p_name').value = 'Half';
    click(d, 'p_addColor'); click(d, 'p_save');
    assert.equal(h.app().DB.products.length, 0);
    assert.match(text(d, 'p_status'), /elke kleur/);
  });

  test('a database from before this table opens with the same cost', async () => {
    const h = await boot(), SQL = await sqlEngine(), old = new SQL.Database();
    old.run(schema().create); old.run('DROP TABLE product_filaments');
    old.run("INSERT INTO filaments (id,brand,material,price,weight,stock) VALUES ('f','B','PLA',20,1000,500)");
    old.run("INSERT INTO products (id,name,filamentId,grams,waste) VALUES ('p','Oud','f',50,0)");
    h.app().open(old.export());
    const p = h.app().DB.products[0];
    near(h.app().productCost(p).material, 1);
    h.app().sync(); h.app().load();
    same(h.app().DB.products[0].filaments, [{ filamentId: 'f', grams: 50 }]);
  });
});
