// Vercel Serverless Function: /api/log
//   POST { version, ua, auto, entries }  a phone reports a problem (no images, file names, dialogue or keys)
//   GET  with header x-log-key           the developer reads the reports, newest first
// Each report is deleted after 14 days. Only the SHA-256 of the reading key is kept here.
const crypto = require('crypto');
const { redis, enabled } = require('./_lib/redis');

const KEY_HASH = 'c871033df65867d7f01fcb9cc70a5fe4d10339f05878577a1bd537f7284485a6';
const KEEP_SEC = 14 * 24 * 60 * 60;
const MAX_CHARS = 200000;
const MAX_PER_DAY = 300;

function mayRead(key) {
  const hash = crypto.createHash('sha256').update(String(key || '')).digest();
  return crypto.timingSafeEqual(hash, Buffer.from(KEY_HASH, 'hex'));
}

module.exports = async function handler(req, res) {
  if (!enabled) return res.status(503).json({ error: 'no store' });
  try {
    if (req.method === 'GET') {
      if (!mayRead(req.headers['x-log-key'])) return res.status(404).json({ error: 'not found' });
      const keys = [];
      let cursor = '0';
      do {
        const [next, found] = await redis('SCAN', cursor, 'MATCH', 'log:*', 'COUNT', '500');
        cursor = String(next);
        keys.push(...found);
      } while (cursor !== '0');
      keys.sort().reverse();
      const reports = [];
      for (const key of keys.slice(0, 30)) {
        const raw = await redis('GET', key);
        if (raw) reports.push(JSON.parse(raw));
      }
      return res.status(200).json({ total: keys.length, reports });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'GET, POST only' });
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (_) { body = null; }
    }
    if (!Array.isArray(body?.entries)) return res.status(400).json({ error: 'bad report' });
    const now = new Date().toISOString();
    const report = JSON.stringify({
      at: now,
      version: String(body.version || '').slice(0, 40),
      ua: String(body.ua || '').slice(0, 300),
      auto: Boolean(body.auto),
      entries: body.entries.slice(-300)
    });
    if (report.length > MAX_CHARS) return res.status(413).json({ error: 'too large' });
    const dayKey = `logcount:${now.slice(0, 10)}`;
    const count = await redis('INCR', dayKey);
    if (count === 1) await redis('EXPIRE', dayKey, '172800');
    if (count > MAX_PER_DAY) return res.status(429).json({ error: 'enough for today' });
    await redis('SET', `log:${now}:${crypto.randomBytes(3).toString('hex')}`, report, 'EX', String(KEEP_SEC));
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('log', String(err.message || err));
    return res.status(503).json({ error: 'store unavailable' });
  }
};
