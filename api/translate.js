// Vercel Serverless Function: POST /api/translate
// Env vars (Vercel > Settings > Environment Variables):
//   GEMINI_API_KEY  (required)  Gemini API key, never sent to the browser
//   GEMINI_MODEL    (optional)  override the model, default gemini-3-flash-preview
const { callGemini } = require('./_lib/gemini');
const { findLines } = require('./_lib/lines');

module.exports = async function handler(req, res) {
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

  const [out, lines] = await Promise.all([callGemini({ base64Data, mimeType, tone, reqId, apiKey }), findLines(base64Data)]);
  return res.status(out.status).json(out.status === 200 ? { ...out.body, lines } : out.body);
};
