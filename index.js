import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import P from 'pino'
import qrcode from 'qrcode-terminal'
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  DisconnectReason
} from '@whiskeysockets/baileys'

import {
  makeSticker,
  extractAudio,
  hasAudioStream,
  downloadVideo,
  firstUrl,
  MAX_STICKER_BYTES
} from './lib/convert.js'
import { installSoundStickerSupport, sendSoundSticker } from './lib/soundSticker.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const CONFIG = {
  prefix: '!',
  authDir: path.join(__dirname, 'auth'),
  logger: P({ level: process.env.LOG_LEVEL || 'silent' })
}

const COMMANDS = {
  audio: 'sound',
  a: 'sound',
  as: 'sound',
  sound: 'sound',
  'sticker-audio': 'sound',
  sticker: 'sticker',
  s: 'sticker',
  stiker: 'sticker',
  fig: 'sticker',
  f: 'sticker',
  menu: 'menu',
  help: 'menu',
  ayuda: 'menu',
  start: 'menu'
}

const MENU = `🎵 *AudioBotWhatsapp*

*${CONFIG.prefix}audio* — manda un video con el comando (o responde a un video) y te devuelvo el sticker con el audio de ese video.
*${CONFIG.prefix}sticker* — sticker normal, sin sonido.
*${CONFIG.prefix}menu* — este menú.

Notas:
• También acepto un link: *!audio https://tiktok.com/...* (TikTok, YouTube, Instagram, X, Facebook y los que soporte yt-dlp).
• El video se recorta a los primeros segundos para que el sticker quepa en 1 MB.
• Los stickers con sonido solo suenan en WhatsApp actualizado (función en despliegue desde nov/2026).`

const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
  'statusMentionMessage'
]

const MEDIA_KINDS = [
  ['videoMessage', 'video'],
  ['ptvMessage', 'video'],
  ['imageMessage', 'image'],
  ['documentMessage', 'document'],
  ['audioMessage', 'audio']
]

/** Quita los sobres (ver una vez, efímero, documento con caption...). */
function unwrap(message) {
  let current = message
  for (let i = 0; i < WRAPPERS.length + 1 && current; i += 1) {
    const key = WRAPPERS.find((wrapper) => current[wrapper]?.message)
    if (!key) break
    current = current[key].message
  }
  return current || null
}

function messageText(content) {
  if (!content) return ''
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    ''
  )
}

function contextInfoOf(content) {
  if (!content) return null
  return (
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    content.audioMessage?.contextInfo ||
    null
  )
}

function findMedia(content) {
  if (!content) return null
  for (const [field, kind] of MEDIA_KINDS) {
    if (content[field]) return { field, kind, node: content[field] }
  }
  return null
}

function mediaFromQuote(msg, content) {
  const contextInfo = contextInfoOf(content)
  if (!contextInfo?.quotedMessage) return null

  const quoted = unwrap(contextInfo.quotedMessage)
  const media = findMedia(quoted)
  if (!media) return null

  return {
    ...media,
    key: {
      remoteJid: msg.key.remoteJid,
      id: contextInfo.stanzaId,
      fromMe: false,
      participant: contextInfo.participant
    }
  }
}

async function downloadMedia(sock, media) {
  const message = {
    key: media.key,
    message: { [media.field]: media.node }
  }

  return downloadMediaMessage(message, 'buffer', {}, {
    logger: CONFIG.logger,
    reuploadRequest: sock.updateMediaMessage
  })
}

async function processMessage(sock, msg) {
  const content = unwrap(msg.message)
  const body = messageText(content).trim()
  if (!body.startsWith(CONFIG.prefix)) return

  const chat = msg.key.remoteJid
  if (!chat || chat === 'status@broadcast' || chat.endsWith('@newsletter')) return

  const command = body.slice(CONFIG.prefix.length).trim().split(/\s+/)[0].toLowerCase()
  const action = COMMANDS[command]
  if (!action) return

  const reply = (text) => sock.sendMessage(chat, { text }, { quoted: msg })
  const react = (emoji) =>
    sock.sendMessage(chat, { react: { text: emoji, key: msg.key } }).catch(() => {})

  if (action === 'menu') {
    await reply(MENU)
    return
  }

  const quotedMedia = mediaFromQuote(msg, content)
  const ownMedia = findMedia(content)
  const media = ownMedia ? { ...ownMedia, key: msg.key } : quotedMedia

  const quotedText = messageText(unwrap(contextInfoOf(content)?.quotedMessage))
  const link = firstUrl(body) || firstUrl(quotedText)

  if (!media && !link) {
    await reply(
      action === 'sound'
        ? 'Para el sticker con audio mándame un *video* con el comando (o pega un link de TikTok, YouTube, Instagram...), o responde a un video con el comando.'
        : 'Mándame un video, un gif o una imagen (o un link) con el comando, o respóndele a uno con el comando.'
    )
    return
  }

  if (media && media.kind === 'audio') {
    await reply('Eso es un audio suelto: para hacer el sticker mándame el *video* que tiene ese audio.')
    return
  }

  await react('⏳')

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-sticker-'))
  try {
    let input
    let kind = media?.kind

    if (media) {
      const buffer = await downloadMedia(sock, media)
      if (!buffer?.length) {
        await reply('No pude descargar el archivo, prueba a reenviarlo.')
        await react('❌')
        return
      }

      input = path.join(workDir, 'input')
      await fs.writeFile(input, buffer)
    } else {
      input = await downloadVideo(link, workDir)
      kind = 'video'
    }

    const sticker = await makeSticker(input, workDir)

    let audio = null
    if (action === 'sound' && kind !== 'image' && (await hasAudioStream(input))) {
      const audioFile = path.join(workDir, 'audio.ogg')
      audio = { ...(await extractAudio(input, audioFile, sticker.seconds)), file: audioFile }
    }

    if (audio) {
      await sendSoundSticker(sock, chat, {
        sticker: await fs.readFile(sticker.file),
        audio: await fs.readFile(audio.file),
        audioSeconds: audio.seconds,
        logger: CONFIG.logger
      })
    } else {
      await sock.sendMessage(chat, { sticker: { url: sticker.file } }, { quoted: msg })
      if (action === 'sound') {
        await reply('Ese archivo no tiene pista de audio, así que te dejo el sticker sin sonido.')
      }
    }

    if (sticker.size > MAX_STICKER_BYTES) {
      await reply('Ojo: el sticker quedó pesado y WhatsApp podría rechazarlo. Prueba con un video más corto.')
    }

    await react('✅')
  } catch (error) {
    CONFIG.logger.error({ err: error }, 'fallo procesando sticker')
    await react('❌')

    const detail = String(error?.message || error)
    let text = detail.slice(0, 300)

    if (/spawn .*(yt-dlp|youtube-dl).*ENOENT|yt-dlp: (command )?not found/.test(detail)) {
      text = 'Me falta `yt-dlp` para bajar links. En Termux: pkg install -y yt-dlp (o python -m pip install -U yt-dlp).'
    } else if (/spawn .*(ffmpeg|ffprobe).*ENOENT/.test(detail)) {
      text = 'Me falta `ffmpeg`. En Termux: pkg install -y ffmpeg.'
    }

    await reply(`No pude crear el sticker 😅\n${text}`)
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function start() {
  installSoundStickerSupport()

  const { state, saveCreds } = await useMultiFileAuthState(CONFIG.authDir)

  let version
  try {
    ;({ version } = await fetchLatestBaileysVersion())
  } catch {
    version = undefined
  }

  const sock = makeWASocket({
    version,
    auth: state,
    logger: CONFIG.logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      console.log('\n📱 Abre WhatsApp > Dispositivos vinculados > Vincular dispositivo y escanea:\n')
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      console.log(`✅ Conectado como ${sock.user?.id || 'WhatsApp'}`)
      console.log('   Comandos: !audio  !sticker  !menu\n')
    }

    if (connection === 'close') {
      const status = lastDisconnect?.error?.output?.statusCode
      if (status === DisconnectReason.loggedOut) {
        console.log('❌ Sesión cerrada desde el teléfono. Borra la carpeta auth/ y vuelve a empezar.')
        process.exit(1)
      }

      console.log('🔄 Conexión perdida, reconectando en 3s...')
      setTimeout(() => {
        start().catch((error) => console.error('No pude reconectar:', error))
      }, 3000)
    }
  })

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      processMessage(sock, msg).catch((error) => {
        CONFIG.logger.error({ err: error }, 'error no controlado')
      })
    }
  })
}

process.on('unhandledRejection', (error) => {
  console.error('Error no controlado:', error)
})

console.log('🎵 AudioBotWhatsapp arrancando...')
start().catch((error) => {
  console.error('No pude arrancar el bot:', error)
  process.exit(1)
})
