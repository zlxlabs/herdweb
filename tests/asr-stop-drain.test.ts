import { MessageChannel } from 'node:worker_threads'
import { afterEach, expect, test, vi } from 'vitest'
import { DoubaoEngine, type WebSocketLike } from '../src/asr/doubao/engine'
import { decodeFrame } from '../src/asr/doubao/protocol'

type Worklet = {
	process(inputs: Float32Array[][], outputs: Float32Array[][], params: object): void
}
type WorkletMessage =
	| { type: 'pcm'; samples: Int16Array; posted: number; final: boolean }
	| { type: 'flush-ack' }

const ordinary = new Int16Array(1600).fill(16384)
const tail = new Int16Array(128).fill(-16384)
tail[0] = 0 // Control: zero samples inside the tail must travel too.

function finalResponse(): Uint8Array {
	const body = new TextEncoder().encode('{"result":{"text":"fixture final"}}')
	const bytes = new Uint8Array(12 + body.length)
	bytes.set([0x11, 0x93, 0x10, 0])
	const view = new DataView(bytes.buffer)
	view.setInt32(4, 1)
	view.setUint32(8, body.length)
	bytes.set(body, 12)
	return bytes
}

function pcmBytes(samples: Int16Array): Uint8Array {
	const bytes = new Uint8Array(samples.length * 2)
	const view = new DataView(bytes.buffer)
	samples.forEach((sample, i) => view.setInt16(i * 2, sample, true))
	return bytes
}

function deferred() {
	let resolve!: (value?: PromiseLike<void>) => void
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

afterEach(() => vi.unstubAllGlobals())

test.each(['stop', 'cancel-start'] as const)('%s handles the real worklet tail', async (action) => {
	const { port1, port2 } = new MessageChannel()
	try {
		const posted: WorkletMessage[] = []
		const post = port2.postMessage.bind(port2)
		port2.postMessage = (message: WorkletMessage) => {
			posted.push(structuredClone(message))
			post(message)
		}
		vi.resetModules()
		vi.stubGlobal(
			'AudioWorkletProcessor',
			class {
				port = port2
			},
		)
		const register = vi.fn<(name: string, processor: new () => Worklet) => void>()
		vi.stubGlobal('registerProcessor', register)
		await import('../src/asr/worklet-entry')
		const registration = register.mock.calls[0]
		if (!registration) throw new Error('worklet processor did not register')
		const worklet = new registration[1]()
		port2.on('message', (message: { type: string }) => {
			if (message.type !== 'start') return
			worklet.process([[new Float32Array(ordinary.length).fill(0.5)]], [], {})
			worklet.process([[Float32Array.from(tail, (sample) => sample / 32768)]], [], {})
		})

		const sent: ReturnType<typeof decodeFrame>[] = []
		const firstAudio = deferred()
		const cancelled = deferred()
		const sendCommand = port1.postMessage.bind(port1)
		port1.postMessage = (command: { type: string }) => {
			sendCommand(command)
			if (action === 'cancel-start' && command.type === 'start') {
				// Win before the engine's capture-ready continuation, with a real graph attached.
				queueMicrotask(() => cancelled.resolve(engine.stop()))
			}
		}
		vi.stubGlobal('navigator', {
			mediaDevices: {
				getUserMedia: async () => ({
					getTracks: () => [{ stop() {} }],
				}),
			},
		})
		vi.stubGlobal(
			'AudioWorkletNode',
			class {
				port = port1
				connect() {}
				disconnect() {}
			},
		)
		vi.stubGlobal(
			'AudioContext',
			class {
				sampleRate = 16_000
				state = 'running'
				destination = {}
				audioWorklet = { addModule: async () => {} }
				createMediaStreamSource() {
					return { connect() {}, disconnect() {} }
				}
				async close() {
					this.state = 'closed'
				}
			},
		)
		const socket: WebSocketLike = {
			readyState: 1,
			bufferedAmount: 0,
			onopen: null,
			onclose: null,
			onerror: null,
			onmessage: null,
			close() {},
			send(bytes) {
				const frame = decodeFrame(bytes)
				sent.push(frame)
				if (frame.kind === 'audio' && frame.flags === 0) firstAudio.resolve()
				if (frame.kind === 'audio' && frame.flags === 3) {
					queueMicrotask(() => socket.onmessage?.({ data: finalResponse() }))
				}
			},
		}
		const engine = new DoubaoEngine({
			apiKey: 'fixture',
			resourceId: 'fixture',
			websocketFactory: () => {
				queueMicrotask(() => socket.onopen?.())
				return socket
			},
		})
		const final = vi.fn()
		const errors = vi.fn()
		engine.onFinal(final)
		engine.onError(errors)
		await engine.start()
		if (action === 'stop') {
			await firstAudio.promise
			await engine.stop()
		} else {
			await cancelled.promise
		}

		const audio = sent.filter((frame) => frame.kind === 'audio')
		expect(posted.map((message) => message.type)).toEqual(['pcm', 'pcm', 'flush-ack'])
		expect(posted[0]).toEqual({ type: 'pcm', samples: ordinary, posted: 1, final: false })
		expect(posted[1]).toMatchObject({ type: 'pcm', posted: 2, final: true })
		if (action === 'stop') {
			expect(
				audio.map(({ flags, sequence, payload }) => [flags, sequence, payload.length]),
			).toEqual([
				[0, undefined, 3200],
				[0, undefined, 256],
				[3, -4, 0],
			])
			expect(posted[1]).toMatchObject({ samples: tail })
			expect(audio[0]?.payload).toEqual(pcmBytes(ordinary))
			expect(audio[1]?.payload).toEqual(pcmBytes(tail))
			expect(final.mock.calls).toEqual([['fixture final', 1]])
		} else {
			expect(posted[1]?.type === 'pcm' && posted[1].samples.slice(0, tail.length)).toEqual(tail)
			expect(audio).toEqual([])
			expect(final).not.toHaveBeenCalled()
		}
		expect(errors).not.toHaveBeenCalled()
	} finally {
		port1.close()
		port2.close()
	}
})
