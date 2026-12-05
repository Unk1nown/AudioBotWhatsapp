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
import { unwrap, textOf, contextInfoOf, findMedia } from './lib/message.js'
import { Store } from './lib/store.js'
import { startPanel } from './lib/panel.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const CONFIG = {
  prefix: '!',
  authDir: path.join(__dirname, 'auth'),
  downloadsDir: path.join(__dirname, 'downloads'),
  historyFile: path.join(__dirname, 'data', 'history.json'),
  logger: P({ level: process.env.LOG_LEVEL || 'silent' })
}

const store = new Store(CONFIG.historyFile)

let sock = null
let panel = null
let shuttingDown = false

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

*${CONFIG.prefix}audio* — manda un video con el comando o un link (TikTok, YouTube, Instagram…) y te devuelvo el sticker con el audio de ese video.
*${CONFIG.prefix}sticker* — sticker normal, sin sonido.
*${CONFIG.prefix}menu* — este menú.

El panel de la terminal (cuando corres el bot en la compu o en Termux) tiene:
Tab para cambiar de panel, ↑↓ para moverte, Enter para abrir/enviar, *d* para descargar la foto o el video del mensaje seleccionado y *r* para responder citando.`

function reply(chat, text, quoted) {
  return sock.sendMessage(chat, { text }, quoted ? { quoted } : undefined)
}

async function processMessage(activeSock, msg) {
  const content = unwrap(msg.message)
  const body = textOf(content).trim()
  if (!body.startsWith(CONFIG.prefix)) return

  const chat = msg.key.remoteJid
  if (!chat || chat === 'status@broadcast' || chat.endsWith('@newsletter')) return

  const command = body.slice(CONFIG.prefix.length).trim().split(/\s+/)[0].toLowerCase()
  const action = COMMANDS[command]
  if (!action) return

  const react = (emoji) =>
    activeSock.sendMessage(chat, { react: { text: emoji, key: msg.key } }).catch(() => {})
  const say = (text) => activeSock.sendMessage(chat, { text }, { quoted: msg })

  if (action === 'menu') {
    await say(MENU)
    return
  }

  const quotedMedia = mediaFromQuote(msg, content)
  const ownMedia = findMedia(content)
  const media = ownMedia ? { ...ownMedia, key: msg.key } : quotedMedia

  const quotedText = textOf(unwrap(contextInfoOf(content)?.quotedMessage))
  const link = firstUrl(body) || firstUrl(quotedText)

  if (!media && !link) {
    await say(
      action === 'sound'
        ? 'Para el sticker con audio mándame un *video* con el comando (o pega un link de TikTok, YouTube, Instagram...), o responde a un video con el comando.'
        : 'Mándame un video, un gif o una imagen (o un link) con el comando, o respóndele a uno con el comando.'
    )
    return
  }

  if (media && media.kind === 'audio') {
    await say('Eso es un audio suelto: para hacer el sticker mándame el *video* que tiene ese audio.')
    return
  }

  await react('⏳')

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-sticker-'))
  try {
    let input
    let kind = media?.kind

    if (media) {
      const buffer = await downloadMedia(activeSock, media)
      if (!buffer?.length) {
        await say('No pude descargar el archivo, prueba a reenviarlo.')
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
      await sendSoundSticker(activeSock, chat, {
        sticker: await fs.readFile(sticker.file),
        audio: await fs.readFile(audio.file),
        audioSeconds: audio.seconds,
        logger: CONFIG.logger
      })
    } else {
      await activeSock.sendMessage(chat, { sticker: { url: sticker.file } }, { quoted: msg })
      if (action === 'sound') {
        await say('Ese archivo no tiene pista de audio, así que te dejo el sticker sin sonido.')
      }
    }

    if (sticker.size > MAX_STICKER_BYTES) {
      await say('Ojo: el sticker quedó pesado y WhatsApp podría rechazarlo. Prueba con un video más corto.')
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

    await say(`No pude crear el sticker 😅\n${text}`)
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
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

async function downloadMedia(activeSock, media) {
  const message = {
    key: media.key,
    message: { [media.field]: media.node }
  }

  return downloadMediaMessage(message, 'buffer', {}, {
    logger: CONFIG.logger,
    reuploadRequest: activeSock.updateMediaMessage
  })
}

// ---------------- panel ----------------

function ensurePanel() {
  if (panel) return
  if (!process.stdout.isTTY || !process.stdin.isTTY) return

  panel = startPanel({
    stdin: process.stdin,
    stdout: process.stdout,
    store,
    getSock: () => sock,
    logger: CONFIG.logger,
    downloadsDir: CONFIG.downloadsDir,
    onQuit: () => {
      shutdown().catch(() => process.exit(0))
    }
  })
}

function suspendPanel() {
  if (!panel) return
  panel.stop(false)
  panel = null
}

async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true

  try {
    await store.flush()
  } catch {
    // nada
  }

  try {
    sock?.end?.(undefined)
  } catch {
    // nada
  }

  setTimeout(() => process.exit(0), 200)
}

// ---------------- conexión ----------------

async function start() {
  installSoundStickerSupport()

  const { state, saveCreds } = await useMultiFileAuthState(CONFIG.authDir)

  let version
  try {
    ;({ version } = await fetchLatestBaileysVersion())
  } catch {
    version = undefined
  }

  const activeSock = makeWASocket({
    version,
    auth: state,
    logger: CONFIG.logger,
    markOnlineOnConnect: false,
    syncFullHistory: true,
    generateHighQualityLinkPreview: false
  })

  sock = activeSock

  activeSock.ev.on('creds.update', saveCreds)

  activeSock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      suspendPanel()
      console.log('\n📱 WhatsApp > Dispositivos vinculados > Vincular dispositivo:\n')
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      if (process.stdout.isTTY && process.stdin.isTTY) {
        ensurePanel()
        panel?.setStatus(`Conectado como ${activeSock.user?.id?.split(':')[0] || 'WhatsApp'}`)
      } else {
        console.log(`✅ Conectado como ${activeSock.user?.id || 'WhatsApp'}`)
        console.log('   Comandos: !audio  !sticker  !menu\n')
      }
    }

    if (connection === 'close') {
      const status = lastDisconnect?.error?.output?.statusCode

      if (status === DisconnectReason.loggedOut) {
        suspendPanel()
        console.log('❌ Sesión cerrada desde el teléfono. Borra la carpeta auth/ y vuelve a empezar.')
        process.exit(1)
      }

      if (panel) {
        panel.setStatus('Conexión perdida, reconectando…', 10_000)
      } else {
        console.log('🔄 Conexión perdida, reconectando en 3s...')
      }

      setTimeout(() => {
        start().catch((error) => console.error('No pude reconectar:', error))
      }, 3000)
    }
  })

  activeSock.ev.on('messaging-history.set', ({ messages }) => {
    store.addBulk(messages || [])
    panel?.render()
  })

  activeSock.ev.on('messages.upsert', ({ messages, type }) => {
    for (const msg of messages) {
      const jid = msg.key?.remoteJid
      if (jid && jid !== 'status@broadcast' && !jid.endsWith('@newsletter')) {
        const added = store.add(jid, msg)
        if (added && !msg.key.fromMe && panel?.isOpen(jid)) {
          store.markRead(jid)
          panel.followLast()
        }
      }

      if (type !== 'notify') continue
      processMessage(activeSock, msg).catch((error) => {
        CONFIG.logger.error({ err: error }, 'error no controlado')
      })
    }

    panel?.render()
  })
}

process.on('unhandledRejection', (error) => {
  CONFIG.logger.error({ err: error }, 'promesa rechazada')
})

process.on('SIGTERM', () => {
  shutdown()
})

process.on('SIGINT', () => {
  if (!panel) shutdown()
})

await store.load()

if (process.stdout.isTTY && process.stdin.isTTY) {
  console.log('🎵 AudioBotWhatsapp arrancando (panel interactivo)...')
} else {
  console.log('🎵 AudioBotWhatsapp arrancando en modo bot (sin TTY)...')
}

start().catch((error) => {
  console.error('No pude arrancar el bot:', error)
  process.exit(1)
})
