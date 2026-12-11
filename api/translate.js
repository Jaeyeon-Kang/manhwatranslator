// Vercel Serverless Function: POST /api/translate
// Env vars (Vercel > Settings > Environment Variables):
//   GEMINI_API_KEY  (required)  Gemini API key, never sent to the browser

//   GEMINI_MODEL    (optional)  override the model, default gemini-flash-latest
const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];

const TONE_GUIDE = {
  natural: '자연스러운 한국어 만화 대사체로 캐릭터 분위기에 맞게 반말/존댓말을 자연스럽게 구분해 번역하세요.',
  casual: '친근한 반말 위주의 만화 대사로 번역하세요.',
  polite: '정중한 존댓말 위주의 만화 대사로 번역하세요.'
};

function buildPrompt(tone) {
  return [
    '이 만화 이미지에서 말풍선과 주요 대사 텍스트 영역을 모두 찾아 한국어로 번역해 주세요.',
    TONE_GUIDE[tone] || '자연스러운 한국어 만화 대사로 번역하세요.',
    '중요 규칙:',
    '1. 각 텍스트 영역의 box_2d는 [ymin, xmin, ymax, xmax] 형식의 0~1000 정규화 정수 좌표로 정확히 텍스트를 감싸도록 지정하세요.',
    '2. 배경에 묻힌 단순 장식선이나 그림은 제외하고, 읽을 수 있는 일본어/외국어 대사와 나레이션만 포함하세요.',
    '3. 사각형 나레이션 박스는 shape를 "rect", 일반 둥근 말풍선은 "ellipse"로 지정하세요.',
    '4. 반드시 JSON 형식으로만 응답하세요.'
  ].join('\n');
}

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    bubbles: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
          original: { type: 'STRING' },
          translated: { type: 'STRING' },
          shape: { type: 'STRING' }
        },
        required: ['box_2d', 'translated']
      }
    }
  },
  required: ['bubbles']
};

// Pull the useful bits out of a Gemini error body: status text, how long Google
// asks us to wait (RetryInfo.retryDelay), and which quota was hit (per-minute vs per-day).
function parseGeminiError(errJson) {
  const err = errJson?.error || {};
  const details = Array.isArray(err.details) ? err.details : [];
  let retryAfterSec = null;
  let quotaId = '';
  for (const d of details) {
    const type = String(d?.['@type'] || '');
    if (type.endsWith('RetryInfo') && d.retryDelay) {
      const n = parseFloat(String(d.retryDelay));
      if (!Number.isNaN(n)) retryAfterSec = Math.ceil(n);
    }
    if (type.endsWith('QuotaFailure') && Array.isArray(d.violations)) {
      quotaId = d.violations.map((v) => v?.quotaId || v?.quotaMetric || '').filter(Boolean).join(',');
    }
  }
  return {
    detail: String(err.message || '').slice(0, 300),
    upstreamStatusText: String(err.status || ''),
    retryAfterSec,
    quotaId: quotaId.slice(0, 200),
    daily: /PerDay/i.test(quotaId)
  };
}

const UPSTREAM_TIMEOUT_MS = 55000; // stay under vercel.json maxDuration (60s) so we can answer with JSON

module.exports = async function handler(req, res) {
  const started = Date.now();
  const reqId = String(req.headers['x-client-req-id'] || '').slice(0, 40);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'POST만 지원합니다.' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: '서버에 GEMINI_API_KEY가 설정되지 않았습니다.', code: 'NO_SERVER_KEY' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) { body = null; }
  }
  const { base64Data, mimeType, tone } = body || {};
  if (typeof base64Data !== 'string' || !base64Data) {
    return res.status(400).json({ error: '이미지 데이터가 없습니다.' });
  }
  const safeMime = ALLOWED_MIME.includes(mimeType) ? mimeType : 'image/jpeg';

  const payload = {
    contents: [{
      parts: [
        { text: buildPrompt(tone) },
        { inlineData: { mimeType: safeMime, data: base64Data } }
      ]
    }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA
    }
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(payload),
        signal: ctrl.signal
      }
    );

    if (!upstream.ok) {
      const errJson = await upstream.json().catch(() => null);
      const info = parseGeminiError(errJson);
      if (info.retryAfterSec == null) {
        const ra = parseInt(upstream.headers.get('retry-after') || '', 10);
        if (!Number.isNaN(ra)) info.retryAfterSec = ra;
      }
      console.error('Gemini error', JSON.stringify({ reqId, status: upstream.status, model: MODEL, ...info, elapsedMs: Date.now() - started }));
      // 502 = the problem is upstream; upstreamStatus tells the app which one.
      return res.status(502).json({
        error: `Gemini 오류 (${upstream.status})`,
        code: 'UPSTREAM',
        upstreamStatus: upstream.status,
        model: MODEL,
        elapsedMs: Date.now() - started,
        ...info
      });
    }

    const data = await upstream.json().catch(() => null);
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || '';
      const blocked = ['SAFETY', 'PROHIBITED_CONTENT', 'OTHER'].includes(reason);
      console.error('Gemini empty', JSON.stringify({ reqId, reason, elapsedMs: Date.now() - started }));
      return res.status(502).json({ error: '번역 결과가 비어 있습니다.', code: blocked ? 'BLOCKED' : 'EMPTY', detail: reason, elapsedMs: Date.now() - started });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      console.error('Gemini parse', JSON.stringify({ reqId, sample: rawText.slice(0, 200) }));
      return res.status(502).json({ error: '번역 결과를 읽지 못했습니다.', code: 'PARSE', elapsedMs: Date.now() - started });
    }
    return res.status(200).json({
      bubbles: Array.isArray(parsed.bubbles) ? parsed.bubbles : [],
      model: MODEL,
      elapsedMs: Date.now() - started
    });
  } catch (err) {
    const timedOut = err?.name === 'AbortError';
    console.error('Proxy error', JSON.stringify({ reqId, timedOut, message: String(err?.message || err), elapsedMs: Date.now() - started }));
    if (timedOut) {
      return res.status(502).json({ error: 'Gemini 응답이 너무 오래 걸렸습니다.', code: 'TIMEOUT', upstreamStatus: 504, model: MODEL, elapsedMs: Date.now() - started });
    }
    return res.status(502).json({ error: 'Gemini 서버에 연결하지 못했습니다.', code: 'FETCH_FAILED', upstreamStatus: 503, detail: String(err?.message || '').slice(0, 200), elapsedMs: Date.now() - started });
  } finally {
    clearTimeout(timer);
  }
};
