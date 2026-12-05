/** Utilidades para leer mensajes de Baileys (compartidas por el bot y el panel). */

export const WRAPPERS = [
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

export const MEDIA_KINDS = [
  ['videoMessage', 'video'],
  ['ptvMessage', 'video'],
  ['imageMessage', 'image'],
  ['documentMessage', 'document'],
  ['audioMessage', 'audio']
]

/** Quita los sobres (ver una vez, efímero, documento con caption...). */
export function unwrap(message) {
  let current = message
  for (let i = 0; i < WRAPPERS.length + 1 && current; i += 1) {
    const key = WRAPPERS.find((wrapper) => current[wrapper]?.message)
    if (!key) break
    current = current[key].message
  }
  return current || null
}

export function textOf(content) {
  if (!content) return ''
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.ptvMessage?.caption ||
    ''
  )
}

export function contextInfoOf(content) {
  if (!content) return null
  return (
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    content.audioMessage?.contextInfo ||
    content.ptvMessage?.contextInfo ||
    null
  )
}

export function findMedia(content) {
  if (!content) return null
  for (const [field, kind] of MEDIA_KINDS) {
    if (content[field]) return { field, kind, node: content[field] }
  }
  return null
}

/** Nombre legible de un jid. */
export function jidToName(jid) {
  if (!jid) return '?'
  const user = jid.split('@')[0].split(':')[0]
  return user || jid
}

/**
 * Resume un mensaje para el panel y el historial.
 * Devuelve `null` para mensajes que no aportan nada (protocolo, etc.).
 */
export function describeMessage(message) {
  const content = unwrap(message)
  if (!content) return null

  const type = Object.keys(content).find((key) => content[key] != null)
  if (!type) return null

  switch (type) {
    case 'conversation':
    case 'extendedTextMessage':
      return { kind: 'text', text: textOf(content) || '(mensaje vacío)' }

    case 'imageMessage':
      return {
        kind: 'image',
        text: textOf(content),
        mimetype: content.imageMessage.mimetype,
        hasMedia: true
      }

    case 'videoMessage':
    case 'ptvMessage': {
      const node = content[type]
      return {
        kind: 'video',
        text: textOf(content),
        seconds: node.seconds,
        mimetype: node.mimetype,
        hasMedia: true
      }
    }

    case 'audioMessage':
      return {
        kind: 'audio',
        text: content.audioMessage.ptt ? 'nota de voz' : 'audio',
        seconds: content.audioMessage.seconds,
        mimetype: content.audioMessage.mimetype,
        hasMedia: true
      }

    case 'documentMessage':
      return {
        kind: 'document',
        text: content.documentMessage.fileName || 'documento',
        mimetype: content.documentMessage.mimetype,
        hasMedia: true
      }

    case 'stickerMessage':
      return { kind: 'sticker', text: 'sticker', mimetype: 'image/webp', hasMedia: true }

    case 'locationMessage':
      return { kind: 'location', text: 'ubicación' }

    case 'liveLocationMessage':
      return { kind: 'location', text: 'ubicación en vivo' }

    case 'contactMessage':
      return { kind: 'contact', text: content.contactMessage.displayName || 'contacto' }

    case 'contactsArrayMessage':
      return { kind: 'contact', text: `${content.contactsArrayMessage.contacts?.length || 0} contactos` }

    case 'reactionMessage':
      return { kind: 'reaction', text: content.reactionMessage.text || 'reacción' }

    case 'pollCreationMessage':
    case 'pollCreationMessageV2':
    case 'pollCreationMessageV3':
      return { kind: 'poll', text: content[type]?.name || 'encuesta' }

    case 'protocolMessage':
    case 'senderKeyDistributionMessage':
    case 'messageContextInfo':
      return null

    default:
      return { kind: 'other', text: `[${type}]` }
  }
}

/** Icono corto para mostrar en la lista y en la conversación. */
export function kindLabel(message) {
  if (!message) return ''
  switch (message.kind) {
    case 'image':
      return '📷 foto'
    case 'video':
      return `🎬 video${message.seconds ? ` (${Math.round(message.seconds)}s)` : ''}`
    case 'audio':
      return message.text === 'nota de voz'
        ? `🎤 nota de voz${message.seconds ? ` (${Math.round(message.seconds)}s)` : ''}`
        : '🎵 audio'
    case 'document':
      return `📄 ${message.text}`
    case 'sticker':
      return '🎨 sticker'
    case 'location':
      return '📍 ubicación'
    case 'contact':
      return `👤 ${message.text}`
    case 'reaction':
      return `reacción ${message.text}`
    case 'poll':
      return `📊 ${message.text}`
    default:
      return ''
  }
}
