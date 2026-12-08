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

const API_BASE = 'https://api.runpod.ai/v2'
const POLL_INTERVAL_MS = 5000
// A cold worker has to start the container AND load the model, which
// can take minutes; warm edits are seconds. 15 minutes matches the
// fal client's budget for the same reason.
const POLL_TIMEOUT_MS = 900_000

export interface RunPodEditModel {
  value: string
  label: string
  /** UNET filename as it must exist on the endpoint's volume. */
  unet: string
}

export const RUNPOD_EDIT_MODELS: RunPodEditModel[] = [
  { value: 'qwen-image-edit-2509', label: 'Qwen Image Edit 2509 (fp8)', unet: 'qwen_image_edit_2509_fp8_e4m3fn.safetensors' },
  { value: 'qwen-image-edit-2511', label: 'Qwen Image Edit 2511 (fp8)', unet: 'qwen_image_edit_2511_fp8_e4m3fn.safetensors' },
]

const CLIP_NAME = 'qwen_2.5_vl_7b_fp8_scaled.safetensors'
const VAE_NAME = 'qwen_image_vae.safetensors'

export interface RunPodEditRequest {
  apiKey: string
  endpointId: string
  prompt: string
  /** Source images as data URLs; the first is the base image. */
  images: string[]
  /** UNET filename on the endpoint volume (see RUNPOD_EDIT_MODELS). */
  unetName?: string
}

type Workflow = Record<string, { class_type: string; inputs: Record<string, unknown> }>

/** Builds the ComfyUI (API format) Qwen Image Edit workflow. */
export function buildQwenEditWorkflow(prompt: string, imageNames: string[], unetName: string): Workflow {
  const wf: Workflow = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: unetName, weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: CLIP_NAME, type: 'qwen_image', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: VAE_NAME } },
    '4': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 3 } },
  }
  const encodeInputs: Record<string, unknown> = { clip: ['2', 0], prompt, vae: ['3', 0] }
  imageNames.forEach((name, i) => {
    const id = String(10 + i)
    wf[id] = { class_type: 'LoadImage', inputs: { image: name } }
    encodeInputs[`image${i + 1}`] = [id, 0]
  })
  wf['20'] = { class_type: 'TextEncodeQwenImageEditPlus', inputs: encodeInputs }
  wf['21'] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['20', 0] } }
  wf['22'] = { class_type: 'GetImageSize', inputs: { image: ['10', 0] } }
  wf['23'] = { class_type: 'EmptySD3LatentImage', inputs: { width: ['22', 0], height: ['22', 1], batch_size: 1 } }
  wf['24'] = {
    class_type: 'KSampler',
    inputs: {
      model: ['4', 0],
      seed: Math.floor(Math.random() * 2 ** 31),
      steps: 20,
      cfg: 4,
      sampler_name: 'euler',
      scheduler: 'simple',
      positive: ['20', 0],
      negative: ['21', 0],
      latent_image: ['23', 0],
      denoise: 1,
    },
  }
  wf['25'] = { class_type: 'VAEDecode', inputs: { samples: ['24', 0], vae: ['3', 0] } }
  wf['26'] = { class_type: 'SaveImage', inputs: { images: ['25', 0], filename_prefix: 'openvenice_edit' } }
  return wf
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

/**
 * Submits a Qwen Image Edit job to the user's RunPod Serverless
 * endpoint and resolves with the result as a Blob.
 */
export async function runpodEdit(req: RunPodEditRequest): Promise<Blob> {
  const { apiKey, endpointId, prompt, images } = req
  const unetName = req.unetName ?? RUNPOD_EDIT_MODELS[0].unet
  const uploads = images.map((img, i) => dataUrlParts(img, i))
  const workflow = buildQwenEditWorkflow(prompt, uploads.map((u) => u.name), unetName)
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }

  const submitRes = await fetch(`${API_BASE}/${endpointId}/run`, {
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
    const statusRes = await fetch(`${API_BASE}/${endpointId}/status/${submitted.id}`, { headers })
    if (!statusRes.ok) throw await runpodError(statusRes)
    const job = (await statusRes.json()) as {
      status?: string
      error?: string
      output?: { images?: JobOutputImage[] }
    }
    if (job.status) lastStatus = job.status
    if (job.status === 'COMPLETED') {
      const image = job.output?.images?.[0]
      if (!image?.data) throw new Error('RunPod returned no image (check the endpoint logs and model files)')
      if (image.type === 'base64') return base64ToBlob(image.data)
      // 's3_url' / 'url': data is a downloadable URL.
      const imgRes = await fetch(image.data)
      if (!imgRes.ok) throw new Error(`Could not download the RunPod result (HTTP ${imgRes.status})`)
      return imgRes.blob()
    }
    if (job.status === 'FAILED' || job.status === 'CANCELLED' || job.status === 'TIMED_OUT') {
      throw new Error(job.error ? `RunPod job ${job.status.toLowerCase()}: ${job.error}` : `RunPod job ${job.status.toLowerCase()}`)
    }
    if (Date.now() > deadline) {
      throw new Error(`RunPod edit timed out after 15 minutes (last status ${lastStatus}). A cold worker can take minutes to start; check the endpoint in the RunPod console.`)
    }
    await sleep(POLL_INTERVAL_MS)
  }
}
