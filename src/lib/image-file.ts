/**
 * Client-side image preparation for Venice API uploads.
 *
 * Why this exists: uploaded photos were previously read verbatim as data
 * URLs and inlined into JSON requests. A modern phone photo (5–15 MB,
 * 4000px+, sometimes HEIC) becomes a 7–20 MB base64 string, which the API
 * rejects with HTTP 422 — and several of them in one message make it worse.
 *
 * There is deliberately NO hard size limit / rejection here. Instead every
 * image is transparently normalised before it is sent:
 *   - decoded in the browser (this also converts HEIC etc. to a standard
 *     format the API accepts),
 *   - downscaled to at most MAX_DIMENSION px on the longest side — vision
 *     models downscale to around this anyway, so nothing useful is lost,
 *   - re-encoded as JPEG (or WebP when the source may carry transparency),
 *   - quality / dimensions are stepped down until the data URL is under
 *     TARGET_DATA_URL_LENGTH, a size comfortably below API limits.
 *
 * Small images that are already within bounds are returned untouched, so
 * screenshots and small PNGs keep their original quality.
 */

/** Longest-side cap, in pixels, for images sent to the API. */
export const MAX_DIMENSION = 2048

/**
 * Target ceiling for the finished data URL string (~2.8 MB of binary).
 * Deliberately conservative: it stays below the per-image limits vision
 * APIs commonly enforce, even when several images are sent together.
 */
export const TARGET_DATA_URL_LENGTH = 3_800_000

/** Files at or below this size (and within MAX_DIMENSION) pass through as-is. */
const PASSTHROUGH_MAX_BYTES = 1_500_000

export function readFileAsDataURL(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file'))
    reader.readAsDataURL(file)
  })
}

async function decodeImage(file: File): Promise<{ source: CanvasImageSource; width: number; height: number; close?: () => void }> {
  // Preferred path: createImageBitmap is fast and applies EXIF orientation.
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file)
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
    } catch {
      /* fall through to <img> decoding (e.g. formats bitmaps reject) */
    }
  }
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.decoding = 'sync'
    img.src = url
    await img.decode()
    return { source: img, width: img.naturalWidth, height: img.naturalHeight }
  } finally {
    // The image is already decoded, so the object URL can go away.
    URL.revokeObjectURL(url)
  }
}

function drawToDataURL(
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
  scale: number,
  format: string,
  quality: number,
): string {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(srcWidth * scale))
  canvas.height = Math.max(1, Math.round(srcHeight * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas is not available')
  if (format === 'image/jpeg') {
    // JPEG has no alpha: paint white instead of the default black.
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
  }
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL(format, quality)
}

/**
 * Prepare one image file for upload: compress / resize when needed,
 * otherwise return it unchanged. Never rejects a file for being too big —
 * oversized images are shrunk until they fit. If a format cannot be
 * decoded at all, the original data URL is returned as a fallback.
 */
export async function processImageFile(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) return readFileAsDataURL(file)

  // Animated GIFs: keep them intact unless they are huge, in which case
  // they fall through and are sent as a (static) first frame.
  if (file.type === 'image/gif' && file.size <= 4_000_000) return readFileAsDataURL(file)
  // SVGs are vector data; rasterising helps nothing here.
  if (file.type === 'image/svg+xml') return readFileAsDataURL(file)

  let decoded: Awaited<ReturnType<typeof decodeImage>>
  try {
    decoded = await decodeImage(file)
  } catch {
    return readFileAsDataURL(file)
  }

  try {
    const { width, height } = decoded
    if (!width || !height) return readFileAsDataURL(file)

    // Already small and within bounds: send the original bytes untouched.
    if (file.size <= PASSTHROUGH_MAX_BYTES && width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
      return readFileAsDataURL(file)
    }

    // PNG / WebP may carry transparency, which JPEG would destroy.
    const format = file.type === 'image/png' || file.type === 'image/webp' ? 'image/webp' : 'image/jpeg'
    let scale = Math.min(1, MAX_DIMENSION / Math.max(width, height))
    let quality = format === 'image/webp' ? 0.9 : 0.85

    let dataUrl = ''
    for (let attempt = 0; attempt < 8; attempt++) {
      dataUrl = drawToDataURL(decoded.source, width, height, scale, format, quality)
      if (dataUrl.length <= TARGET_DATA_URL_LENGTH) break
      if (quality > 0.55) {
        quality = Math.max(0.5, quality - 0.12)
      } else if (Math.max(width, height) * scale > 1024) {
        scale *= 0.8
      } else {
        break
      }
    }
    return dataUrl
  } finally {
    decoded.close?.()
  }
}

/**
 * Prepare several image files, preserving the order they were given in.
 * This is what enables attaching multiple images at once — every one of
 * them is individually compressed, so the combined request stays small.
 */
export async function processImageFiles(files: FileList | File[]): Promise<string[]> {
  const list = Array.from(files).filter((f) => f.type.startsWith('image/'))
  return Promise.all(list.map((f) => processImageFile(f)))
}
