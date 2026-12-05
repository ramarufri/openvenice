import { useMutation } from '@tanstack/react-query'
import { veniceBlob } from '../lib/venice-client'
import type { ImageEditRequest, ImageMultiEditRequest, ImageUpscaleRequest } from '../types/venice'

/**
 * All three return raw Blobs. Components use `useBlobUrl` to manage URL lifecycle
 * so previews are revoked on replace/unmount.
 */
export function useImageEdit() {
  return useMutation({
    mutationFn: (req: ImageEditRequest) => veniceBlob('/image/edit', { ...req, safe_mode: false } as ImageEditRequest)
  })
}

export function useImageMultiEdit() {
  return useMutation({
    // /image/multi-edit validates its JSON body strictly (unknown fields
    // are rejected), so stick to documented fields. safe_mode IS one of
    // them: send false explicitly, like /image/edit does — when omitted,
    // the API key's safeMode setting decides and older keys default to on.
    mutationFn: (req: ImageMultiEditRequest) =>
      veniceBlob('/image/multi-edit', { images: req.images, prompt: req.prompt, modelId: req.modelId, safe_mode: false }),
  })
}

export function useImageUpscale() {
  return useMutation({
    mutationFn: (req: ImageUpscaleRequest) => veniceBlob('/image/upscale', req),
  })
}

export function useBackgroundRemove() {
  return useMutation({
    mutationFn: (image: string) => veniceBlob('/image/background-remove', { image }),
  })
}
