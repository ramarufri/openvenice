import { useEffect, useRef, useState, useMemo } from 'react'
import { useSettingsStore } from '../../stores/settings-store'
import { useModels } from '../../hooks/use-models'
import { useStyles } from '../../hooks/use-styles'
import { useImageGenerate } from '../../hooks/use-image'
import { useRunPodImageGenerate } from '../../hooks/use-runpod'
import { cleanupStaleManagedEndpoint, deleteManagedEndpoint, getManagedIdleMinutes, RUNPOD_EDIT_MODELS, setManagedDeletionListener, setManagedIdleMinutes } from '../../lib/runpod-client'
import { useAuthStore } from '../../stores/auth-store'
import { runAgentGenerate, type AgentEvent } from '../../lib/prompt-agent'
import { RUNPOD_CHAT_MODEL_LABEL, RUNPOD_CHAT_MODEL_VALUE } from '../../lib/runpod-chat'
import { RunpodLoraSettings } from './runpod-lora-settings'
import { cn } from '../../lib/utils'
import { Select } from '../ui/select'
import { Label, TextArea, PrimaryButton, GhostButton, PillGroup, ErrorText, ExamplePrompts } from '../ui/shared'
import { toast } from '../../stores/toast-store'
import { GenerationView } from '../ui/generation-view'
import type { ImageConstraints } from '../../types/venice'

const IMAGE_EXAMPLES = [
  'A serene mountain lake at golden hour, low fog over the water, painterly',
  'Macro photo of a dewdrop on a spider web, sunrise lighting',
  'Cyberpunk street market at night, neon signs reflecting in puddles',
  'Children\'s book illustration of a fox reading a book under a mushroom',
]

function toImageSrc(b64: string): string {
  if (b64.startsWith('data:')) return b64
  if (b64.startsWith('/9j/')) return `data:image/jpeg;base64,${b64}`
  if (b64.startsWith('iVBOR')) return `data:image/png;base64,${b64}`
  if (b64.startsWith('UklGR')) return `data:image/webp;base64,${b64}`
  return `data:image/png;base64,${b64}`
}

const DEFAULT_SIZES = [
  { value: '0', label: '512' },
  { value: '1', label: '768' },
  { value: '2', label: '1024' },
  { value: '3', label: '1280' },
]
const DEFAULT_SIZE_MAP = [
  { w: 512, h: 512 }, { w: 768, h: 768 }, { w: 1024, h: 1024 }, { w: 1280, h: 1280 },
]

// RunPod generation: text-to-image only supports the Qwen-Image 2.1
// family (the 2509/2511 presets are edit workflows).
const RUNPOD_GENERATE_MODELS = RUNPOD_EDIT_MODELS.filter((m) => m.family === 'qwen21')
const RUNPOD_ASPECTS = [
  { value: '1:1', label: '1:1' },
  { value: '16:9', label: '16:9' },
  { value: '9:16', label: '9:16' },
  { value: '4:3', label: '4:3' },
  { value: '3:4', label: '3:4' },
  { value: '3:2', label: '3:2' },
  { value: '2:3', label: '2:3' },
]

/** Output size for a long side and aspect ratio, rounded to multiples of 32. */
function runpodSize(longSide: number, aspect: string): { w: number; h: number } {
  const [aw, ah] = aspect.split(':').map(Number)
  const ratio = aw / ah
  let w = ratio >= 1 ? longSide : Math.round(longSide * ratio)
  let h = ratio >= 1 ? Math.round(longSide / ratio) : longSide
  w = Math.max(256, Math.round(w / 32) * 32)
  h = Math.max(256, Math.round(h / 32) * 32)
  return { w, h }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('Could not read the generated image'))
    reader.readAsDataURL(blob)
  })
}

export function ImageView() {
  const apiKey = useAuthStore((s) => s.apiKey)
  const runpodApiKey = useAuthStore((s) => s.runpodApiKey)
  const runpodEndpointId = useAuthStore((s) => s.runpodEndpointId)
  const runpodAutoManage = useAuthStore((s) => s.runpodAutoManage)
  const setRunpodApiKey = useAuthStore((s) => s.setRunpodApiKey)
  const setRunpodCredentials = useAuthStore((s) => s.setRunpodCredentials)
  const setRunpodEndpointId = useAuthStore((s) => s.setRunpodEndpointId)
  const setRunpodAutoManage = useAuthStore((s) => s.setRunpodAutoManage)
  const clearRunpodCredentials = useAuthStore((s) => s.clearRunpodCredentials)
  const selectedModel = useSettingsStore((s) => s.selectedModels.image)
  const { data: models } = useModels('image')
  const { data: styles } = useStyles()
  const model = selectedModel || models?.[0]?.id || 'z-image-turbo'

  // Get constraints for the selected model
  const modelData = models?.find((m) => m.id === model)
  const constraints = modelData?.model_spec?.constraints as ImageConstraints | undefined
  const hasAspectRatios = constraints?.aspectRatios && constraints.aspectRatios.length > 0
  const hasResolutions = constraints?.resolutions && constraints.resolutions.length > 0
  const maxSteps = constraints?.steps?.max || 50
  const defaultSteps = constraints?.steps?.default || 20
  const promptLimit = constraints?.promptCharacterLimit || 4096

  const [provider, setProvider] = useState<'venice' | 'runpod'>('venice')
  const isRunpod = provider === 'runpod'
  const [runpodModel, setRunpodModel] = useState(RUNPOD_GENERATE_MODELS[0].value)
  const [runpodKeyInput, setRunpodKeyInput] = useState('')
  const [runpodEndpointInput, setRunpodEndpointInput] = useState('')
  const [runpodIdleInput, setRunpodIdleInput] = useState(() => String(getManagedIdleMinutes()))
  const [runpodAspect, setRunpodAspect] = useState('1:1')
  const hasRunpodCredentials = Boolean(runpodApiKey && (runpodAutoManage || runpodEndpointId))
  const runpodCleanupDone = useRef(false)

  // Clear the saved endpoint id when the managed endpoint is deleted.
  useEffect(() => {
    setManagedDeletionListener((deletedId) => {
      if (useAuthStore.getState().runpodEndpointId === deletedId) setRunpodEndpointId(null)
    })
    return () => setManagedDeletionListener(null)
  }, [setRunpodEndpointId])

  // Clean up a managed endpoint left over from a crashed/closed tab.
  useEffect(() => {
    if (!runpodApiKey || runpodCleanupDone.current) return
    runpodCleanupDone.current = true
    void cleanupStaleManagedEndpoint(runpodApiKey).then((cleaned) => {
      if (cleaned) setRunpodEndpointId(null)
    })
  }, [runpodApiKey, setRunpodEndpointId])

  const [prompt, setPrompt] = useState('')
  const [negativePrompt, setNegativePrompt] = useState('')
  const [sizeIdx, setSizeIdx] = useState('2')
  const [aspectRatio, setAspectRatio] = useState('')
  const [resolution, setResolution] = useState('')
  const [style, setStyle] = useState('')
  const [steps, setSteps] = useState(defaultSteps)

  const handleProviderChange = (v: string) => {
    const next = v as 'venice' | 'runpod'
    setProvider(next)
    if (next === 'runpod') {
      const preset = RUNPOD_GENERATE_MODELS.find((m) => m.value === runpodModel) ?? RUNPOD_GENERATE_MODELS[0]
      setSteps(preset.steps ?? 35)
    } else {
      setSteps(defaultSteps)
    }
  }

  const handleRunpodModelChange = (v: string) => {
    setRunpodModel(v)
    const preset = RUNPOD_GENERATE_MODELS.find((m) => m.value === v) ?? RUNPOD_GENERATE_MODELS[0]
    setSteps(preset.steps ?? 35)
  }
  const [variants, setVariants] = useState(1)
  const [hideWatermark] = useState(true)
  const [images, setImages] = useState<string[]>([])
  const [selectedImage, setSelectedImage] = useState<string | null>(null)

  // Build aspect ratio options from model constraints
  const aspectOptions = useMemo(() => {
    if (!hasAspectRatios) return []
    return [
      { value: '', label: 'Auto' },
      ...constraints!.aspectRatios!.map((a) => ({ value: a, label: a })),
    ]
  }, [constraints, hasAspectRatios])

  // Build resolution options from model constraints (some models support 1K/2K/4K)
  const resolutionOptions = useMemo(() => {
    if (!hasResolutions) return []
    return constraints!.resolutions!.map((r) => ({ value: r, label: r }))
  }, [constraints, hasResolutions])

  const downloadImage = (b64: string, index?: number) => {
    const a = document.createElement('a')
    a.href = toImageSrc(b64)
    a.download = `venice-image${index !== undefined ? `-${index + 1}` : ''}.png`
    a.click()
  }

  const mutation = useImageGenerate()
  const runpodMutation = useRunPodImageGenerate()
  const styleOptions = [{ value: '', label: 'None' }, ...(styles?.map((s) => ({ value: s, label: s })) ?? [])]

  // Agent mode (RunPod generation only): a chat model refines the
  // prompt, generates, reviews the result, and regenerates with a
  // corrected prompt. One image per attempt.
  const chatSelectedModel = useSettingsStore((s) => s.selectedModels['chat'])
  const { data: textModels } = useModels('text')
  const [agentEnabled, setAgentEnabled] = useState(false)
  const [agentModelChoice, setAgentModelChoice] = useState('')
  const [agentAttemptsInput, setAgentAttemptsInput] = useState('')
  const agentMaxAttempts = (() => {
    const n = parseInt(agentAttemptsInput, 10)
    return Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : 3
  })()
  const [agentRunning, setAgentRunning] = useState(false)
  const [agentLog, setAgentLog] = useState<string[]>([])
  const agentAbortRef = useRef<AbortController | null>(null)
  const agentModel = agentModelChoice || chatSelectedModel || ''
  const isRunpodBrain = agentModel === RUNPOD_CHAT_MODEL_VALUE
  const agentModelInfo = textModels?.find((m) => m.id === agentModel)
  const agentVision = isRunpodBrain || agentModelInfo?.model_spec?.capabilities?.supportsVision === true
  const agentModelOptions = [
    { value: RUNPOD_CHAT_MODEL_VALUE, label: RUNPOD_CHAT_MODEL_LABEL },
    ...(textModels ?? []).map((m) => ({ value: m.id, label: m.model_spec?.name || m.id })),
  ]

  const formatAgentEvent = (e: AgentEvent): string | null => {
    switch (e.type) {
      case 'refining': return 'Refining your prompt with the agent model…'
      case 'prompt': return `Attempt ${e.attempt} prompt: ${e.prompt}`
      case 'editing': return `Attempt ${e.attempt}: generating…`
      case 'evaluating': return `Attempt ${e.attempt}: reviewing the result…`
      case 'verdict': return e.pass || e.score >= 85
        ? `Attempt ${e.attempt}: score ${Math.round(e.score)}/100 — passed`
        : `Attempt ${e.attempt}: score ${Math.round(e.score)}/100 — ${e.issues.length > 0 ? e.issues.join('; ') : 'needs another pass'}`
      case 'reviewFailed': return `Attempt ${e.attempt}: the review failed — continuing with the next attempt`
      case 'refineFailed': return 'Prompt refinement failed — using your original prompt as-is'
      case 'editFailed': return `Attempt ${e.attempt}: generation failed (${e.message}) — revising the prompt and continuing`
      case 'best': return e.score >= 0 ? `Best result: attempt ${e.attempt} (score ${Math.round(e.score)}/100)` : 'Best result: the only attempt (unscored)'
      default: return null
    }
  }

  const runAgent = async () => {
    if (!prompt.trim()) return
    if (!isRunpodBrain && !apiKey) { toast.error('Agent mode needs your Venice API key', 'The agent brain is a Venice chat model.'); return }
    if (isRunpodBrain && !runpodApiKey) { toast.error('Add your RunPod API key first', 'The RunPod chat brain runs on your own endpoint.'); return }
    if (!agentModel) { toast.error('Pick an agent model first'); return }
    if (!agentVision) { toast.error('That agent model cannot see images', 'Agent mode reviews the result visually, so pick a vision-capable chat model.'); return }
    const size = DEFAULT_SIZE_MAP[Number(sizeIdx)]
    const { w, h } = runpodSize(size.w, runpodAspect)
    setAgentLog([])
    setAgentRunning(true)
    const ac = new AbortController()
    agentAbortRef.current = ac
    try {
      const { attempts, bestAttempt, bestScore } = await runAgentGenerate({
        agentModel,
        agentProvider: isRunpodBrain ? 'runpod' : 'venice',
        userPrompt: prompt.trim(),
        images: [],
        provider: 'runpod',
        negativePrompt: negativePrompt.trim() || undefined,
        runpodApiKey: runpodApiKey ?? undefined,
        runpodEndpointId: runpodEndpointId ?? undefined,
        runpodAutoManage,
        runpodModel,
        generateWidth: w,
        generateHeight: h,
        generateSteps: steps,
        maxAttempts: agentMaxAttempts,
        promptLimit,
        signal: ac.signal,
        onEvent: (e) => {
          const line = formatAgentEvent(e)
          if (line) setAgentLog((prev) => [...prev, line])
        },
        onResult: async (blob) => {
          const url = await blobToDataUrl(blob)
          // The winning attempt is reported once more at the end, so
          // skip it when it is already in the gallery.
          setImages((prev) => (prev.includes(url) ? prev : [url, ...prev]))
        },
      })
      setAgentLog((prev) => [...prev, bestScore >= 0
        ? `Done — showing attempt ${bestAttempt} (score ${Math.round(bestScore)}/100), the best of ${attempts}.`
        : `Done — final result from attempt ${attempts}.`])
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setAgentLog((prev) => [...prev, 'Stopped.'])
      } else {
        toast.fromError(err, 'Agent generate failed')
      }
    } finally {
      setAgentRunning(false)
      agentAbortRef.current = null
    }
  }

  const handleGenerate = () => {
    if (!prompt.trim()) return
    if (isRunpod && agentEnabled) { void runAgent(); return }
    if (isRunpod) {
      if (!hasRunpodCredentials) return
      const size = DEFAULT_SIZE_MAP[Number(sizeIdx)]
      const { w, h } = runpodSize(size.w, runpodAspect)
      runpodMutation.mutate(
        { prompt: prompt.trim(), negativePrompt: negativePrompt.trim() || undefined, model: runpodModel, width: w, height: h, variants, steps },
        {
          onSuccess: async (blobs) => {
            const newImages = await Promise.all(blobs.map((b) => blobToDataUrl(b)))
            setImages((prev) => [...newImages, ...prev])
          },
        },
      )
      return
    }
    const size = DEFAULT_SIZE_MAP[Number(sizeIdx)]

    const req: Record<string, unknown> = {
      prompt: prompt.trim(),
      negative_prompt: negativePrompt.trim() || undefined,
      model,
      style_preset: style || undefined,
      variants,
      hide_watermark: hideWatermark,
      steps,
    }

    // Use aspect_ratio for models that support it, otherwise use width/height
    if (hasAspectRatios && aspectRatio) {
      req.aspect_ratio = aspectRatio
    } else if (!hasAspectRatios) {
      req.width = size.w
      req.height = size.h
    }

    // Resolution for models that support named resolutions
    if (hasResolutions && resolution) {
      req.resolution = resolution
    }

    mutation.mutate(
      req as unknown as Parameters<typeof mutation.mutate>[0],
      {
        onSuccess: (data) => {
          const newImages = data.images.map((img) => typeof img === 'string' ? img : img.b64_json)
          setImages((prev) => [...newImages, ...prev])
        },
      },
    )
  }

  const controls = (
    <>
      <div>
        <Label>Provider</Label>
        <Select value={provider} onChange={handleProviderChange} options={[{ value: 'venice', label: 'Venice' }, { value: 'runpod', label: 'RunPod (self-hosted)' }]} />
      </div>
      {isRunpod && (
        <>
          <div><Label>Model</Label><Select value={runpodModel} onChange={handleRunpodModelChange} options={RUNPOD_GENERATE_MODELS} searchable /></div>
          <RunpodLoraSettings isTurbo={Boolean(RUNPOD_GENERATE_MODELS.find((m) => m.value === runpodModel)?.lora)} />
          <div className="flex items-center justify-between">
            <Label>Auto-manage endpoint</Label>
            <button
              onClick={() => setRunpodAutoManage(!runpodAutoManage)}
              aria-label="Toggle RunPod auto-manage"
              className={cn(
                'w-8 h-[18px] rounded-full transition-colors relative shrink-0',
                runpodAutoManage ? 'bg-white' : 'bg-white/[0.08]',
              )}
            >
              <div className={cn(
                'absolute top-[2px] w-[14px] h-[14px] rounded-full transition-all',
                runpodAutoManage ? 'left-[16px] bg-black' : 'left-[2px] bg-white/30',
              )} />
            </button>
          </div>
          {runpodAutoManage ? (
            <>
              {runpodApiKey ? (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] text-white/35">RunPod key saved for this session</span>
                    <button onClick={clearRunpodCredentials} className="text-[12px] text-white/45 hover:text-rose-300 transition-colors">Remove</button>
                  </div>
                  {runpodEndpointId && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] text-white/35 truncate">Endpoint active: {runpodEndpointId}</span>
                      <button
                        onClick={() => { void deleteManagedEndpoint(runpodApiKey).then(() => setRunpodEndpointId(null)) }}
                        className="text-[12px] text-white/45 hover:text-rose-300 transition-colors shrink-0"
                      >
                        End &amp; delete
                      </button>
                    </div>
                  )}
                  <div>
                    <Label hint="minutes idle">Auto-delete after</Label>
                    <input
                      type="number"
                      min={1}
                      max={240}
                      step={1}
                      value={runpodIdleInput}
                      onChange={(e) => { setRunpodIdleInput(e.target.value); const n = parseInt(e.target.value, 10); if (Number.isFinite(n)) setManagedIdleMinutes(n) }}
                      aria-label="Auto-delete idle minutes"
                      className="w-full bg-white/[0.04] border border-white/[0.06] rounded-md px-2.5 py-1.5 text-[13px] text-white/85 outline-none focus:border-white/[0.2]"
                    />
                  </div>
                </div>
              ) : (
                <div>
                  <Label>RunPod API key</Label>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      name="runpod-api-key"
                      autoComplete="current-password"
                      value={runpodKeyInput}
                      onChange={(e) => setRunpodKeyInput(e.target.value)}
                      placeholder="Paste your RunPod API key"
                      aria-label="RunPod API key"
                      className="flex-1 min-w-0 bg-white/[0.04] border border-white/[0.06] rounded-md px-2.5 py-1.5 text-[13px] text-white/85 outline-none focus:border-white/[0.2] placeholder:text-white/30"
                    />
                    <button
                      onClick={() => { if (runpodKeyInput.trim()) { setRunpodApiKey(runpodKeyInput.trim()); setRunpodKeyInput('') } }}
                      disabled={!runpodKeyInput.trim()}
                      className="px-3 py-1.5 text-[13px] font-medium rounded-md bg-white text-black disabled:opacity-40"
                    >
                      Save
                    </button>
                  </div>
                  <p className="text-[12px] text-white/30 mt-2 leading-relaxed">Kept in this browser session only.</p>
                </div>
              )}
              <p className="text-[12px] text-white/30 leading-relaxed">The app creates a temporary endpoint from your saved RunPod template (with the model volume attached) when you generate, and deletes it after the idle time above. The first generation takes longer: endpoint creation plus a worker cold start.</p>
            </>
          ) : hasRunpodCredentials ? (
            <div className="flex items-center justify-between">
              <span className="text-[12px] text-white/35">RunPod endpoint saved for this session</span>
              <button onClick={clearRunpodCredentials} className="text-[12px] text-white/45 hover:text-rose-300 transition-colors">Remove</button>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div>
                <Label>RunPod API key</Label>
                <input
                  type="password"
                  name="runpod-api-key"
                  autoComplete="current-password"
                  value={runpodKeyInput}
                  onChange={(e) => setRunpodKeyInput(e.target.value)}
                  placeholder="Paste your RunPod API key"
                  aria-label="RunPod API key"
                  className="w-full bg-white/[0.04] border border-white/[0.06] rounded-md px-2.5 py-1.5 text-[13px] text-white/85 outline-none focus:border-white/[0.2] placeholder:text-white/30"
                />
              </div>
              <div>
                <Label>Endpoint ID</Label>
                <input
                  type="text"
                  value={runpodEndpointInput}
                  onChange={(e) => setRunpodEndpointInput(e.target.value)}
                  placeholder="Serverless endpoint ID"
                  aria-label="RunPod endpoint ID"
                  className="w-full bg-white/[0.04] border border-white/[0.06] rounded-md px-2.5 py-1.5 text-[13px] text-white/85 outline-none focus:border-white/[0.2] placeholder:text-white/30"
                />
              </div>
              <button
                onClick={() => { if (runpodKeyInput.trim() && runpodEndpointInput.trim()) { setRunpodCredentials(runpodKeyInput.trim(), runpodEndpointInput.trim()); setRunpodKeyInput(''); setRunpodEndpointInput('') } }}
                disabled={!runpodKeyInput.trim() || !runpodEndpointInput.trim()}
                className="px-3 py-1.5 text-[13px] font-medium rounded-md bg-white text-black disabled:opacity-40"
              >
                Save
              </button>
              <p className="text-[12px] text-white/30 leading-relaxed">Kept in this browser session only.</p>
            </div>
          )}
          <p className="text-[12px] text-white/30 leading-relaxed">Runs ComfyUI on your own RunPod Serverless endpoint (worker-comfyui), so no external content checker sits in front of the model. The Qwen-Image 2.1 UC Omni presets and extra LoRAs from the Edit tab apply here too. The first run after idle can take a few minutes while a worker starts.</p>
        </>
      )}
      <div>
        <Label hint={`${prompt.length}/${promptLimit}`}>Prompt</Label>
        <TextArea value={prompt} onChange={setPrompt} placeholder="A serene mountain landscape at golden hour…" />
      </div>
      <div><Label>Negative prompt</Label><TextArea value={negativePrompt} onChange={setNegativePrompt} placeholder="blurry, low quality…" rows={2} /></div>

      {isRunpod ? (
        <>
          <div><Label>Aspect Ratio</Label><PillGroup options={RUNPOD_ASPECTS} value={runpodAspect} onChange={setRunpodAspect} /></div>
          <div><Label>Long side</Label><PillGroup options={DEFAULT_SIZES} value={sizeIdx} onChange={setSizeIdx} /></div>
        </>
      ) : hasAspectRatios ? (
        <div><Label>Aspect Ratio</Label><PillGroup options={aspectOptions} value={aspectRatio} onChange={setAspectRatio} /></div>
      ) : (
        <div><Label>Size</Label><PillGroup options={DEFAULT_SIZES} value={sizeIdx} onChange={setSizeIdx} /></div>
      )}

      {hasResolutions && (
        <div><Label>Resolution</Label><PillGroup options={resolutionOptions} value={resolution || resolutionOptions[0]?.value || ''} onChange={setResolution} /></div>
      )}

      {!isRunpod && <div><Label>Style</Label><Select value={style} onChange={setStyle} options={styleOptions} searchable placeholder="None" /></div>}

      <div>
        <Label hint={String(steps)}>Steps</Label>
        <input type="range" min={1} max={isRunpod ? 35 : maxSteps} value={steps} onChange={(e) => setSteps(Number(e.target.value))} className="w-full" />
      </div>
      <div>
        <Label hint={String(variants)}>Variants</Label>
        <input type="range" min={1} max={4} value={variants} onChange={(e) => setVariants(Number(e.target.value))} className="w-full" />
      </div>

      {isRunpod && (
        <div className="border-t border-white/[0.06] pt-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <Label>Agent mode</Label>
            <button
              onClick={() => setAgentEnabled(!agentEnabled)}
              aria-label="Toggle agent mode"
              className={cn(
                'w-8 h-[18px] rounded-full transition-colors relative shrink-0',
                agentEnabled ? 'bg-white' : 'bg-white/[0.08]',
              )}
            >
              <div className={cn(
                'absolute top-[2px] w-[14px] h-[14px] rounded-full transition-all',
                agentEnabled ? 'left-[16px] bg-black' : 'left-[2px] bg-white/30',
              )} />
            </button>
          </div>
          {agentEnabled && (
            <>
              <p className="text-[12px] text-white/30 leading-relaxed">A chat model refines your prompt, generates one image, then reviews it against your request. If it falls short, it generates again with a corrected prompt. Each attempt generates one image (Variants is ignored).</p>
              <div>
                <Label hint={agentModel && !agentVision ? 'needs vision' : undefined}>Agent model (chat)</Label>
                <Select value={agentModel} onChange={setAgentModelChoice} options={agentModelOptions} searchable />
              </div>
              {agentModel && !agentVision && (
                <p className="text-[12px] text-amber-300/80 leading-relaxed">This model cannot see images, so it cannot review results. Pick a vision-capable chat model.</p>
              )}
              {!isRunpodBrain && !apiKey && (
                <p className="text-[12px] text-white/30 leading-relaxed">Agent mode uses your Venice API key for the chat model.</p>
              )}
              <div>
                <Label hint="empty = 3">Max attempts</Label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  step={1}
                  value={agentAttemptsInput}
                  onChange={(e) => setAgentAttemptsInput(e.target.value)}
                  placeholder="3"
                  aria-label="Max attempts"
                  className="w-full bg-white/[0.04] border border-white/[0.06] rounded-md px-2.5 py-1.5 text-[13px] text-white/85 outline-none focus:border-white/[0.2] placeholder:text-white/30"
                />
                <p className="text-[12px] text-white/30 mt-1.5 leading-relaxed">Leave empty to run up to 3 attempts (1–10).</p>
              </div>
            </>
          )}
        </div>
      )}
      {agentLog.length > 0 && (
        <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2.5 flex flex-col gap-1.5">
          {agentLog.map((line, i) => (
            <p key={i} className="text-[12px] text-white/50 leading-relaxed break-words">{line}</p>
          ))}
        </div>
      )}

      <PrimaryButton onClick={handleGenerate} disabled={!prompt.trim() || (isRunpod ? !hasRunpodCredentials : !apiKey) || agentRunning} loading={mutation.isPending || runpodMutation.isPending || agentRunning} size="lg">
        {agentRunning ? 'Agent running…' : mutation.isPending || runpodMutation.isPending ? 'Generating…' : isRunpod && agentEnabled ? 'Run Agent Generate' : 'Generate'}
      </PrimaryButton>
      {agentRunning && (
        <GhostButton onClick={() => agentAbortRef.current?.abort()}>Stop agent</GhostButton>
      )}
      {(mutation.error || runpodMutation.error) && <ErrorText>{(mutation.error || runpodMutation.error)!.message}</ErrorText>}
    </>
  )

  const output = (
    <>
      {selectedImage && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/95 backdrop-blur-sm animate-fade-in" onClick={() => setSelectedImage(null)}>
          <div className="relative" onClick={(e) => e.stopPropagation()}>
            <img src={toImageSrc(selectedImage)} alt="Generated" className="max-w-[90vw] max-h-[90vh] rounded-xl shadow-2xl" />
            <div className="absolute top-3 right-3 flex gap-1.5">
              <button onClick={() => downloadImage(selectedImage)} aria-label="Download" className="p-2 bg-black/60 hover:bg-black/80 rounded-lg text-white/70 hover:text-white transition-colors backdrop-blur-sm">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" /></svg>
              </button>
              <button onClick={() => setSelectedImage(null)} aria-label="Close" className="p-2 bg-black/60 hover:bg-black/80 rounded-lg text-white/70 hover:text-white transition-colors backdrop-blur-sm">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
              </button>
            </div>
          </div>
        </div>
      )}
      {images.length === 0 ? (
        <div className="flex items-center justify-center h-full">
          {mutation.isPending || runpodMutation.isPending ? (
            <div className="flex flex-col items-center gap-3" role="status" aria-live="polite">
              <div className="w-8 h-8 border-2 border-white/[0.08] border-t-[var(--color-accent)] rounded-full animate-spin" />
              <span className="text-[13px] text-white/55">Generating…</span>
            </div>
          ) : (
            <ExamplePrompts items={IMAGE_EXAMPLES} onPick={setPrompt} />
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4">
          {(mutation.isPending || runpodMutation.isPending) && Array.from({ length: variants }).map((_, i) => (
            <div key={`skel-${i}`} className="aspect-square rounded-xl skeleton" />
          ))}
          {images.map((img, i) => (
            <div key={i} className="relative group">
              <img
                src={toImageSrc(img)}
                alt={`Generated ${i + 1}`}
                className="w-full rounded-xl cursor-pointer border border-white/[0.05] hover:border-white/[0.18] transition-all duration-200"
                onClick={() => setSelectedImage(img)}
              />
              <button
                onClick={(e) => { e.stopPropagation(); downloadImage(img, i) }}
                aria-label="Download"
                className="absolute top-2 right-2 p-1.5 bg-black/60 hover:bg-black/85 rounded-lg text-white/70 hover:text-white opacity-0 group-hover:opacity-100 transition-all backdrop-blur-sm"
                title="Download"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" /></svg>
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  )

  return <GenerationView controls={controls} output={output} />
}
