/**
 * POST /api/gemini-poster — Cloudflare Pages Function
 *
 * Stable contract for the Photo Roast UI (unchanged):
 *   in : { model?, prompt, aspectRatio?, imageSize?, image:{mimeType,data} }
 *   out: { image:{mimeType,data}, model, api, usage, estimatedCostUsd } | { error }
 *
 * The provider is chosen server-side (IMAGE_PROVIDER, default "cloudflare") and
 * lives in server/providers/*. Adding or swapping a provider never touches the
 * browser bundle. There is no fallback: if the configured provider fails, the
 * request fails with a clear message. A paid provider is refused unless
 * ALLOW_PAID_PROVIDER=true is set explicitly.
 *
 * Budget guard rails:
 *   - per-IP burst: 3 requests / minute (unchanged)
 *   - per-IP daily: 5 posters
 *   - instance daily: 40 posters, under the ~61 renderable from 10,000 free
 *     Neurons/day (896x1120 target ~ 162 Neurons each). Counters are in-memory
 *     per isolate and reset at 00:00 UTC; Cloudflare's own allocation is the
 *     hard stop.
 *
 * GET /api/gemini-poster returns non-secret config (provider, model, paid).
 */

import { resolveProvider, publicConfig } from '../../server/providers/index.js'

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp'])
const ASPECT_RATIOS = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'])
const IMAGE_SIZES = new Set(['1K'])
const MAX_BASE64_CHARS = 2 * 1024 * 1024 // the browser sends a <=500px JPEG
const MAX_PROMPT = 4000

const WINDOW_MS = 60_000
const PER_WINDOW = 3
const perIpBurst = new Map()

const DAILY_LIMIT = 40
const PER_IP_DAILY = 5
const daily = { day: '', total: 0, ips: new Map() }

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })

const utcDay = () => new Date().toISOString().slice(0, 10)

function rollDailyIfNeeded() {
  const today = utcDay()
  if (daily.day !== today) {
    daily.day = today
    daily.total = 0
    daily.ips = new Map()
  }
}

function quotaResponse(message) {
  return json(
    {
      error: message,
      quotaExhausted: true,
      paidFallbackUsed: false,
      resetsAt: '00:00 UTC',
    },
    429
  )
}

export async function onRequestGet({ env }) {
  return json(publicConfig(env || {}))
}

export async function onRequestPost({ request, env }) {
  const origin = request.headers.get('origin')
  if (origin) {
    try {
      if (new URL(origin).host !== new URL(request.url).host) {
        return json({ error: 'Cross-origin requests are blocked.' }, 403)
      }
    } catch {
      return json({ error: 'Bad origin.' }, 403)
    }
  }
  if (!(request.headers.get('content-type') || '').includes('application/json')) {
    return json({ error: 'Expected application/json.' }, 415)
  }

  const resolved = resolveProvider(env)
  if (resolved.error) return json({ error: resolved.error, providerError: true }, resolved.status)

  let body
  try {
    body = await request.json()
  } catch {
    return json({ error: 'Invalid JSON body.' }, 400)
  }

  const { prompt, image, aspectRatio = '4:5', imageSize = '1K' } = body || {}
  if (typeof prompt !== 'string' || prompt.length < 20 || prompt.length > MAX_PROMPT) {
    return json({ error: 'Prompt must be 20-' + MAX_PROMPT + ' characters.' }, 400)
  }
  if (!image || !ALLOWED_MIME.has(image.mimeType) || typeof image.data !== 'string' || !image.data) {
    return json({ error: 'Missing image (jpeg, png or webp base64).' }, 400)
  }
  if (image.data.length > MAX_BASE64_CHARS) return json({ error: 'Image is too large.' }, 413)
  if (!ASPECT_RATIOS.has(aspectRatio)) return json({ error: 'Unsupported aspect ratio.' }, 400)
  if (!IMAGE_SIZES.has(imageSize)) return json({ error: 'Only 1K output is enabled.' }, 400)

  const ip = request.headers.get('cf-connecting-ip') || 'local'
  const now = Date.now()

  // Burst limit (unchanged behaviour: 3 per minute per IP).
  const recent = (perIpBurst.get(ip) || []).filter((t) => now - t < WINDOW_MS)
  if (recent.length >= PER_WINDOW) {
    return json({ error: 'Rate limit: ' + PER_WINDOW + ' posters per minute. Try again shortly.' }, 429)
  }

  // Daily limits, under the free Workers AI allowance.
  rollDailyIfNeeded()
  if (daily.total >= DAILY_LIMIT) {
    return quotaResponse(
      'GOSSIPVERSE has used its ' + DAILY_LIMIT + ' free AI posters for today (the free Workers AI allowance is about 61 per day). The limit resets at 00:00 UTC. Nothing was charged and no paid provider was used.'
    )
  }
  const usedToday = daily.ips.get(ip) || 0
  if (usedToday >= PER_IP_DAILY) {
    return quotaResponse(
      'You have generated ' + PER_IP_DAILY + ' AI posters today, the per-visitor limit on the free plan. Try again after 00:00 UTC. Nothing was charged.'
    )
  }

  recent.push(now)
  perIpBurst.set(ip, recent)

  let result
  try {
    result = await resolved.provider.generate({
      prompt,
      image,
      aspectRatio,
      imageSize,
      model: resolved.model,
      env,
    })
  } catch (err) {
    const status = (err && err.status) || 502
    const message = (err && err.message) || 'Image generation failed.'
    if (err && err.quota && err.provider === 'cloudflare') {
      return quotaResponse(message)
    }
    return json({ error: message, provider: (err && err.provider) || resolved.id }, status)
  }

  // Only successful generations count against the daily budgets.
  daily.total += 1
  daily.ips.set(ip, usedToday + 1)

  return json({
    image: result.image,
    model: result.model,
    api: result.api,
    provider: resolved.id,
    usage: result.usage || null,
    estimatedCostUsd: result.estimatedCostUsd || 0,
    remainingToday: Math.max(0, DAILY_LIMIT - daily.total),
    remainingForVisitor: Math.max(0, PER_IP_DAILY - (usedToday + 1)),
  })
}
