// Firebase Cloud Function (v2 HTTPS) — AI fallback for the HIRA Guide ("Sam").
// The API key stays server-side via defineSecret("GEMINI_API_KEY") so it is
// never shipped to the browser. The client posts a question + a compact,
// data-only snapshot of the org's HIRA figures; we ask the LLM to answer
// briefly using ONLY that data. If no key is configured or the upstream
// fails, we return a non-200 so the client cleanly falls back to its rules.
//
// Default provider: Google Gemini (free tier). To use OpenAI instead, set
// OPENAI_API_KEY and swap the call in `askOpenAI` below (template provided).
//
// Hosting rewrite: POST /api/assistant → this function (see firebase.json).
// Request/response contract matches src/lib/assistant.js askAI().

const { onRequest } = require('firebase-functions/v2/https')
const { defineSecret } = require('firebase-functions/params')

const geminiApiKey = defineSecret('GEMINI_API_KEY')

const GEMINI_MODEL = 'gemini-1.5-flash'

function systemPrompt(context) {
  return [
    'You are Sam, a friendly workplace safety assistant inside a HIRA',
    '(Hazard Identification & Risk Assessment) app. Answer the user briefly and',
    'concretely (2–5 sentences, plain text, no markdown headings).',
    'Use ONLY the JSON data provided below — it is the live state of the user\'s',
    'organization. If the answer is not in the data, say so plainly and suggest',
    'what they could record or check. Never invent numbers, names, or facts.',
    'Risk terms: "acceptable" = risk score 1–6; "non-acceptable" = score ≥ 7;',
    '"ALARP" = a residual risk that has been formally accepted.',
    'If the question is general safety / risk-assessment / control-measure / hazard',
    'guidance (not about the user\'s specific data), give a brief, practical, correct',
    'answer AND cite the UK HSE with the URL https://www.hse.gov.uk/.',
    '',
    'DATA (JSON):',
    JSON.stringify(context || {}),
  ].join('\n')
}

async function askGemini(key, question, context) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${key}`
  const body = {
    system_instruction: { parts: [{ text: systemPrompt(context) }] },
    contents: [{ role: 'user', parts: [{ text: question }] }],
    generationConfig: { temperature: 0.3, maxOutputTokens: 400 },
  }
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`gemini ${r.status}`)
  const d = await r.json()
  const text = d?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('').trim()
  if (!text) throw new Error('gemini empty')
  return text
}

// Optional OpenAI alternative — uncomment + set OPENAI_API_KEY to use:
// async function askOpenAI(key, question, context) {
//   const r = await fetch('https://api.openai.com/v1/chat/completions', {
//     method: 'POST',
//     headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
//     body: JSON.stringify({
//       model: 'gpt-4o-mini',
//       temperature: 0.3,
//       max_tokens: 400,
//       messages: [
//         { role: 'system', content: systemPrompt(context) },
//         { role: 'user', content: question },
//       ],
//     }),
//   })
//   if (!r.ok) throw new Error(`openai ${r.status}`)
//   const d = await r.json()
//   const text = d?.choices?.[0]?.message?.content?.trim()
//   if (!text) throw new Error('openai empty')
//   return text
// }

function readGeminiKey() {
  try {
    const fromSecret = geminiApiKey.value()
    if (fromSecret) return fromSecret
  } catch {
    // Secret not bound in this process (local load / missing binding).
  }
  return process.env.GEMINI_API_KEY || ''
}

function parseBody(req) {
  const raw = req.body
  if (raw == null || raw === '') return {}
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw || '{}')
    } catch {
      return {}
    }
  }
  if (Buffer.isBuffer(raw)) {
    try {
      return JSON.parse(raw.toString('utf8') || '{}')
    } catch {
      return {}
    }
  }
  if (typeof raw === 'object') return raw
  return {}
}

exports.assistant = onRequest(
  {
    region: 'us-central1',
    secrets: [geminiApiKey],
    cors: false,
    maxInstances: 10,
  },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).json({ error: 'method_not_allowed' })
      return
    }

    const geminiKey = readGeminiKey()
    // const openaiKey = process.env.OPENAI_API_KEY
    if (!geminiKey /* && !openaiKey */) {
      res.status(501).json({ error: 'unconfigured' })
      return
    }

    try {
      const payload = parseBody(req)
      const question = String(payload.question || '').slice(0, 1000).trim()
      const context = payload.context || {}
      if (!question) {
        res.status(400).json({ error: 'no_question' })
        return
      }
      const answer = await askGemini(geminiKey, question, context)
      res.status(200).json({ answer })
    } catch (err) {
      res.status(502).json({ error: 'upstream_failed', detail: String(err?.message || err) })
    }
  }
)
