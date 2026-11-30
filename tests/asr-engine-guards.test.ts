import { afterEach, expect, test, vi } from 'vitest'
import { DoubaoEngine, type WebSocketLike } from '../src/asr/doubao/engine'
import { decodeFrame } from '../src/asr/doubao/protocol'

function session() {
	const send = vi.fn<(data: Uint8Array) => void>()
	const close = vi.fn()
	const socket: WebSocketLike = {
		readyState: 1,
		bufferedAmount: 0,
		onopen: null,
		onclose: null,
		onerror: null,
		onmessage: null,
		send,
		close,
	}
	const engine = new DoubaoEngine({
		apiKey: 'fixture',
		resourceId: 'fixture',
		websocketFactory: () => socket,
		capture: { start: async () => {}, stop: async () => {}, getPcmInFlightBytes: () => 0 },
	})
	return { engine, send, close, open: () => socket.onopen?.() }
}

afterEach(() => vi.useRealTimers())

test('R3: the reportError latch emits only the first error', () => {
	const { engine } = session()
	const onError = vi.fn()
	engine.onError(onError)
	// biome-ignore lint/complexity/useLiteralKeys: Exercise the private latch in isolation from outer lifecycle checks.
	const reportError = engine['reportError'].bind(engine)
	reportError('network-too-slow')
	reportError('socket-closed')
	expect(onError.mock.calls).toEqual([['network-too-slow']])
})

test('R4: PCM cannot reach the socket while the engine is starting', async () => {
	vi.useFakeTimers()
	const { engine, send, open } = session()
	const starting = engine.start()
	const samples = new Int16Array([1234])
	engine.ingestPcm(samples)
	expect(send).not.toHaveBeenCalled()
	open()
	await starting
	engine.ingestPcm(samples)
	expect(send.mock.calls.map(([bytes]) => decodeFrame(bytes).kind)).toEqual([
		'full-request',
		'audio',
	])
	const stopping = engine.stop()
	await vi.advanceTimersByTimeAsync(3_000)
	await stopping
})

test('R5: without a server final, stop closes the socket at 3 seconds', async () => {
	vi.useFakeTimers()
	const { engine, send, close, open } = session()
	const starting = engine.start()
	open()
	await starting
	const settled = vi.fn()
	const stopping = engine.stop().then(settled)
	await vi.advanceTimersByTimeAsync(2_999)
	expect(send.mock.calls.map(([bytes]) => decodeFrame(bytes))).toMatchObject([
		{ kind: 'full-request' },
		{ kind: 'audio', flags: 3 },
	])
	expect(settled).not.toHaveBeenCalled()
	expect(close).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(1)
	expect(settled).toHaveBeenCalledTimes(1)
	expect(close).toHaveBeenCalledTimes(1)
	await stopping
})
