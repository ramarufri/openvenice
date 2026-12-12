import { useMutation } from '@tanstack/react-query'
import { ensureManagedEndpoint, runpodEdit, runpodGenerate } from '../lib/runpod-client'
import { useAuthStore } from '../stores/auth-store'

export interface RunPodEditArgs {
  prompt: string
  images: string[]
  /** Model preset value from RUNPOD_EDIT_MODELS. */
  model?: string
}

export interface RunPodGenerateArgs {
  prompt: string
  negativePrompt?: string
  /** Model preset value from RUNPOD_EDIT_MODELS (qwen21 family only). */
  model?: string
  width: number
  height: number
  variants: number
  steps: number
}

/** Resolves the endpoint to use: auto-managed (creates on first use) or manual. */
async function resolveEndpoint(): Promise<{ apiKey: string; endpointId: string }> {
  const { runpodApiKey, runpodEndpointId, runpodAutoManage } = useAuthStore.getState()
  if (!runpodApiKey) throw new Error('Add your RunPod API key first')
  let endpointId = runpodEndpointId
  if (runpodAutoManage) {
    // Creates the temporary endpoint on first use and re-arms its
    // idle auto-delete timer on every run.
    endpointId = await ensureManagedEndpoint(runpodApiKey)
    useAuthStore.getState().setRunpodEndpointId(endpointId)
  }
  if (!endpointId) throw new Error('Add your RunPod API key and endpoint ID first')
  return { apiKey: runpodApiKey, endpointId }
}

/** Image editing on the user's own RunPod Serverless ComfyUI endpoint. */
export function useRunPodImageEdit() {
  return useMutation({
    mutationFn: async (req: RunPodEditArgs) => {
      const { apiKey, endpointId } = await resolveEndpoint()
      return runpodEdit({ apiKey, endpointId, ...req })
    },
  })
}

/** Text-to-image generation on the user's own RunPod Serverless ComfyUI endpoint. */
export function useRunPodImageGenerate() {
  return useMutation({
    mutationFn: async (req: RunPodGenerateArgs) => {
      const { apiKey, endpointId } = await resolveEndpoint()
      return runpodGenerate({ apiKey, endpointId, ...req })
    },
  })
}
