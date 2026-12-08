/**
 * Provider registry. The Photo Roast UI only ever talks to
 * POST /api/gemini-poster, so switching an image provider is a server-side
 * configuration change: IMAGE_PROVIDER + IMAGE_MODEL.
 *
 * Defaults are the zero-cost path (Cloudflare Workers AI). A paid provider is
 * refused unless ALLOW_PAID_PROVIDER=true is also set, and there is no automatic
 * fallback between providers of any kind.
 */

import * as cloudflare from './cloudflare.js'
import * as gemini from './gemini.js'

export const PROVIDERS = { cloudflare, gemini }

export const DEFAULT_PROVIDER = 'cloudflare'

export function resolveProvider(env) {
  const requested = String(env.IMAGE_PROVIDER || DEFAULT_PROVIDER).toLowerCase()
  const provider = Object.prototype.hasOwnProperty.call(PROVIDERS, requested) ? PROVIDERS[requested] : null

  if (!provider) {
    return {
      error:
        'Unknown IMAGE_PROVIDER "' + requested + '". Use one of: ' + Object.keys(PROVIDERS).join(', ') + '.',
      status: 500,
    }
  }

  if (provider.paid && String(env.ALLOW_PAID_PROVIDER || '').toLowerCase() !== 'true') {
    return {
      error:
        'The configured provider (' + provider.label + ') is a paid API and paid generation is disabled. ' +
        'Set ALLOW_PAID_PROVIDER=true only if you accept billed requests, or switch IMAGE_PROVIDER to cloudflare.',
      status: 503,
    }
  }

  return { provider, id: provider.id, model: env.IMAGE_MODEL || provider.defaultModel }
}

/** Safe, non-secret config for GET /api/gemini-poster and dashboards. */
export function publicConfig(env) {
  const resolved = resolveProvider(env)
  if (resolved.error) return { configured: false, error: resolved.error }
  const provider = resolved.provider

  const aiBinding = cloudflare.bindingStatus(env)
  const restCredentials = Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN)
  const geminiKey = Boolean(env.GEMINI_API_KEY)

  // How this deployment will authenticate. The Workers AI binding (env.AI) is
  // the default and needs no account id or token.
  let authMode = 'none'
  if (provider.id === 'cloudflare' && aiBinding.present && aiBinding.runnable) authMode = 'binding'
  else if (provider.id === 'cloudflare' && restCredentials) authMode = 'rest'
  else if (provider.id === 'gemini' && geminiKey) authMode = 'api-key'

  return {
    configured: true,
    credentialsPresent: authMode !== 'none',
    authMode,
    aiBinding: { name: 'AI', present: aiBinding.present, runnable: aiBinding.runnable },
    provider: provider.id,
    providerLabel: provider.label,
    model: resolved.model,
    modelLabel: provider.modelLabel,
    paid: provider.paid,
    supportsReference: provider.supportsReference,
    costPerImageUsd: provider.costPerImageUsd,
  }
}
