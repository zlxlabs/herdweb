import { afterEach, expect, test, vi } from 'vitest'
import type { AsrEngine } from '../src/asr/types'
import { defineConfig } from '../src/config'
import { createMicController } from '../src/controls/mic-controller'
import { createHookRegistry } from '../src/hooks/registry'
import { type SessionServerMessage, SharedTerminalSession } from '../src/session'
import { parseClientMessage } from '../src/session-protocol'

vi.mock('@xterm/xterm', () => ({
	Terminal: class {
		readonly options = { fontSize: 14 }
		readonly unicode = { activeVersion: '' }
		cols = 80
		rows = 24
		loadAddon(): void {}
		open(): void {}
		reset(): void {}
		onData(): void {}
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
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }))
vi.mock('../src/index', async () => ({
	createHookRegistry: (await import('../src/hooks/registry')).createHookRegistry,
	init: vi.fn(),
}))

class Socket extends EventTarget {
	static readonly OPEN = 1
	static readonly CONNECTING = 0
	readonly sent: string[] = []
	readonly bufferedAmount = 0
	readyState = Socket.CONNECTING

	send(payload: string): void {
		this.sent.push(payload)
	}
	close(): void {}

	receive(message: object): void {
		this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }))
	}

	inputActions() {
		return this.sent.map(parseClientMessage).filter((frame) => frame?.type === 'input-action')
	}
}

const attachmentId = 'attachment-one'
const engine: AsrEngine = {
	start: async () => {},
	stop: async () => {},
	isSupported: () => true,
	onError: () => () => {},
	onFinal: () => () => {},
	onPartial: () => () => {},
}

async function boot(sessionId: string) {
	const config = defineConfig({ asr: { enabled: true, autoEnter: false } })
	document.body.innerHTML = '<div id="terminal"></div>'
	vi.stubGlobal('WebSocket', Socket)
	vi.stubGlobal('__herdwebConfig', {
		...config,
		font: { ...config.font, cdnUrl: '' },
		targetCount: 1,
	})
	vi.stubGlobal('__herdwebBasePath', '/')
	await import('../src/client-entry')
	const socket = window.__herdwebSockets?.[0]
	const term = window.term
	if (!(socket instanceof Socket) || !term) throw new Error('client did not boot')
	socket.readyState = Socket.OPEN
	socket.dispatchEvent(new Event('open'))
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
	const attach = socket.sent
		.map(parseClientMessage)
		.find((frame) => frame?.type === 'attach-target')
	if (!attach) throw new Error('client did not request an attachment')
	const scope = { requestId: attach.requestId, targetId: attach.targetId, attachmentId }
	socket.receive({ type: 'attach-started', ...scope })
	socket.receive({ type: 'snapshot', attachmentId, sessionId, data: '', outputWatermark: 0 })
	socket.receive({ type: 'attach-committed', ...scope })
	expect(term.isConnected()).toBe(true)

	const hooks = createHookRegistry()
	const controller = createMicController({ term, config, hooks, engine })
	const send = controller?.preview.element.querySelector<HTMLButtonElement>('.wt-composer-send')
	if (!controller || !send) throw new Error('missing composer send button')
	return { controller, hooks, send, socket }
}

function holdHook(): { promise: Promise<void>; release: () => void } {
	let release!: () => void
	const promise = new Promise<void>((resolve) => {
		release = resolve
	})
	return { promise, release }
}

function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => {
	window.dispatchEvent(new Event('beforeunload'))
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
	vi.resetModules()
	localStorage.clear()
})

test('hook blocks once, then overlapping Send clicks yield one frame, pending receipt and PTY write', async () => {
	const session = new SharedTerminalSession(['cat'])
	const messages: SessionServerMessage[] = []
	const client = { send: (message: SessionServerMessage) => messages.push(message), close() {} }
	try {
		await session.addClient(client)
		const snapshot = messages.find((message) => message.type === 'snapshot')
		if (!snapshot) throw new Error('missing PTY snapshot')
		const write = vi.spyOn(Reflect.get(session, 'pty'), 'write')
		const { controller, hooks, send, socket } = await boot(snapshot.sessionId)
		try {
			controller.preview.show('first draft')
			const reject = hooks.on('beforeSendData', () => ({ block: true }))
			send.click()
			await flush()
			expect(socket.inputActions()).toEqual([])
			expect(controller.preview.getPending()).toBeNull()
			expect(controller.preview.getText()).toBe('first draft')
			reject.dispose()

			const gate = holdHook()
			let hookCalls = 0
			hooks.on('beforeSendData', async () => {
				hookCalls++
				await gate.promise
				return undefined
			})
			send.click()
			send.click()
			expect(socket.inputActions()).toEqual([])
			gate.release()
			await flush()

			const frames = socket.inputActions()
			for (const frame of frames) session.handleClientMessage(client, frame)
			expect(frames).toHaveLength(1)
			expect(hookCalls).toBe(1)
			const [frame] = frames
			if (!frame) throw new Error('missing input-action')
			expect(frame).toEqual({
				type: 'input-action',
				attachmentId,
				id: expect.any(String),
				data: 'first draft',
			})
			expect(frame.id).not.toBe('')
			const wire = socket.sent.filter((payload) => JSON.parse(payload).type === 'input-action')
			expect(wire).toEqual([JSON.stringify(frame)])
			expect(write.mock.calls).toEqual([['first draft']])
			expect(controller.preview.getPending()).toEqual({
				status: 'pending',
				id: frame.id,
				sessionId: snapshot.sessionId,
				sourceText: 'first draft',
				data: 'first draft',
			})
			const ack = { type: 'input-accepted', id: frame.id }
			expect(messages.filter((message) => message.type === 'input-accepted')).toEqual([ack])
			socket.receive({ ...ack, attachmentId })
			expect(controller.preview.getPending()).toBeNull()
			expect(controller.preview.getText()).toBe('')

			controller.preview.show('second draft')
			send.click()
			await flush()
			const nextFrames = socket.inputActions()
			expect(nextFrames).toHaveLength(2)
			const second = nextFrames[1]
			if (!second) throw new Error('missing second input-action')
			expect(second.id).not.toBe(frame.id)
			expect(second.data).toBe('second draft')
			session.handleClientMessage(client, second)
			expect(write.mock.calls).toEqual([['first draft'], ['second draft']])
		} finally {
			controller.dispose()
		}
	} finally {
		await session.dispose()
	}
})

test('a target round trip invalidates an older send without blocking the new draft', async () => {
	const { controller, hooks, send, socket } = await boot('session-one')
	try {
		const stale = holdHook()
		const current = holdHook()
		const seen: string[] = []
		hooks.on('beforeSendData', async ({ data }) => {
			seen.push(data)
			await (data === 'old draft' ? stale.promise : current.promise)
			return undefined
		})
		controller.preview.show('old draft')
		send.click()
		controller.setTarget('other')
		controller.setTarget('default')
		controller.preview.show('new draft')
		send.click()
		stale.release()
		await flush()
		expect(socket.inputActions()).toEqual([])
		send.click()
		current.release()
		await flush()
		expect(seen).toEqual(['old draft', 'new draft'])
		expect(socket.inputActions().map((frame) => frame.data)).toEqual(['new draft'])
	} finally {
		controller.dispose()
	}
})
