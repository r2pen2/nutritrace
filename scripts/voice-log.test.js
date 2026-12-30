import assert from 'node:assert/strict';
import test from 'node:test';
import { logSentence, parseSentence, pickOffProduct } from '../server/lib/voice-log.js';

// node:sqlite is missing on Node 20; the parser tests still run there.
const sqlite = await import('node:sqlite').catch(() => null);
const needsDb = { skip: sqlite ? false : 'needs node:sqlite' };

const brief = t => { const r = parseSentence(t); return [r.slot, ...r.items.map(i => [i.quantity, i.unit, i.name])]; };
const cases = {
  'I just drank 250ml whole milk': [3, [250, 'ml', 'whole milk']],
  'Log 250 milliliters of whole milk.': [3, [250, 'milliliters', 'whole milk']],
  'log 250 mL whole milk as a snack': [3, [250, 'ml', 'whole milk']],
  '250 ml whole milk': [3, [250, 'ml', 'whole milk']],
  'log 2 eggs and 1 slice of toast for breakfast': [0, [2, null, 'eggs'], [1, 'slice', 'toast']],
  'ate 300 g mac and cheese for dinner': [2, [300, 'g', 'mac and cheese']],
  'had a banana': [3, [1, null, 'banana']],
  'had an apple for lunch': [1, [1, null, 'apple']],
  'log half a cup of oats': [3, [0.5, 'cup', 'oats']],
  'ate a couple of eggs': [3, [2, null, 'eggs']],
  'log 1.5 cups rice, 200g chicken, and 2 grapes': [3, [1.5, 'cups', 'rice'], [200, 'g', 'chicken'], [2, null, 'grapes']],
  'log 100 g cereal for kids': [3, [100, 'g', 'cereal for kids']],
};
for (const [t, want] of Object.entries(cases)) test(`parse: ${t}`, () => assert.deepEqual(brief(t), want));
test('parse: drinks in oz are fluid ounces', () => {
  assert.equal(parseSentence('drank 8 oz whole milk').items[0].base, 'ml');
  assert.equal(parseSentence('ate 8 oz steak').items[0].base, 'g');
});
test('parse: no amount is refused', () => assert.throws(() => parseSentence('log whole milk'), { code: 'need_amount' }));
test('parse: renamed meals', () => {
  assert.equal(parseSentence('log 100 g oats', ['Morning', 'Snack 1', 'Evening']).slot, 1);
  assert.equal(parseSentence('log 100 g oats for evening', ['Morning', 'Snack 1', 'Evening']).slot, 2);
});

const off = (product_name, kcal) => ({ product_name, nutriments: { 'energy-kcal_100g': kcal, proteins_100g: 3.3, sodium_100g: 0.04 } });
const HITS = [off('Whole Milk Yogurt', 95), off('Whole Milk', 640), off('Whole milk', 62), off('Whole Milk', 60), off('Skim Milk', 34)];
test('Open Food Facts: exact names only, outliers ignored', () => {
  assert.deepEqual(pickOffProduct(HITS, 'whole milk'), { calories: 62, proteins: 3.3, sodium: 40 });
  assert.equal(pickOffProduct(HITS, 'oat milk'), null);
});

function setup() {
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE foods (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, brand TEXT, nutrition TEXT, portion REAL, unit TEXT,
      notes TEXT, visibility TEXT, usage_count INTEGER DEFAULT 0, last_used_at TEXT, alt_units TEXT, density_g_ml REAL, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE diary (id INTEGER PRIMARY KEY, user_id INTEGER, date TEXT, items TEXT, body_stats TEXT, water TEXT, notes TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE user_settings (user_id INTEGER, key TEXT, value TEXT, deleted_at TEXT);`);
  let searches = 0;
  const say = (text, o = {}) => logSentence({ db, uid: 1, text, date: '2026-12-30', searchOff: async () => { searches++; return HITS; }, ...o });
  const row = () => { const r = db.prepare('SELECT * FROM diary').get(); return r && { ...r, items: JSON.parse(r.items), water: JSON.parse(r.water) }; };
  return { db, say, row, searches: () => searches };
}

test('250ml whole milk lands in Snacks, scaled, and the food is reused', needsDb, async () => {
  const t = setup();
  const r = await t.say('I just drank 250ml whole milk', { externalId: 'a' });
  assert.equal(r.message, 'Logged 250 ml whole milk to Snacks, 155 calories.');
  const [i] = t.row().items;
  assert.deepEqual([i.name, i.portion, i.unit, i.quantity, i.meal, i.nutrition.calories, i.food_server_id], ['Whole milk', 250, 'ml', 1, 3, 155, 1]);
  await t.say('drank 100 ml whole milk', { externalId: 'b' });
  assert.equal(t.searches(), 1);
  assert.equal(t.row().items.length, 2);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM foods').get().n, 1);
});
test('the same id is logged once', needsDb, async () => {
  const t = setup();
  await t.say('drank 250 ml whole milk', { externalId: 'a' });
  assert.equal((await t.say('drank 250 ml whole milk', { externalId: 'a' })).duplicate, true);
  assert.equal(t.row().items.length, 1);
});
test('keeps weight, notes and earlier entries', needsDb, async () => {
  const t = setup();
  t.db.prepare("INSERT INTO diary (user_id, date, items, body_stats, water, notes) VALUES (1, '2026-12-30', '[{\"name\":\"Egg\"}]', '{\"weight_kg\":80}', '[{\"amount\":100}]', 'hi')").run();
  await t.say('drank 500 ml of water', { time: '7:05 PM' });
  const r = t.row();
  assert.deepEqual([r.items.length, r.body_stats, r.notes, r.water.map(w => w.amount), r.water[1].time], [1, '{"weight_kg":80}', 'hi', [100, 500], '7:05 PM']);
});
test('saved foods: per-piece portions, and other users stay private', needsDb, async () => {
  const t = setup();
  t.db.prepare("INSERT INTO foods (user_id, name, nutrition, portion, unit) VALUES (1, 'Egg', '{\"calories\":72}', 50, 'g'), (2, 'Bagel', '{\"calories\":250}', 90, 'g')").run();
  assert.equal((await t.say('ate 2 eggs for breakfast')).message, 'Logged 2 eggs to Breakfast, 144 calories.');
  await assert.rejects(t.say('ate 1 bagel'), { code: 'need_amount' });
});
test('one bad item saves nothing', needsDb, async () => {
  const t = setup();
  await assert.rejects(t.say('log 250 ml whole milk and 100 g dragonfruit'), { code: 'not_found' });
  assert.equal(t.row(), undefined);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM foods').get().n, 0);
});
