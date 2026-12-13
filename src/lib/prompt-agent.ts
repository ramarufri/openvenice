/**
 * Agentic prompt refinement for image editing and generation.
 *
 * Instead of sending the user's prompt to the edit/generate model
 * verbatim, a chat model acts as the agent brain:
 *
 *   1. Refine — it rewrites the request into a precise prompt
 *      (what changes, what must stay untouched), looking at the source
 *      images when it is vision-capable (edit mode; generation has no
 *      source images).
 *   2. Execute — the chosen provider runs the edit, or RunPod runs a
 *      text-to-image generation (one image per attempt).
 *   3. Review — the chat model compares the result against the
 *      original request (and the source image, in edit mode), and
 *      scores it.
 *   4. Correct — if the review fails, the model writes a corrected,
 *      standalone prompt and the edit runs again FROM THE ORIGINAL
 *      images (never chained off the previous result, which would
 *      compound artefacts and drift); generation simply generates
 *      again from the corrected prompt.
 *
 * The loop stops when the review passes or the attempt budget is used
 * up. Every attempt costs one edit/generation call, so the budget is
 * small.
 *
 * Every attempt is reviewed (including the last one), and the result
 * that is returned is the HIGHEST-SCORED attempt — not necessarily the
 * last one, since a corrected re-edit can also get worse.
 *
 * An HTTP error in one step does not abort the run: a failed edit is
 * fed back to the agent model, which rewrites the prompt for the next
 * attempt (this error-driven rewriting is also why agent runs often
 * succeed where a verbatim prompt failed — each request is stateless,
 * and the rewritten wording is a different request). Only fatal
 * errors (auth, unknown model) stop the loop early, and only when no
 * attempt has succeeded yet. A failed review is retried once, and if
 * it still fails the loop continues to the next attempt with the same
 * prompt instead of stopping — a single unreadable review must not
 * end the run.
 */
import { venice, veniceBlob } from './venice-client'
import { falEdit } from './fal-client'
import { ensureManagedEndpoint, runpodEdit, runpodGenerate } from './runpod-client'
import { runpodChatText } from './runpod-chat'
import type { ChatCompletionResponse, ChatMessage, ContentPart } from '../types/venice'

export type AgentEvent =
  | { type: 'refining'; attempt: number }
  | { type: 'prompt'; attempt: number; prompt: string }
  | { type: 'editing'; attempt: number }
  | { type: 'evaluating'; attempt: number }
  | { type: 'verdict'; attempt: number; score: number; pass: boolean; issues: string[] }
  | { type: 'reviewFailed'; attempt: number }
  | { type: 'refineFailed'; attempt: number }
  | { type: 'editFailed'; attempt: number; message: string }
  | { type: 'best'; attempt: number; score: number }

export interface AgentEditParams {
  /** Chat model id used as the agent brain (must be vision-capable). */
  agentModel: string
  /** Where the agent brain runs: a Venice chat model, or the RunPod vLLM endpoint. */
  agentProvider?: 'venice' | 'runpod'
  /** RunPod chat endpoint id (defaults to RUNPOD_CHAT_ENDPOINT_ID). */
  runpodChatEndpointId?: string
  /** 'edit' runs the edit loop; 'generate' runs text-to-image instead. */
  mode?: 'edit' | 'generate'
  userPrompt: string
  /** Source images as data URLs; the first is the base image (edit mode only). */
  images: string[]
  provider: 'venice' | 'fal' | 'runpod'
  veniceEditModel?: string
  falModel?: string
  falApiKey?: string
  runpodApiKey?: string
  runpodEndpointId?: string
  /** When true, the RunPod endpoint is created/deleted automatically. */
  runpodAutoManage?: boolean
  /** RunPod model preset value from RUNPOD_EDIT_MODELS. */
  runpodModel?: string
  /** Generation only: negative prompt, output size, and steps. */
  negativePrompt?: string
  generateWidth?: number
  generateHeight?: number
  generateSteps?: number
  /** Total edit attempts allowed, including the first. */
  maxAttempts: number
  /** Review score (0-100) at or above which the loop stops. */
  passScore?: number
  /** Edit model's prompt character limit, when known. */
  promptLimit?: number
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
  /** Called with each attempt's result so the UI can preview progress. */
  onResult?: (blob: Blob) => void
}

const PASS_SCORE = 85

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (err instanceof DOMException && err.name === 'AbortError')
}

/**
 * Errors that rewriting the prompt cannot fix: bad/missing API key,
 * no permission, unknown model. Retrying would only waste attempts.
 */
function isFatalError(err: unknown): boolean {
  const status = (err as { status?: unknown })?.status
  if (typeof status === 'number') return status === 401 || status === 403 || status === 404
  const msg = errorMessage(err)
  return /HTTP (401|403|404)/.test(msg) || /API key not set/i.test(msg) || /authentication is required/i.test(msg)
}

async function chatText(params: AgentEditParams, messages: ChatMessage[], maxTokens: number): Promise<string> {
  const { agentModel, signal } = params
  // The RunPod brain needs only the RunPod key; the Venice brain needs
  // the Venice key (enforced by the caller via the venice client).
  if (params.agentProvider === 'runpod') {
    if (!params.runpodApiKey) throw new Error('Add your RunPod API key first')
    return runpodChatText({
      apiKey: params.runpodApiKey,
      endpointId: params.runpodChatEndpointId,
      messages,
      maxTokens,
      temperature: 0.3,
      signal,
    })
  }
  const res = await venice<ChatCompletionResponse>('/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: agentModel,
      messages,
      stream: false,
      temperature: 0.3,
      max_tokens: maxTokens,
      venice_parameters: { include_venice_system_prompt: false },
    }),
    signal,
  })
  const text = res.choices?.[0]?.message?.content?.trim()
  if (!text) throw new Error('The agent model returned no text. Pick a different agent model.')
  return text
}

/** Models sometimes wrap the prompt in quotes or a code fence — strip that. */
function cleanPrompt(text: string): string {
  let out = text.trim()
  const fence = out.match(/^```[a-z]*\n([\s\S]*?)\n?```$/i)
  if (fence) out = fence[1].trim()
  if (out.length > 1 && out.startsWith('"') && out.endsWith('"')) out = out.slice(1, -1).trim()
  return out
}

function clampPrompt(prompt: string, limit?: number): string {
  if (!limit || prompt.length <= limit) return prompt
  return prompt.slice(0, limit).trim()
}

async function refinePrompt(params: AgentEditParams): Promise<string> {
  const { userPrompt, images, promptLimit } = params
  const isGenerate = params.mode === 'generate'
  const parts: ContentPart[] = isGenerate
    ? [
        {
          type: 'text',
          text: [`Generation request from the user: "${userPrompt}"`, 'Write the final generation prompt now.'].join('\n'),
        },
      ]
    : [
        {
          type: 'text',
          text: [
            `Edit request from the user: "${userPrompt}"`,
            images.length > 1
              ? `The user supplied ${images.length} images: the first is the base image to edit, the rest are references.`
              : 'The user supplied one image to edit.',
            'Write the final edit prompt now.',
          ].join('\n'),
        },
        ...images.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
      ]
  const text = await chatText(
    params,
    [
      {
        role: 'system',
        content: isGenerate
          ? [
              'You are an expert prompt engineer for AI image generation.',
              'Rewrite the user\'s generation request into one precise, self-contained prompt for a text-to-image model.',
              'Rules:',
              '- Preserve the user\'s intent exactly. Do not add new subjects, styles, or changes they did not ask for.',
              '- Be concrete and visual; avoid vague words like "better" or "nicer" without specifics.',
              promptLimit ? `- Keep the prompt under ${promptLimit} characters.` : '- Keep the prompt concise.',
              '- Output ONLY the final prompt. No explanation, no quotes, no preamble.',
            ].join('\n')
          : [
              'You are an expert prompt engineer for AI image editing.',
              'Rewrite the user\'s edit request into one precise, self-contained prompt for an image-edit model.',
              'Rules:',
              '- Preserve the user\'s intent exactly. Do not add new subjects, styles, or changes they did not ask for.',
              '- State explicitly what must change AND what must stay the same (subject identity, composition, lighting, style) whenever the request implies it.',
              '- Be concrete and visual; avoid vague words like "better" or "nicer" without specifics.',
              promptLimit ? `- Keep the prompt under ${promptLimit} characters.` : '- Keep the prompt concise.',
              '- Output ONLY the final prompt. No explanation, no quotes, no preamble.',
            ].join('\n'),
      },
      { role: 'user', content: parts },
    ],
    1000,
  )
  return clampPrompt(cleanPrompt(text), promptLimit)
}

interface Verdict {
  score: number
  pass: boolean
  issues: string[]
  nextPrompt?: string
}

async function evaluateEdit(
  params: AgentEditParams,
  usedPrompt: string,
  resultDataUrl: string,
): Promise<Verdict> {
  const { userPrompt, images, promptLimit } = params
  const isGenerate = params.mode === 'generate'
  const parts: ContentPart[] = isGenerate
    ? [
        {
          type: 'text',
          text: [
            `Original user request: "${userPrompt}"`,
            `Generation prompt that was used: "${usedPrompt}"`,
            'The image below is the GENERATED RESULT.',
          ].join('\n'),
        },
        { type: 'image_url', image_url: { url: resultDataUrl } },
        {
          type: 'text',
          text: [
            'Review the generated result against the original request.',
            'Respond with JSON only, in exactly this shape:',
            '{"score": 0-100, "pass": true/false, "issues": ["short concrete problem", ...], "next_prompt": "..."}',
            '- score: how fully and cleanly the result satisfies the request (100 = perfect).',
            '- pass: true only if the result fully satisfies the request with no significant unwanted elements or artefacts.',
            '- issues: the specific problems you found (empty when pass is true).',
            '- next_prompt: when pass is false, a complete standalone generation prompt for generating the image again — the original request plus corrections for every issue. It must make sense on its own, without referring to the failed attempt.',
            promptLimit ? `- next_prompt must stay under ${promptLimit} characters.` : '',
          ].join('\n'),
        },
      ]
    : [
        {
          type: 'text',
          text: [
            `Original user request: "${userPrompt}"`,
            `Edit prompt that was used: "${usedPrompt}"`,
            'The first image below is the ORIGINAL. The second is the EDITED RESULT.',
          ].join('\n'),
        },
        { type: 'image_url', image_url: { url: images[0] } },
        { type: 'image_url', image_url: { url: resultDataUrl } },
        {
          type: 'text',
          text: [
            'Review the edited result against the original request.',
            'Respond with JSON only, in exactly this shape:',
            '{"score": 0-100, "pass": true/false, "issues": ["short concrete problem", ...], "next_prompt": "..."}',
            '- score: how fully and cleanly the result satisfies the request (100 = perfect).',
            '- pass: true only if the result fully satisfies the request with no significant unwanted changes or artefacts.',
            '- issues: the specific problems you found (empty when pass is true).',
            '- next_prompt: when pass is false, a complete standalone edit prompt for editing the ORIGINAL image again — the original request plus corrections for every issue. It must make sense on its own, without referring to the failed attempt.',
            promptLimit ? `- next_prompt must stay under ${promptLimit} characters.` : '',
          ].join('\n'),
        },
      ]
  const text = await chatText(
    params,
    [
      {
        role: 'system',
        content: isGenerate
          ? 'You are a strict quality reviewer for AI image generation. You judge only what is visible in the image. Output JSON only.'
          : 'You are a strict quality reviewer for AI image edits. You judge only what is visible in the images. Output JSON only.',
      },
      { role: 'user', content: parts },
    ],
    1600,
  )
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) throw new Error('The agent model returned an unreadable review. Pick a different agent model.')
  const parsed = JSON.parse(text.slice(start, end + 1)) as {
    score?: number
    pass?: boolean
    issues?: string[]
    next_prompt?: string
  }
  const score = typeof parsed.score === 'number' ? Math.max(0, Math.min(100, parsed.score)) : 0
  return {
    score,
    pass: parsed.pass === true,
    issues: Array.isArray(parsed.issues) ? parsed.issues.filter((i) => typeof i === 'string') : [],
    nextPrompt: parsed.next_prompt ? clampPrompt(cleanPrompt(parsed.next_prompt), promptLimit) : undefined,
  }
}

/**
 * After an edit call fails (HTTP error, timeout, provider rejection),
 * ask the agent model for a fresh standalone prompt: same intent, but
 * reworded and clarified in light of the error. This is the same
 * mechanism that makes agent runs pass where the verbatim prompt
 * failed — the next attempt is a different, better-specified request.
 */
async function revisePromptAfterError(params: AgentEditParams, failedPrompt: string, errMsg: string): Promise<string> {
  const { userPrompt, promptLimit } = params
  const isGenerate = params.mode === 'generate'
  const text = await chatText(
    params,
    [
      {
        role: 'system',
        content: [
          isGenerate ? 'You are an expert prompt engineer for AI image generation.' : 'You are an expert prompt engineer for AI image editing.',
          isGenerate
            ? 'An image-generation request just failed with an API error. Write a NEW standalone generation prompt for the same user request.'
            : 'An image-edit request just failed with an API error. Write a NEW standalone edit prompt for the same user request.',
          'Rules:',
          '- Preserve the user\'s intent exactly; do not drop any part of the requested change.',
          '- Reword and clarify: be explicit about the subject, the change, and the legitimate context, and spell out what must stay the same. Avoid ambiguous phrasing that could be misread.',
          '- If the error mentions the prompt being too long, shorten aggressively.',
          promptLimit ? `- Keep the prompt under ${promptLimit} characters.` : '- Keep the prompt concise.',
          '- Output ONLY the new prompt. No explanation, no quotes.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          `Original user request: "${userPrompt}"`,
          `Prompt that failed: "${failedPrompt}"`,
          `Error from the ${isGenerate ? 'generation' : 'edit'} API: ${errMsg.slice(0, 600)}`,
          isGenerate ? 'Write the revised generation prompt now.' : 'Write the revised edit prompt now.',
        ].join('\n'),
      },
    ],
    1000,
  )
  return clampPrompt(cleanPrompt(text), promptLimit)
}

async function executeEdit(params: AgentEditParams, prompt: string): Promise<Blob> {
  const { provider, images, veniceEditModel, falModel, falApiKey, runpodApiKey, runpodModel, signal } = params
  if (params.mode === 'generate') {
    // Agent generation is RunPod-only: one image per attempt.
    if (!runpodApiKey) throw new Error('Add your RunPod API key first')
    let endpointId = params.runpodEndpointId
    if (params.runpodAutoManage) {
      endpointId = await ensureManagedEndpoint(runpodApiKey)
    }
    if (!endpointId) throw new Error('Add your RunPod API key and endpoint ID first')
    const blobs = await runpodGenerate({
      apiKey: runpodApiKey,
      endpointId,
      prompt,
      negativePrompt: params.negativePrompt,
      model: runpodModel,
      width: params.generateWidth ?? 1024,
      height: params.generateHeight ?? 1024,
      variants: 1,
      steps: params.generateSteps ?? 35,
    })
    if (!blobs[0]) throw new Error('RunPod returned no image')
    return blobs[0]
  }
  if (provider === 'runpod') {
    if (!runpodApiKey) throw new Error('Add your RunPod API key first')
    let endpointId = params.runpodEndpointId
    if (params.runpodAutoManage) {
      // Creates the temporary endpoint on first use and re-arms its
      // idle auto-delete timer on every attempt.
      endpointId = await ensureManagedEndpoint(runpodApiKey)
    }
    if (!endpointId) throw new Error('Add your RunPod API key and endpoint ID first')
    // runpodEdit has no AbortSignal support; the loop checks the
    // signal between steps, so a stop takes effect after the edit.
    return runpodEdit({ apiKey: runpodApiKey, endpointId, prompt, images, model: runpodModel })
  }
  if (provider === 'fal') {
    if (!falModel) throw new Error('No fal.ai model selected')
    if (!falApiKey) throw new Error('Add your fal.ai API key first')
    // falEdit has no AbortSignal support; the loop checks the signal
    // between steps, so a stop takes effect after the current edit.
    return falEdit({ model: falModel, prompt, images }, falApiKey)
  }
  if (images.length > 1) {
    return veniceBlob('/image/multi-edit', { images, prompt, modelId: veniceEditModel, safe_mode: false }, { signal })
  }
  return veniceBlob('/image/edit', { image: images[0], prompt, modelId: veniceEditModel, safe_mode: false }, { signal })
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the edited image'))
    reader.readAsDataURL(blob)
  })
}

/**
 * Runs the refine → execute → review → correct loop and resolves with
 * the best result. Intermediate results are reported via onResult.
 */
async function runAgentLoop(
  params: AgentEditParams,
): Promise<{ blob: Blob; attempts: number; bestAttempt: number; bestScore: number }> {
  const { maxAttempts, signal, onEvent, onResult } = params
  const passScore = params.passScore ?? PASS_SCORE

  throwIfAborted(signal)
  onEvent?.({ type: 'refining', attempt: 1 })
  let prompt: string
  try {
    prompt = await refinePrompt(params)
  } catch (err) {
    if (isAbortError(err, signal)) throw err
    // Refinement is an optimisation, not a prerequisite: fall back to
    // the user's own prompt and let the loop run.
    onEvent?.({ type: 'refineFailed', attempt: 1 })
    prompt = clampPrompt(params.userPrompt, params.promptLimit)
  }

  // Every attempt is kept with its review score; the winner at the end
  // is the best score, not the last attempt. An attempt whose review
  // failed keeps score -1, so it only wins when nothing was reviewed.
  const candidates: Array<{ attempt: number; blob: Blob; score: number }> = []
  let attemptsUsed = 0
  let lastError: Error | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attemptsUsed = attempt
    throwIfAborted(signal)
    onEvent?.({ type: 'prompt', attempt, prompt })
    onEvent?.({ type: 'editing', attempt })
    let blob: Blob
    try {
      blob = await executeEdit(params, prompt)
    } catch (err) {
      if (isAbortError(err, signal)) throw err
      // An HTTP error in one attempt must not kill the loop: log it,
      // let the agent model rewrite the prompt in light of the error,
      // and spend the next attempt on the revised prompt.
      lastError = err instanceof Error ? err : new Error(errorMessage(err))
      onEvent?.({ type: 'editFailed', attempt, message: errorMessage(err).slice(0, 300) })
      if (isFatalError(err)) {
        if (candidates.length === 0) throw err
        break
      }
      if (attempt >= maxAttempts) break
      try {
        prompt = await revisePromptAfterError(params, prompt, errorMessage(err))
      } catch (reviseErr) {
        if (isAbortError(reviseErr, signal)) throw reviseErr
        // Keep the same prompt for the next attempt (e.g. transient
        // chat errors); the edit may still succeed on a retry.
      }
      continue
    }
    onResult?.(blob)

    throwIfAborted(signal)
    onEvent?.({ type: 'evaluating', attempt })
    // A failed review is retried once: a one-off unreadable reply or a
    // transient chat hiccup must not end the run. If it still fails,
    // keep the attempt unscored and continue with the same prompt —
    // the attempt budget, not one bad review, ends the loop.
    let verdict: Verdict | null = null
    for (let reviewTry = 0; reviewTry < 2 && !verdict; reviewTry++) {
      try {
        const resultDataUrl = await blobToDataUrl(blob)
        verdict = await evaluateEdit(params, prompt, resultDataUrl)
      } catch (err) {
        if (isAbortError(err, signal)) throw err
        if (reviewTry === 0) continue
        onEvent?.({ type: 'reviewFailed', attempt })
      }
    }
    if (verdict) {
      onEvent?.({ type: 'verdict', attempt, score: verdict.score, pass: verdict.pass, issues: verdict.issues })
      candidates.push({ attempt, blob, score: verdict.score })
      if (verdict.pass || verdict.score >= passScore) break
      if (attempt >= maxAttempts || !verdict.nextPrompt) break
      prompt = verdict.nextPrompt
    } else {
      candidates.push({ attempt, blob, score: -1 })
      if (attempt >= maxAttempts) break
    }
  }
  if (candidates.length === 0) throw lastError ?? new Error('The agent produced no image')
  const best = candidates.reduce((a, b) => (b.score > a.score ? b : a))
  onEvent?.({ type: 'best', attempt: best.attempt, score: best.score })
  // Show the winning attempt as the final result, even when a later
  // attempt scored worse and is what the preview currently shows.
  onResult?.(best.blob)
  return { blob: best.blob, attempts: attemptsUsed, bestAttempt: best.attempt, bestScore: best.score }
}

/** Agent mode for image editing: refine → edit → review → correct. */
export async function runAgentEdit(
  params: AgentEditParams,
): Promise<{ blob: Blob; attempts: number; bestAttempt: number; bestScore: number }> {
  return runAgentLoop({ ...params, mode: 'edit' })
}

/**
 * Agent mode for text-to-image generation (RunPod only): refine the
 * prompt without source images, generate one image per attempt, have
 * the brain review it, and regenerate from a corrected prompt.
 */
export async function runAgentGenerate(
  params: AgentEditParams,
): Promise<{ blob: Blob; attempts: number; bestAttempt: number; bestScore: number }> {
  return runAgentLoop({ ...params, mode: 'generate' })
}
