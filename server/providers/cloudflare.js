/**
 * Cloudflare Workers AI image provider (zero-cost path).
 *
 * Model: @cf/black-forest-labs/flux-2-klein-4b
 *   - text-to-image + multi-reference image editing (up to 4 references)
 *   - multipart form data input, even for a prompt-only request
 *   - fixed 4-step inference; steps is not a valid parameter
 *   - reference images must be under 512x512
 *   - Apache-2.0 weights, so commercial use of outputs is permitted
 *
 * Auth: prefers the Workers AI binding (env.AI, no token in code or env),
 * falling back to the REST API with CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN.
 *
 * Cost: billed in Neurons against the account's free daily allocation
 * (10,000/day on the Workers Free plan). This adapter never upgrades a plan
 * and never falls back to a paid provider.
 */

const DEFAULT_MODEL = '@cf/black-forest-labs/flux-2-klein-4b'
const MODEL_LABEL = 'FLUX.2 [klein] 4B'

// width/height must be 256-1920. Keep the 4:5 poster target near 1K.
const DIMENSIONS = {
  '1:1': [1024, 1024],
  '4:5': [896, 1120],
  '5:4': [1120, 896],
  '3:4': [864, 1152],
  '4:3': [1152, 864],
  '2:3': [832, 1248],
  '3:2': [1248, 832],
  '9:16': [768, 1344],
  '16:9': [1344, 768],
  '21:9': [1344, 576],
}

const QUOTA_MESSAGE =
  'The free Cloudflare Workers AI allowance is used up (10,000 Neurons per day on the Workers Free plan). It resets at 00:00 UTC. No paid provider was used and nothing was charged.'

const providerError = (message, status, quota = false) =>
  Object.assign(new Error(message), { status, quota, provider: 'cloudflare' })

function base64ToBytes(base64) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function stripDataUri(value) {
  const text = String(value || '')
  const comma = text.indexOf(',')
  return text.startsWith('data:') && comma !== -1 ? text.slice(comma + 1) : text
}

/**
 * The real type of the returned bytes, read from their magic prefix.
 * FLUX.2 [klein] returns JPEG, so JPEG is the default; the bytes are never
 * relabelled as PNG.
 */
function sniffMime(base64) {
  const head = String(base64 || '').slice(0, 16)
  if (head.startsWith('/9j/')) return 'image/jpeg'
  if (head.startsWith('iVBORw0KGgo')) return 'image/png'
  if (head.startsWith('UklGR')) return 'image/webp'
  return 'image/jpeg'
}

function isQuotaError(status, message) {
  if (status === 429) return true
  return /neuron|allocation|quota|daily limit|out of capacity|exceeded/i.test(String(message || ''))
}

/**
 * The Workers AI binding as exposed on the Pages Functions env.
 *
 * Detected by the presence of env.AI, not by inspecting `.run`: the binding is a
 * runtime object and property-based checks are not a reliable way to tell
 * whether a binding is attached. No account id or API token is needed on this
 * path, and nothing here reads one.
 */
function aiBinding(env) {
  const ai = env && env.AI
  return ai && (typeof ai === 'object' || typeof ai === 'function') ? ai : null
}

/** Non-secret binding diagnostics for GET /api/gemini-poster. */
export function bindingStatus(env) {
  const ai = aiBinding(env)
  return { present: Boolean(ai), runnable: Boolean(ai && typeof ai.run === 'function') }
}

async function runWithBinding(ai, modelId, form) {
  // The binding needs the serialized multipart stream plus its boundary header.
  const serialized = new Response(form)
  return ai.run(modelId, {
    multipart: {
      body: serialized.body,
      contentType: serialized.headers.get('content-type'),
    },
  })
}

async function runWithRest(env, modelId, form) {
  const account = env.CLOUDFLARE_ACCOUNT_ID
  const token = env.CLOUDFLARE_API_TOKEN
  if (!account || !token) {
    throw providerError(
      'The Workers AI binding named AI is not attached to this deployment, so Workers AI cannot be reached. In the Pages project open Settings > Bindings, add a Workers AI binding named AI to BOTH the production and preview environments, then redeploy. The binding needs no CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN; those two secrets are only an alternative to the binding.',
      503
    )
  }

  let res
  try {
    res = await fetch(
      'https://api.cloudflare.com/client/v4/accounts/' + account + '/ai/run/' + modelId,
      { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: form }
    )
  } catch {
    throw providerError('Could not reach the Cloudflare Workers AI API.', 502)
  }

  const raw = await res.text()
  let data = null
  try {
    data = JSON.parse(raw)
  } catch {
    throw providerError('Cloudflare returned a non-JSON response (' + res.status + ').', 502)
  }

  const message =
    (data && data.errors && data.errors[0] && (data.errors[0].message || data.errors[0].code)) ||
    (data && data.messages && data.messages[0] && data.messages[0].message) ||
    raw.slice(0, 240)

  if (!res.ok || data.success === false) {
    if (isQuotaError(res.status, message)) {
      throw providerError(QUOTA_MESSAGE, 429, true)
    }
    throw providerError('Cloudflare error (' + res.status + '): ' + message, res.status === 400 ? 400 : 502)
  }

  return data.result || data
}

export const id = 'cloudflare'
export const label = 'Cloudflare Workers AI'
export const paid = false
export const supportsReference = true
export const costPerImageUsd = 0
export const modelLabel = MODEL_LABEL
export const defaultModel = DEFAULT_MODEL

export async function generate({ prompt, image, aspectRatio = '4:5', model, env }) {
  const modelId = model || env.IMAGE_MODEL || DEFAULT_MODEL
  const [width, height] = DIMENSIONS[aspectRatio] || DIMENSIONS['4:5']

  const form = new FormData()
  form.append('prompt', prompt)
  form.append('width', String(width))
  form.append('height', String(height))
  if (image && image.data) {
    const bytes = base64ToBytes(image.data)
    form.append(
      'input_image_0',
      new Blob([bytes], { type: image.mimeType || 'image/jpeg' }),
      'reference.jpg'
    )
  }

  let data
  const ai = aiBinding(env)
  if (ai) {
    // Binding path: no account id, no API token, no REST request.
    try {
      data = await runWithBinding(ai, modelId, form)
    } catch (err) {
      const status = err && (err.status || err.statusCode)
      const message = (err && err.message) || 'Workers AI binding failed.'
      if (isQuotaError(status, message)) {
        throw providerError(QUOTA_MESSAGE, 429, true)
      }
      if (/not a function/i.test(message)) {
        throw providerError(
          'The Workers AI binding named AI is attached to this deployment but does not expose a callable run(). Remove and re-add the Workers AI binding in the Pages project (Settings > Bindings), then redeploy.',
          503
        )
      }
      throw providerError('Workers AI error: ' + message, status === 400 ? 400 : 502)
    }
  } else {
    data = await runWithRest(env, modelId, form)
  }

  const encoded = data && (data.image || (data.result && data.result.image))
  if (!encoded) {
    throw providerError('Workers AI replied without image data. Try another photo or prompt.', 502)
  }

  const body = stripDataUri(encoded)

  return {
    image: { mimeType: sniffMime(body), data: body },
    model: modelId,
    api: 'workers-ai',
    usage: null,
    estimatedCostUsd: 0,
  }
}
