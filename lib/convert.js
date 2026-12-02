import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'

// WhatsApp no acepta stickers de mas de ~1 MB (HTTP 413 en el servidor).
export const MAX_STICKER_BYTES = 900 * 1024
export const MAX_AUDIO_BYTES = 1_000_000
export const STICKER_SIDE = 512

// Intentos de calidad, de mejor a peor: si el sticker pesa demasiado se baja
// duracion, fps y calidad hasta entrar en el limite.
const LADDER = [
  { seconds: 6, fps: 15, quality: 55 },
  { seconds: 5, fps: 12, quality: 45 },
  { seconds: 4, fps: 12, quality: 35 },
  { seconds: 3, fps: 10, quality: 25 }
]

function run(bin, args, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.message = `${error.message}\n${String(stderr || '').split('\n').slice(-4).join('\n')}`
        reject(error)
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

export async function probeDuration(file) {
  const { stdout } = await run(FFPROBE, [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1',
    file
  ])
  const seconds = Number.parseFloat(String(stdout).trim())
  return Number.isFinite(seconds) ? seconds : 0
}

export async function hasAudioStream(file) {
  const { stdout } = await run(FFPROBE, [
    '-v', 'error',
    '-select_streams', 'a',
    '-show_entries', 'stream=codec_type',
    '-of', 'csv=p=0',
    file
  ])
  return String(stdout).trim().length > 0
}

async function toWebp(input, output, { seconds, fps, quality }) {
  const filters = [
    `fps=${fps}`,
    `scale=${STICKER_SIDE}:${STICKER_SIDE}:force_original_aspect_ratio=decrease`,
    `pad=${STICKER_SIDE}:${STICKER_SIDE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    'format=rgba'
  ].join(',')

  await run(FFMPEG, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-t', String(seconds),
    '-i', input,
    '-vf', filters,
    '-c:v', 'libwebp',
    '-preset', 'default',
    '-loop', '0',
    '-an',
    '-q:v', String(quality),
    '-compression_level', '4',
    output
  ])
}

/**
 * Convierte cualquier video/imagen en un sticker WebP de 512x512.
 * Baja la calidad por pasos hasta que quepa en el limite de WhatsApp.
 */
export async function makeSticker(input, workDir) {
  const duration = await probeDuration(input)
  if (!duration) {
    throw new Error('No pude leer la duracion del archivo (puede estar corrupto)')
  }

  let last = null
  for (const [attempt, step] of LADDER.entries()) {
    const seconds = Math.max(1, Math.min(step.seconds, duration))
    const file = path.join(workDir, `sticker-${attempt}.webp`)

    await toWebp(input, file, { ...step, seconds })

    const { size } = await fs.stat(file)
    last = { file, size, seconds: Math.min(step.seconds, duration), attempts: attempt + 1 }
    if (size <= MAX_STICKER_BYTES) return last
  }

  return last
}

/** Extrae el audio del video en Ogg/Opus, el formato que usa WhatsApp. */
export async function extractAudio(input, output, seconds) {
  const clipped = Math.max(0.5, Math.min(seconds, 10))

  await run(FFMPEG, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-t', clipped.toFixed(2),
    '-i', input,
    '-vn',
    '-ac', '1',
    '-ar', '48000',
    '-c:a', 'libopus',
    '-b:a', '32k',
    '-application', 'voip',
    output
  ])

  const { size } = await fs.stat(output)
  if (size > MAX_AUDIO_BYTES) {
    throw new Error('El audio resultante es demasiado grande para un sticker con sonido')
  }

  return { size, seconds: clipped }
}
