// Vercel Serverless Function: /api/feedback ("개발자에게 메시지 보내기")
//   POST  { name?, message, version? }      -> saves a message (anyone)
//   GET   header x-admin-password            -> lists saved messages (developer only)
// Env vars (Vercel > Settings > Environment Variables):
//   KV_REST_API_URL / KV_REST_API_TOKEN  added automatically when an Upstash Redis store
//                                        (Vercel > Storage) is connected to this project
//   ADMIN_PASSWORD                       password for reading the messages in the app
const crypto = require('crypto');

const LIST_KEY = 'feedback:messages';
const KEEP_MAX = 500;
const RATE_MAX = 5; // messages per IP per 10 minutes
const RATE_WINDOW_SEC = 600;

// Upstash's Vercel integration names these KV_REST_API_*; a custom prefix keeps the same ending.
function redisConfig() {
  const env = process.env;
  const urlKey = Object.keys(env).find((k) => /(^|_)(KV_REST_API_URL|UPSTASH_REDIS_REST_URL)$/.test(k) && env[k]);
  if (!urlKey) return null;
  const tokenKey = urlKey.replace(/URL$/, 'TOKEN');
  if (!env[tokenKey]) return null;
  return { url: env[urlKey].replace(/\/$/, ''), token: env[tokenKey] };
}

// Upstash REST pipeline: one HTTP call, a list of Redis commands.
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

function passwordMatches(given) {
  const expected = process.env.ADMIN_PASSWORD || '';
  if (!expected || typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

module.exports = async function handler(req, res) {
  const cfg = redisConfig();

  if (req.method === 'POST') {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (_) { body = null; }
    }
    const message = String(body?.message || '').trim().slice(0, 1000);
    const name = String(body?.name || '').trim().slice(0, 30);
    if (!message) return res.status(400).json({ error: '메시지를 적어 주세요.', code: 'EMPTY' });
    if (!cfg) {
      console.error('feedback: no redis store connected');
      return res.status(503).json({ error: '메시지함이 아직 준비되지 않았어요.', code: 'NO_STORAGE' });
    }

    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    const ipKey = `feedback:rate:${crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16)}`;
    try {
      const [count] = await redis(cfg, [['INCR', ipKey], ['EXPIRE', ipKey, RATE_WINDOW_SEC, 'NX']]);
      if (count > RATE_MAX) {
        return res.status(429).json({ error: '조금 있다가 다시 보내 주세요.', code: 'RATE' });
      }
      const entry = {
        id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        t: new Date().toISOString(),
        name,
        message,
        version: String(body?.version || '').slice(0, 20),
        ua: String(req.headers['user-agent'] || '').slice(0, 200)
      };
      await redis(cfg, [['LPUSH', LIST_KEY, JSON.stringify(entry)], ['LTRIM', LIST_KEY, 0, KEEP_MAX - 1]]);
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error('feedback save failed', String(err?.message || err));
      return res.status(502).json({ error: '메시지를 저장하지 못했어요.', code: 'STORAGE_ERROR' });
    }
  }

  if (req.method === 'GET') {
    if (!process.env.ADMIN_PASSWORD) {
      return res.status(503).json({ error: 'Vercel에 ADMIN_PASSWORD가 설정되지 않았어요.', code: 'NO_PASSWORD' });
    }
    if (!passwordMatches(req.headers['x-admin-password'])) {
      return res.status(401).json({ error: '비밀번호가 맞지 않아요.', code: 'BAD_PASSWORD' });
    }
    if (!cfg) {
      return res.status(503).json({ error: 'Vercel에 메시지 저장소(Upstash Redis)가 연결되지 않았어요.', code: 'NO_STORAGE' });
    }
    try {
      const [items] = await redis(cfg, [['LRANGE', LIST_KEY, 0, 199]]);
      const messages = (items || []).map((s) => { try { return JSON.parse(s); } catch (_) { return null; } }).filter(Boolean);
      return res.status(200).json({ messages });
    } catch (err) {
      console.error('feedback list failed', String(err?.message || err));
      return res.status(502).json({ error: '메시지를 불러오지 못했어요.', code: 'STORAGE_ERROR' });
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'GET, POST만 지원합니다.' });
};
