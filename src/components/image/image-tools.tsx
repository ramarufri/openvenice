import { useEffect, useState, useRef } from 'react'
import { useAuthStore } from '../../stores/auth-store'
import { useSettingsStore } from '../../stores/settings-store'
import { runAgentEdit, type AgentEvent } from '../../lib/prompt-agent'
import { useImageEdit, useImageMultiEdit, useImageUpscale, useBackgroundRemove } from '../../hooks/use-image-tools'
import { useFalImageEdit } from '../../hooks/use-fal'
import { useRunPodImageEdit } from '../../hooks/use-runpod'
import { cleanupStaleManagedEndpoint, deleteManagedEndpoint, getExtraLoraSettings, getManagedIdleMinutes, RUNPOD_EDIT_MODELS, RUNPOD_EXTRA_LORAS, setExtraLoraSetting, setManagedDeletionListener, setManagedIdleMinutes } from '../../lib/runpod-client'
import { RUNPOD_CHAT_MODEL_LABEL, RUNPOD_CHAT_MODEL_VALUE } from '../../lib/runpod-chat'
import { useModels } from '../../hooks/use-models'
import type { ImageConstraints } from '../../types/venice'
import { useBlobUrl } from '../../hooks/use-blob-url'
import { Select } from '../ui/select'
import { Label, TextArea, PrimaryButton, GhostButton, ErrorText, EmptyState } from '../ui/shared'
import { cn } from '../../lib/utils'
import { toast } from '../../stores/toast-store'
import { processImageFiles } from '../../lib/image-file'

type Tool = 'edit' | 'upscale' | 'remove-bg'

const EDIT_MODELS = [
  { value: 'qwen-edit', label: 'Qwen Edit' },
  { value: 'qwen-edit-uncensored', label: 'Qwen Edit Uncensored' },
  { value: 'qwen-image-2-edit', label: 'Qwen Image 2 Edit' },
  { value: 'qwen-image-2-pro-edit', label: 'Qwen Image 2 Pro Edit' },
  { value: 'flux-2-max-edit', label: 'Flux 2 Max Edit' },
  { value: 'gpt-image-1-5-edit', label: 'GPT Image 1.5 Edit' },
  { value: 'grok-imagine-edit', label: 'Grok Imagine Edit' },
  { value: 'nano-banana-2-edit', label: 'Nano Banana 2 Edit' },
  { value: 'nano-banana-pro-edit', label: 'Nano Banana Pro Edit' },
  { value: 'seedream-v4-edit', label: 'Seedream V4 Edit' },
  { value: 'seedream-v5-lite-edit', label: 'Seedream V5 Lite Edit' },
]

// fal.ai edit models (Qwen family): a different provider than Venice, for
// when Venice's content layer rejects a prompt. All take image_urls
// (data URIs work) with up to 3 input images.
const FAL_EDIT_MODELS = [
  { value: 'fal-ai/qwen-image-edit-2509', label: 'Qwen Image Edit 2509' },
  { value: 'fal-ai/qwen-image-edit-2511', label: 'Qwen Image Edit 2511' },
  { value: 'alibaba/qwen-image-3/edit', label: 'Qwen Image 3 Edit' },
]
const FAL_MAX_IMAGES = 3

export function ImageTools() {
  const apiKey = useAuthStore((s) => s.apiKey)
  const falApiKey = useAuthStore((s) => s.falApiKey)
  const runpodApiKey = useAuthStore((s) => s.runpodApiKey)
  const runpodEndpointId = useAuthStore((s) => s.runpodEndpointId)
  const runpodAutoManage = useAuthStore((s) => s.runpodAutoManage)
  const setRunpodCredentials = useAuthStore((s) => s.setRunpodCredentials)
  const setRunpodApiKey = useAuthStore((s) => s.setRunpodApiKey)
  const setRunpodEndpointId = useAuthStore((s) => s.setRunpodEndpointId)
  const setRunpodAutoManage = useAuthStore((s) => s.setRunpodAutoManage)
  const clearRunpodCredentials = useAuthStore((s) => s.clearRunpodCredentials)
  const setFalApiKey = useAuthStore((s) => s.setFalApiKey)
  const clearFalApiKey = useAuthStore((s) => s.clearFalApiKey)
  const [tool, setTool] = useState<Tool>('edit')
  const [images, setImages] = useState<Array<{ data: string; name: string }>>([])
  const [resultUrl, setResultBlob, resetResult] = useBlobUrl()
  const fileRef = useRef<HTMLInputElement>(null)

  // Edit state
  const [editPrompt, setEditPrompt] = useState('')
  const [editModel, setEditModel] = useState('qwen-edit')
  const [provider, setProvider] = useState<'venice' | 'fal' | 'runpod'>('venice')
  const [falModel, setFalModel] = useState(FAL_EDIT_MODELS[0].value)
  const [falKeyInput, setFalKeyInput] = useState('')
  const isFal = provider === 'fal'
  const isRunpod = provider === 'runpod'
  const [runpodModel, setRunpodModel] = useState(RUNPOD_EDIT_MODELS[0].value)
  const [extraLoras, setExtraLoras] = useState(getExtraLoraSettings)
  const runpodModelIs21 = RUNPOD_EDIT_MODELS.find((m) => m.value === runpodModel)?.family === 'qwen21'
  const runpodModelIsTurbo = Boolean(RUNPOD_EDIT_MODELS.find((m) => m.value === runpodModel)?.lora)
  const [runpodKeyInput, setRunpodKeyInput] = useState('')
  const [runpodEndpointInput, setRunpodEndpointInput] = useState('')
  const [runpodIdleInput, setRunpodIdleInput] = useState(() => String(getManagedIdleMinutes()))
  const hasRunpodCredentials = Boolean(runpodApiKey && (runpodAutoManage || runpodEndpointId))

  // Managed-endpoint housekeeping: when the idle auto-delete fires
  // inside the client, reflect it here; and once per mount, delete a
  // leftover endpoint whose idle budget expired while the app was
  // closed.
  const runpodCleanupDone = useRef(false)
  useEffect(() => {
    setManagedDeletionListener((deletedId) => {
      if (useAuthStore.getState().runpodEndpointId === deletedId) setRunpodEndpointId(null)
    })
    return () => setManagedDeletionListener(null)
  }, [setRunpodEndpointId])
  useEffect(() => {
    if (!runpodApiKey || runpodCleanupDone.current) return
    runpodCleanupDone.current = true
    void cleanupStaleManagedEndpoint(runpodApiKey).then((cleaned) => {
      if (cleaned) setRunpodEndpointId(null)
    })
  }, [runpodApiKey, setRunpodEndpointId])

  // Agent mode: a chat model refines the prompt, reviews each result
  // against the request, and re-edits from the original images with a
  // corrected prompt until the review passes or attempts run out.
  const chatSelectedModel = useSettingsStore((s) => s.selectedModels['chat'])
  const { data: textModels } = useModels('text')
  const [agentEnabled, setAgentEnabled] = useState(false)
  const [agentModelChoice, setAgentModelChoice] = useState('')
  // Attempts are user-configurable; an empty/invalid field means the
  // default of 3. Values are clamped to 1-10 (each attempt is a paid edit).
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
  // The RunPod brain is a vision model (Qwen3-VL-32B), verified on the worker.
  const agentVision = isRunpodBrain || agentModelInfo?.model_spec?.capabilities?.supportsVision === true
  const agentModelOptions = [
    { value: RUNPOD_CHAT_MODEL_VALUE, label: RUNPOD_CHAT_MODEL_LABEL },
    ...(textModels ?? []).map((m) => ({ value: m.id, label: m.model_spec?.name || m.id })),
  ]

  // Upscale state
  const [scale, setScale] = useState(2)
  const [enhance, setEnhance] = useState(false)
  const [enhanceCreativity, setEnhanceCreativity] = useState(0.5)
  const [enhancePrompt, setEnhancePrompt] = useState('')

  const editMutation = useImageEdit()
  const multiEditMutation = useImageMultiEdit()
  const falMutation = useFalImageEdit()
  const runpodMutation = useRunPodImageEdit()
  const upscaleMutation = useImageUpscale()
  const bgRemoveMutation = useBackgroundRemove()

  // Per-model limits for multi-image edits, from the live inpaint catalog:
  // maxInputImages is the cap; when it is absent the Venice docs put the
  // cap at 3, or 1 when combineImages is false.
  const { data: inpaintModels } = useModels('inpaint')
  const editModelInfo = inpaintModels?.find(
    (m) => m.id === editModel || (editModel === 'qwen-edit' && m.id === 'qwen-edit-uncensored'),
  )
  const editConstraints = editModelInfo?.model_spec?.constraints as ImageConstraints | undefined
  // Offer every edit model Venice currently serves, not just the
  // hard-coded shortlist: content policies vary by model/provider, so a
  // wider choice matters when a prompt is rejected on one model. The
  // hard-coded list stays as the fallback while the catalog loads or if
  // it cannot be fetched. 'qwen-edit' is an alias that is not in the
  // catalog, so keep it selectable while it is the current choice.
  const catalogOptions = inpaintModels?.map((m) => ({ value: m.id, label: m.model_spec?.name ?? m.id }))
  const editModelOptions = catalogOptions && catalogOptions.length > 0
    ? (catalogOptions.some((o) => o.value === editModel)
        ? catalogOptions
        : [{ value: 'qwen-edit', label: 'Qwen Edit' }, ...catalogOptions])
    : EDIT_MODELS
  const maxImages = isFal || isRunpod ? FAL_MAX_IMAGES : (editConstraints?.maxInputImages ?? (editConstraints?.combineImages === false ? 1 : 3))
  const promptLimit = isFal || isRunpod ? undefined : editConstraints?.promptCharacterLimit
  const imageData = images[0]?.data ?? null

  // Multiple images can be picked at once (the file input carries the
  // `multiple` attribute — without it the picker only ever returns one
  // file) and more can be added afterwards. Every image is auto-compressed
  // / resized by processImageFiles, so large photos do not make the API
  // reject the request with HTTP 422.
  const handleFiles = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return
    const imageFiles = Array.from(files).filter((f) => f.type.startsWith('image/'))
    if (imageFiles.length === 0) return
    const dataUrls = await processImageFiles(imageFiles)
    const room = Math.max(0, maxImages - images.length)
    if (room === 0) {
      toast.info(`This model accepts up to ${maxImages} images`, 'Remove one to add another.')
      return
    }
    if (dataUrls.length > room) {
      toast.info(`Only the first ${room} were added`, `This model accepts up to ${maxImages} images at once.`)
    }
    const added = dataUrls.slice(0, room).map((data, i) => ({ data, name: imageFiles[i].name }))
    setImages((prev) => [...prev, ...added])
    resetResult()
  }

  const removeImage = (index: number) => {
    setImages((prev) => prev.filter((_, i) => i !== index))
    resetResult()
  }

  const formatAgentEvent = (e: AgentEvent): string | null => {
    switch (e.type) {
      case 'refining': return 'Refining your prompt with the agent model…'
      case 'prompt': return `Attempt ${e.attempt} prompt: ${e.prompt}`
      case 'editing': return `Attempt ${e.attempt}: running the edit…`
      case 'evaluating': return `Attempt ${e.attempt}: reviewing the result…`
      case 'verdict': return e.pass || e.score >= 85
        ? `Attempt ${e.attempt}: score ${Math.round(e.score)}/100 — passed`
        : `Attempt ${e.attempt}: score ${Math.round(e.score)}/100 — ${e.issues.length > 0 ? e.issues.join('; ') : 'needs another pass'}`
      case 'reviewFailed': return `Attempt ${e.attempt}: the review failed — continuing with the next attempt`
      case 'refineFailed': return 'Prompt refinement failed — using your original prompt as-is'
      case 'editFailed': return `Attempt ${e.attempt}: edit failed (${e.message}) — revising the prompt and continuing`
      case 'best': return e.score >= 0 ? `Best result: attempt ${e.attempt} (score ${Math.round(e.score)}/100)` : 'Best result: the only attempt (unscored)'
      default: return null
    }
  }

  const runAgent = async () => {
    if (!imageData) return
    if (!isRunpodBrain && !apiKey) { toast.error('Agent mode needs your Venice API key', 'The agent brain is a Venice chat model, even when the edit itself runs on fal.ai or RunPod.'); return }
    if (isRunpodBrain && !runpodApiKey) { toast.error('Add your RunPod API key first', 'The RunPod chat brain runs on your own endpoint.'); return }
    if (isFal && !falApiKey) { toast.error('Add your fal.ai API key first'); return }
    if (isRunpod && !hasRunpodCredentials) { toast.error(runpodAutoManage ? 'Add your RunPod API key first' : 'Add your RunPod API key and endpoint ID first'); return }
    if (!agentModel) { toast.error('Pick an agent model first'); return }
    if (!agentVision) { toast.error('That agent model cannot see images', 'Agent mode reviews the result visually, so pick a vision-capable chat model.'); return }
    resetResult()
    setAgentLog([])
    setAgentRunning(true)
    const ac = new AbortController()
    agentAbortRef.current = ac
    try {
      const { attempts, bestAttempt, bestScore } = await runAgentEdit({
        agentModel,
        agentProvider: isRunpodBrain ? 'runpod' : 'venice',
        userPrompt: editPrompt.trim(),
        images: images.map((i) => i.data),
        provider,
        veniceEditModel: editModel,
        falModel,
        falApiKey: falApiKey ?? undefined,
        runpodApiKey: runpodApiKey ?? undefined,
        runpodEndpointId: runpodEndpointId ?? undefined,
        runpodAutoManage,
        runpodModel,
        maxAttempts: agentMaxAttempts,
        promptLimit,
        signal: ac.signal,
        onEvent: (e) => {
          const line = formatAgentEvent(e)
          if (line) setAgentLog((prev) => [...prev, line])
        },
        onResult: (blob) => setResultBlob(blob),
      })
      setAgentLog((prev) => [...prev, bestScore >= 0
        ? `Done — showing attempt ${bestAttempt} (score ${Math.round(bestScore)}/100), the best of ${attempts}.`
        : `Done — final result from attempt ${attempts}.`])
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setAgentLog((prev) => [...prev, 'Stopped.'])
      } else {
        toast.fromError(err, 'Agent edit failed')
      }
    } finally {
      setAgentRunning(false)
      agentAbortRef.current = null
    }
  }

  const handleProcess = () => {
    if (!imageData) return
    if (tool === 'edit' && agentEnabled) { void runAgent(); return }
    resetResult()
    const opts = {
      onSuccess: (blob: Blob) => setResultBlob(blob),
      onError: (err: unknown) => toast.fromError(err, 'Image tool failed'),
    }
    if (tool === 'edit' && isFal) {
      falMutation.mutate({ model: falModel, prompt: editPrompt.trim(), images: images.map((i) => i.data) }, opts)
    } else if (tool === 'edit' && isRunpod) {
      runpodMutation.mutate({ prompt: editPrompt.trim(), images: images.map((i) => i.data), model: runpodModel }, opts)
    } else if (tool === 'edit') {
      if (images.length > 1) {
        // Several images: first is the base image, the rest are references.
        multiEditMutation.mutate({ images: images.map((i) => i.data), prompt: editPrompt.trim(), modelId: editModel }, opts)
      } else {
        editMutation.mutate({ image: imageData, prompt: editPrompt.trim(), modelId: editModel }, opts)
      }
    } else if (tool === 'upscale') {
      upscaleMutation.mutate(
        { image: imageData, scale, enhance, enhanceCreativity: enhance ? enhanceCreativity : undefined, enhancePrompt: enhance && enhancePrompt.trim() ? enhancePrompt.trim() : undefined },
        opts,
      )
    } else {
      bgRemoveMutation.mutate(imageData, opts)
    }
  }

  const isLoading = agentRunning || editMutation.isPending || multiEditMutation.isPending || falMutation.isPending || runpodMutation.isPending || upscaleMutation.isPending || bgRemoveMutation.isPending
  const error = editMutation.error || multiEditMutation.error || falMutation.error || runpodMutation.error || upscaleMutation.error || bgRemoveMutation.error
  const editKeyMissing = tool !== 'edit'
    ? !apiKey
    : agentEnabled
      // The RunPod brain needs no Venice key (it runs on the user's own
      // endpoint), so only require the key the brain actually uses.
      ? (!isRunpodBrain && !apiKey) || (isRunpodBrain && !runpodApiKey) || (isFal && !falApiKey) || (isRunpod && !hasRunpodCredentials)
      : isRunpod
        ? !hasRunpodCredentials
        : isFal
          ? !falApiKey
          : !apiKey

  const downloadResult = () => {
    if (!resultUrl) return
    const a = document.createElement('a')
    a.href = resultUrl
    a.download = `${isRunpod ? 'runpod' : isFal ? 'fal' : 'venice'}-${tool}-result.png`
    a.click()
  }

  return (
    <div className="flex h-full">
      <div className="w-96 border-r border-white/[0.06] p-6 flex flex-col gap-4 overflow-y-auto shrink-0">
        {/* Tool selector */}
        <div className="flex gap-px bg-white/[0.02] rounded-lg p-0.5 border border-white/[0.04]">
          {([['edit', 'Edit'], ['upscale', 'Upscale'], ['remove-bg', 'Remove BG']] as const).map(([id, label]) => (
            <button key={id} onClick={() => { setTool(id); resetResult() }} className={cn(
              'flex-1 px-2 py-2.5 text-[14px] font-medium rounded-[7px] transition-all duration-150',
              tool === id ? 'bg-white text-black' : 'text-white/25 hover:text-white/45',
            )}>
              {label}
            </button>
          ))}
        </div>

        {/* Image upload — multiple selection, drag & drop, add-more */}
        <div
          onDragOver={(e) => { e.preventDefault(); e.stopPropagation() }}
          onDrop={(e) => { e.preventDefault(); e.stopPropagation(); void handleFiles(e.dataTransfer.files) }}
        >
          <Label hint={tool === 'edit' ? `${images.length}/${maxImages} images` : undefined}>
            {tool === 'edit' ? 'Source images' : 'Source image'}
          </Label>
          <input ref={fileRef} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { void handleFiles(e.target.files); e.target.value = '' }} />
          {images.length > 0 ? (
            <>
              <div className="grid grid-cols-2 gap-2">
                {images.map((img, i) => (
                  <div key={i} className="relative group">
                    <img src={img.data} alt={`Source ${i + 1}`} className="w-full h-28 object-cover rounded-lg border border-white/[0.06]" />
                    {tool === 'edit' && images.length > 1 && i === 0 && (
                      <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 bg-black/70 rounded text-[10px] font-medium text-white/85">Base</span>
                    )}
                    <button
                      onClick={() => removeImage(i)}
                      aria-label={`Remove image ${i + 1}`}
                      className="absolute top-1.5 right-1.5 p-1 bg-black/60 rounded-md text-white/60 hover:text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-all focus-visible:outline focus-visible:outline-1 focus-visible:outline-white/40"
                    >
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                    </button>
                    <span className="text-[11px] text-white/25 mt-1 block truncate">{img.name}</span>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="w-full mt-2 border border-dashed border-white/[0.08] hover:border-white/[0.15] rounded-lg py-3 text-center transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-white/30 focus-visible:outline-offset-2"
              >
                <p className="text-[13px] text-white/40">Add more images</p>
              </button>
              {tool === 'edit' && images.length > 1 && (
                <p className="text-[12px] text-white/30 mt-2 leading-relaxed">The first image is the base; the rest are references for the edit.</p>
              )}
              {tool !== 'edit' && images.length > 1 && (
                <p className="text-[12px] text-white/30 mt-2 leading-relaxed">This tool uses the first image only.</p>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="w-full border border-dashed border-white/[0.08] hover:border-white/[0.15] rounded-lg py-8 text-center transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-white/30 focus-visible:outline-offset-2"
            >
              <p className="text-[14px] text-white/40">Click to upload images</p>
              <p className="text-[12px] text-white/25 mt-1">You can select several at once, or drop them here</p>
            </button>
          )}
        </div>

        {/* Tool-specific controls */}
        {tool === 'edit' && (
          <>
            <div><Label hint={promptLimit ? `max ${promptLimit.toLocaleString()}` : undefined}>Edit prompt</Label><TextArea value={editPrompt} onChange={setEditPrompt} placeholder="Change the background to a sunset beach..." rows={3} maxLength={promptLimit} /></div>
            <div>
              <Label>Provider</Label>
              <Select value={provider} onChange={(v) => setProvider(v as 'venice' | 'fal' | 'runpod')} options={[{ value: 'venice', label: 'Venice' }, { value: 'fal', label: 'fal.ai' }, { value: 'runpod', label: 'RunPod (self-hosted)' }]} />
            </div>
            {isFal ? (
              <>
                <div><Label>Model</Label><Select value={falModel} onChange={setFalModel} options={FAL_EDIT_MODELS} searchable /></div>
                {falApiKey ? (
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] text-white/35">fal.ai key saved for this session</span>
                    <button onClick={clearFalApiKey} className="text-[12px] text-white/45 hover:text-rose-300 transition-colors">Remove</button>
                  </div>
                ) : (
                  <div>
                    <Label>fal.ai API key</Label>
                    <div className="flex gap-2">
                      <input
                        type="password"
                        name="fal-api-key"
                        autoComplete="current-password"
                        value={falKeyInput}
                        onChange={(e) => setFalKeyInput(e.target.value)}
                        placeholder="Paste your fal.ai key"
                        aria-label="fal.ai API key"
                        className="flex-1 min-w-0 bg-white/[0.04] border border-white/[0.06] rounded-md px-2.5 py-1.5 text-[13px] text-white/85 outline-none focus:border-white/[0.2] placeholder:text-white/30"
                      />
                      <button
                        onClick={() => { if (falKeyInput.trim()) { setFalApiKey(falKeyInput.trim()); setFalKeyInput('') } }}
                        disabled={!falKeyInput.trim()}
                        className="px-3 py-1.5 text-[13px] font-medium rounded-md bg-white text-black disabled:opacity-40"
                      >
                        Save
                      </button>
                    </div>
                    <p className="text-[12px] text-white/30 mt-2 leading-relaxed">Kept in this browser session only. Requests send X-Fal-Store-IO: 0, so fal.ai does not store your prompts or images in its request history, and disable the safety checker (fal may still check accounts it has not authorized to disable it).</p>
                  </div>
                )}
              </>
            ) : isRunpod ? (
              <>
                <div><Label>Model</Label><Select value={runpodModel} onChange={setRunpodModel} options={RUNPOD_EDIT_MODELS} searchable /></div>
                {runpodModelIs21 && RUNPOD_EXTRA_LORAS.map((lora) => {
                  const setting = extraLoras[lora.value]
                  return (
                    <div key={lora.value} className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between">
                        <Label>LoRA: {lora.label}</Label>
                        <button
                          onClick={() => setExtraLoras(setExtraLoraSetting(lora.value, { enabled: !setting.enabled }))}
                          aria-label={`Toggle LoRA ${lora.label}`}
                          className={cn(
                            'w-8 h-[18px] rounded-full transition-colors relative shrink-0',
                            setting.enabled ? 'bg-white' : 'bg-white/[0.08]',
                          )}
                        >
                          <div className={cn(
                            'absolute top-[2px] w-[14px] h-[14px] rounded-full transition-all',
                            setting.enabled ? 'left-[16px] bg-black' : 'left-[2px] bg-white/30',
                          )} />
                        </button>
                      </div>
                      {setting.enabled && (
                        <>
                          <div className="flex items-center gap-2">
                            <input
                              type="range"
                              min={0}
                              max={2}
                              step={0.05}
                              value={setting.strength}
                              onChange={(e) => setExtraLoras(setExtraLoraSetting(lora.value, { strength: Number(e.target.value) }))}
                              aria-label={`${lora.label} strength`}
                              className="flex-1 accent-white"
                            />
                            <input
                              type="number"
                              min={0}
                              max={2}
                              step={0.05}
                              value={setting.strength}
                              onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n)) setExtraLoras(setExtraLoraSetting(lora.value, { strength: n })) }}
                              aria-label={`${lora.label} strength value`}
                              className="w-16 bg-white/[0.04] border border-white/[0.06] rounded-md px-2 py-1 text-[13px] text-white/85 outline-none focus:border-white/[0.2]"
                            />
                          </div>
                          <p className="text-[12px] text-white/30 leading-relaxed">
                            {runpodModelIsTurbo
                              ? `Stacked on the Turbo LoRA (8 steps, euler). The author recommends ${lora.defaultStrength}, 25+ steps with ${lora.sampler ?? 'their sampler'} / ${lora.scheduler ?? 'scheduler'} — pick the non-Turbo 2.1 model for that.`
                              : `Uses the author's recommended ${lora.sampler ?? 'sampler'} / ${lora.scheduler ?? 'scheduler'} sampling (default strength ${lora.defaultStrength}).`}
                          </p>
                        </>
                      )}
                    </div>
                  )
                })}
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
                    <p className="text-[12px] text-white/30 leading-relaxed">The app creates a temporary endpoint from your saved RunPod template (with the model volume attached) when you run an edit, and deletes it after the idle time above — a standing endpoint keeps a warm worker and bills even at min workers 0. The first edit takes longer: endpoint creation plus a worker cold start.</p>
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
                <p className="text-[12px] text-white/30 leading-relaxed">Runs ComfyUI on your own RunPod Serverless endpoint (worker-comfyui), so no external content checker sits in front of the model. The endpoint volume must hold the model files with the standard ComfyUI names: the selected UNET, qwen_2.5_vl_7b_fp8_scaled.safetensors, and qwen_image_vae.safetensors. The first run after idle can take a few minutes while a worker starts.</p>
              </>
            ) : (
              <div><Label hint={editModelOptions.length > EDIT_MODELS.length ? `${editModelOptions.length} models` : undefined}>Model</Label><Select value={editModel} onChange={setEditModel} options={editModelOptions} searchable /></div>
            )}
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
                  <p className="text-[12px] text-white/30 leading-relaxed">A chat model refines your prompt, runs the edit, then reviews the result against your request. If it falls short, it re-edits from the original image with a corrected prompt. Each attempt costs one edit.</p>
                  <div>
                    <Label hint={agentModel && !agentVision ? 'needs vision' : undefined}>Agent model (chat)</Label>
                    <Select value={agentModel} onChange={setAgentModelChoice} options={agentModelOptions} searchable />
                  </div>
                  {agentModel && !agentVision && (
                    <p className="text-[12px] text-amber-300/80 leading-relaxed">This model cannot see images, so it cannot review results. Pick a vision-capable chat model.</p>
                  )}
                  {!isRunpodBrain && !apiKey && (
                    <p className="text-[12px] text-white/30 leading-relaxed">Agent mode uses your Venice API key for the chat model, even when the edit runs on fal.ai.</p>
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
            {agentLog.length > 0 && (
              <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2.5 flex flex-col gap-1.5">
                {agentLog.map((line, i) => (
                  <p key={i} className="text-[12px] text-white/50 leading-relaxed break-words">{line}</p>
                ))}
              </div>
            )}
          </>
        )}

        {tool === 'upscale' && (
          <>
            <div>
              <div className="flex items-center justify-between mb-1">
                <Label>Scale</Label>
                <span className="text-[13px] text-white/30 font-mono">{scale}x</span>
              </div>
              <input type="range" min={1} max={4} step={1} value={scale} onChange={(e) => setScale(Number(e.target.value))} className="w-full" />
            </div>
            <div className="flex items-center justify-between">
              <Label>Enhance</Label>
              <button
                onClick={() => setEnhance(!enhance)}
                className={cn(
                  'w-8 h-[18px] rounded-full transition-colors relative',
                  enhance ? 'bg-white' : 'bg-white/[0.08]',
                )}
              >
                <div className={cn(
                  'absolute top-[2px] w-[14px] h-[14px] rounded-full transition-all',
                  enhance ? 'left-[16px] bg-black' : 'left-[2px] bg-white/30',
                )} />
              </button>
            </div>
            {enhance && (
              <>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <Label>Creativity</Label>
                    <span className="text-[13px] text-white/30 font-mono">{enhanceCreativity.toFixed(2)}</span>
                  </div>
                  <input type="range" min={0} max={1} step={0.05} value={enhanceCreativity} onChange={(e) => setEnhanceCreativity(Number(e.target.value))} className="w-full" />
                </div>
                <div><Label>Enhance prompt</Label><TextArea value={enhancePrompt} onChange={setEnhancePrompt} placeholder="Make it more vibrant..." rows={2} /></div>
              </>
            )}
          </>
        )}

        <PrimaryButton
          onClick={handleProcess}
          disabled={images.length === 0 || editKeyMissing || isLoading || (tool === 'edit' && !editPrompt.trim())}
          loading={isLoading}
        >
          {tool === 'edit' && agentEnabled ? 'Run Agent Edit' : tool === 'edit' ? (images.length > 1 ? 'Combine & Edit Images' : 'Edit Image') : tool === 'upscale' ? 'Upscale Image' : 'Remove Background'}
        </PrimaryButton>
        {agentRunning && (
          <GhostButton onClick={() => agentAbortRef.current?.abort()}>Stop agent</GhostButton>
        )}
        {error && <ErrorText>{error.message}</ErrorText>}
      </div>

      <div className="flex-1 p-6 overflow-y-auto flex flex-col min-w-0">
        {resultUrl ? (
          <div className="animate-fade-in flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <Label>Result</Label>
              <button onClick={downloadResult} className="text-[14px] text-white/20 hover:text-white/40 transition-colors flex items-center gap-1.5">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" /></svg>
                Download
              </button>
            </div>
            <img src={resultUrl} alt="Result" className={cn('w-full rounded-lg border border-white/[0.04]', tool === 'remove-bg' && 'bg-[repeating-conic-gradient(#1a1a1a_0%_25%,#111_0%_50%)_0_0/20px_20px]')} />
          </div>
        ) : (
          <EmptyState>{tool === 'edit' ? 'Edited image appears here' : tool === 'upscale' ? 'Upscaled image appears here' : 'Result appears here'}</EmptyState>
        )}
      </div>
    </div>
  )
}
