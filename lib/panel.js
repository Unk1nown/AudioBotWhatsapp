import fs from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'

import { downloadMediaMessage } from '@whiskeysockets/baileys'

import { kindLabel } from './message.js'

const R = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const REV = '\x1b[7m'
const GREEN = '\x1b[32m'
const CYAN = '\x1b[36m'
const YELLOW = '\x1b[33m'
const RED = '\x1b[31m'
const BAR = '\x1b[48;5;236m'
const ANSI = /\x1b\[[0-9;]*m/g

const STYLES = {
  none: '',
  bar: BAR,
  bold: BOLD,
  dim: DIM,
  rev: REV,
  green: GREEN,
  cyan: CYAN,
  yellow: YELLOW,
  red: RED,
  greenBar: GREEN + BAR,
  boldBar: BOLD + BAR,
  revDim: REV + DIM
}

const WIDE = [
  [0x1100, 0x115f],
  [0x2e80, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f000, 0x1f2ff],
  [0x1f300, 0x1faff],
  [0x2600, 0x27bf]
]

function charWidth(ch) {
  const cp = ch.codePointAt(0)
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0
  for (const [from, to] of WIDE) {
    if (cp >= from && cp <= to) return 2
  }
  return 1
}

export function widthOf(text) {
  let w = 0
  for (const ch of String(text).replace(ANSI, '')) w += charWidth(ch)
  return w
}

export function clip(text, width) {
  if (width <= 0) return ''
  let out = ''
  let used = 0
  for (const ch of String(text).replace(ANSI, '')) {
    const w = charWidth(ch)
    if (used + w > width) {
      if (width - used >= 1) out += '…'
      break
    }
    out += ch
    used += w
  }
  return out
}

function fit(text, width, style = 'none') {
  const body = clip(text, width)
  const pad = ' '.repeat(Math.max(0, width - widthOf(body)))
  const sgr = STYLES[style] || ''
  return `${sgr}${body}${pad}${sgr ? R : ''}`
}

function truncateAnsi(text, width) {
  let out = ''
  let used = 0
  let i = 0

  while (i < text.length) {
    if (text[i] === '\x1b') {
      const match = /^\x1b\[[0-9;]*[A-Za-z]/.exec(text.slice(i))
      if (match) {
        out += match[0]
        i += match[0].length
        continue
      }
    }

    const ch = String.fromCodePoint(text.codePointAt(i))
    const w = charWidth(ch)
    if (used + w > width) break
    out += ch
    used += w
    i += ch.length
  }

  return { text: out, used }
}

/** fit() pero conservando los estilos ANSI que ya trae el texto (cursor, etc.). */
function fitAnsi(text, width, style = 'none') {
  const { text: body, used } = truncateAnsi(text, width)
  const pad = ' '.repeat(Math.max(0, width - used))
  const sgr = STYLES[style] || ''
  if (!sgr) return body + pad
  return `${sgr}${body}${R}${sgr}${pad}${R}`
}

export function wrapText(text, width) {
  const lines = []
  const limit = Math.max(4, width)

  for (const paragraph of String(text ?? '').split('\n')) {
    let line = ''
    for (const word of paragraph.split(/\s+/)) {
      if (!word) continue

      const candidate = line ? `${line} ${word}` : word
      if (widthOf(candidate) <= limit) {
        line = candidate
        continue
      }

      if (line) {
        lines.push(line)
        line = ''
      }

      let rest = word
      while (widthOf(rest) > limit) {
        let cut = ''
        for (const ch of rest) {
          if (widthOf(cut + ch) > limit) break
          cut += ch
        }
        if (!cut) cut = rest[0]
        lines.push(cut)
        rest = rest.slice(cut.length)
      }
      line = rest
    }
    lines.push(line)
  }

  return lines.length ? lines : ['']
}

function clock(ts) {
  const date = new Date((ts || 0) * 1000)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function shortDate(ts) {
  const date = new Date((ts || 0) * 1000)
  const now = new Date()
  if (date.toDateString() === now.toDateString()) return clock(ts)
  return `${date.getDate()}/${date.getMonth() + 1}`
}

const EXT_BY_MIME = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf'
}

function extensionFor(record) {
  const mime = String(record.mimetype || '').split(';')[0].trim()
  if (EXT_BY_MIME[mime]) return EXT_BY_MIME[mime]
  const fromName = record.text?.match(/\.([a-z0-9]{1,5})$/i)
  if (record.kind === 'document' && fromName) return fromName[1].toLowerCase()
  if (record.kind === 'image') return 'jpg'
  if (record.kind === 'video') return 'mp4'
  if (record.kind === 'audio') return 'ogg'
  if (record.kind === 'sticker') return 'webp'
  return 'bin'
}

/**
 * Panel interactivo. No usa dependencias: dibuja con secuencias ANSI y lee
 * las teclas en modo raw, así que el consumo es mínimo (sirve en Termux).
 */
export function startPanel({ stdin, stdout, store, getSock, logger, downloadsDir, onQuit }) {
  const state = {
    focus: 'chats',
    chatIndex: 0,
    msgIndex: 0,
    msgTop: 0,
    search: null,
    input: '',
    cursor: 0,
    reply: null,
    status: '',
    statusUntil: 0
  }

  let cols = stdout.columns || 80
  let rows = stdout.rows || 24
  let stopped = false
  let frameQueued = false
  let pending = false

  const chats = () => (state.search === null ? store.list() : store.search(state.search))
  const currentChat = () => chats()[state.chatIndex] || null

  function setStatus(text, ms = 4000) {
    state.status = text
    state.statusUntil = Date.now() + ms
    render()
  }

  function connectedLabel() {
    const sock = getSock()
    if (!sock?.user?.id) return 'desconectado'
    return sock.user.id.split(':')[0].split('@')[0]
  }

  function focusChat(index) {
    const list = chats()
    if (!list.length) return
    const previous = currentChat()?.id
    state.chatIndex = Math.max(0, Math.min(index, list.length - 1))

    const chat = currentChat()
    if (chat && chat.id !== previous) {
      state.reply = null
      state.msgIndex = Math.max(0, chat.messages.length - 1)
      state.msgTop = Math.max(0, chat.messages.length - 6)
      store.markRead(chat.id)
      chat.unread = 0
    }
    render()
  }

  function openChat(list = chats()) {
    const chat = list[state.chatIndex]
    if (!chat) return
    chat.unread = 0
    store.markRead(chat.id)
    state.msgIndex = Math.max(0, chat.messages.length - 1)
    state.msgTop = Math.max(0, chat.messages.length - 6)
    state.focus = 'messages'
    render()
  }

  function scrollMessages(delta) {
    const chat = currentChat()
    if (!chat) return
    state.msgIndex = Math.max(0, Math.min(state.msgIndex + delta, chat.messages.length - 1))
    render()
  }

  function scrollChats(delta) {
    focusChat(state.chatIndex + delta)
  }

  async function sendMessage() {
    const text = state.input.trim()
    const chat = currentChat()
    if (!text || !chat) return

    const sock = getSock()
    if (!sock?.user?.id) {
      setStatus('Sin conexión a WhatsApp, espera un momento')
      return
    }


    state.input = ''
    state.cursor = 0
    const reply = state.reply
    state.reply = null
    render()

    try {
      const sent = await sock.sendMessage(
        chat.id,
        { text },
        reply ? { quoted: reply.raw } : undefined
      )
      if (sent) store.add(chat.id, sent)
      render()
    } catch (error) {
      logger?.error?.({ err: error }, 'no pude enviar')
      setStatus(`No se pudo enviar: ${String(error.message || error).slice(0, 60)}`, 6000)
      state.input = text
      render()
    }
  }

  async function downloadSelected() {
    const chat = currentChat()
    const record = chat?.messages[state.msgIndex]
    if (!record) return

    if (!record.hasMedia) {
      setStatus('Ese mensaje no tiene archivo para descargar')
      return
    }
    if (pending) {
      setStatus('Espera, todavía hay una descarga en curso')
      return
    }

    const sock = getSock()
    if (!sock) {
      setStatus('Sin conexión')
      return
    }

    pending = true
    setStatus('Descargando…', 60_000)

    try {
      const buffer = await downloadMediaMessage(record.raw, 'buffer', {}, {
        logger,
        reuploadRequest: sock.updateMediaMessage
      })

      const safe = String(chat.name || 'chat')
        .replace(/[^\w\s.-]+/g, '')
        .replace(/\s+/g, '-')
        .slice(0, 40) || 'chat'

      const file = path.join(
        downloadsDir,
        `${safe}-${record.ts}-${String(record.id || '').slice(0, 6)}.${extensionFor(record)}`
      )

      await fs.mkdir(downloadsDir, { recursive: true })
      await fs.writeFile(file, buffer)

      const kb = Math.round(buffer.length / 1024)
      setStatus(`Guardado en downloads/${path.basename(file)} (${kb} KB)`, 8000)
    } catch (error) {
      logger?.error?.({ err: error }, 'no pude descargar')
      setStatus(`No pude descargar: ${String(error.message || error).slice(0, 70)}`, 8000)
    } finally {
      pending = false
      render()
    }
  }

  // ---------------- dibujo ----------------

  function chatListRows(width, height) {
    const list = chats()
    const out = []

    const title =
      state.search === null
        ? ` CHATS · ${list.length} `
        : ` BUSCAR: ${state.search || '…'} `

    out.push({ text: title, style: 'bar' })

    // ventana simple: el chat seleccionado siempre visible
    const perChat = 2
    const visible = Math.floor((height - 1) / perChat)
    const first = Math.max(
      0,
      Math.min(state.chatIndex - Math.floor(visible / 2), Math.max(0, list.length - visible))
    )

    for (let index = first; index < list.length && out.length + perChat <= height; index += 1) {
      const chat = list[index]
      const selected = index === state.chatIndex
      const style = selected ? (state.focus === 'chats' ? 'rev' : 'revDim') : 'none'

      const last = chat.messages[chat.messages.length - 1]
      const badge = chat.unread ? ` (${chat.unread > 99 ? '99+' : chat.unread})` : ''
      const nameWidth = Math.max(6, width - 8 - badge.length)
      const name = clip(chat.name + badge, nameWidth)
      const pad = ' '.repeat(Math.max(0, width - 2 - widthOf(name) - 5))
      out.push({ text: ` ${name}${pad}${shortDate(chat.lastTs)} `, style })

      const preview = last
        ? `${last.fromMe ? 'Tú: ' : ''}${last.kind === 'text' ? last.text : kindLabel(last) || last.text}`
        : 'sin mensajes'
      out.push({ text: `   ${clip(preview, width - 4)}`, style: selected ? style : 'dim' })
    }

    while (out.length < height) out.push({ text: '', style: 'none' })
    return out.slice(0, height)
  }

  function messageBlocks(chat, width) {
    const blocks = []
    for (const record of chat.messages) {
      const who = record.fromMe ? 'Tú' : record.senderName || '?'
      const label = kindLabel(record)
      const body =
        record.kind === 'text'
          ? record.text || ''
          : record.kind === 'image' || record.kind === 'video'
            ? `${label}${record.text ? ` · ${record.text}` : ''}`
            : label || record.text || `[${record.kind}]`
      const prefix = `${clock(record.ts)} ${who}: `
      const lines = wrapText(body, width - 2)

      if (lines.length > 1) {
        const indent = ' '.repeat(Math.min(widthOf(prefix), Math.max(2, width - 20)))
        for (let i = 1; i < lines.length; i += 1) lines[i] = indent + lines[i]
        lines[0] = prefix + lines[0]
      } else {
        lines[0] = prefix + lines[0]
      }

      blocks.push({ lines, record })
    }
    return blocks
  }

  function conversationRows(chat, width, height) {
    const out = []

    if (!chat) {
      out.push({ text: ' Selecciona un chat con Tab y ↑↓ ', style: 'bar' })
      while (out.length < height) out.push({ text: '', style: 'none' })
      return out
    }

    const title = ` ${chat.name}${chat.id.endsWith('@g.us') ? ' · grupo' : ''} `
    out.push({ text: title, style: 'bar' })

    const blocks = messageBlocks(chat, width)
    const body = height - 1

    if (state.msgIndex > blocks.length - 1) state.msgIndex = Math.max(0, blocks.length - 1)
    if (state.msgTop > blocks.length - 1) state.msgTop = Math.max(0, blocks.length - 1)

    // ajusta la ventana para que el mensaje seleccionado se vea
    const selectedVisible = () => {
      let used = 0
      for (let i = state.msgTop; i < blocks.length; i += 1) {
        const h = blocks[i].lines.length
        if (i === state.msgIndex) return used + h <= body
        used += h
      }
      return false
    }

    if (state.msgIndex < state.msgTop) state.msgTop = state.msgIndex
    let guard = 0
    while (!selectedVisible() && guard < blocks.length) {
      state.msgTop += 1
      guard += 1
    }
    if (state.msgTop > state.msgIndex) state.msgTop = Math.max(0, state.msgIndex)

    let used = 0
    for (let i = state.msgTop; i < blocks.length && used < body; i += 1) {
      const block = blocks[i]
      const selected = i === state.msgIndex && state.focus === 'messages'
      const style = selected ? 'rev' : block.record.fromMe ? 'green' : 'none'

      for (const line of block.lines) {
        if (used >= body) break
        out.push({ text: ` ${line}`, style })
        used += 1
      }
    }

    while (out.length < height) out.push({ text: '', style: 'none' })
    return out.slice(0, height)
  }

  function computeFrame() {
    const list = chats()
    if (state.chatIndex > list.length - 1) state.chatIndex = Math.max(0, list.length - 1)

    const rowCount = Math.max(12, rows)
    const bodyHeight = Math.max(4, rowCount - 3)
    const split = cols >= 80
    const listWidth = split ? Math.min(38, Math.max(26, Math.round(cols * 0.33))) : cols
    const rightWidth = split ? cols - listWidth - 1 : cols

    const chat = currentChat()

    const listRows = split || state.focus === 'chats'
      ? chatListRows(listWidth, bodyHeight)
      : null
    const msgRows = split || state.focus !== 'chats'
      ? conversationRows(chat, rightWidth, bodyHeight)
      : null

    const lines = []

    const account = connectedLabel()
    const header = ` WhatsApp Terminal · ${account}`
    lines.push(fit(header, cols, 'boldBar'))

    if (split) {
      for (let i = 0; i < bodyHeight; i += 1) {
        const left = listRows[i]
        const right = msgRows[i]
        const leftCell = fit(left.text, listWidth, left.style)
        const sep = `${DIM}│${R}`
        const rightCell = fit(right.text, rightWidth, right.style)
        lines.push(leftCell + sep + rightCell)
      }
    } else {
      const pane = state.focus === 'chats' ? listRows : msgRows
      for (let i = 0; i < bodyHeight; i += 1) lines.push(fit(pane[i].text, cols, pane[i].style))
    }

    // línea de entrada
    const prefix = state.reply ? `${DIM}↩ ${clip(state.reply.text || kindLabel(state.reply), 24)}${R} ` : ''
    const prompt = state.focus === 'input' ? '› ' : `${DIM}›${R} `
    const room = Math.max(4, cols - widthOf(prefix) - 2)
    let text = state.input
    if (widthOf(text) > room) {
      const keep = Math.ceil(room / 2)
      text = '…' + text.slice(-keep)
      state.cursor = Math.min(state.cursor, text.length)
    }
    const before = text.slice(0, state.cursor)
    const at = state.cursor < text.length ? text[state.cursor] : ' '
    const after = text.slice(state.cursor + (state.cursor < text.length ? 1 : 0))
    const cursorCell = state.focus === 'input' ? `${REV}${at}${R}` : at
    const inputLine = prefix + prompt + before + cursorCell + after
    lines.push(fitAnsi(inputLine, cols, 'bar'))

    // ayuda
    const help =
      state.focus === 'chats'
        ? ' Tab mensajes · ↑↓ chats · Enter abrir · / buscar · Ctrl+C salir'
        : state.focus === 'messages'
          ? ' Tab escribir · ↑↓ mensajes · d descargar · r responder · Esc chats'
          : ' Enter enviar · Esc cancelar · ↑↓ historial · Ctrl+C salir'

    const status = state.status && Date.now() < state.statusUntil ? `${YELLOW}${state.status}` : `${DIM}${help}`
    lines.push(fit(status + R, cols, 'dim'))

    return { lines: lines.slice(0, rowCount), listWidth }
  }

  function render() {
    if (stopped) return
    if (frameQueued) return
    frameQueued = true

    setImmediate(() => {
      frameQueued = false
      if (stopped) return

      const { lines } = computeFrame()
      let out = '\x1b[H'
      for (let i = 0; i < lines.length; i += 1) {
        out += `${lines[i]}${i === lines.length - 1 ? '' : '\r\n'}`
      }
      out += '\x1b[J'
      stdout.write(out)
    })
  }

  // ---------------- teclas ----------------

  function handleSearchKey(key, str) {
    if (key?.name === 'escape') {
      state.search = null
      state.chatIndex = 0
      render()
      return
    }
    if (key?.name === 'return') {
      state.search = null
      openChat()
      return
    }
    if (key?.name === 'backspace') {
      state.search = state.search.slice(0, -1)
      state.chatIndex = 0
      render()
      return
    }
    if (key?.name === 'up') return scrollChats(-1)
    if (key?.name === 'down') return scrollChats(1)
    const char = printable(str, key)
    if (char) {
      state.search += char
      state.chatIndex = 0
      render()
    }
  }

  function printable(str, key) {
    if (key?.ctrl || key?.meta) return ''
    if (!str) return ''
    return str.replace(/[\x00-\x1f\x7f]/g, '')
  }

  function onKey(str, key) {
    if (key?.ctrl && key.name === 'c') {
      stop()
      return
    }

    if (state.search !== null) {
      handleSearchKey(key, str)
      return
    }

    if (key?.name === 'tab') {
      state.focus =
        state.focus === 'chats' ? 'messages' : state.focus === 'messages' ? 'input' : 'chats'
      render()
      return
    }

    if (state.focus === 'chats') {
      if (key?.name === 'up') return scrollChats(-1)
      if (key?.name === 'down') return scrollChats(1)
      if (key?.name === 'pageup') return scrollChats(-5)
      if (key?.name === 'pagedown') return scrollChats(5)
      if (key?.name === 'return' || key?.name === 'right') return openChat()
      if (str === '/') {
        state.search = ''
        render()
        return
      }
      return
    }

    if (state.focus === 'messages') {
      if (key?.name === 'up') return scrollMessages(-1)
      if (key?.name === 'down') return scrollMessages(1)
      if (key?.name === 'pageup') return scrollMessages(-5)
      if (key?.name === 'pagedown') return scrollMessages(5)
      if (str === 'd' || key?.name === 'd') return void downloadSelected()
      if (str === 'r' || key?.name === 'r') {
        const chat = currentChat()
        const record = chat?.messages[state.msgIndex]
        if (record) {
          state.reply = record
          state.focus = 'input'
          render()
        }
        return
      }
      if (key?.name === 'escape') {
        state.focus = 'chats'
        render()
        return
      }
      if (key?.name === 'return') {
        state.focus = 'input'
        render()
      }
      return
    }

    // foco en la entrada
    if (key?.name === 'return') {
      void sendMessage()
      return
    }
    if (key?.name === 'escape') {
      state.reply = null
      state.focus = 'messages'
      render()
      return
    }
    if (key?.name === 'left') {
      state.cursor = Math.max(0, state.cursor - 1)
      render()
      return
    }
    if (key?.name === 'right') {
      state.cursor = Math.min(state.input.length, state.cursor + 1)
      render()
      return
    }
    if (key?.name === 'home') {
      state.cursor = 0
      render()
      return
    }
    if (key?.name === 'end') {
      state.cursor = state.input.length
      render()
      return
    }
    if (key?.name === 'backspace') {
      if (state.cursor > 0) {
        state.input = state.input.slice(0, state.cursor - 1) + state.input.slice(state.cursor)
        state.cursor -= 1
        render()
      }
      return
    }
    if (key?.name === 'delete') {
      state.input = state.input.slice(0, state.cursor) + state.input.slice(state.cursor + 1)
      render()
      return
    }

    const char = printable(str, key)
    if (char) {
      state.input = state.input.slice(0, state.cursor) + char + state.input.slice(state.cursor)
      state.cursor += char.length
      render()
    }
  }

  function onResize() {
    cols = stdout.columns || cols
    rows = stdout.rows || rows
    render()
  }

  readline.emitKeypressEvents(stdin)
  if (stdin.isTTY) stdin.setRawMode(true)

  stdout.write('\x1b[?25l\x1b[2J')
  stdin.on('keypress', onKey)
  stdout.on('resize', onResize)

  function stop(quit = true) {
    if (stopped) return
    stopped = true
    stdin.removeListener('keypress', onKey)
    stdout.removeListener('resize', onResize)
    if (stdin.isTTY) stdin.setRawMode(false)
    stdout.write(`${R}\x1b[?25h\x1b[2J\x1b[H`)
    if (quit && typeof onQuit === 'function') onQuit()
  }

  /** Si el usuario está viendo el final del chat, lo baja con el mensaje nuevo. */
  function followLast() {
    const chat = currentChat()
    if (!chat) return
    if (state.msgIndex >= chat.messages.length - 2) {
      state.msgIndex = Math.max(0, chat.messages.length - 1)
    }
    render()
  }

  const firstChat = currentChat()
  if (firstChat) {
    firstChat.unread = 0
    store.markRead(firstChat.id)
    state.msgIndex = Math.max(0, firstChat.messages.length - 1)
    state.msgTop = Math.max(0, firstChat.messages.length - 6)
  }

  render()

  return {
    render,
    stop,
    setStatus,
    followLast,
    isOpen: (jid) => currentChat()?.id === jid,
    get currentChatId() {
      return currentChat()?.id
    }
  }
}
