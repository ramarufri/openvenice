/**
 * Minimal fal.ai queue client for image editing.
 *
 * Every request carries `X-Fal-Store-IO: 0`: fal.ai otherwise stores
 * request inputs/outputs (prompts and images) for 90 days to power its
 * request history. With the header, payloads are not stored; only
 * operational metadata (request id, endpoint, status, billing) is kept,
 * which fal does not let callers opt out of.
 *
 * Requests also send `enable_safety_checker: false` (the fal-side
 * equivalent of Venice's safe_mode: false). Note fal only honours this
 * for accounts it has authorized; unauthorized accounts are always
 * checked, and flagged outputs come back as black images.
 */

const QUEUE_BASE = 'https://queue.fal.run'
const POLL_INTERVAL_MS = 2500
const POLL_TIMEOUT_MS = 240_000

export interface FalEditRequest {
  /** fal model id, e.g. 'fal-ai/qwen-image-edit-2509' */
  model: string
  prompt: string
  /** Data URIs (the app's images are already data URLs). */
  images: string[]
}

interface QueueSubmitResponse {
  request_id: string
  response_url: string
  status_url: string
}

function falHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Key ${apiKey}`,
    'Content-Type': 'application/json',
    'X-Fal-Store-IO': '0',
  }
}

async function falError(res: Response): Promise<Error> {
  let message = `fal.ai request failed (HTTP ${res.status})`
  try {
    const body = (await res.json()) as {
      detail?: string | Array<{ msg?: string }>
      error?: string | { message?: string }
    }
    if (typeof body.detail === 'string' && body.detail) message = body.detail
    else if (Array.isArray(body.detail)) {
      const msgs = body.detail.map((d) => d.msg).filter(Boolean)
      if (msgs.length > 0) message = msgs.join('; ')
    } else if (typeof body.error === 'string' && body.error) message = body.error
    else if (body.error && typeof body.error === 'object' && body.error.message) message = body.error.message
  } catch { /* keep the status-based message */ }
  return new Error(message)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Runs an image edit on fal.ai and resolves with the result as a Blob
 * (the component pipeline works with Blobs, like the Venice hooks).
 * The Qwen edit endpoints on fal take `image_urls`, which accept data
 * URIs, and support several input images (first is the base).
 */
export async function falEdit(req: FalEditRequest, apiKey: string): Promise<Blob> {
  const submitRes = await fetch(`${QUEUE_BASE}/${req.model}`, {
    method: 'POST',
    headers: falHeaders(apiKey),
    body: JSON.stringify({ prompt: req.prompt, image_urls: req.images, enable_safety_checker: false }),
  })
  if (!submitRes.ok) throw await falError(submitRes)
  const submitted = (await submitRes.json()) as QueueSubmitResponse

  const deadline = Date.now() + POLL_TIMEOUT_MS
  for (;;) {
    const statusRes = await fetch(submitted.status_url, { headers: falHeaders(apiKey) })
    if (!statusRes.ok) throw await falError(statusRes)
    const status = (await statusRes.json()) as { status?: string }
    if (status.status === 'COMPLETED') break
    if (status.status === 'FAILED' || status.status === 'ERROR') {
      throw new Error('fal.ai reported that the edit failed')
    }
    if (Date.now() > deadline) throw new Error('fal.ai edit timed out')
    await sleep(POLL_INTERVAL_MS)
  }

  const resultRes = await fetch(submitted.response_url, { headers: falHeaders(apiKey) })
  if (!resultRes.ok) throw await falError(resultRes)
  const result = (await resultRes.json()) as { images?: Array<{ url?: string }> }
  const url = result.images?.[0]?.url
  if (!url) throw new Error('fal.ai returned no image')

  const imgRes = await fetch(url)
  if (!imgRes.ok) throw new Error(`Could not download the fal.ai result (HTTP ${imgRes.status})`)
  return imgRes.blob()
}
