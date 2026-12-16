import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  compressImageForUpload,
  computeScaledDimensions,
  isCompressibleImageFile,
  isHeicImage,
  toJpegFilename,
} from './image-upload-compress'

describe('image-upload-compress', () => {
  const originalCreateImageBitmap = globalThis.createImageBitmap

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      writable: true,
      value: originalCreateImageBitmap,
    })
    vi.restoreAllMocks()
  })

  it('detects HEIC/HEIF files and rewrites extensions to .jpg', () => {
    expect(isHeicImage(new File(['x'], 'IMG_001.HEIC', { type: '' }))).toBe(true)
    expect(isHeicImage(new File(['x'], 'photo.heif', { type: 'image/heif' }))).toBe(true)
    expect(isHeicImage(new File(['x'], 'photo.jpg', { type: 'image/jpeg' }))).toBe(false)
    expect(isCompressibleImageFile(new File(['x'], 'doc.pdf', { type: 'application/pdf' }))).toBe(false)
    expect(isCompressibleImageFile(new File(['x'], 'anim.gif', { type: 'image/gif' }))).toBe(false)
    expect(isCompressibleImageFile(new File(['x'], 'IMG_001.HEIC', { type: '' }))).toBe(true)
    expect(toJpegFilename('IMG_1234.HEIC')).toBe('IMG_1234.jpg')
    expect(toJpegFilename('snapshot')).toBe('snapshot.jpg')
  })

  it('scales dimensions proportionally to fit within maxDimension', () => {
    expect(computeScaledDimensions(3600, 1800, 1800)).toEqual({
      width: 1800,
      height: 900,
      resized: true,
    })
    expect(computeScaledDimensions(1200, 800, 1800)).toEqual({
      width: 1200,
      height: 800,
      resized: false,
    })
  })

  it('returns non-image and small JPEG files untouched', async () => {
    const pdf = new File(['%PDF'], 'notes.pdf', { type: 'application/pdf' })
    expect(await compressImageForUpload(pdf)).toBe(pdf)

    const bitmap = { width: 800, height: 600, close: vi.fn() }
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      writable: true,
      value: vi.fn().mockResolvedValue(bitmap),
    })
    const smallJpg = new File(['small'], 'small.jpg', { type: 'image/jpeg' })
    expect(await compressImageForUpload(smallJpg)).toBe(smallJpg)
    expect(bitmap.close).toHaveBeenCalledOnce()
  })

  it('compresses oversized images and converts HEIC to JPEG at <= 1800px', async () => {
    const bitmap = { width: 3600, height: 2400, close: vi.fn() }
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      writable: true,
      value: vi.fn().mockResolvedValue(bitmap),
    })

    const drawImage = vi.fn()
    const fillRect = vi.fn()
    const toBlob = vi.fn((cb: BlobCallback, type?: string, quality?: number) => {
      expect(type).toBe('image/jpeg')
      expect(quality).toBe(0.84)
      cb(new Blob(['compressed-jpeg-bytes'], { type: 'image/jpeg' }))
    })
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage, fillRect, fillStyle: '' })),
      toBlob,
    } as unknown as HTMLCanvasElement

    const origCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName === 'canvas') return fakeCanvas
      return origCreateElement(tagName)
    })

    const heicFile = new File([new Uint8Array(500 * 1024)], 'IMG_9999.HEIC', {
      type: 'image/heic',
    })
    const result = await compressImageForUpload(heicFile)

    expect(result).not.toBe(heicFile)
    expect(result.name).toBe('IMG_9999.jpg')
    expect(result.type).toBe('image/jpeg')
    expect(fakeCanvas.width).toBe(1800)
    expect(fakeCanvas.height).toBe(1200)
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 1800, 1200)
    expect(bitmap.close).toHaveBeenCalledOnce()

    // Passing the already-compressed File instance again must skip re-encoding via WeakSet.
    const createBitmapSpy = vi.mocked(globalThis.createImageBitmap)
    createBitmapSpy.mockClear()
    toBlob.mockClear()
    const secondPass = await compressImageForUpload(result)
    expect(secondPass).toBe(result)
    expect(createBitmapSpy).not.toHaveBeenCalled()
    expect(toBlob).not.toHaveBeenCalled()
  })

  it('falls back safely to original file when decoding fails', async () => {
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      writable: true,
      value: vi.fn().mockRejectedValue(new Error('decode error')),
    })
    const originalImage = globalThis.Image
    vi.stubGlobal('Image', undefined)
    try {
      const broken = new File([new Uint8Array(400 * 1024)], 'broken.heic', {
        type: 'image/heic',
      })
      expect(await compressImageForUpload(broken)).toBe(broken)
    } finally {
      vi.stubGlobal('Image', originalImage)
    }
  })
})
