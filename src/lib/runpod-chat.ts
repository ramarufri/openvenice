/**
 * Chat completions on the user's own RunPod Serverless vLLM endpoint.
 *
 * The agent brain (prompt-agent.ts) can run here instead of on a Venice
 * chat model: Qwen3-VL-8B-Instruct-Uncensored, served by the official
 * worker-vllm image, OpenAI-compatible API. Calls go through the
 * same-origin relay (api/runpod.ts, kind=chat) because browsers cannot
 * reach api.runpod.ai directly from this site.
 *
 * The endpoint is standing (min workers 0, so $0 while idle) and is NOT
 * auto-managed like the image endpoint: it uses its own vLLM template,
 * and its id is a constant. If it is ever deleted in the RunPod console,
 * recreate it from template `gl8natf1lc` with the model volume attached
 * and update RUNPOD_CHAT_ENDPOINT_ID.
 */
import type { ChatCompletionResponse, ChatMessage, ContentPart } from '../types/venice'

/** Serverless endpoint serving Qwen3-VL-8B-Instruct-Uncensored via vLLM. */
export const RUNPOD_CHAT_ENDPOINT_ID = '8ymr72dtogf9y9'
/** Served model name (OPENAI_SERVED_MODEL_NAME_OVERRIDE on the endpoint). */
export const RUNPOD_CHAT_MODEL = 'qwen3-vl-8b-uncensored'
/** Display name for the agent-model picker. */
export const RUNPOD_CHAT_MODEL_LABEL = 'RunPod Qwen3-VL-8B Uncensored (self-hosted)'
/** Picker value for the RunPod chat brain. */
export const RUNPOD_CHAT_MODEL_VALUE = 'runpod:qwen3-vl-8b-uncensored'

const RELAY = '/api/runpod'

/** Longest side for images sent to the chat brain (vLLM resizes anyway). */
const CHAT_MAX_DIMENSION = 1024

/**
 * Downscales an image data URL to at most CHAT_MAX_DIMENSION px so the
 * relay's 4.5 MB body cap is not hit when several images ride along
 * (refine sends the sources, review sends original + result).
 */
async function shrinkForChat(dataUrl: string): Promise<string> {
  const img = new Image()
  img.src = dataUrl
  await img.decode()
  const longest = Math.max(img.naturalWidth, img.naturalHeight)
  if (longest <= CHAT_MAX_DIMENSION && dataUrl.length <= 1_300_000) return dataUrl
  const scale = Math.min(1, CHAT_MAX_DIMENSION / longest)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return dataUrl
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const out = canvas.toDataURL('image/jpeg', 0.85)
  return out.startsWith('data:image/jpeg') ? out : dataUrl
}

async function shrinkMessages(messages: ChatMessage[]): Promise<ChatMessage[]> {
  return Promise.all(messages.map(async (m) => {
    if (typeof m.content === 'string') return m
    const parts = await Promise.all(m.content.map(async (part: ContentPart) => {
      if (part.type === 'image_url' && part.image_url?.url?.startsWith('data:')) {
        return { ...part, image_url: { ...part.image_url, url: await shrinkForChat(part.image_url.url) } }
      }
      return part
    }))
    return { ...m, content: parts }
  }))
}

export interface RunPodChatRequest {
  apiKey: string
  endpointId?: string
  messages: ChatMessage[]
  maxTokens: number
  temperature?: number
  signal?: AbortSignal
}

/** One OpenAI-compatible chat completion on the RunPod vLLM endpoint. */
export async function runpodChatText(req: RunPodChatRequest): Promise<string> {
  const { apiKey, messages, maxTokens, signal } = req
  const endpointId = req.endpointId ?? RUNPOD_CHAT_ENDPOINT_ID
  const shrunk = await shrinkMessages(messages)
  const res = await fetch(
    `${RELAY}?kind=chat&path=${encodeURIComponent(`/${endpointId}/openai/v1/chat/completions`)}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: RUNPOD_CHAT_MODEL,
        messages: shrunk,
        stream: false,
        temperature: req.temperature ?? 0.3,
        max_tokens: maxTokens,
      }),
      signal,
    },
  )
  if (!res.ok) {
    let detail = ''
    try {
      const body = (await res.json()) as { error?: string | { message?: string } }
      detail = typeof body.error === 'string' ? body.error : body.error?.message ?? ''
    } catch { /* keep the status-based message */ }
    throw new Error(
      detail
        ? `RunPod chat failed (HTTP ${res.status}): ${detail}`
        : `RunPod chat failed (HTTP ${res.status})`,
    )
  }
  const data = (await res.json()) as ChatCompletionResponse
  const text = data.choices?.[0]?.message?.content?.trim()
  if (!text) throw new Error('The RunPod chat model returned no text.')
  return text
}
