// Minimal RFC 6455 client over an https upgrade. Node's built-in (undici) WebSocket drops
// Colab kernel channels with an internal TypeError (close 1006) after a few frames, so the
// Colab transport uses this small client, which also lets us send the proxy-token header.
import { createHash, randomBytes } from 'crypto'
import { request as httpsRequest } from 'https'
import { request as httpRequest, ClientRequest, IncomingMessage } from 'http'
import { Duplex } from 'stream'
import log from 'electron-log/main'
import type { HeaderWebSocket, HeaderWebSocketEvent } from './jupyter-transport'

const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export interface DecodedFrame {
  fin: boolean
  opcode: number
  payload: Buffer
}

export function encodeClientFrame(opcode: number, payload: Buffer, mask: Buffer = randomBytes(4)): Buffer {
  const length = payload.length
  const headerLength = length < 126 ? 2 : length < 65536 ? 4 : 10
  const frame = Buffer.alloc(headerLength + 4 + length)
  frame[0] = 0x80 | (opcode & 0x0f)
  if (length < 126) {
    frame[1] = 0x80 | length
  } else if (length < 65536) {
    frame[1] = 0x80 | 126
    frame.writeUInt16BE(length, 2)
  } else {
    frame[1] = 0x80 | 127
    frame.writeBigUInt64BE(BigInt(length), 2)
  }
  mask.copy(frame, headerLength)
  for (let index = 0; index < length; index += 1) {
    frame[headerLength + 4 + index] = payload[index] ^ mask[index % 4]
  }
  return frame
}

// Decodes as many complete frames as the buffer holds; returns them plus the unconsumed rest.
export function decodeFrames(buffer: Buffer): { frames: DecodedFrame[]; rest: Buffer } {
  const frames: DecodedFrame[] = []
  let offset = 0
  while (buffer.length - offset >= 2) {
    const first = buffer[offset]
    const second = buffer[offset + 1]
    const masked = (second & 0x80) !== 0
    let length = second & 0x7f
    let cursor = offset + 2
    if (length === 126) {
      if (buffer.length - cursor < 2) break
      length = buffer.readUInt16BE(cursor)
      cursor += 2
    } else if (length === 127) {
      if (buffer.length - cursor < 8) break
      length = Number(buffer.readBigUInt64BE(cursor))
      cursor += 8
    }
    const maskKey = masked ? buffer.subarray(cursor, cursor + 4) : null
    if (masked) cursor += 4
    if (buffer.length - cursor < length) break
    let payload = Buffer.from(buffer.subarray(cursor, cursor + length))
    if (maskKey) {
      payload = Buffer.from(payload.map((byte, index) => byte ^ maskKey[index % 4]))
    }
    frames.push({ fin: (first & 0x80) !== 0, opcode: first & 0x0f, payload })
    offset = cursor + length
  }
  return { frames, rest: buffer.subarray(offset) }
}

export function computeAcceptKey(key: string): string {
  return createHash('sha1').update(key + WEBSOCKET_GUID).digest('base64')
}

type Listener = (event: HeaderWebSocketEvent) => void

export class UpgradeWebSocket implements HeaderWebSocket {
  readyState = 0
  private handshake: ClientRequest | null = null
  private socket: Duplex | null = null
  private listeners: Record<string, Listener[]> = { open: [], message: [], close: [], error: [] }
  private pending: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private fragmentOpcode = 0
  private closeEmitted = false

  constructor(url: string, headers: Record<string, string>) {
    const target = new URL(url.replace(/^ws/, 'http'))
    const key = randomBytes(16).toString('base64')
    const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest
    const req = requestFn({
      host: target.hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      headers: {
        ...headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key
      }
    })
    this.handshake = req
    req.on('upgrade', (res: IncomingMessage, socket: Duplex, head: Buffer) => {
      this.handshake = null
      if (this.readyState !== 0) {
        socket.destroy()
        return
      }
      if (res.headers['sec-websocket-accept'] !== computeAcceptKey(key)) {
        socket.destroy()
        this.fail('WebSocket handshake returned an invalid accept key')
        return
      }
      this.socket = socket
      this.readyState = 1
      socket.on('data', (chunk: Buffer) => this.handleData(chunk))
      socket.on('end', () => {
        if (process.env.NAM_BOT_COLAB_WS_DEBUG) log.info('[ws] server ended the TCP stream')
      })
      socket.on('close', (hadError: boolean) => this.emitClose(1006, `socket closed${hadError ? ' with error' : ''}`))
      socket.on('error', (error: Error) => this.emit('error', { message: error.message }))
      this.emit('open', {})
      if (head.length > 0) this.handleData(head)
    })
    req.on('response', (res: IncomingMessage) => {
      res.resume()
      this.fail(`WebSocket upgrade refused with HTTP ${String(res.statusCode)}`)
    })
    req.on('error', (error: Error) => this.fail(error.message))
    req.end()
  }

  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: Listener): void {
    this.listeners[type].push(listener)
  }

  send(data: string): void {
    if (!this.socket || this.readyState !== 1) {
      throw new Error('WebSocket is not open')
    }
    this.socket.write(encodeClientFrame(0x1, Buffer.from(data, 'utf8')))
  }

  close(): void {
    if (this.handshake) {
      this.readyState = 2
      this.handshake.destroy()
      this.handshake = null
    }
    if (this.socket && this.readyState === 1) {
      this.readyState = 2
      const payload = Buffer.alloc(2)
      payload.writeUInt16BE(1000, 0)
      this.socket.write(encodeClientFrame(0x8, payload))
      this.socket.end()
    }
    this.emitClose(1000, 'client closed')
  }

  private emit(type: string, event: HeaderWebSocketEvent): void {
    for (const listener of this.listeners[type] ?? []) {
      listener(event)
    }
  }

  private fail(message: string): void {
    this.handshake = null
    if (this.readyState >= 2) return
    this.emit('error', { message })
    this.emitClose(1006, message)
  }

  private emitClose(code: number, reason: string): void {
    if (this.closeEmitted) return
    this.closeEmitted = true
    this.readyState = 3
    this.emit('close', { code, reason })
  }

  private handleData(chunk: Buffer): void {
    const combined = Buffer.concat([this.pending, chunk])
    const { frames, rest } = decodeFrames(combined)
    this.pending = rest
    if (process.env.NAM_BOT_COLAB_WS_DEBUG) {
      log.info(`[ws] chunk ${chunk.length}B first byte 0x${combined[0]?.toString(16)} frames ${frames.map((f) => `${f.opcode}${f.fin ? '' : '+'}:${f.payload.length}`).join(',')} pending ${rest.length}`)
    }
    for (const frame of frames) {
      if (frame.opcode === 0x9) {
        this.socket?.write(encodeClientFrame(0xa, frame.payload))
        continue
      }
      if (frame.opcode === 0xa) continue
      if (frame.opcode === 0x8) {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005
        this.socket?.end()
        this.emitClose(code, frame.payload.subarray(2).toString('utf8'))
        continue
      }
      if (frame.opcode === 0x1 || frame.opcode === 0x2) {
        this.fragmentOpcode = frame.opcode
        this.fragments = [frame.payload]
      } else if (frame.opcode === 0x0) {
        this.fragments.push(frame.payload)
      }
      if (frame.fin && this.fragments.length > 0) {
        const payload = Buffer.concat(this.fragments)
        this.fragments = []
        this.emit('message', { data: this.fragmentOpcode === 0x1 ? payload.toString('utf8') : payload })
      }
    }
  }
}

export function createUpgradeWebSocket(url: string, headers: Record<string, string>): HeaderWebSocket {
  return new UpgradeWebSocket(url, headers)
}
