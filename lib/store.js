import fs from 'node:fs/promises'
import path from 'node:path'

import { describeMessage, jidToName } from './message.js'

const MAX_MESSAGES_PER_CHAT = 300
const MAX_CHATS = 200
const SAVE_DELAY = 1500

const bufferReplacer = (_key, value) =>
  value && value.type === 'Buffer' && Array.isArray(value.data)
    ? { __buffer: Buffer.from(value.data).toString('base64') }
    : value

const bufferReviver = (_key, value) =>
  value && typeof value === 'object' && typeof value.__buffer === 'string'
    ? Buffer.from(value.__buffer, 'base64')
    : value

function chatTitle(jid, message) {
  if (jid.endsWith('@g.us')) return `Grupo ${jidToName(jid)}`
  const name = message?.pushName || jidToName(jid)
  return name
}

/**
 * Historial en memoria con guardado diferido en JSON.
 * Guarda el mensaje crudo (con las claves de descarga) para poder bajar
 * fotos y videos incluso después de reiniciar.
 */
export class Store {
  constructor(file) {
    this.file = file
    this.chats = new Map()
    this.timer = null
    this.saving = null
  }

  async load() {
    try {
      const raw = await fs.readFile(this.file, 'utf8')
      const data = JSON.parse(raw, bufferReviver)
      for (const chat of data.chats || []) {
        this.chats.set(chat.id, chat)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.warn('No pude leer el historial, empiezo vacío:', error.message)
      }
    }
  }

  ensure(jid) {
    let chat = this.chats.get(jid)
    if (!chat) {
      chat = { id: jid, name: jidToName(jid), unread: 0, lastTs: 0, messages: [] }
      this.chats.set(jid, chat)
    }
    return chat
  }

  /** Agrega un mensaje de Baileys (WAMessage) al historial. */
  add(jid, msg) {
    const info = describeMessage(msg.message)
    if (!info) return null

    const chat = this.ensure(jid)
    const id = msg.key?.id
    if (id && chat.messages.some((item) => item.id === id)) return null

    // En grupos el nombre lo pone el servidor; en privados usamos el pushName.
    if (!msg.key?.fromMe && !jid.endsWith('@g.us') && msg.pushName) {
      chat.name = msg.pushName
    }

    const record = {
      id,
      ts: Number(msg.messageTimestamp || Math.floor(Date.now() / 1000)),
      fromMe: Boolean(msg.key?.fromMe),
      sender: msg.key?.participant || (msg.key?.fromMe ? 'me' : jid),
      senderName: msg.key?.fromMe ? 'Tú' : msg.pushName || jidToName(msg.key?.participant || jid),
      kind: info.kind,
      text: info.text,
      seconds: info.seconds,
      mimetype: info.mimetype,
      hasMedia: Boolean(info.hasMedia),
      raw: msg
    }

    chat.messages.push(record)
    if (chat.messages.length > MAX_MESSAGES_PER_CHAT) {
      chat.messages.splice(0, chat.messages.length - MAX_MESSAGES_PER_CHAT)
    }

    chat.lastTs = record.ts

    if (!msg.key?.fromMe) {
      chat.unread = (chat.unread || 0) + 1
    }

    this.prune()
    this.scheduleSave()
    return record
  }

  /** Mensajes históricos que Baileys sincroniza al vincular el dispositivo. */
  addBulk(messages) {
    for (const msg of messages) {
      const jid = msg.key?.remoteJid
      if (!jid) continue
      this.add(jid, msg)
    }
  }

  markRead(jid) {
    const chat = this.chats.get(jid)
    if (!chat) return
    chat.unread = 0
    chat.readAt = Date.now()
    this.scheduleSave()
  }

  setUnread(jid, count) {
    const chat = this.ensure(jid)
    chat.unread = count
    this.scheduleSave()
  }

  get(jid) {
    return this.chats.get(jid) || null
  }

  list() {
    return [...this.chats.values()]
      .filter((chat) => chat.messages.length || chat.lastTs)
      .sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0))
      .slice(0, MAX_CHATS)
  }

  search(term) {
    const q = term.trim().toLowerCase()
    if (!q) return this.list()
    return this.list().filter(
      (chat) =>
        chat.name.toLowerCase().includes(q) ||
        chat.id.toLowerCase().includes(q) ||
        chat.messages?.some((m) => m.text?.toLowerCase().includes(q))
    )
  }

  prune() {
    if (this.chats.size <= MAX_CHATS) return
    const sorted = this.list()
    for (const chat of sorted.slice(MAX_CHATS)) this.chats.delete(chat.id)
  }

  scheduleSave() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.save().catch((error) => console.warn('No pude guardar el historial:', error.message))
    }, SAVE_DELAY)
    this.timer.unref?.()
  }

  async save() {
    if (this.saving) return this.saving
    const data = { version: 1, chats: this.list() }
    this.saving = (async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      await fs.writeFile(tmp, JSON.stringify(data, bufferReplacer))
      await fs.rename(tmp, this.file)
    })().finally(() => {
      this.saving = null
    })
    return this.saving
  }

  async flush() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    await this.save()
  }
}
