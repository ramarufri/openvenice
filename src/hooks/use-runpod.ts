import { useMutation } from '@tanstack/react-query'
import { runpodEdit } from '../lib/runpod-client'
import { useAuthStore } from '../stores/auth-store'

export interface RunPodEditArgs {
  prompt: string
  images: string[]
  unetName?: string
}

/** Image editing on the user's own RunPod Serverless ComfyUI endpoint. */
export function useRunPodImageEdit() {
  return useMutation({
    mutationFn: (req: RunPodEditArgs) => {
      const { runpodApiKey, runpodEndpointId } = useAuthStore.getState()
      if (!runpodApiKey || !runpodEndpointId) throw new Error('Add your RunPod API key and endpoint ID first')
      return runpodEdit({ apiKey: runpodApiKey, endpointId: runpodEndpointId, ...req })
    },
  })
}
