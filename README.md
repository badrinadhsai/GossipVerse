# GOSSIPVERSE

A satire / roast entertainment site: locally generated roasts, fake news, meme captions,
personality quizzes and the **Photo Roast Studio**, where a photo becomes a poster.

Everything except the AI poster runs in the browser — no accounts, no database, no tracking.
Content you type never leaves the page.

## Layout

```
gossipverse.html                 the whole site (13 pages + Photo Roast Studio)
functions/api/gemini-poster.js   Pages Function: POST /api/gemini-poster
server/providers/index.js        provider registry (server-side only)
server/providers/cloudflare.js   Cloudflare Workers AI adapter (free tier, default)
server/providers/gemini.js       Google Gemini adapter (paid, disabled by default)
ai-roadmap.html                  internal notes, not linked from the site
```

`functions/` sits at the repository root, which is what Cloudflare Pages expects:
`functions/api/gemini-poster.js` is served as `/api/gemini-poster`.

## Local preview

Any static file server works for the site itself; the poster endpoint needs Pages Functions.
Without a backend the studio shows a clear "AI backend not connected" message and the
local canvas styles keep working.

## Deploying on Cloudflare Pages

1. Create a Pages project from this repository.
2. **No build command, no output directory** — the site is static and `functions/` is
   picked up automatically (Pages Functions).
3. Add a **Workers AI** binding named `AI` under Settings → Bindings, for Production and
   Preview. That binding is the only requirement; no API token is needed.
4. Open `/api/gemini-poster` (GET) on the deployment: it should return
   `{"provider":"cloudflare","paid":false,"credentialsPresent":true,...}`.

The project runs on the Workers **Free** plan: 10,000 Neurons per day, no card and no
billing. At the poster size used (896x1120, about 162 Neurons) that is roughly
61 posters a day. The endpoint caps itself below that on purpose:

| Limit | Value |
| --- | --- |
| per IP burst | 3 / minute |
| per IP daily | 5 posters |
| instance daily | 40 posters |

Counters are in-memory per isolate and reset at 00:00 UTC; Cloudflare's own allowance is
the hard stop. When the allowance runs out the API answers `429` with `quotaExhausted: true`
and nothing is charged.

## Configuration (server-side only)

| Variable | Default | Meaning |
| --- | --- | --- |
| `IMAGE_PROVIDER` | `cloudflare` | `cloudflare` (free) or `gemini` (paid) |
| `IMAGE_MODEL` | provider default | override the model id |
| `ALLOW_PAID_PROVIDER` | unset | must be `true` to use a paid provider |
| `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` | unset | optional REST fallback when no `AI` binding |
| `GEMINI_API_KEY` | unset | only for the paid Gemini provider |

There is **no automatic fallback** between providers: if the configured one fails, the
request fails with a clear message.

## Secrets

No credentials belong in this repository. `.gitignore` excludes `.env*`, `.dev.vars`,
keys, and local tool config. Set real secrets in the Cloudflare Pages dashboard. If a key
is ever committed, rotate it — removing the commit is not enough.
