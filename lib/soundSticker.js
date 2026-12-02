import { proto, generateWAMessageContent, generateMessageIDV2 } from '@whiskeysockets/baileys'
import pb from 'protobufjs/minimal.js'

const { Writer } = pb

/**
 * Sticker con sonido (noviembre de 2026).
 *
 * WhatsApp no guarda el audio dentro del WebP: manda dos archivos en un mismo
 * mensaje. El audio viaja como `AudioMessage` embebido en el `StickerMessage`
 * (campo 26) y todo el sticker se envuelve en `Message.audioStickerMessage`
 * (campo 134, un `FutureProofMessage`).
 *
 * Baileys 7 todavia no tiene esos dos campos en su proto, asi que se inyectan
 * al codificar, sin tocar node_modules.
 */
export const STICKER_AUDIO_FIELD = 26
export const AUDIO_STICKER_FIELD = 134

const TAG_STICKER_MESSAGE = 26 // Message.stickerMessage
const TAG_AUDIO_IN_STICKER = (STICKER_AUDIO_FIELD << 3) | 2 // 210
const TAG_AUDIO_STICKER = (AUDIO_STICKER_FIELD << 3) | 2 // 1074

function lengthDelimited(field, payload) {
  return Writer.create()
    .uint32((field << 3) | 2)
    .bytes(payload)
    .finish()
}

let installed = false

/** Parchea `proto.Message.encode` una sola vez para soportar sound stickers. */
export function installSoundStickerSupport() {
  if (installed) return
  installed = true

  const originalEncode = proto.Message.encode

  proto.Message.encode = function encodeWithSoundSticker(message, writer) {
    const soundSticker = message?.audioStickerMessage?.message?.stickerMessage
    const audioMessage = soundSticker?.audioMessage

    if (!soundSticker || !audioMessage) {
      return originalEncode.call(this, message, writer)
    }

    const { audioMessage: _audio, ...sticker } = soundSticker

    const stickerBytes = proto.Message.StickerMessage.encode(sticker).finish()
    const audioBytes = proto.Message.AudioMessage.encode(audioMessage).finish()

    // StickerMessage { ...campos, audioMessage = 26 { ... } }
    const stickerWithAudio = Buffer.concat([
      stickerBytes,
      Writer.create().uint32(TAG_AUDIO_IN_STICKER).bytes(audioBytes).finish()
    ])

    // Message { stickerMessage = 26 }
    const innerMessage = lengthDelimited(TAG_STICKER_MESSAGE, stickerWithAudio)

    // FutureProofMessage { message = 1 }
    const wrapper = lengthDelimited(1, innerMessage)

    const out = writer || Writer.create()
    return out.uint32(TAG_AUDIO_STICKER).bytes(wrapper)
  }
}

/**
 * Arma el contenido de un sound sticker.
 *
 * `stickerMessage` en la raiz solo sirve para que Baileys clasifique el envio
 * como media/sticker (attrs del stanza); el codificador lo descarta.
 */
export function buildSoundStickerContent({ stickerMessage, audioMessage }) {
  const sticker = {
    ...stickerMessage,
    mimetype: 'image/webp',
    width: 512,
    height: 512
  }

  return {
    stickerMessage: sticker,
    audioStickerMessage: {
      message: {
        stickerMessage: { ...sticker, audioMessage }
      }
    }
  }
}

/** Utilidad de diagnostico: bytes finales del mensaje ya codificado. */
export function encodeSoundSticker(content) {
  return proto.Message.encode(content).finish()
}

/** Sube el WebP y el Ogg y manda el sticker con sonido. */
export async function sendSoundSticker(sock, jid, { sticker, audio, audioSeconds, logger }) {
  const stickerContent = await generateWAMessageContent(
    { sticker },
    { upload: sock.waUploadToServer, logger }
  )

  const audioContent = await generateWAMessageContent(
    {
      audio,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
      seconds: Math.max(1, Math.round(audioSeconds || 1))
    },
    { upload: sock.waUploadToServer, logger }
  )

  const content = buildSoundStickerContent({
    stickerMessage: {
      ...stickerContent.stickerMessage,
      isAnimated: Buffer.from(sticker).includes('ANIM')
    },
    audioMessage: audioContent.audioMessage
  })

  return sock.relayMessage(jid, content, {
    messageId: generateMessageIDV2(sock.user?.id)
  })
}
