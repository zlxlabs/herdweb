import { afterEach, expect, test, vi } from 'vitest'
import {
	type ServerMessage,
	parseClientMessage,
	serialiseServerMessage,
} from '../src/session-protocol'

// Same EventTarget-based WebSocket fixture as the client connection suite, with real wire encoding.
const sockets: FakeSocket[] = []
class FakeSocket extends EventTarget {
	static readonly CONNECTING = 0
	static readonly OPEN = 1
	static readonly CLOSED = 3
	readonly sent: string[] = []
	readyState = FakeSocket.CONNECTING
	constructor() {
		super()
		sockets.push(this)
	}
	send(payload: string): void {
		this.sent.push(payload)
	}
	close(): void {
		this.readyState = FakeSocket.CLOSED
		this.dispatchEvent(new Event('close'))
	}
	open(): void {
		this.readyState = FakeSocket.OPEN
		this.dispatchEvent(new Event('open'))
	}
	receive(message: ServerMessage): void {
		this.dispatchEvent(new MessageEvent('message', { data: serialiseServerMessage(message) }))
	}
}

vi.mock('@xterm/xterm', () => ({
	Terminal: class {
		readonly options = { fontSize: 14 }
		readonly unicode = { activeVersion: '' }
		readonly cols = 80
		readonly rows = 24
		loadAddon(): void {}
		open(): void {}
		onData(): void {}
		reset(): void {}
		write(_data: string, callback?: () => void): void {
			callback?.()
		}
	},
}))
vi.mock('@xterm/addon-fit', () => ({
	FitAddon: class {
		fit(): void {}
	},
}))
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class {} }))
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }))
vi.mock('../src/index', () => ({ createHookRegistry: () => ({}), init: vi.fn() }))

afterEach(() => {
	window.dispatchEvent(new Event('pagehide'))
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

function openSocket(): FakeSocket {
	const socket = sockets.at(-1)
	if (!socket) throw new Error('No WebSocket connection attempt')
	socket.open()
	return socket
}

function announceTarget(socket: FakeSocket) {
	socket.receive({ type: 'server-ready', protocol: 2 })
	socket.receive({
		type: 'targets',
		targets: [
			{
				id: 'default',
				name: 'Default',
				processState: 'process-running',
				capabilities: { imageDrop: 'disabled' },
			},
		],
	})
	const attach = parseClientMessage(socket.sent.at(-1) ?? '')
	if (attach?.type !== 'attach-target') throw new Error('No attach-target request')
	expect(attach).toMatchObject({ targetId: 'default', cols: 80, rows: 24 })
	return { requestId: attach.requestId, targetId: attach.targetId }
}

test('only a recoverable visible rejection closes the socket and automatically reattaches once', async () => {
	vi.useFakeTimers()
	vi.stubGlobal('WebSocket', FakeSocket)
	vi.stubGlobal('__herdwebBasePath', '/')
	vi.stubGlobal('__herdwebConfig', {
		name: 'test',
		theme: { background: '#000' },
		font: { family: 'monospace', mobileSizeDefault: 13, cdnUrl: 'data:text/css,' },
		reconnect: { enabled: false },
	})
	const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
	document.body.innerHTML = '<div id="terminal"></div>'
	await import('../src/client-entry')

	const socket = openSocket()
	const request = announceTarget(socket)
	const socketCount = sockets.length
	const sentBeforeRejection = socket.sent.length
	socket.receive({ type: 'attach-rejected', ...request, reason: 'protocol-violation' })
	expect(window.term?.getConnectionStatus().state).toBe('reconnecting')
	expect.soft(socket.readyState, 'close the original socket before backoff').toBe(FakeSocket.CLOSED)
	await vi.advanceTimersByTimeAsync(500)
	window.__herdwebResize?.()
	expect
		.soft(socket.sent, 'resize must not send on the rejected socket')
		.toHaveLength(sentBeforeRejection)
	expect(sockets).toHaveLength(socketCount)
	await vi.advanceTimersByTimeAsync(500)
	expect(sockets).toHaveLength(socketCount + 1)
	const retrySocket = openSocket()
	expect(retrySocket).not.toBe(socket)
	expect.soft(retrySocket.sent, 'do not attach before targets').toHaveLength(0)
	const retry = announceTarget(retrySocket)
	expect.soft(retrySocket.sent, 'send exactly one attach-target after targets').toHaveLength(1)
	expect(retry.requestId).not.toBe(request.requestId)
	const attachmentId = 'retry-attachment'
	retrySocket.receive({ type: 'attach-started', ...retry, attachmentId })
	retrySocket.receive({
		type: 'snapshot',
		attachmentId,
		data: 'ready',
		sessionId: 'retry',
		outputWatermark: 0,
	})
	expect(parseClientMessage(retrySocket.sent.at(-1) ?? '')).toEqual({
		type: 'snapshot-applied',
		requestId: retry.requestId,
		attachmentId,
	})
	retrySocket.receive({ type: 'attach-committed', ...retry, attachmentId })
	expect(window.term?.getConnectionStatus().state).toBe('synced')
	expect(window.term?.isConnected()).toBe(true)
	// The original socket's close event must not cause another reconnect.
	await vi.advanceTimersByTimeAsync(4_000)
	expect(sockets).toHaveLength(socketCount + 1)
	expect(retrySocket.readyState).toBe(FakeSocket.OPEN)
	expect(window.term?.getConnectionStatus().state).toBe('synced')

	window.term?.requestReconnect()
	await vi.advanceTimersByTimeAsync(0)
	for (const reason of ['unknown-target', 'target-start-failed', 'protocol-violation'] as const) {
		const socket = openSocket()
		const request = announceTarget(socket)
		const hidden = reason === 'protocol-violation'
		if (hidden) {
			visibility.mockReturnValue('hidden')
			document.dispatchEvent(new Event('visibilitychange'))
		}
		if (reason === 'target-start-failed') {
			socket.receive({ type: 'attach-started', ...request, attachmentId: 'failed-attachment' })
		}
		const timerCount = vi.getTimerCount()
		socket.receive({ type: 'attach-rejected', ...request, reason })
		expect(window.term?.getConnectionStatus()).toMatchObject({
			state: 'disconnected',
			lastFailureReason: 'protocol-error',
		})
		expect(window.term?.getAttachmentId?.()).toBeNull()
		expect(vi.getTimerCount()).toBe(
			hidden ? 0 : timerCount - Number(reason === 'target-start-failed'),
		)
		await vi.advanceTimersByTimeAsync(1_000)
		expect(sockets.at(-1)).toBe(socket)
		if (hidden) {
			visibility.mockRestore()
			document.dispatchEvent(new Event('visibilitychange'))
		} else window.term?.requestReconnect()
		await vi.advanceTimersByTimeAsync(0)
	}

	const endedSocket = openSocket()
	const ended = announceTarget(endedSocket)
	endedSocket.receive({ type: 'attach-started', ...ended, attachmentId: 'ended-attachment' })
	endedSocket.receive({ type: 'attach-rejected', ...ended, reason: 'target-process-exited' })
	expect(window.term?.getConnectionStatus().state).toBe('disconnected')
	expect(document.querySelector('#herdweb-session-status')?.textContent).toContain('Session ended')
	await vi.advanceTimersByTimeAsync(20_000)
	expect(sockets.at(-1)).toBe(endedSocket)
})
