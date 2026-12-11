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

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'POST만 지원합니다.' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: '서버에 GEMINI_API_KEY가 설정되지 않았습니다.' });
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

  try {
    const upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(payload)
      }
    );

    if (!upstream.ok) {
      let detail = '';
      try {
        const errJson = await upstream.json();
        detail = String(errJson?.error?.message || '').slice(0, 300);
      } catch (_) {}
      console.error('Gemini error', upstream.status, MODEL, detail);
      // 502 = the problem is upstream; upstreamStatus tells the app which one.
      return res.status(502).json({
        error: `Gemini 오류 (${upstream.status})`,
        code: 'UPSTREAM',
        upstreamStatus: upstream.status,
        detail
      });
    }

    const data = await upstream.json().catch(() => null);
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || '';
      const blocked = ['SAFETY', 'PROHIBITED_CONTENT', 'OTHER'].includes(reason);
      return res.status(502).json({ error: '번역 결과가 비어 있습니다.', code: blocked ? 'BLOCKED' : 'EMPTY', detail: reason });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      return res.status(502).json({ error: '번역 결과를 읽지 못했습니다.', code: 'PARSE' });
    }
    return res.status(200).json({ bubbles: Array.isArray(parsed.bubbles) ? parsed.bubbles : [] });
  } catch (err) {
    console.error('Proxy error', err);
    return res.status(502).json({ error: 'Gemini 서버에 연결하지 못했습니다.', code: 'UPSTREAM', upstreamStatus: 503 });
  }
};
