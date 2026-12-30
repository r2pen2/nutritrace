/**
 * POST /api/v1/diary/log: add food or water from one spoken sentence.
 * For voice assistants (Google Home → Google Tasks → Home Assistant → here).
 * See docs/federation.md for the wire contract and lib/voice-log.js for the rules.
 */
import { Router } from 'express';
import db from '../../../db.js';
import { wrap, logger } from '../../../logger.js';
import { requireScope } from '../../../middleware/bearer-auth.js';
import { isLocalOffEnabled, isLocalOffOnly, searchByName } from '../../../lib/off-local.js';
import { logSentence, VoiceLogError } from '../../../lib/voice-log.js';

const router = Router();

export async function searchOff(query) {
  if (isLocalOffEnabled()) {
    const local = await searchByName(query, { pageSize: 50 });
    if (local?.hits?.length || isLocalOffOnly()) return local?.hits || [];
  }
  const q = query.replace(/[^\p{L}\p{N}%' ]/gu, ' ');
  const params = new URLSearchParams({ q, page_size: '50', page: '1', langs: 'en' });
  try {
    const r = await fetch(`https://search.openfoodfacts.org/search?${params}`, {
      signal: AbortSignal.timeout(10_000),
      headers: { 'User-Agent': 'NutriTrace/1.0 (voice log)' },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    return data.hits || data.products || [];
  } catch (e) {
    logger.warn(`[voice-log] Open Food Facts search failed: ${e.message}`);
    throw new VoiceLogError('lookup_failed', "The food search isn't answering. Try again later.");
  }
}

router.post('/log', requireScope('write:diary'), wrap(async (req, res) => {
  const { text, date, time, external_id } = req.body || {};
  if (typeof text !== 'string' || !text.trim() || text.length > 300) {
    return res.status(400).json({ error: 'text required (at most 300 characters)', code: 'bad_text' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD', code: 'bad_date' });
  }
  try {
    const out = await logSentence({
      db, uid: req.apiUser.id || null, text, date, searchOff,
      time: time ? String(time).slice(0, 16) : '',
      externalId: external_id ? String(external_id).slice(0, 128) : undefined,
    });
    res.status(out.duplicate ? 200 : 201).json(out);
  } catch (e) {
    if (!(e instanceof VoiceLogError)) throw e;
    res.status(e.code === 'lookup_failed' ? 503 : 422).json({ error: e.message, code: e.code });
  }
}));

export default router;
