import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { Event as DOMEvent, EventTarget as DOMEventTarget } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { defineConfig } from '../src/config'
import { createHookRegistry } from '../src/hooks/registry'

const sockets: FakeSocket[] = []
let hooks: ReturnType<typeof createHookRegistry>

class FakeSocket extends DOMEventTarget {
	static readonly CONNECTING = 0
	static readonly OPEN = 1
	readyState = FakeSocket.CONNECTING
	bufferedAmount = 0
	readonly sent: string[] = []

	constructor() {
		super()
		sockets.push(this)
	}

	open(): void {
		this.readyState = FakeSocket.OPEN
		this.dispatchEvent(new DOMEvent('open'))
	}

	close(): void {
		this.readyState = 3
		this.dispatchEvent(new DOMEvent('close'))
	}

	send(data: string): void {
		this.sent.push(data)
	}

	receive(message: Record<string, unknown>): void {
		this.dispatchEvent(Object.assign(new DOMEvent('message'), { data: JSON.stringify(message) }))
	}

	frames(): Record<string, unknown>[] {
		return this.sent.map((data) => JSON.parse(data) as Record<string, unknown>)
	}
}

vi.mock('@xterm/xterm', () => ({
	Terminal: class {
		readonly cols = 80
		readonly rows = 24
		readonly unicode = { activeVersion: '' }
		readonly options = { fontSize: 14 }
		readonly textarea = document.createElement('textarea')
		loadAddon(): void {}
		open(container: HTMLElement): void {
			container.appendChild(this.textarea)
		}
		onData(): { dispose(): void } {
			return { dispose() {} }
		}
		reset(): void {}
		write(_data: string, done: () => void): void {
			done()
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
vi.mock('../src/index', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/index')>()),
	createHookRegistry: () => hooks,
}))

function currentSocket(): FakeSocket {
	const socket = sockets.at(-1)
	if (!socket) throw new Error('client-entry did not open a socket')
	return socket
}

async function boot(): Promise<FakeSocket> {
	await import('../src/client-entry')
	await vi.waitFor(() => expect(document.getElementById('wt-toolbar')).not.toBeNull())
	return currentSocket()
}

function startAttach(socket: FakeSocket, attachmentId: string): () => void {
	socket.open()
	socket.receive({ type: 'server-ready', protocol: 2 })
	const targetId = 'default'
	socket.receive({
		type: 'targets',
		targets: [
			{
				id: targetId,
				name: 'Default',
				processState: 'process-running',
				capabilities: { imageDrop: 'disabled' },
			},
		],
	})
	const attach = socket.frames().at(-1)
	expect(attach).toMatchObject({ type: 'attach-target', targetId })
	const scope = { requestId: attach?.requestId, targetId, attachmentId }
	socket.receive({ type: 'attach-started', ...scope })
	socket.receive({
		type: 'snapshot',
		attachmentId,
		sessionId: 'session',
		data: '',
		outputWatermark: 0,
	})
	expect(socket.frames().at(-1)).toMatchObject({ type: 'snapshot-applied', attachmentId })
	return () => socket.receive({ type: 'attach-committed', ...scope })
}

function inputFrames(socket: FakeSocket): Record<string, unknown>[] {
	return socket.frames().filter((frame) => frame.type === 'input')
}

function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolve!: () => void
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

beforeEach(() => {
	GlobalRegistrator.register()
	vi.resetModules()
	sockets.length = 0
	hooks = createHookRegistry()
	document.body.innerHTML = '<div id="terminal"></div>'
	Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 1 })
	Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 })
	Object.defineProperty(document, 'fonts', {
		configurable: true,
		value: { ready: Promise.resolve() },
	})
	const config = defineConfig({
		font: { cdnUrl: 'data:text/css,' },
		mobile: { initData: 'init\r' },
	})
	vi.stubGlobal('__herdwebConfig', { ...config, targetCount: config.targets.length })
	vi.stubGlobal('__herdwebBasePath', '/')
	vi.stubGlobal('WebSocket', FakeSocket)
})

afterEach(async () => {
	window.dispatchEvent(new Event('beforeunload'))
	document.dispatchEvent(new Event('freeze'))
	vi.unstubAllGlobals()
	await GlobalRegistrator.unregister()
})

describe('mobile init attachment guard', () => {
	test('sends once on first commit, never before commit or after reconnect', async () => {
		const before = vi.fn(() => ({ data: 'hooked-init\r' }))
		hooks.on('beforeSendData', before)
		const socket = await boot()
		expect(inputFrames(socket)).toEqual([])
		expect(before).not.toHaveBeenCalled()
		const commit = startAttach(socket, 'att-a')
		expect(window.term?.getConnectionStatus().state).toBe('syncing')
		expect(inputFrames(socket)).toEqual([])
		expect(before).not.toHaveBeenCalled()

		commit()
		const sent = [{ type: 'input', attachmentId: 'att-a', data: 'hooked-init\r' }]
		await vi.waitFor(() => expect(inputFrames(socket)).toEqual(sent))
		expect(before).toHaveBeenCalledWith(
			expect.objectContaining({ source: 'mobile-init', data: 'init\r' }),
		)

		window.term?.requestReconnect()
		await Promise.resolve()
		const next = currentSocket()
		expect(next).not.toBe(socket)
		startAttach(next, 'att-b')()
		expect(window.term?.isConnected()).toBe(true)
		await new Promise<void>((resolve) => setTimeout(resolve, 0))
		expect(before).toHaveBeenCalledTimes(1)
		expect(inputFrames(socket)).toEqual(sent)
		expect(inputFrames(next)).toEqual([])
	})

	test('waits for overlayReady hooks when the attachment commits during setup', async () => {
		const overlayReady = deferred()
		const finishSetup = deferred()
		const before = vi.fn(() => ({ data: 'registered-at-ready\r' }))
		hooks.on('overlayReady', async () => {
			overlayReady.resolve()
			await finishSetup.promise
			hooks.on('beforeSendData', before)
		})
		const socket = await boot()
		await overlayReady.promise
		startAttach(socket, 'att-a')()
		expect(window.term?.isConnected()).toBe(true)
		// Drain an unguarded send while setup is still explicitly held open.
		await new Promise<void>((resolve) => setTimeout(resolve, 0))
		expect(inputFrames(socket)).toEqual([])

		finishSetup.resolve()
		await vi.waitFor(() =>
			expect(inputFrames(socket)).toEqual([
				{ type: 'input', attachmentId: 'att-a', data: 'registered-at-ready\r' },
			]),
		)
		expect(before).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ source: 'mobile-init', data: 'init\r' }),
		)
	})

	test('drops initData after an async hook crosses A→B', async () => {
		const gate = deferred()
		const before = vi.fn(async () => {
			await gate.promise
			return undefined
		})
		hooks.on('beforeSendData', before)
		const socket = await boot()
		startAttach(socket, 'att-a')()
		await vi.waitFor(() => expect(before).toHaveBeenCalledTimes(1))

		window.term?.requestReconnect()
		await Promise.resolve()
		const next = currentSocket()
		expect(next).not.toBe(socket)
		startAttach(next, 'att-b')()
		expect(window.term?.isConnected()).toBe(true)
		gate.resolve()
		await new Promise<void>((resolve) => setTimeout(resolve, 0))

		expect(before).toHaveBeenCalledTimes(1)
		expect(inputFrames(socket)).toEqual([])
		expect(inputFrames(next)).toEqual([])
	})
})
