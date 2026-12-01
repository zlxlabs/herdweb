import { afterEach, expect, test, vi } from 'vitest'

vi.mock('@xterm/xterm', () => ({
	Terminal: class {
		readonly unicode = { activeVersion: '' }
		readonly cols = 80
		readonly rows = 24

		loadAddon(): void {}
		open(): void {}
		onData(): void {}
		reset(): void {}
		write(_data: string, onDrained?: () => void): void {
			onDrained?.()
		}
	},
}))
vi.mock('@xterm/addon-fit', () => ({
	FitAddon: class {
		fit(): void {}
	},
}))
vi.mock('../src/index', () => ({ createHookRegistry: () => ({}), init: vi.fn() }))

class SendQueueSocket extends EventTarget {
	static readonly CONNECTING = 0
	static readonly OPEN = 1
	static readonly CLOSED = 3
	readyState = SendQueueSocket.CONNECTING
	bufferedAmount = 0
	readonly frames: { type: string; requestId?: string; data?: string }[] = []

	open(): void {
		this.readyState = SendQueueSocket.OPEN
		this.dispatchEvent(new Event('open'))
	}

	close(): void {
		this.readyState = SendQueueSocket.CLOSED
		this.dispatchEvent(new Event('close'))
	}

	send(payload: string): void {
		const frame = JSON.parse(payload)
		this.frames.push(frame)
		if (frame.type === 'input') this.bufferedAmount += new TextEncoder().encode(payload).byteLength
	}

	receive(frame: object): void {
		this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
	}
}

afterEach(() => {
	document.dispatchEvent(new Event('freeze'))
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

test('draining and refilling before the first sample does not count as a stalled interval', async () => {
	vi.useFakeTimers()
	document.body.innerHTML = '<div id="terminal"></div>'
	vi.stubGlobal('__herdwebConfig', {
		font: { family: 'monospace', mobileSizeDefault: 13, cdnUrl: '' },
		theme: { background: '#000' },
		targetMode: 'single',
	})
	vi.stubGlobal('__herdwebBasePath', '/')
	vi.stubGlobal('WebSocket', SendQueueSocket)
	await import('../src/client-entry')
	const socket = window.__herdwebSockets?.[0]
	const term = window.term
	if (!(socket instanceof SendQueueSocket) || !term) throw new Error('client did not start')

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
	const attach = socket.frames.at(-1)
	expect(attach).toMatchObject({ type: 'attach-target', requestId: expect.any(String) })
	const attachment = {
		requestId: attach?.requestId,
		targetId: 'default',
		attachmentId: 'backlog-test',
	}
	socket.receive({ type: 'attach-started', ...attachment })
	socket.receive({
		type: 'snapshot',
		attachmentId: attachment.attachmentId,
		data: 'ready',
		sessionId: 'session',
		outputWatermark: 0,
	})
	socket.receive({ type: 'attach-committed', ...attachment })
	expect(term.getConnectionStatus().state).toBe('synced')

	term.input('a', true)
	const firstAmount = socket.bufferedAmount
	expect(firstAmount).toBeGreaterThan(0)
	await vi.advanceTimersByTimeAsync(50)
	socket.bufferedAmount = 0
	term.input('b', true)
	expect(
		socket.frames.filter((frame) => frame.type === 'input').map((frame) => frame.data),
	).toEqual(['a', 'b'])
	expect(socket.bufferedAmount).toBe(firstAmount)
	await vi.advanceTimersByTimeAsync(150)

	expect(term.getConnectionStatus()).toMatchObject({ state: 'synced', lastFailureReason: null })
	expect(socket.readyState).toBe(SendQueueSocket.OPEN)
	expect(window.__herdwebSockets?.[0]).toBe(socket)
})
