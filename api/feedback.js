// Vercel Serverless Function: /api/feedback ("친구들 한마디" board, visible to everyone)
//   POST  { name?, message, version? }  -> posts a message
//   GET                                  -> recent messages, newest first
//
// Storage (Vercel functions cannot keep files, so messages live in an outside store):
//   1. Upstash Redis, if one is connected in Vercel > Storage (KV_REST_API_URL / KV_REST_API_TOKEN,
//      any prefix): kept permanently (latest 500).
//   2. Otherwise ntfy.sh, with no setup: messages go to a channel whose name is derived from
//      GEMINI_API_KEY, so it is not visible in this public repo. ntfy.sh keeps them ~12 hours.
const crypto = require('crypto');

const LIST_KEY = 'feedback:messages';
const KEEP_MAX = 500;
const RATE_MAX = 5; // messages per IP per 10 minutes (Redis mode)
const RATE_WINDOW_SEC = 600;

function redisConfig() {
  const env = process.env;
  const urlKey = Object.keys(env).find((k) => /(^|_)(KV_REST_API_URL|UPSTASH_REDIS_REST_URL)$/.test(k) && env[k]);
  if (!urlKey) return null;
  const tokenKey = urlKey.replace(/URL$/, 'TOKEN');
  if (!env[tokenKey]) return null;
  return { url: env[urlKey].replace(/\/$/, ''), token: env[tokenKey] };
}

async function redis(cfg, commands) {
  const res = await fetch(`${cfg.url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(data)) throw new Error(`redis ${res.status}`);
  const failed = data.find((r) => r && r.error);
  if (failed) throw new Error(`redis ${failed.error}`);
  return data.map((r) => r.result);
}

function ntfyTopicUrl() {
  const secret = process.env.GEMINI_API_KEY || '';
  if (!secret) return null;
  const topic = `mtboard_${crypto.createHash('sha256').update(`feedback-board:${secret}`).digest('hex').slice(0, 32)}`;
  return `https://ntfy.sh/${topic}`;
}

async function ntfyPost(url, entry) {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify(entry) });
  if (!res.ok) throw new Error(`ntfy ${res.status}`);
}

async function ntfyList(url) {
  const res = await fetch(`${url}/json?poll=1&since=all`);
  if (!res.ok) throw new Error(`ntfy ${res.status}`);
  const text = await res.text();
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.event !== 'message' || !ev.message) continue;
      const entry = JSON.parse(ev.message);
      if (entry && entry.message) out.push(entry);
    } catch (_) {}
  }
  return out.reverse(); // ntfy returns oldest first
}

module.exports = async function handler(req, res) {
  const cfg = redisConfig();
  const ntfyUrl = cfg ? null : ntfyTopicUrl();
  const storage = cfg ? 'permanent' : 'temporary';

  if (req.method === 'POST') {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (_) { body = null; }
    }
    const message = String(body?.message || '').trim().slice(0, 1000);
    const name = String(body?.name || '').trim().slice(0, 30);
    if (!message) return res.status(400).json({ error: '한마디를 적어 주세요.', code: 'EMPTY' });
    if (!cfg && !ntfyUrl) {
      return res.status(503).json({ error: '게시판을 쓸 수 없어요.', code: 'NO_STORAGE' });
    }
    const entry = {
      id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      t: new Date().toISOString(),
      name,
      message,
      version: String(body?.version || '').slice(0, 20)
    };
    try {
      if (cfg) {
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        const ipKey = `feedback:rate:${crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16)}`;
        const [count] = await redis(cfg, [['INCR', ipKey], ['EXPIRE', ipKey, RATE_WINDOW_SEC, 'NX']]);
        if (count > RATE_MAX) return res.status(429).json({ error: '조금 있다가 다시 남겨 주세요.', code: 'RATE' });
        await redis(cfg, [['LPUSH', LIST_KEY, JSON.stringify(entry)], ['LTRIM', LIST_KEY, 0, KEEP_MAX - 1]]);
      } else {
        await ntfyPost(ntfyUrl, entry);
      }
      return res.status(200).json({ ok: true, storage });
    } catch (err) {
      console.error('feedback save failed', storage, String(err?.message || err));
      return res.status(502).json({ error: '한마디를 저장하지 못했어요.', code: 'STORAGE_ERROR' });
    }
  }

  if (req.method === 'GET') {
    try {
      let messages = [];
      if (cfg) {
        const [items] = await redis(cfg, [['LRANGE', LIST_KEY, 0, 199]]);
        messages = (items || []).map((s) => { try { return JSON.parse(s); } catch (_) { return null; } }).filter(Boolean);
      } else if (ntfyUrl) {
        messages = (await ntfyList(ntfyUrl)).slice(0, 200);
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ messages, storage });
    } catch (err) {
      console.error('feedback list failed', storage, String(err?.message || err));
      return res.status(502).json({ error: '한마디를 불러오지 못했어요.', code: 'STORAGE_ERROR' });
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'GET, POST만 지원합니다.' });
};
