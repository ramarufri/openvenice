import { useMutation } from '@tanstack/react-query'
import { falEdit, type FalEditRequest } from '../lib/fal-client'
import { useAuthStore } from '../stores/auth-store'

/** Image editing via fal.ai instead of Venice (Edit tool provider switch). */
export function useFalImageEdit() {
  return useMutation({
    mutationFn: (req: FalEditRequest) => {
      const key = useAuthStore.getState().falApiKey
      if (!key) throw new Error('Add your fal.ai API key first')
      return falEdit(req, key)
    },
  })
}
