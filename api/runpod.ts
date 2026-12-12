/**
 * Same-origin relay for the RunPod APIs (Vercel Function).
 *
 * Browsers cannot call RunPod's job API (api.runpod.ai) or its
 * management API (api.runpod.io) directly from this site: the requests
 * fail with "Failed to fetch" before they reach RunPod. The app calls
 * this function instead, on its own origin, and it forwards the request
 * server-side.
 *
 *   /api/runpod?kind=job&path=/<endpointId>/run
 *     → https://api.runpod.ai/v2/<endpointId>/run
 *   /api/runpod?kind=mgmt&path=/<endpointId>
 *     → https://api.runpod.io/v2/serverless/<endpointId>
 *   /api/runpod?kind=chat&path=/<endpointId>/openai/v1/chat/completions
 *     → https://api.runpod.ai/v2/<endpointId>/openai/v1/chat/completions
 *
 * The caller's own RunPod API key travels in the Authorization header,
 * exactly as it did when the browser called RunPod directly; nothing is
 * stored here. Only the paths the app uses are allowed, so this is not an
 * open proxy. Vercel caps a function request body at 4.5 MB, which is why
 * the client shrinks images before sending them.
 */

const JOB_BASE = 'https://api.runpod.ai/v2'
const MGMT_BASE = 'https://api.runpod.io/v2/serverless'

const ID = '[A-Za-z0-9_-]+'
const JOB_PATH = new RegExp(`^/${ID}/(run|runsync|health|status/${ID}|cancel/${ID})$`)
const CHAT_PATH = new RegExp(`^/${ID}/openai/v1/chat/completions$`)
const MGMT_PATH = new RegExp(`^(/${ID})?$`)

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

async function relay(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const kind = url.searchParams.get('kind')
  const path = url.searchParams.get('path') ?? ''

  let target: string
  if (kind === 'job' && JOB_PATH.test(path)) target = JOB_BASE + path
  else if (kind === 'chat' && CHAT_PATH.test(path)) target = JOB_BASE + path
  else if (kind === 'mgmt' && MGMT_PATH.test(path)) target = MGMT_BASE + path
  else return json(400, { error: 'Unsupported RunPod path' })

  const auth = request.headers.get('authorization')
  if (!auth) return json(401, { error: 'Missing RunPod API key' })

  const headers: Record<string, string> = { Authorization: auth }
  const contentType = request.headers.get('content-type')
  if (contentType) headers['Content-Type'] = contentType

  const hasBody = request.method !== 'GET' && request.method !== 'DELETE'
  let upstream: Response
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? await request.text() : undefined,
    })
  } catch {
    return json(502, { error: 'Could not reach RunPod' })
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
      'Cache-Control': 'no-store',
    },
  })
}

export const GET = relay
export const POST = relay
export const DELETE = relay
