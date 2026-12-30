/**
 * voice-log.js: turn one spoken sentence into diary entries, without an AI
 * provider and without a review step.
 *
 *   "I just drank 250ml whole milk"            → Snacks (the default slot)
 *   "log 2 eggs and 1 slice of toast for breakfast"
 *   "drank 500 ml of water"                    → water log
 *
 * Because nobody reviews the result, it refuses rather than guesses: an
 * amount it can't convert or a food it can't find is an error, and one bad
 * item means nothing from the sentence is saved.
 *
 * The database and the Open Food Facts search are passed in, so this file has
 * no side effects on import (tests run it on an in-memory database).
 */

export class VoiceLogError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ── Parsing ──────────────────────────────────────────────────────────────

const NUMBER_WORDS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, half: 0.5,
};
// spoken unit → [base, factor]. "count" units depend on the food.
const UNITS = {};
const _unit = (words, base, factor) => words.forEach(w => { UNITS[w] = [base, factor]; });
_unit(['ml', 'mls', 'milliliter', 'milliliters', 'millilitre', 'millilitres'], 'ml', 1);
_unit(['cl', 'centiliter', 'centiliters'], 'ml', 10);
_unit(['l', 'liter', 'liters', 'litre', 'litres'], 'ml', 1000);
_unit(['floz', 'fluid ounce', 'fluid ounces', 'fl oz'], 'ml', 29.5735);
_unit(['cup', 'cups', 'glass', 'glasses'], 'ml', 240);
_unit(['tbsp', 'tablespoon', 'tablespoons'], 'ml', 15);
_unit(['tsp', 'teaspoon', 'teaspoons'], 'ml', 5);
_unit(['g', 'gram', 'grams'], 'g', 1);
_unit(['kg', 'kilogram', 'kilograms', 'kilo', 'kilos'], 'g', 1000);
_unit(['oz', 'ounce', 'ounces'], 'g', 28.3495);
_unit(['lb', 'lbs', 'pound', 'pounds'], 'g', 453.592);
_unit(['slice', 'slices', 'piece', 'pieces', 'serving', 'servings', 'scoop', 'scoops',
  'can', 'cans', 'bottle', 'bottles', 'bowl', 'bowls', 'bar', 'bars'], 'count', 1);

const UNIT_RE = Object.keys(UNITS).sort((a, b) => b.length - a.length).join('|');
const NUM_RE = `\\d+(?:[.,]\\d+)?|${Object.keys(NUMBER_WORDS).join('|')}`;
const ITEM_RE = new RegExp(
  `^(${NUM_RE})(?:\\s+(?:an?|of))*(?:(?<=\\d)\\s*|\\s+|$)(?:(${UNIT_RE})\\b\\.?)?\\s*(?:of\\s+)?(?:an?\\s+|the\\s+|some\\s+)?(.*)$`, 'i');
const VERB_RE = /^(?:hey google[, ]+)?(?:(?:please|i|i've|i have|just|also)\s+)*(log|logged|drank|drunk|ate|eaten|had|drink|eat|add|track)\s+/i;
const MEAL_RE = /\s+(?:for|as|to|in|into|at|with|during)\s+(?:an?\s+|my\s+|the\s+)?([a-z][a-z0-9 -]*?)(?:\s+(?:today|now))?$/i;

const DEFAULT_MEALS = ['Breakfast', 'Lunch', 'Dinner', 'Snacks'];
const _norm = s => String(s || '').toLowerCase().trim().replace(/s$/, '');

export function snackSlot(mealNames) {
  const i = mealNames.findIndex(n => /snack/i.test(n));
  return i >= 0 ? i : mealNames.length - 1;
}

function _explicitSlot(word, mealNames) {
  const w = _norm(word);
  const exact = mealNames.findIndex(n => _norm(n) === w);
  if (exact >= 0) return exact;
  if (w === 'snack') return snackSlot(mealNames);
  const alias = { supper: 'dinner' }[w];
  return alias ? mealNames.findIndex(n => _norm(n) === alias) : -1;
}

/** @returns {{ slot: number, items: {quantity, unit, base, factor, name}[] }} */
export function parseSentence(text, mealNames = DEFAULT_MEALS) {
  let s = String(text || '').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '')
    .replace(/\ba couple(?: of)?\b/gi, '2');
  if (!s) throw new VoiceLogError('empty', 'Nothing to log.');
  const verb = s.match(VERB_RE);
  if (verb) s = s.slice(verb[0].length);
  const drinking = /^dr[iau]nk/i.test(verb?.[1] || '');

  // "… for breakfast". Only cut it off when it really is one of the user's meals.
  let slot = snackSlot(mealNames);
  const meal = s.match(MEAL_RE);
  if (meal) {
    const named = _explicitSlot(meal[1], mealNames);
    if (named >= 0) { slot = named; s = s.slice(0, meal.index); }
  }

  // Split "2 eggs and 1 slice toast", but not "mac and cheese": only where an amount follows.
  const parts = s.split(new RegExp(`\\s*(?:,\\s*and|,|\\band\\b|\\bplus\\b)\\s+(?=(?:${NUM_RE})(?:\\s|(?<=\\d)[a-z]))`, 'i'));
  const items = parts.map(part => {
    const m = part.trim().match(ITEM_RE);
    if (!m) throw new VoiceLogError('need_amount', `How much ${part.trim()}? Say an amount, like 250 ml.`);
    const quantity = NUMBER_WORDS[m[1].toLowerCase()] ?? Number(m[1].replace(',', '.'));
    const unit = m[2] ? m[2].toLowerCase() : null;
    const name = m[3].trim();
    if (!name) throw new VoiceLogError('no_food', `I didn't catch which food in "${part.trim()}".`);
    let [base, factor] = unit ? UNITS[unit] : ['count', 1];
    if (drinking && /^(oz|ounces?)$/.test(unit || '')) [base, factor] = UNITS.floz;
    if (!(quantity > 0) || quantity * factor > 10000) {
      throw new VoiceLogError('bad_amount', `${m[1]} ${unit || ''} doesn't look right for ${name}.`);
    }
    return { quantity, unit, base, factor, name };
  });
  return { slot, items };
}

// ── Matching ─────────────────────────────────────────────────────────────

const _tokens = s => String(s || '').toLowerCase().match(/[\p{L}\p{N}%]+/gu)?.map(_norm) || [];
const _hasAll = (hay, needles) => { const h = new Set(_tokens(hay)); return needles.every(t => h.has(t)); };
const _json = (v, d) => { try { return JSON.parse(v ?? '') ?? d; } catch { return d; } };

function _savedFood(db, uid, name) {
  const want = _tokens(name);
  if (!want.length) return null;
  const rows = uid == null
    ? db.prepare('SELECT * FROM foods WHERE user_id IS NULL AND deleted_at IS NULL').all()
    : db.prepare('SELECT * FROM foods WHERE user_id = ? AND deleted_at IS NULL').all(uid);
  const exact = r => _tokens(r.name).join(' ') === want.join(' ') ? 1 : 0;
  const hits = rows.filter(r => _hasAll(`${r.name} ${r.brand || ''}`, want) && Number(_json(r.nutrition, {}).calories) >= 0);
  hits.sort((a, b) => exact(b) - exact(a) || (b.usage_count || 0) - (a.usage_count || 0) || a.name.length - b.name.length);
  const r = hits[0];
  return r && { ...r, nutrition: _json(r.nutrition, {}), alt_units: _json(r.alt_units, null) };
}

const _num = v => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };

/**
 * Pick a generic entry from Open Food Facts hits. Entries are crowd-sourced,
 * so take the one with the median calories among the closest names instead of
 * trusting whichever product ranks first.
 */
export function pickOffProduct(products, name) {
  const want = _tokens(name);
  const key = want.join(' ');
  const cand = (products || []).map(p => {
    const n = p.nutriments || {};
    const calories = _num(n['energy-kcal_100g']) ?? (_num(n['energy_100g']) != null ? _num(n['energy_100g']) / 4.184 : null);
    return { title: String(p.product_name || p.product_name_en || ''), n, calories };
  }).filter(c => c.calories != null && c.calories <= 900 && _hasAll(c.title, want));
  let pool = cand.filter(c => _tokens(c.title).join(' ') === key);
  if (!pool.length) pool = cand.sort((a, b) => a.title.length - b.title.length).slice(0, 5);
  if (!pool.length) return null;
  pool.sort((a, b) => a.calories - b.calories);
  const { n, calories } = pool[Math.floor((pool.length - 1) / 2)];
  const nutrition = { calories: Math.round(calories * 10) / 10 };
  for (const k of ['fat', 'saturated-fat', 'carbohydrates', 'sugars', 'fiber', 'proteins']) {
    const v = _num(n[`${k}_100g`]);
    if (v != null && v <= 100) nutrition[k] = v;
  }
  const sodium = _num(n.sodium_100g);           // OFF: grams; NutriTrace: mg
  if (sodium != null && sodium <= 40) nutrition.sodium = Math.round(sodium * 1000);
  return nutrition;
}

/** Amount in the food's own unit (its nutrition is stored per `portion` of that unit). */
function _amountFor(item, food) {
  const amount = item.quantity * item.factor;
  const alt = (food.alt_units || []).find?.(a => item.unit && _norm(a.abbr) === _norm(item.unit));
  const foodUnit = String(food.unit || 'g').toLowerCase();
  const isMl = foodUnit === 'ml';
  const density = Number(food.density_g_ml) > 0 ? Number(food.density_g_ml) : 1;
  if (alt && Number(alt.grams) > 0 && !isMl) return item.quantity * Number(alt.grams);
  if (item.base === 'count') return item.quantity * (Number(food.portion) || 100);
  if (foodUnit !== 'g' && !isMl) {
    throw new VoiceLogError('unit_mismatch', `${food.name} is saved per ${foodUnit}, so I can't convert ${item.unit}.`);
  }
  if (item.base === 'ml' && !isMl) return amount * density;
  if (item.base === 'g' && isMl) return amount / density;
  return amount;
}

const _round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const _spoken = i => `${i.quantity}${i.unit ? ` ${i.unit}` : ''} ${i.name}`;

// ── Saving ───────────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {object} o.db            better-sqlite3 database
 * @param {number|null} o.uid      null in single-user mode
 * @param {string} o.text          the sentence
 * @param {string} o.date          YYYY-MM-DD
 * @param {string} [o.time]        clock time shown on water entries, e.g. "7:05 PM"
 * @param {string} [o.externalId]  posting the same id again saves nothing twice
 * @param {(q: string) => Promise<object[]>} o.searchOff
 */
export async function logSentence({ db, uid, text, date, time, externalId, searchOff }) {
  const setting = uid == null ? null
    : db.prepare("SELECT value FROM user_settings WHERE user_id = ? AND key = 'mealNames' AND deleted_at IS NULL").get(uid);
  const names = _json(setting?.value, null);
  const mealNames = Array.isArray(names) && names.length ? names.map(String) : DEFAULT_MEALS;
  const { slot, items } = parseSentence(text, mealNames);

  const day = () => uid == null
    ? db.prepare('SELECT * FROM diary WHERE date = ? AND user_id IS NULL').get(date)
    : db.prepare('SELECT * FROM diary WHERE date = ? AND user_id = ?').get(date, uid);
  const seen = row => externalId && row && !row.deleted_at &&
    [..._json(row.items, []), ..._json(row.water, [])].some(i => i?.external_id === externalId);
  const duplicate = { ok: true, duplicate: true, date, items: [], message: 'Already logged.' };
  if (seen(day())) return duplicate;

  // Everything that can fail or wait happens before the first write.
  const now = new Date().toISOString();
  const tag = externalId ? { external_id: externalId } : {};
  const foods = [], water = [], fresh = [], said = [];
  for (const item of items) {
    if (_tokens(item.name).join(' ') === 'water') {
      if (item.base !== 'ml') throw new VoiceLogError('need_amount', 'How much water? Say an amount, like 500 ml.');
      const amount = Math.round(item.quantity * item.factor);
      water.push({ amount, time: time || '', ...tag });
      said.push({ name: 'water', amount, unit: 'ml', calories: 0, text: `${_spoken(item)} to water` });
      continue;
    }
    let food = _savedFood(db, uid, item.name);
    if (!food) {
      if (item.base === 'count') {
        throw new VoiceLogError('need_amount', `${item.name} isn't in your foods yet, so I need a weight or volume.`);
      }
      const nutrition = pickOffProduct(await searchOff(item.name), item.name);
      if (!nutrition) throw new VoiceLogError('not_found', `I couldn't find ${item.name}.`);
      food = {
        name: item.name[0].toUpperCase() + item.name.slice(1),
        brand: '', nutrition, portion: 100, unit: item.base, alt_units: null, density_g_ml: null,
      };
      fresh.push(food);
    }
    const amount = _amountFor(item, food);
    const factor = amount / (Number(food.portion) || 100);
    const nutrition = Object.fromEntries(Object.entries(food.nutrition).map(([k, v]) => [k, (parseFloat(v) || 0) * factor]));
    foods.push({ food, entry: {
      name: food.name, brand: food.brand || '', nutrition, portion: _round(amount, 2), unit: food.unit || 'g',
      quantity: 1, meal: slot, addedAt: now, ...tag,
    } });
    said.push({ name: food.name, amount: _round(amount), unit: food.unit || 'g', calories: Math.round(nutrition.calories || 0), text: _spoken(item) });
  }

  // Synchronous from here on, so no other request can write the day in between.
  const row = day();
  if (seen(row)) return duplicate;
  for (const food of fresh) {
    const r = db.prepare(`INSERT INTO foods (user_id, name, brand, nutrition, portion, unit, notes, visibility, updated_at)
      VALUES (?, ?, NULL, ?, 100, ?, 'Added by voice from Open Food Facts', 'private', datetime('now'))`)
      .run(uid, food.name, JSON.stringify(food.nutrition), food.unit);
    food.id = Number(r.lastInsertRowid);
  }
  for (const { food, entry } of foods) {
    entry.id = food.id;
    entry.food_server_id = food.id;
    db.prepare(`UPDATE foods SET usage_count = COALESCE(usage_count, 0) + 1, last_used_at = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(date, food.id);
  }
  const live = row && !row.deleted_at;
  const itemsJson = JSON.stringify([...(live ? _json(row.items, []) : []), ...foods.map(f => f.entry)]);
  const waterJson = JSON.stringify([...(live ? _json(row.water, []) : []), ...water]);
  if (row) {
    db.prepare(`UPDATE diary SET items = ?, water = ?, updated_at = datetime('now'), deleted_at = NULL WHERE id = ?`)
      .run(itemsJson, waterJson, row.id);
  } else {
    db.prepare(`INSERT INTO diary (user_id, date, items, body_stats, water, updated_at) VALUES (?, ?, ?, '{}', ?, datetime('now'))`)
      .run(uid, date, itemsJson, waterJson);
  }

  const kcal = said.reduce((s, i) => s + i.calories, 0);
  const list = said.map(i => i.text).join(' and ');
  return {
    ok: true, duplicate: false, date, meal: mealNames[slot], calories: kcal,
    items: said.map(({ text: _t, ...i }) => i),
    message: foods.length ? `Logged ${list} to ${mealNames[slot]}, ${kcal} calories.` : `Logged ${list}.`,
  };
}
