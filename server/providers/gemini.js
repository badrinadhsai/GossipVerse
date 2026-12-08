/**
 * Gemini image provider (optional, PAID - not used by default).
 *
 * Kept behind the provider registry so the Photo Roast UI never changes if the
 * project ever enables it. It is refused unless IMAGE_PROVIDER=gemini and
 * ALLOW_PAID_PROVIDER=true are both set server-side, so no request can silently
 * fall back to a billed API.
 *
 * Request shape (v1beta generateContent reference):
 *   POST /v1beta/models/{model}:generateContent
 *   contents[0].parts = [{ text }, { inlineData: { mimeType, data } }]
 *   generationConfig = { responseModalities: ["TEXT","IMAGE"],
 *                        imageConfig: { aspectRatio, imageSize } }
 */

const MODEL_CONFIG = {
  'gemini-3.1-flash-lite-image': { label: 'Gemini 3.1 Flash Lite Image', maxImageSize: '1K', costPerImageUsd: 0.0336 },
  'gemini-nano-banana-2.1': { label: 'Nano Banana 2.1', maxImageSize: '1K', costPerImageUsd: 0.0336 },
}

const DEFAULT_MODEL = 'gemini-3.1-flash-lite-image'
const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models/'

const providerError = (message, status) => Object.assign(new Error(message), { status, provider: 'gemini' })

function requestBody({ prompt, image, aspectRatio, imageSize }) {
  return {
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }, { inlineData: { mimeType: image.mimeType, data: image.data } }],
      },
    ],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio, imageSize },
    },
  }
}

function extractImage(data) {
  const blockReason = data && data.promptFeedback && data.promptFeedback.blockReason
  if (blockReason) {
    return { error: 'Gemini blocked this request (' + blockReason + '). Try a different photo or a softer description.' }
  }
  const candidates = data && Array.isArray(data.candidates) ? data.candidates : []
  for (const candidate of candidates) {
    const parts = candidate && candidate.content && candidate.content.parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (!part) continue
      const inline = part.inlineData || part.inline_data
      if (inline && typeof inline.data === 'string' && inline.data.length > 0) {
        return { image: { mimeType: inline.mimeType || inline.mime_type || 'image/png', data: inline.data } }
      }
    }
  }
  const finishReason = candidates[0] && candidates[0].finishReason
  const said = candidates
    .flatMap((c) => ((c && c.content && c.content.parts) || []).map((p) => (p && p.text) || ''))
    .filter(Boolean)
    .join(' ')
    .slice(0, 240)
  if (finishReason && finishReason !== 'STOP') {
    return { error: 'Gemini finished without an image (' + finishReason + ').' + (said ? ' ' + said : '') }
  }
  return { error: 'Gemini replied without image data.' + (said ? ' Model said: ' + said : '') }
}

export const id = 'gemini'
export const label = 'Google Gemini'
export const paid = true
export const supportsReference = true
export const defaultModel = DEFAULT_MODEL
export const modelLabel = MODEL_CONFIG[DEFAULT_MODEL].label
export const costPerImageUsd = MODEL_CONFIG[DEFAULT_MODEL].costPerImageUsd

export async function generate({ prompt, image, aspectRatio = '4:5', imageSize = '1K', model, env }) {
  if (!env.GEMINI_API_KEY) {
    throw providerError('Server is missing GEMINI_API_KEY. Add it as a secret environment variable.', 503)
  }
  const modelId = model && Object.prototype.hasOwnProperty.call(MODEL_CONFIG, model) ? model : DEFAULT_MODEL
  const config = MODEL_CONFIG[modelId]

  let upstream
  try {
    upstream = await fetch(API_ROOT + encodeURIComponent(modelId) + ':generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify(requestBody({ prompt, image, aspectRatio, imageSize })),
    })
  } catch {
    throw providerError('Could not reach the Gemini API.', 502)
  }

  const raw = await upstream.text()
  let data = null
  try {
    data = JSON.parse(raw)
  } catch {
    /* handled below */
  }

  if (!upstream.ok) {
    const detail = data && data.error ? data.error.message || data.error : raw.slice(0, 300)
    const message = typeof detail === 'string' ? detail : JSON.stringify(detail)
    const status = upstream.status === 429 ? 429 : upstream.status === 400 ? 400 : 502
    throw providerError('Gemini error (' + upstream.status + '): ' + message, status)
  }
  if (!data) throw providerError('Gemini returned a non-JSON response.', 502)

  const parsed = extractImage(data)
  if (!parsed.image) throw providerError(parsed.error || 'Gemini replied without an image.', 502)

  return {
    image: parsed.image,
    model: modelId,
    api: 'generateContent',
    usage: data.usageMetadata || null,
    estimatedCostUsd: config.costPerImageUsd,
  }
}
