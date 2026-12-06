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
// fal's queue waits for a free runner (scaling new ones up when busy)
// and auto-retries a failed run up to 10 times, all without the status
// leaving IN_QUEUE / IN_PROGRESS — so the wait can legitimately run
// well past a few minutes. 15 minutes is a compromise with keeping a
// phone browser tab open.
const POLL_TIMEOUT_MS = 900_000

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

interface FalDetail {
  loc?: Array<string | number>
  msg?: string
  type?: string
  categories?: string[]
}

/** e.g. ["body", "prompt"] -> "prompt"; ["body", "image_urls", 1] -> "image 2" */
function describeFlaggedInput(loc?: Array<string | number>): string | undefined {
  if (!loc || loc.length === 0) return undefined
  const field = loc[1]
  if (field === 'prompt') return 'prompt'
  if (field === 'image_urls') {
    const index = loc[2]
    return typeof index === 'number' ? `image ${index + 1}` : 'input image'
  }
  return typeof field === 'string' ? field : loc.join('.')
}

async function falError(res: Response): Promise<Error> {
  let message = `fal.ai request failed (HTTP ${res.status})`
  try {
    const body = (await res.json()) as {
      detail?: string | FalDetail[]
      error?: string | { message?: string }
    }
    if (typeof body.detail === 'string' && body.detail) message = body.detail
    else if (Array.isArray(body.detail)) {
      // fal's typed errors (e.g. content_policy_violation) say which
      // input was flagged (loc) and in which categories — surface both,
      // so a rejection is diagnosable. The flagged value itself (the
      // prompt text / image data) is never included.
      const parts = body.detail
        .map((d) => {
          const where = describeFlaggedInput(d.loc)
          const cats = d.categories?.filter(Boolean) ?? []
          const extra = [
            where ? `flagged: ${where}` : undefined,
            cats.length > 0 ? `categories: ${cats.join(', ')}` : undefined,
            cats.includes('model_moderated') ? 'model layer — try another model' : undefined,
          ]
            .filter(Boolean)
            .join(' — ')
          const msg = d.msg ?? 'fal.ai request failed'
          return extra ? `${msg} (${extra})` : msg
        })
        .filter(Boolean)
      if (parts.length > 0) message = parts.join('; ')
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
  let lastStatus = 'IN_QUEUE'
  let queuePosition: number | undefined
  for (;;) {
    const statusRes = await fetch(submitted.status_url, { headers: falHeaders(apiKey) })
    if (!statusRes.ok) throw await falError(statusRes)
    const status = (await statusRes.json()) as {
      status?: string
      queue_position?: number
      error?: string
    }
    if (status.status) lastStatus = status.status
    if (typeof status.queue_position === 'number') queuePosition = status.queue_position
    if (status.status === 'COMPLETED') {
      // A failed or cancelled job also ends as COMPLETED; fal puts the
      // reason in `error` (the result endpoint would reject as well,
      // but this message is the clearer one).
      if (status.error) throw new Error(status.error)
      break
    }
    if (Date.now() > deadline) {
      const where = lastStatus === 'IN_QUEUE' && queuePosition !== undefined
        ? `still queued, position ${queuePosition}`
        : `last status ${lastStatus}`
      throw new Error(`fal.ai edit timed out after 15 minutes (${where})`)
    }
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
