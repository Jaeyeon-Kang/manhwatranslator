// Vercel Serverless Function: /api/job
// Translates a page on the server and keeps the result for 24 hours, so the phone can
// leave the app (iPhone freezes web apps in the background) and collect it on return.
// The image itself is never stored: only the translated text and boxes are.
//
//   GET  /api/job            -> { enabled }            is a store connected?
//   GET  /api/job?id=ID      -> { enabled, status, ... } status: running | done | error | unknown
//   POST /api/job  { id, base64Data, mimeType, tone }  -> same answer as /api/translate
//
// Env vars: GEMINI_API_KEY, and a Redis store connected from Vercel > Storage > Upstash Redis
// (KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN).
// Optional: JOB_GAP_MS, the spacing between Gemini calls across all jobs (default 6000).
const { callGemini, MODEL } = require('./_lib/gemini');
const { findLines } = require('./_lib/lines');
const { redis, enabled } = require('./_lib/redis');

const KEEP_SEC = 24 * 60 * 60;
const BUDGET_MS = Number(process.env.JOB_BUDGET_MS) || 270 * 1000;          // vercel.json maxDuration is 300s
const GAP_MS = Number(process.env.JOB_GAP_MS) || 6000;
const CALL_MS = BUDGET_MS * 0.22;      // time a Gemini call needs, kept free at the end of a run
const MAX_HOPS = 8;                    // how often a waiting page may move on to a fresh function run
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// Hands out start times spaced GAP_MS apart across every running job, so many pages sent at
// once reach Gemini one by one instead of all hitting the free per-minute limit together.
const TICKET_SCRIPT = `
local now = tonumber(ARGV[1])
local gap = tonumber(ARGV[2])
local nxt = tonumber(redis.call('GET', KEYS[1]) or '0')
local start = math.max(now, nxt)
redis.call('SET', KEYS[1], tostring(start + gap), 'PX', 600000)
return tostring(start)`;

async function takeTicket(extraMs = 0) {
  const start = Number(await redis('EVAL', TICKET_SCRIPT, '1', 'job:gate', String(Date.now() + extraMs), String(GAP_MS)));
  return Number.isFinite(start) ? start : Date.now();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = (id, record) => redis('SET', `job:${id}`, JSON.stringify(record), 'EX', String(KEEP_SEC));

// Errors worth another try on the server: per-minute limits, Google hiccups, timeouts.
function retryable(out) {
  const b = out.body || {};
  if (out.status === 200) return false;
  if (b.code === 'UPSTREAM') return b.upstreamStatus === 429 ? !b.daily : [500, 502, 503, 504].includes(b.upstreamStatus);
  return ['TIMEOUT', 'FETCH_FAILED', 'EMPTY', 'PARSE'].includes(b.code);
}

// A function run may last 5 minutes at most. A page whose turn comes later is handed to a new run:
// post it again and hang up once it has arrived (the new run keeps going without us).
async function handOver(req, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(`https://${req.headers.host}/api/job`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    return res.ok;
  } catch (err) {
    return err?.name === 'AbortError'; // still working after 5 seconds: it arrived
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  if (req.method === 'GET') {
    const id = String(req.query?.id || '');
    if (!enabled || !id) return res.status(200).json({ enabled });
    if (!ID_RE.test(id)) return res.status(400).json({ enabled, error: 'bad id' });
    try {
      const raw = await redis('GET', `job:${id}`);
      if (!raw) return res.status(200).json({ enabled, status: 'unknown' });
      return res.status(200).json({ enabled, ...JSON.parse(raw) });
    } catch (err) {
      console.error('job get', String(err.message || err));
      return res.status(503).json({ enabled, error: 'store unavailable', code: 'NO_STORE' });
    }
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'GET, POST만 지원합니다.' });
  }
  if (!enabled) return res.status(503).json({ error: '저장소가 연결되어 있지 않습니다.', code: 'NO_STORE' });

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: '서버에 GEMINI_API_KEY가 설정되지 않았습니다.', code: 'NO_SERVER_KEY' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) { body = null; }
  }
  const { id, base64Data, mimeType, tone } = body || {};
  const hop = Math.min(MAX_HOPS, Math.max(0, Math.floor(Number(body?.hop) || 0)));
  const heldTicket = hop ? Number(body.ticket) || 0 : 0; // the turn it was already waiting for
  if (!ID_RE.test(String(id || ''))) return res.status(400).json({ error: '잘못된 작업 번호입니다.' });
  if (typeof base64Data !== 'string' || !base64Data) return res.status(400).json({ error: '이미지 데이터가 없습니다.' });

  const started = Date.now();
  try {
    // Same page sent twice (the phone lost the first answer): never pay for Gemini twice.
    const claim = JSON.stringify({ status: 'running', since: started, hop });
    let claimed = await redis('SET', `job:${id}`, claim, 'NX', 'EX', String(KEEP_SEC));
    let prev = {};
    if (claimed !== 'OK') {
      prev = JSON.parse((await redis('GET', `job:${id}`)) || '{}');
      // Handed over from the previous run: take the job over from it.
      if (hop && prev.status === 'running' && (prev.hop || 0) === hop - 1) claimed = await redis('SET', `job:${id}`, claim, 'EX', String(KEEP_SEC));
    }
    if (claimed !== 'OK') {
      if (prev.status === 'done') return res.status(200).json({ bubbles: prev.bubbles, lines: prev.lines, model: prev.model, elapsedMs: 0, fromStore: true });
      if (prev.status === 'error') return res.status(prev.httpStatus || 502).json(prev.body || {});
      return res.status(202).json({ status: 'running' });
    }
  } catch (err) {
    console.error('job claim', String(err.message || err));
    return res.status(503).json({ error: '저장소에 연결하지 못했습니다.', code: 'NO_STORE' });
  }

  let out = null;
  let extraWait = 0;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const start = attempt === 1 && heldTicket ? Math.min(heldTicket, Date.now() + 600000) : await takeTicket(extraWait).catch(() => Date.now());
    const left = started + BUDGET_MS - Date.now();
    if (start - Date.now() > left - CALL_MS) { // its turn comes too late for this run
      // Wait here as long as possible first, so every hand-over brings the turn minutes closer.
      if (hop < MAX_HOPS) await sleep(Math.max(0, left - CALL_MS / 4));
      if (hop < MAX_HOPS && await handOver(req, { id, base64Data, mimeType, tone, hop: hop + 1, ticket: start })) {
        return res.status(202).json({ status: 'running' });
      }
      break;
    }
    await sleep(Math.max(0, start - Date.now()));
    out = await callGemini({ base64Data, mimeType, tone, reqId: id, apiKey, timeoutMs: Math.min(55000, Math.max(1000, started + BUDGET_MS - Date.now())) });
    if (!retryable(out)) break;
    const b = out.body || {};
    extraWait = b.retryAfterSec != null ? (b.retryAfterSec + 2) * 1000 : [4, 10, 20, 40, 60][attempt - 1] * 1000;
    console.error('job retry', JSON.stringify({ id, attempt, code: b.code, upstreamStatus: b.upstreamStatus, extraWait }));
  }
  if (!out) {
    out = { status: 502, body: { error: '서버 대기 시간이 부족합니다.', code: 'JOB_TIMEOUT', upstreamStatus: 504, model: MODEL } };
  }

  if (out.status === 200) out.body.lines = await findLines(base64Data);
  const record = out.status === 200
    ? { status: 'done', bubbles: out.body.bubbles, lines: out.body.lines, model: out.body.model }
    : { status: 'error', httpStatus: out.status, body: out.body };
  await save(id, record).catch((err) => console.error('job save', String(err.message || err)));
  return res.status(out.status).json({ ...out.body, elapsedMs: Date.now() - started });
};
