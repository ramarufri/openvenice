import { useMutation } from '@tanstack/react-query'
import { ensureManagedEndpoint, runpodEdit } from '../lib/runpod-client'
import { useAuthStore } from '../stores/auth-store'

export interface RunPodEditArgs {
  prompt: string
  images: string[]
  /** Model preset value from RUNPOD_EDIT_MODELS. */
  model?: string
}

/** Image editing on the user's own RunPod Serverless ComfyUI endpoint. */
export function useRunPodImageEdit() {
  return useMutation({
    mutationFn: async (req: RunPodEditArgs) => {
      const { runpodApiKey, runpodEndpointId, runpodAutoManage } = useAuthStore.getState()
      if (!runpodApiKey) throw new Error('Add your RunPod API key first')
      let endpointId = runpodEndpointId
      if (runpodAutoManage) {
        // Creates the temporary endpoint on first use and re-arms its
        // idle auto-delete timer on every edit.
        endpointId = await ensureManagedEndpoint(runpodApiKey)
        useAuthStore.getState().setRunpodEndpointId(endpointId)
      }
      if (!endpointId) throw new Error('Add your RunPod API key and endpoint ID first')
      return runpodEdit({ apiKey: runpodApiKey, endpointId, ...req })
    },
  })
}
