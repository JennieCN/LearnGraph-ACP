export interface ImageCompressOptions {
  /** Files larger than this byte threshold trigger compression. Default: 300 KB. */
  maxBytes?: number
  /** Longest edge limit in pixels. Default: 1800 px. */
  maxDimension?: number
  /** JPEG export quality (0..1). Default: 0.84. */
  quality?: number
}

const DEFAULT_MAX_BYTES = 300 * 1024
const DEFAULT_MAX_DIMENSION = 1800
const DEFAULT_JPEG_QUALITY = 0.84

const HEIC_EXTENSION_RE = /\.(heic|heif)$/i
const NON_RASTER_OR_ANIMATED_MIME = new Set(['image/svg+xml', 'image/gif'])
const compressedImageFiles = new WeakSet<File>()

export function isHeicImage(file: Pick<File, 'name' | 'type'>): boolean {
  const mime = (file.type || '').toLowerCase()
  if (mime === 'image/heic' || mime === 'image/heif' || mime === 'image/heic-sequence' || mime === 'image/heif-sequence') {
    return true
  }
  return HEIC_EXTENSION_RE.test(file.name || '')
}

export function isCompressibleImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  const mime = (file.type || '').toLowerCase()
  if (NON_RASTER_OR_ANIMATED_MIME.has(mime)) return false
  if (isHeicImage(file)) return true
  return mime.startsWith('image/')
}

export function toJpegFilename(filename: string): string {
  const trimmed = (filename || 'photo').trim()
  if (!trimmed) return 'photo.jpg'
  if (/\.[^./\\]+$/.test(trimmed)) {
    return trimmed.replace(/\.[^./\\]+$/, '.jpg')
  }
  return `${trimmed}.jpg`
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxDimension: number,
): { width: number; height: number; resized: boolean } {
  if (width <= 0 || height <= 0) return { width: 0, height: 0, resized: false }
  const longest = Math.max(width, height)
  if (longest <= maxDimension) {
    return { width: Math.round(width), height: Math.round(height), resized: false }
  }
  const scale = maxDimension / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  }
}

type DecodedImageSource = {
  source: CanvasImageSource
  width: number
  height: number
  cleanup: () => void
}

async function decodeImageSource(file: File): Promise<DecodedImageSource | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file)
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => {
          try {
            bitmap.close()
          } catch {
            // Ignore close errors.
          }
        },
      }
    } catch {
      // Fall back to HTMLImageElement decoding below.
    }
  }

  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null
  }

  const objectUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.decoding = 'async'
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error('Image decode failed'))
      element.src = objectUrl
    })
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    }
  } catch {
    URL.revokeObjectURL(objectUrl)
    return null
  }
}

/**
 * Compress large photos or convert HEIC/HEIF images to JPEG before upload.
 * Always falls back safely to the original file if decoding or canvas export
 * is unavailable or fails.
 */
export async function compressImageForUpload(
  file: File,
  options: ImageCompressOptions = {},
): Promise<File> {
  if (compressedImageFiles.has(file)) return file
  if (!isCompressibleImageFile(file)) return file
  if (typeof document === 'undefined') return file

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const maxDimension = options.maxDimension ?? DEFAULT_MAX_DIMENSION
  const quality = options.quality ?? DEFAULT_JPEG_QUALITY
  const heic = isHeicImage(file)

  let decoded: DecodedImageSource | null = null
  try {
    decoded = await decodeImageSource(file)
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
      return file
    }

    const scaled = computeScaledDimensions(decoded.width, decoded.height, maxDimension)
    const needsCompression = heic || scaled.resized || file.size > maxBytes
    if (!needsCompression) {
      return file
    }

    const canvas = document.createElement('canvas')
    canvas.width = scaled.width
    canvas.height = scaled.height
    const context = canvas.getContext('2d')
    if (!context || typeof canvas.toBlob !== 'function') {
      return file
    }

    // Fill white backdrop so transparent PNG/HEIC assets do not turn black in JPEG.
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, scaled.width, scaled.height)
    context.drawImage(decoded.source, 0, 0, scaled.width, scaled.height)

    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((result) => resolve(result), 'image/jpeg', quality)
      } catch {
        resolve(null)
      }
    })

    if (!blob || blob.size === 0) {
      return file
    }

    // If it was not HEIC and did not need dimension reduction, only replace if smaller.
    if (!heic && !scaled.resized && blob.size >= file.size) {
      return file
    }

    const compressed = new File([blob], toJpegFilename(file.name), {
      type: 'image/jpeg',
      lastModified: file.lastModified || Date.now(),
    })
    compressedImageFiles.add(compressed)
    return compressed
  } catch {
    return file
  } finally {
    decoded?.cleanup()
  }
}
