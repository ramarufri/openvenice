/**
 * Minimal RunPod Serverless client for self-hosted image editing.
 *
 * The user runs their own ComfyUI endpoint (the official RunPod
 * `worker-comfyui` image) on a Network Volume holding the model
 * files. Jobs are submitted to `api.runpod.ai/v2/<endpointId>/run`
 * with the user's RunPod API key; with the endpoint's minimum
 * workers set to 0 it scales to zero, so a worker only starts when
 * a job arrives — nothing runs (or bills) while idle.
 *
 * Because the model runs on the user's own GPU, there is no external
 * content-check layer between the prompt and the model: the open
 * weights are all that answers. Prompts and images go only to the
 * user's own endpoint.
 *
 * The workflow is the standard ComfyUI Qwen Image Edit graph
 * (API format): the input images are uploaded with the job and
 * referenced by LoadImage nodes; image 1 is the base, the rest are
 * references, mirroring the app's other providers.
 */

// Every RunPod call goes through the app's own /api/runpod relay
// (api/runpod.ts, a Vercel Function): browsers cannot call RunPod's
// APIs directly from this site — the requests fail with "Failed to
// fetch" before reaching RunPod. `job` paths go to the job API
// (api.runpod.ai/v2), `mgmt` paths to the REST v2 serverless API.
const RELAY = '/api/runpod'
const jobUrl = (path: string) => `${RELAY}?kind=job&path=${encodeURIComponent(path)}`
const mgmtUrl = (path = '') => `${RELAY}?kind=mgmt&path=${encodeURIComponent(path)}`
const POLL_INTERVAL_MS = 5000
// A cold worker has to start the container AND load the model, which
// can take minutes; warm edits are seconds. 15 minutes matches the
// fal client's budget for the same reason.
const POLL_TIMEOUT_MS = 900_000

export interface RunPodEditModel {
  value: string
  label: string
  /** Workflow family: all remaining presets are Qwen-Image 2.1. */
  family: 'qwen21'
  /** UNET filename as it must exist on the endpoint's volume. */
  unet: string
  /** Text encoder filename. */
  clip?: string
  /** VAE filename. */
  vae?: string
  /** Optional LoRA stacked on the UNET (qwen21 Turbo). */
  lora?: string
  steps?: number
  cfg?: number
}

// First entry is the default preset. Warm 1024x1024 execution measured
// 2026-12-11/12: BF16 4-step 8.16s, FP8 4-step 7.78s, BF16 8-step 9.37s,
// FP8 8-step 8.84s. BF16 4-step is the default: faster than the previous
// FP8 8-step default at full precision; FP8 4-step is fastest but quantized.
export const RUNPOD_EDIT_MODELS: RunPodEditModel[] = [
  {
    value: 'qwen-image-2.1-omni-bf16-turbo-4step',
    label: 'Qwen Image 2.1 UC Omni BF16 Turbo 4-step',
    family: 'qwen21',
    unet: 'qwen-image-2.1-step90000-BF16.safetensors',
    clip: 'qwen3vl_8b_int8_convrot.safetensors',
    vae: 'qwen_image_2.1_vae_bf16.safetensors',
    lora: 'chatrlabs-omni-turbo-4step-fp32.safetensors',
    steps: 4,
    cfg: 1,
  },
  {
    value: 'qwen-image-2.1-omni-turbo-4step',
    label: 'Qwen Image 2.1 UC Omni Turbo 4-step (fp8)',
    family: 'qwen21',
    unet: 'qwen-image-2.1-step90000-FP8-comfy.safetensors',
    clip: 'qwen3vl_8b_int8_convrot.safetensors',
    vae: 'qwen_image_2.1_vae_bf16.safetensors',
    lora: 'chatrlabs-omni-turbo-4step-fp32.safetensors',
    steps: 4,
    cfg: 1,
  },
  {
    value: 'qwen-image-2.1-omni-bf16-turbo',
    label: 'Qwen Image 2.1 UC Omni BF16 Turbo (8 steps)',
    family: 'qwen21',
    unet: 'qwen-image-2.1-step90000-BF16.safetensors',
    clip: 'qwen3vl_8b_int8_convrot.safetensors',
    vae: 'qwen_image_2.1_vae_bf16.safetensors',
    lora: 'chatrlabs-omni-turbo-8step-fp32.safetensors',
    steps: 8,
    cfg: 1,
  },
  {
    value: 'qwen-image-2.1-omni-turbo',
    label: 'Qwen Image 2.1 UC Omni Turbo (fp8, 8 steps)',
    family: 'qwen21',
    unet: 'qwen-image-2.1-step90000-FP8-comfy.safetensors',
    clip: 'qwen3vl_8b_int8_convrot.safetensors',
    vae: 'qwen_image_2.1_vae_bf16.safetensors',
    lora: 'chatrlabs-omni-turbo-8step-fp32.safetensors',
    steps: 8,
    cfg: 1,
  },
  {
    value: 'qwen-image-2.1-omni-bf16',
    label: 'Qwen Image 2.1 UC Omni BF16 (35 steps)',
    family: 'qwen21',
    unet: 'qwen-image-2.1-step90000-BF16.safetensors',
    clip: 'qwen3vl_8b_int8_convrot.safetensors',
    vae: 'qwen_image_2.1_vae_bf16.safetensors',
    steps: 35,
    cfg: 5,
  },
  {
    value: 'qwen-image-2.1-omni',
    label: 'Qwen Image 2.1 UC Omni (fp8, 35 steps)',
    family: 'qwen21',
    unet: 'qwen-image-2.1-step90000-FP8-comfy.safetensors',
    clip: 'qwen3vl_8b_int8_convrot.safetensors',
    vae: 'qwen_image_2.1_vae_bf16.safetensors',
    steps: 35,
    cfg: 5,
  },
]

/**
 * Known LoRAs on the volume, used for suggestions and for the author's
 * recommended sampling when "Auto" is selected. Any other file in
 * models/loras can be added by name in the settings.
 */
export interface RunPodLoraPreset {
  file: string
  label: string
  defaultStrength: number
  sampler?: string
  scheduler?: string
}

export const RUNPOD_LORA_PRESETS: RunPodLoraPreset[] = [
  {
    // "NSFW LORA | Qwen Image 2.1" v2.0 by TheseAlpacas (Civitai model
    // 2958918, version 3357315); author recommends 0.8, er_sde + beta.
    file: 'NSFW_Qwen_by_TheseAlpacas_V2.safetensors',
    label: 'TheseAlpacas V2',
    defaultStrength: 0.8,
    sampler: 'er_sde',
    scheduler: 'beta',
  },
]

/** A user-defined LoRA row (kept in this browser). */
export interface CustomLora {
  id: string
  /** File name under models/loras on the volume (subfolders allowed). */
  file: string
  strength: number
  enabled: boolean
}

/** A LoRA as it goes into a workflow. */
export interface ActiveLora {
  file: string
  strength: number
  sampler?: string
  scheduler?: string
}

const CUSTOM_LORA_KEY = 'runpod-custom-loras'
/** Storage of the earlier fixed TheseAlpacas toggle, migrated once. */
const LEGACY_EXTRA_LORA_KEY = 'runpod-extra-loras'
export const LORA_STRENGTH_MIN = -2
export const LORA_STRENGTH_MAX = 2

function clampStrength(n: number): number {
  if (!Number.isFinite(n)) return 1
  return Math.min(LORA_STRENGTH_MAX, Math.max(LORA_STRENGTH_MIN, Math.round(n * 100) / 100))
}

/**
 * Whether `file` is a usable LoRA name: a .safetensors file under
 * models/loras, optionally in subfolders, with no absolute path or "..".
 */
export function isValidLoraFile(file: string): boolean {
  const f = file.trim()
  if (!/\.safetensors$/i.test(f)) return false
  if (f.startsWith('/') || f.includes('\\')) return false
  return f.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

function newLoraId(): string {
  return Math.random().toString(36).slice(2, 10)
}

/** A new enabled row; a known file starts at its recommended strength. */
export function makeCustomLora(file = ''): CustomLora {
  const preset = RUNPOD_LORA_PRESETS.find((p) => p.file === file)
  return { id: newLoraId(), file, strength: clampStrength(preset?.defaultStrength ?? 1), enabled: true }
}

function normalizeLoras(list: unknown): CustomLora[] {
  if (!Array.isArray(list)) return []
  return list
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
    .map((r) => ({
      id: typeof r.id === 'string' && r.id ? r.id : newLoraId(),
      file: typeof r.file === 'string' ? r.file : '',
      strength: clampStrength(typeof r.strength === 'number' ? r.strength : 1),
      enabled: r.enabled === true,
    }))
}

/** The user's LoRA list. First use seeds it from the old fixed toggle. */
export function getCustomLoras(): CustomLora[] {
  try {
    const raw = localStorage.getItem(CUSTOM_LORA_KEY)
    if (raw !== null) return normalizeLoras(JSON.parse(raw))
    const legacy = JSON.parse(localStorage.getItem(LEGACY_EXTRA_LORA_KEY) ?? '{}') as Record<string, { enabled?: boolean; strength?: number }>
    const old = legacy['thesealpacas-v2'] ?? {}
    const preset = RUNPOD_LORA_PRESETS[0]
    const seeded: CustomLora[] = [{
      ...makeCustomLora(preset.file),
      enabled: old.enabled === true,
      strength: clampStrength(typeof old.strength === 'number' ? old.strength : preset.defaultStrength),
    }]
    localStorage.setItem(CUSTOM_LORA_KEY, JSON.stringify(seeded))
    return seeded
  } catch {
    return []
  }
}

export function setCustomLoras(list: CustomLora[]): CustomLora[] {
  const normalized = normalizeLoras(list)
  try { localStorage.setItem(CUSTOM_LORA_KEY, JSON.stringify(normalized)) } catch { /* noop */ }
  return normalized
}

/** Enabled rows with a valid file and non-zero strength, in list order. */
export function activeExtraLoras(): ActiveLora[] {
  return getCustomLoras()
    .filter((l) => l.enabled && l.strength !== 0 && isValidLoraFile(l.file))
    .map((l) => {
      const file = l.file.trim()
      const preset = RUNPOD_LORA_PRESETS.find((p) => p.file === file)
      return { file, strength: l.strength, sampler: preset?.sampler, scheduler: preset?.scheduler }
    })
}

/** Sampler/scheduler names offered in the settings (ComfyUI KSampler). */
export const RUNPOD_SAMPLERS = ['euler', 'euler_ancestral', 'er_sde', 'res_multistep', 'dpmpp_2m', 'dpmpp_2m_sde', 'dpmpp_sde', 'uni_pc', 'ddim', 'lcm']
export const RUNPOD_SCHEDULERS = ['simple', 'beta', 'normal', 'karras', 'exponential', 'sgm_uniform', 'linear_quadratic', 'kl_optimal']

/** Sampling overrides; 'auto' / null means the model or LoRA default. */
export interface RunpodSampling {
  sampler: string
  scheduler: string
  steps: number | null
  cfg: number | null
}

const SAMPLING_KEY = 'runpod-sampling'
export const AUTO_SAMPLING: RunpodSampling = { sampler: 'auto', scheduler: 'auto', steps: null, cfg: null }

export function getRunpodSampling(): RunpodSampling {
  try {
    const s = JSON.parse(localStorage.getItem(SAMPLING_KEY) ?? '{}') as Partial<RunpodSampling>
    return {
      sampler: typeof s.sampler === 'string' && (s.sampler === 'auto' || RUNPOD_SAMPLERS.includes(s.sampler)) ? s.sampler : 'auto',
      scheduler: typeof s.scheduler === 'string' && (s.scheduler === 'auto' || RUNPOD_SCHEDULERS.includes(s.scheduler)) ? s.scheduler : 'auto',
      steps: typeof s.steps === 'number' && s.steps >= 1 && s.steps <= 100 ? Math.round(s.steps) : null,
      cfg: typeof s.cfg === 'number' && s.cfg >= 0 && s.cfg <= 20 ? Math.round(s.cfg * 10) / 10 : null,
    }
  } catch {
    return { ...AUTO_SAMPLING }
  }
}

export function setRunpodSampling(next: RunpodSampling): RunpodSampling {
  try { localStorage.setItem(SAMPLING_KEY, JSON.stringify(next)) } catch { /* noop */ }
  return getRunpodSampling()
}

/**
 * Final sampler, scheduler, steps and cfg for a job. Auto keeps the Turbo
 * model on euler/simple; on the 35-step models it follows the first enabled
 * preset LoRA's recommendation, else euler/simple. Explicit choices win.
 */
export function resolveSampling(
  model: RunPodEditModel,
  loras: ActiveLora[],
  sampling: RunpodSampling,
  defaultSteps: number,
): { sampler: string; scheduler: string; steps: number; cfg: number } {
  const recommended = model.lora ? undefined : loras.find((l) => l.sampler)
  return {
    sampler: sampling.sampler !== 'auto' ? sampling.sampler : recommended?.sampler ?? 'euler',
    scheduler: sampling.scheduler !== 'auto' ? sampling.scheduler : recommended?.scheduler ?? 'simple',
    steps: sampling.steps ?? defaultSteps,
    cfg: sampling.cfg ?? model.cfg ?? 5,
  }
}

export interface RunPodEditRequest {
  apiKey: string
  endpointId: string
  prompt: string
  /** Source images as data URLs; the first is the base image. */
  images: string[]
  /** Model preset value from RUNPOD_EDIT_MODELS (defaults to the first). */
  model?: string
}

export interface RunPodGenerateRequest {
  apiKey: string
  endpointId: string
  prompt: string
  negativePrompt?: string
  /** Model preset value from RUNPOD_EDIT_MODELS (qwen21 family only; defaults to the first). */
  model?: string
  width: number
  height: number
  /** Number of images in one job (EmptyLatentImage batch_size). */
  variants: number
  steps: number
}

type Workflow = Record<string, { class_type: string; inputs: Record<string, unknown> }>

/**
 * Builds the ComfyUI (API format) Qwen-Image 2.1 workflow, following
 * the model vendor's example graph: TextEncodeQwenImage21 takes the
 * prompt, a negative prompt, the VAE, and the reference images (each
 * LoadImage re-joined with its alpha), and returns positive/negative
 * conditioning plus an empty 64-channel latent sized to the first
 * reference (sampling at any other size shifts the edit). The images
 * go in through the node's dynamic `images` group, which the API
 * format addresses with dotted keys (`images.image_1`, like the math
 * node's `values.a`). Needs ComfyUI >= 0.37 on the worker; verified on
 * 0.47.4 (worker/README.md).
 */
export function buildQwen21Workflow(
  prompt: string,
  imageNames: string[],
  model: RunPodEditModel,
  extraLoras: ActiveLora[] = [],
  sampling: RunpodSampling = AUTO_SAMPLING,
): Workflow {
  const wf: Workflow = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: model.unet, weight_dtype: 'default' } },
    '3': { class_type: 'CLIPLoader', inputs: { clip_name: model.clip ?? '', type: 'qwen_image', device: 'default' } },
    '4': { class_type: 'VAELoader', inputs: { vae_name: model.vae ?? '' } },
  }
  let modelRef: [string, number] = ['1', 0]
  if (model.lora) {
    wf['2'] = { class_type: 'LoraLoaderModelOnly', inputs: { model: modelRef, lora_name: model.lora, strength_model: 1 } }
    modelRef = ['2', 0]
  }
  // User LoRAs chain after the Turbo LoRA (node ids 100, 101, …, clear
  // of the fixed graph's ids).
  extraLoras.forEach(({ file, strength }, i) => {
    const id = String(100 + i)
    wf[id] = { class_type: 'LoraLoaderModelOnly', inputs: { model: modelRef, lora_name: file, strength_model: strength } }
    modelRef = [id, 0]
  })
  const encodeInputs: Record<string, unknown> = {
    clip: ['3', 0],
    vae: ['4', 0],
    prompt,
    negative_prompt: '',
    resolution: 1024,
  }
  imageNames.forEach((name, i) => {
    const loadId = String(10 + i * 2)
    const joinId = String(11 + i * 2)
    wf[loadId] = { class_type: 'LoadImage', inputs: { image: name } }
    wf[joinId] = { class_type: 'JoinImageWithAlpha', inputs: { image: [loadId, 0], alpha: [loadId, 1] } }
    encodeInputs[`images.image_${i + 1}`] = [joinId, 0]
  })
  wf['20'] = { class_type: 'TextEncodeQwenImage21', inputs: encodeInputs }
  wf['30'] = { class_type: 'GetImageSize', inputs: { image: ['10', 0] } }
  wf['31'] = {
    class_type: 'ComfyMathExpression',
    inputs: {
      expression: 'max(256, 32 * round(sqrt(1048576 * min(4, max(0.25, a / b))) / 32))',
      'values.a': ['30', 0],
      'values.b': ['30', 1],
    },
  }
  wf['32'] = {
    class_type: 'ComfyMathExpression',
    inputs: {
      expression: 'max(256, 32 * round(sqrt(1048576 / min(4, max(0.25, a / b))) / 32))',
      'values.a': ['30', 0],
      'values.b': ['30', 1],
    },
  }
  wf['33'] = {
    class_type: 'ModelSamplingFlux',
    inputs: { model: modelRef, max_shift: 0.6935483870967742, base_shift: 0.5, width: ['31', 1], height: ['32', 1] },
  }
  wf['35'] = {
    class_type: 'KSampler',
    inputs: {
      model: ['33', 0],
      seed: Math.floor(Math.random() * 2 ** 31),
      ...(() => {
        const r = resolveSampling(model, extraLoras, sampling, model.steps ?? 35)
        return { steps: r.steps, cfg: r.cfg, sampler_name: r.sampler, scheduler: r.scheduler }
      })(),
      positive: ['20', 0],
      negative: ['20', 1],
      latent_image: ['20', 2],
      denoise: 1,
    },
  }
  wf['36'] = { class_type: 'VAEDecode', inputs: { samples: ['35', 0], vae: ['4', 0] } }
  wf['37'] = { class_type: 'SaveImage', inputs: { images: ['36', 0], filename_prefix: 'openvenice_edit' } }
  return wf
}

/**
 * Builds the ComfyUI (API format) Qwen-Image 2.1 text-to-image workflow,
 * following the model vendor's t2i example graph: TextEncodeQwenImage21
 * takes the prompt, a negative prompt and the VAE with no reference
 * images, and the KSampler latent comes from an EmptyLatentImage sized
 * to the requested output (the encode node's own latent is for edits).
 * Verified end-to-end on the worker (2026-12-12): one job with
 * batch_size 2 returned two images. Needs ComfyUI >= 0.37; verified
 * on 0.47.4 (worker/README.md).
 */
export function buildQwen21GenerateWorkflow(
  prompt: string,
  negativePrompt: string,
  model: RunPodEditModel,
  width: number,
  height: number,
  batchSize: number,
  steps: number,
  extraLoras: ActiveLora[] = [],
  sampling: RunpodSampling = AUTO_SAMPLING,
): Workflow {
  const wf: Workflow = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: model.unet, weight_dtype: 'default' } },
    '3': { class_type: 'CLIPLoader', inputs: { clip_name: model.clip ?? '', type: 'qwen_image', device: 'default' } },
    '4': { class_type: 'VAELoader', inputs: { vae_name: model.vae ?? '' } },
  }
  let modelRef: [string, number] = ['1', 0]
  if (model.lora) {
    wf['2'] = { class_type: 'LoraLoaderModelOnly', inputs: { model: modelRef, lora_name: model.lora, strength_model: 1 } }
    modelRef = ['2', 0]
  }
  // User LoRAs chain after the Turbo LoRA (node ids 100, 101, …, clear
  // of the fixed graph's ids).
  extraLoras.forEach(({ file, strength }, i) => {
    const id = String(100 + i)
    wf[id] = { class_type: 'LoraLoaderModelOnly', inputs: { model: modelRef, lora_name: file, strength_model: strength } }
    modelRef = [id, 0]
  })
  wf['20'] = {
    class_type: 'TextEncodeQwenImage21',
    inputs: { clip: ['3', 0], vae: ['4', 0], prompt, negative_prompt: negativePrompt, resolution: 1024 },
  }
  wf['30'] = { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: batchSize } }
  wf['33'] = {
    class_type: 'ModelSamplingFlux',
    inputs: { model: modelRef, max_shift: 0.6935483870967742, base_shift: 0.5, width, height },
  }
  wf['35'] = {
    class_type: 'KSampler',
    inputs: {
      model: ['33', 0],
      seed: Math.floor(Math.random() * 2 ** 31),
      ...(() => {
        // The Generate tab's own steps control is the default here; an
        // explicit steps override in the sampling settings still wins.
        const r = resolveSampling(model, extraLoras, sampling, steps)
        return { steps: r.steps, cfg: r.cfg, sampler_name: r.sampler, scheduler: r.scheduler }
      })(),
      positive: ['20', 0],
      negative: ['20', 1],
      latent_image: ['30', 0],
      denoise: 1,
    },
  }
  wf['36'] = { class_type: 'VAEDecode', inputs: { samples: ['35', 0], vae: ['4', 0] } }
  wf['37'] = { class_type: 'SaveImage', inputs: { images: ['36', 0], filename_prefix: 'openvenice_generate' } }
  return wf
}

/** Longest side for images sent to RunPod (the encoders work at ~1 MP). */
const RUNPOD_MAX_DIMENSION = 1536
/** Per-image data-URL ceiling, so up to 3 images fit the relay's 4.5 MB body. */
const RUNPOD_MAX_DATA_URL = 1_300_000

/**
 * Re-encodes an image data URL to at most RUNPOD_MAX_DIMENSION px and
 * RUNPOD_MAX_DATA_URL characters. WebP keeps transparency (the 2.1
 * workflow joins each image with its alpha); quality steps down until
 * it fits. Small images pass through untouched.
 */
async function shrinkForRunpod(dataUrl: string): Promise<string> {
  const img = new Image()
  img.src = dataUrl
  await img.decode()
  const longest = Math.max(img.naturalWidth, img.naturalHeight)
  if (longest <= RUNPOD_MAX_DIMENSION && dataUrl.length <= RUNPOD_MAX_DATA_URL) return dataUrl
  const scale = Math.min(1, RUNPOD_MAX_DIMENSION / longest)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return dataUrl
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  let out = dataUrl
  for (const quality of [0.92, 0.85, 0.75, 0.65, 0.5]) {
    out = canvas.toDataURL('image/webp', quality)
    if (!out.startsWith('data:image/webp')) out = canvas.toDataURL('image/jpeg', quality)
    if (out.length <= RUNPOD_MAX_DATA_URL) break
  }
  return out
}

function dataUrlParts(dataUrl: string, index: number): { name: string; image: string } {
  const match = dataUrl.match(/^data:image\/([a-z0-9]+);base64,(.*)$/i)
  if (!match) throw new Error('Source image is not a base64 data URL')
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1]
  return { name: `openvenice_input_${index + 1}.${ext}`, image: match[2] }
}

async function runpodError(res: Response): Promise<Error> {
  let message = `RunPod request failed (HTTP ${res.status})`
  try {
    const body = (await res.json()) as { error?: string; detail?: string }
    if (body.error) message = `RunPod: ${body.error}`
    else if (body.detail) message = `RunPod: ${body.detail}`
  } catch { /* keep the status-based message */ }
  return new Error(message)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** HTTP statuses worth retrying while polling (rate limit, relay/upstream hiccups). */
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504])

/**
 * Waits for the next poll, but wakes early when the page becomes visible
 * again, so a phone that was locked mid-job picks the result up at once.
 */
function waitForNextPoll(ms: number): Promise<void> {
  if (typeof document === 'undefined') return sleep(ms) as Promise<void>
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
      resolve()
    }
    const onVisible = () => { if (document.visibilityState === 'visible') done() }
    const timer = setTimeout(done, ms)
    document.addEventListener('visibilitychange', onVisible)
  })
}

function base64ToBlob(base64: string, mime = 'image/png'): Blob {
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

interface JobOutputImage {
  filename?: string
  type?: string
  data?: string
}

/* ------------------------------------------------------------------ */
/* Auto-managed endpoints                                              */
/*                                                                     */
/* A freshly created endpoint keeps a warm worker for a while even   */
/* at min-workers 0, so leaving one standing bills by the hour. The  */
/* managed flow instead creates a temporary endpoint from the saved  */
/* template on first use, reuses it while edits keep coming, and     */
/* deletes it after an idle timeout (or on demand). The endpoint id  */
/* is kept in localStorage so a leftover from a crashed/closed tab   */
/* can be cleaned up on the next launch.                             */
/* ------------------------------------------------------------------ */

/**
 * Serverless template on the user's RunPod account: the worker image
 * built by .github/workflows/worker-image.yml (worker-comfyui with
 * ComfyUI 0.47.4, needed for Qwen-Image 2.1).
 */
export const RUNPOD_TEMPLATE_ID = '5jh3qn0i48'
/** Network Volume holding the model files. */
export const RUNPOD_VOLUME_ID = 'zxcxr6jmzi'
export const RUNPOD_DATACENTER_ID = 'EU-RO-1'
/**
 * Serverless GPU pools the worker may run on (24 GB+ cards present in
 * the volume's data center): RTX 4090, RTX PRO 4500 Blackwell (32 GB)
 * and the 24 GB Ampere pool (L4 there). Pinning only ADA_24 left
 * workers THROTTLED waiting for a 4090.
 */
export const RUNPOD_GPU_POOLS = ['ADA_24', 'BLACKWELL_32', 'AMPERE_24']

/** Lowest host CUDA version the worker image (cu130 torch) runs on. */
export const RUNPOD_MIN_CUDA = '13.0'

const MANAGED_STORAGE_KEY = 'runpod-managed-endpoint'
const MANAGED_CONFIG_KEY = 'runpod-managed-config'
export const DEFAULT_MANAGED_IDLE_MINUTES = 10

interface StoredManagedEndpoint {
  endpointId: string
  createdAt: number
  lastUsedAt: number
}

function readManagedEndpoint(): StoredManagedEndpoint | null {
  try {
    const raw = localStorage.getItem(MANAGED_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as StoredManagedEndpoint
    return parsed.endpointId ? parsed : null
  } catch { return null }
}

function writeManagedEndpoint(entry: StoredManagedEndpoint | null) {
  try {
    if (entry) localStorage.setItem(MANAGED_STORAGE_KEY, JSON.stringify(entry))
    else localStorage.removeItem(MANAGED_STORAGE_KEY)
  } catch { /* storage unavailable: managed flow degrades to per-call create */ }
}

export function getManagedIdleMinutes(): number {
  try {
    const raw = localStorage.getItem(MANAGED_CONFIG_KEY)
    const n = raw ? (JSON.parse(raw) as { idleMinutes?: number }).idleMinutes : undefined
    return typeof n === 'number' && n >= 1 && n <= 240 ? n : DEFAULT_MANAGED_IDLE_MINUTES
  } catch { return DEFAULT_MANAGED_IDLE_MINUTES }
}

export function setManagedIdleMinutes(minutes: number) {
  const clamped = Math.min(240, Math.max(1, Math.floor(minutes) || DEFAULT_MANAGED_IDLE_MINUTES))
  try { localStorage.setItem(MANAGED_CONFIG_KEY, JSON.stringify({ idleMinutes: clamped })) } catch { /* noop */ }
  // Re-arm the timer for a live session with the new budget.
  if (idleTimer && lastApiKey) scheduleManagedDeletion(lastApiKey)
}

async function mgmtError(res: Response): Promise<Error> {
  let message = `RunPod management request failed (HTTP ${res.status})`
  try {
    const body = (await res.json()) as { detail?: string; title?: string; error?: string }
    if (body.detail) message = `RunPod: ${body.detail}`
    else if (body.error) message = `RunPod: ${body.error}`
  } catch { /* keep the status-based message */ }
  return new Error(message)
}

/** Creates a temporary endpoint from the saved template. */
export async function createRunpodEndpoint(apiKey: string): Promise<string> {
  const res = await fetch(mgmtUrl(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'QUEUE',
      name: 'openvenice-comfyui',
      templateId: RUNPOD_TEMPLATE_ID,
      scaling: { type: 'QUEUE_DELAY', queueDelay: 4 },
      // max 2: with a single data center, a second worker slot lets the
      // scaler pick up another free GPU instead of queueing behind one.
      // Idle slots cost nothing since min stays 0.
      workers: { min: 0, max: 2, idleTimeout: 60 },
      // FlashBoot keeps a recently stopped worker warm for fast restarts (free).
      flashboot: 'FLASHBOOT',
      // The worker image uses a CUDA 13 (cu130) torch build, which needs a
      // host driver >= 580; older hosts would fail CUDA init at startup.
      gpu: { pools: RUNPOD_GPU_POOLS, count: 1, minCudaVersion: RUNPOD_MIN_CUDA },
      mounts: { network: [{ volumeId: RUNPOD_VOLUME_ID }] },
      dataCenterIds: [RUNPOD_DATACENTER_ID],
    }),
  })
  if (!res.ok) throw await mgmtError(res)
  const body = (await res.json()) as { id?: string }
  if (!body.id) throw new Error('RunPod did not return an endpoint id')
  return body.id
}

/** Deletes an endpoint; resolves false instead of throwing on failure. */
export async function deleteRunpodEndpoint(apiKey: string, endpointId: string, keepalive = false): Promise<boolean> {
  try {
    const res = await fetch(mgmtUrl(`/${endpointId}`), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey}` },
      keepalive,
    })
    return res.ok || res.status === 404
  } catch { return false }
}

let idleTimer: ReturnType<typeof setTimeout> | null = null
let lastApiKey: string | null = null
let ensureInFlight: Promise<string> | null = null
let deletionListener: ((endpointId: string) => void) | null = null

/** Notified when a managed endpoint is deleted outside the UI's own actions. */
export function setManagedDeletionListener(fn: ((endpointId: string) => void) | null) {
  deletionListener = fn
}

function scheduleManagedDeletion(apiKey: string) {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    void deleteManagedEndpoint(apiKey)
  }, getManagedIdleMinutes() * 60_000)
}

/**
 * Returns the live managed endpoint id, creating the endpoint on
 * first use. Every call counts as activity and re-arms the idle
 * auto-delete timer.
 */
export async function ensureManagedEndpoint(apiKey: string): Promise<string> {
  lastApiKey = apiKey
  const stored = readManagedEndpoint()
  if (stored) {
    writeManagedEndpoint({ ...stored, lastUsedAt: Date.now() })
    scheduleManagedDeletion(apiKey)
    return stored.endpointId
  }
  if (!ensureInFlight) {
    ensureInFlight = (async () => {
      const endpointId = await createRunpodEndpoint(apiKey)
      const now = Date.now()
      writeManagedEndpoint({ endpointId, createdAt: now, lastUsedAt: now })
      scheduleManagedDeletion(apiKey)
      return endpointId
    })().finally(() => { ensureInFlight = null })
  }
  return ensureInFlight
}

/** Deletes the managed endpoint now (idle timer, manual End, cleanup). */
export async function deleteManagedEndpoint(apiKey: string, keepalive = false): Promise<void> {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
  const stored = readManagedEndpoint()
  if (!stored) return
  writeManagedEndpoint(null)
  const ok = await deleteRunpodEndpoint(apiKey, stored.endpointId, keepalive)
  if (ok) deletionListener?.(stored.endpointId)
  else if (!keepalive) {
    // Deletion failed (offline?): keep the record so the next launch
    // cleanup can retry instead of leaking the endpoint silently.
    writeManagedEndpoint(stored)
  }
}

/**
 * Deletes a leftover managed endpoint whose idle budget already
 * expired while the app was closed. Returns true when one was cleaned.
 */
export async function cleanupStaleManagedEndpoint(apiKey: string): Promise<boolean> {
  lastApiKey = apiKey
  const stored = readManagedEndpoint()
  if (!stored) return false
  if (Date.now() - stored.lastUsedAt < getManagedIdleMinutes() * 60_000) return false
  await deleteManagedEndpoint(apiKey)
  return readManagedEndpoint() === null
}

// Note: there is deliberately no tab-close deletion. A closed tab's
// endpoint goes stale after the idle budget and is removed by
// cleanupStaleManagedEndpoint on the next launch; deleting eagerly on
// pagehide would also kill endpoints the user still counts as live
// when the delete itself races the unload and cannot be confirmed.

/**
 * Submits a ComfyUI workflow job to the user's RunPod Serverless
 * endpoint and resolves with every result image as a Blob.
 */
async function runJob(
  apiKey: string,
  endpointId: string,
  workflow: Workflow,
  uploads: { name: string; image: string }[] = [],
  kind: 'edit' | 'generate' = 'edit',
): Promise<Blob[]> {
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }

  const submitRes = await fetch(jobUrl(`/${endpointId}/run`), {
    method: 'POST',
    headers,
    body: JSON.stringify({ input: { workflow, images: uploads } }),
  })
  if (!submitRes.ok) throw await runpodError(submitRes)
  const submitted = (await submitRes.json()) as { id?: string }
  if (!submitted.id) throw new Error('RunPod did not return a job id')

  const deadline = Date.now() + POLL_TIMEOUT_MS
  let lastStatus = 'IN_QUEUE'
  for (;;) {
    // A status check that fails in transit (phone screen off, app in the
    // background, network switch) must not abandon the job: it keeps
    // running on RunPod and its result is kept for 30 minutes. Treat
    // network errors and transient HTTP errors as "check again".
    let job: { status?: string; error?: string; output?: { images?: JobOutputImage[] } }
    try {
      const statusRes = await fetch(jobUrl(`/${endpointId}/status/${submitted.id}`), { headers })
      if (!statusRes.ok) {
        if (TRANSIENT_STATUS.has(statusRes.status) && Date.now() <= deadline) {
          await waitForNextPoll(POLL_INTERVAL_MS)
          continue
        }
        throw await runpodError(statusRes)
      }
      job = await statusRes.json()
    } catch (err) {
      if (err instanceof TypeError && Date.now() <= deadline) {
        await waitForNextPoll(POLL_INTERVAL_MS)
        continue
      }
      throw err
    }
    if (job.status) lastStatus = job.status
    if (job.status === 'COMPLETED') {
      const images = (job.output?.images ?? []).filter((img) => img?.data)
      if (images.length === 0) throw new Error('RunPod returned no image (check the endpoint logs and model files)')
      return Promise.all(images.map(async (image) => {
        if (image.type === 'base64') return base64ToBlob(image.data!)
        // 's3_url' / 'url': data is a downloadable URL.
        const imgRes = await fetch(image.data!)
        if (!imgRes.ok) throw new Error(`Could not download the RunPod result (HTTP ${imgRes.status})`)
        return imgRes.blob()
      }))
    }
    if (job.status === 'FAILED' || job.status === 'CANCELLED' || job.status === 'TIMED_OUT') {
      throw new Error(job.error ? `RunPod job ${job.status.toLowerCase()}: ${job.error}` : `RunPod job ${job.status.toLowerCase()}`)
    }
    if (Date.now() > deadline) {
      throw new Error(`RunPod ${kind} timed out after 15 minutes (last status ${lastStatus}). A cold worker can take minutes to start; check the endpoint in the RunPod console.`)
    }
    await waitForNextPoll(POLL_INTERVAL_MS)
  }
}

/**
 * Submits a Qwen Image Edit job to the user's RunPod Serverless
 * endpoint and resolves with the result as a Blob.
 */
export async function runpodEdit(req: RunPodEditRequest): Promise<Blob> {
  const { apiKey, endpointId, prompt, images } = req
  const model = RUNPOD_EDIT_MODELS.find((m) => m.value === req.model) ?? RUNPOD_EDIT_MODELS[0]
  // Shrink first: the relay's request body is capped at 4.5 MB, and the
  // Qwen encoders resize references to ~1 MP anyway.
  const shrunk = await Promise.all(images.map((img) => shrinkForRunpod(img)))
  const uploads = shrunk.map((img, i) => dataUrlParts(img, i))
  const imageNames = uploads.map((u) => u.name)
  const workflow = buildQwen21Workflow(prompt, imageNames, model, activeExtraLoras(), getRunpodSampling())
  const blobs = await runJob(apiKey, endpointId, workflow, uploads, 'edit')
  return blobs[0]
}

/**
 * Submits a Qwen-Image 2.1 text-to-image job to the user's RunPod
 * Serverless endpoint and resolves with every generated image as a
 * Blob (one per variant, from a single batched job).
 */
export async function runpodGenerate(req: RunPodGenerateRequest): Promise<Blob[]> {
  const { apiKey, endpointId, prompt, negativePrompt, width, height, variants, steps } = req
  const model = RUNPOD_EDIT_MODELS.find((m) => m.value === req.model && m.family === 'qwen21')
    ?? RUNPOD_EDIT_MODELS.find((m) => m.family === 'qwen21')
    ?? RUNPOD_EDIT_MODELS[0]
  const workflow = buildQwen21GenerateWorkflow(
    prompt,
    negativePrompt ?? '',
    model,
    width,
    height,
    Math.max(1, Math.min(4, variants)),
    steps,
    activeExtraLoras(),
    getRunpodSampling(),
  )
  return runJob(apiKey, endpointId, workflow, [], 'generate')
}
