import { useMutation } from '@tanstack/react-query'
import { venice } from '../lib/venice-client'
import type { ImageGenerateRequest, ImageGenerateResponse } from '../types/venice'

export function useImageGenerate() {
  return useMutation({
    mutationFn: (req: ImageGenerateRequest) =>
      venice<ImageGenerateResponse>('/image/generate', {
        method: 'POST',
        // safe_mode off, matching the edit tools: without the field the
        // API key's safeMode setting decides, and older keys default on.
        body: JSON.stringify({ ...req, safe_mode: false }),
      }),
  })
}
