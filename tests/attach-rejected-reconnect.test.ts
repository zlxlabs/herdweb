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

function openAttachment() {
	const socket = sockets.at(-1)
	if (!socket) throw new Error('No WebSocket connection attempt')
	socket.open()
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
	return { socket, requestId: attach.requestId, targetId: attach.targetId }
}

test('only a recoverable visible attach rejection automatically reconnects', async () => {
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

	for (const reason of ['unknown-target', 'target-start-failed', 'protocol-violation'] as const) {
		const { socket, ...request } = openAttachment()
		if (reason === 'protocol-violation') {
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
		expect(vi.getTimerCount()).toBe(timerCount - Number(reason === 'target-start-failed'))
		await vi.advanceTimersByTimeAsync(1_000)
		expect(sockets.at(-1)).toBe(socket)
		if (reason === 'protocol-violation') {
			visibility.mockRestore()
			document.dispatchEvent(new Event('visibilitychange'))
		} else window.term?.requestReconnect()
		await vi.advanceTimersByTimeAsync(0)
	}

	const { socket, ...request } = openAttachment()
	socket.receive({ type: 'attach-rejected', ...request, reason: 'protocol-violation' })
	expect(window.term?.getConnectionStatus().state).toBe('reconnecting')
	await vi.advanceTimersByTimeAsync(1_000)
	expect(sockets.at(-1)).not.toBe(socket)
	const { socket: retrySocket, ...retry } = openAttachment()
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

	window.term?.requestReconnect()
	await vi.advanceTimersByTimeAsync(0)
	const { socket: endedSocket, ...ended } = openAttachment()
	endedSocket.receive({ type: 'attach-started', ...ended, attachmentId: 'ended-attachment' })
	endedSocket.receive({ type: 'attach-rejected', ...ended, reason: 'target-process-exited' })
	expect(window.term?.getConnectionStatus().state).toBe('disconnected')
	expect(document.querySelector('#herdweb-session-status')?.textContent).toContain('Session ended')
	await vi.advanceTimersByTimeAsync(20_000)
	expect(sockets.at(-1)).toBe(endedSocket)
})
