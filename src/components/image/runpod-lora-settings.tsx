import { useState } from 'react'
import { Label } from '../ui/shared'
import { Select } from '../ui/select'
import { cn } from '../../lib/utils'
import {
  type CustomLora,
  type RunpodSampling,
  getCustomLoras,
  getRunpodSampling,
  isValidLoraFile,
  LORA_STRENGTH_MAX,
  LORA_STRENGTH_MIN,
  makeCustomLora,
  RUNPOD_LORA_PRESETS,
  RUNPOD_SAMPLERS,
  RUNPOD_SCHEDULERS,
  setCustomLoras,
  setRunpodSampling,
} from '../../lib/runpod-client'

const inputClass =
  'bg-white/[0.04] border border-white/[0.06] rounded-md px-2 py-1 text-[13px] text-white/85 outline-none focus:border-white/[0.2] placeholder:text-white/30'

function Toggle({ on, onClick, label }: { on: boolean; onClick: () => void; label: string }) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      aria-pressed={on}
      className={cn('w-8 h-[18px] rounded-full transition-colors relative shrink-0', on ? 'bg-white' : 'bg-white/[0.08]')}
    >
      <div className={cn('absolute top-[2px] w-[14px] h-[14px] rounded-full transition-all', on ? 'left-[16px] bg-black' : 'left-[2px] bg-white/30')} />
    </button>
  )
}

/**
 * RunPod LoRA list and sampling overrides, shared by the Edit and Generate
 * tabs. Everything is kept in this browser; the LoRA files themselves must
 * already be in models/loras on the endpoint's network volume.
 */
export function RunpodLoraSettings({ isTurbo }: { isTurbo: boolean }) {
  const [loras, setLoras] = useState<CustomLora[]>(getCustomLoras)
  const [sampling, setSampling] = useState<RunpodSampling>(getRunpodSampling)

  const save = (next: CustomLora[]) => setLoras(setCustomLoras(next))
  const update = (id: string, patch: Partial<CustomLora>) => save(loras.map((l) => (l.id === id ? { ...l, ...patch } : l)))
  const saveSampling = (patch: Partial<RunpodSampling>) => setSampling(setRunpodSampling({ ...sampling, ...patch }))

  const activeCount = loras.filter((l) => l.enabled && l.strength !== 0 && isValidLoraFile(l.file)).length
  const samplerOptions = [{ value: 'auto', label: 'Auto' }, ...RUNPOD_SAMPLERS.map((s) => ({ value: s, label: s }))]
  const schedulerOptions = [{ value: 'auto', label: 'Auto' }, ...RUNPOD_SCHEDULERS.map((s) => ({ value: s, label: s }))]

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <Label>LoRAs{activeCount > 0 ? ` (${activeCount} on)` : ''}</Label>
        <button
          onClick={() => save([...loras, makeCustomLora()])}
          className="px-2 py-0.5 text-[12px] rounded-md bg-white/[0.06] text-white/70 hover:bg-white/[0.1]"
        >
          + Add LoRA
        </button>
      </div>

      <datalist id="runpod-lora-files">
        {RUNPOD_LORA_PRESETS.map((p) => <option key={p.file} value={p.file}>{p.label}</option>)}
      </datalist>

      {loras.length === 0 && (
        <p className="text-[12px] text-white/30">No LoRAs. Add one by its file name in models/loras on the RunPod volume.</p>
      )}

      {loras.map((l) => {
        const file = l.file.trim()
        const invalid = file !== '' && !isValidLoraFile(file)
        const preset = RUNPOD_LORA_PRESETS.find((p) => p.file === file)
        return (
          <div key={l.id} className={cn('flex flex-col gap-1.5 rounded-md border border-white/[0.06] p-2', !l.enabled && 'opacity-60')}>
            <div className="flex items-center gap-2">
              <Toggle on={l.enabled} onClick={() => update(l.id, { enabled: !l.enabled })} label={`Toggle LoRA ${file || 'row'}`} />
              <input
                list="runpod-lora-files"
                value={l.file}
                onChange={(e) => update(l.id, { file: e.target.value })}
                onBlur={(e) => {
                  // Picking a known file for the first time starts at its recommended strength.
                  const p = RUNPOD_LORA_PRESETS.find((x) => x.file === e.target.value.trim())
                  if (p && l.strength === 1) update(l.id, { file: e.target.value.trim(), strength: p.defaultStrength })
                }}
                placeholder="my_lora.safetensors"
                aria-label="LoRA file name"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                className={cn(inputClass, 'flex-1 min-w-0', invalid && 'border-red-400/50')}
              />
              <button
                onClick={() => save(loras.filter((x) => x.id !== l.id))}
                aria-label={`Remove LoRA ${file || 'row'}`}
                className="px-1.5 text-[16px] leading-none text-white/40 hover:text-white/80"
              >
                ×
              </button>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={LORA_STRENGTH_MIN}
                max={LORA_STRENGTH_MAX}
                step={0.05}
                value={l.strength}
                onChange={(e) => update(l.id, { strength: Number(e.target.value) })}
                aria-label={`${file || 'LoRA'} strength`}
                className="flex-1 accent-white"
              />
              <input
                type="number"
                min={LORA_STRENGTH_MIN}
                max={LORA_STRENGTH_MAX}
                step={0.05}
                value={l.strength}
                onChange={(e) => { const n = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(n)) update(l.id, { strength: n }) }}
                aria-label={`${file || 'LoRA'} strength value`}
                className={cn(inputClass, 'w-16')}
              />
            </div>
            {invalid && <p className="text-[12px] text-red-300/80">Use a .safetensors file name inside models/loras (no leading “/” or “..”).</p>}
            {preset && (
              <p className="text-[12px] text-white/30 leading-relaxed">
                {preset.label}: author recommends {preset.defaultStrength}{preset.sampler ? `, ${preset.sampler} / ${preset.scheduler}` : ''}.
              </p>
            )}
          </div>
        )
      })}

      <div className="flex flex-col gap-2 pt-1">
        <Label>Sampling</Label>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <p className="text-[11px] text-white/40 mb-1">Sampler</p>
            <Select value={sampling.sampler} onChange={(v) => saveSampling({ sampler: v })} options={samplerOptions} />
          </div>
          <div>
            <p className="text-[11px] text-white/40 mb-1">Scheduler</p>
            <Select value={sampling.scheduler} onChange={(v) => saveSampling({ scheduler: v })} options={schedulerOptions} />
          </div>
          <div>
            <p className="text-[11px] text-white/40 mb-1">Steps</p>
            <input
              type="number"
              min={1}
              max={100}
              value={sampling.steps ?? ''}
              placeholder="Auto"
              onChange={(e) => saveSampling({ steps: e.target.value === '' ? null : Math.max(1, Math.min(100, Math.round(Number(e.target.value)) || 1)) })}
              aria-label="Sampling steps"
              className={cn(inputClass, 'w-full')}
            />
          </div>
          <div>
            <p className="text-[11px] text-white/40 mb-1">CFG</p>
            <input
              type="number"
              min={0}
              max={20}
              step={0.5}
              value={sampling.cfg ?? ''}
              placeholder="Auto"
              onChange={(e) => saveSampling({ cfg: e.target.value === '' ? null : Math.max(0, Math.min(20, Number(e.target.value) || 0)) })}
              aria-label="CFG scale"
              className={cn(inputClass, 'w-full')}
            />
          </div>
        </div>
        <p className="text-[12px] text-white/30 leading-relaxed">
          {isTurbo
            ? 'Auto on Turbo: euler / simple with the Turbo model’s own steps and CFG 1 (what the Turbo LoRA was distilled for). Raising steps or CFG on Turbo usually hurts.'
            : 'Auto on the full model: euler / simple with its own steps and CFG 5 — or a known LoRA’s recommended sampler when one is on.'}
          {' '}Settings apply to both Edit and Generate.
        </p>
      </div>
    </div>
  )
}
