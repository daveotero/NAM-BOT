import { EventEmitter } from 'events'
import { describe, expect, it, vi } from 'vitest'
import { computeAcceptKey, decodeFrames, encodeClientFrame, UpgradeWebSocket } from './websocket-client'

const request = vi.hoisted(() => vi.fn())
vi.mock('https', () => ({ request }))

it('cancels an unfinished upgrade and discards a late server handshake', () => {
  const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: vi.fn() })
  request.mockReturnValueOnce(req)
  const ws = new UpgradeWebSocket('wss://example.test/channels', {})
  const open = vi.fn()
  const close = vi.fn()
  const error = vi.fn()
  ws.addEventListener('open', open)
  ws.addEventListener('close', close)
  ws.addEventListener('error', error)
  ws.close()
  expect(req.destroy).toHaveBeenCalledOnce()
  const key = request.mock.calls[0][0].headers['Sec-WebSocket-Key']
  const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() })
  req.emit('upgrade', { headers: { 'sec-websocket-accept': computeAcceptKey(key) } }, socket, Buffer.alloc(0))
  req.emit('error', new Error('request destroyed'))
  expect(socket.destroy).toHaveBeenCalledOnce()
  expect(open).not.toHaveBeenCalled()
  expect(error).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
  expect(ws.readyState).toBe(3)
})

function serverFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const length = payload.length
  const header = length < 126 ? Buffer.from([0, length]) : length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10)
  header[0] = (fin ? 0x80 : 0) | opcode
  if (length >= 126 && length < 65536) {
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else if (length >= 65536) {
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

describe('websocket frame codec', () => {
  it('computes the RFC 6455 accept key', () => {
    expect(computeAcceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  })

  it('masks client frames so a decoder recovers the payload', () => {
    const payload = Buffer.from('{"hello":"colab"}')
    const frame = encodeClientFrame(0x1, payload, Buffer.from([1, 2, 3, 4]))
    expect(frame[1] & 0x80).toBe(0x80)
    const { frames, rest } = decodeFrames(frame)
    expect(rest.length).toBe(0)
    expect(frames[0].payload.toString()).toBe('{"hello":"colab"}')
  })

  it('decodes medium and large server frames and keeps partial data', () => {
    const medium = Buffer.alloc(300, 0x61)
    const large = Buffer.alloc(70_000, 0x62)
    const stream = Buffer.concat([serverFrame(0x1, medium), serverFrame(0x2, large)])
    const partial = decodeFrames(stream.subarray(0, stream.length - 10))
    expect(partial.frames.map((frame) => frame.payload.length)).toEqual([300])
    const full = decodeFrames(Buffer.concat([partial.rest, stream.subarray(stream.length - 10)]))
    expect(full.frames.map((frame) => [frame.opcode, frame.payload.length])).toEqual([[0x2, 70_000]])
  })

  it('reports fragmentation through the fin bit', () => {
    const stream = Buffer.concat([serverFrame(0x1, Buffer.from('ab'), false), serverFrame(0x0, Buffer.from('cd'))])
    const { frames } = decodeFrames(stream)
    expect(frames.map((frame) => [frame.opcode, frame.fin])).toEqual([[0x1, false], [0x0, true]])
  })
})
