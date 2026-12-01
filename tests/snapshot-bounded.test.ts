import { type ChildProcess, spawn } from 'node:child_process'
import { on, once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import XtermHeadless from '@xterm/headless'
import { expect, test, vi } from 'vitest'
import WebSocket from 'ws'
import { createSessionClient } from '../src/serve'
import {
	type ClientMessage,
	type ServerMessage,
	parseServerMessage,
	serialiseServerMessage,
} from '../src/session-protocol'

const cols = 400
// One printable byte survives the initial snapshot if the producer starts before attach.
const inputReady = '>'
const ready = '\x1b]0;SNAPSHOT_READY\x07'

// A real PTY producer that changes foreground truecolor on every cell.
function ptyProducer(fill: string) {
	return `
process.stdin.setRawMode(true);
process.stdin.on('data', (input) => {
  if (input.toString() === 'f') {
    const dense = Array.from({ length: ${cols} }, (_, x) =>
      '\\x1b[38;2;' + (x % 256) + ';' + (255 - x % 256) + ';127m' + (x % 2 ? '"' : 'é')).join('');
    process.stdout.write('\\r\\x1b[2K');
    ${fill}
    process.stdout.write(${JSON.stringify(ready)});
  } else {
    process.stdout.write(input.toString() === 'x' ? 'POST_SNAPSHOT' : 'POST_COMMIT');
  }
});
process.stdout.write(${JSON.stringify(inputReady)});`
}

async function reservePort(): Promise<number> {
	const server = createServer().listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	await new Promise<void>((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()))
	})
	if (address === null || typeof address === 'string') throw new Error('Missing test port')
	return address.port
}

function openClient(port: number) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` })
	let closed: number | undefined
	ws.once('close', (code) => {
		closed = code
	})
	const messages = on(ws, 'message', { close: ['close'], signal: AbortSignal.timeout(25_000) })
	return {
		ws,
		send(message: ClientMessage) {
			ws.send(JSON.stringify(message))
		},
		async read<T extends ServerMessage['type']>(type: T) {
			for (;;) {
				const { value, done } = await messages.next()
				if (done) throw new Error(`WebSocket closed before ${type} (code ${closed})`)
				const [raw] = value
				if (!Buffer.isBuffer(raw)) throw new Error('Expected a raw WebSocket buffer')
				const message = parseServerMessage(raw.toString('utf8'))
				if (message?.type === type) {
					// oxlint-disable-next-line typescript/consistent-type-assertions -- the frame type was checked above
					return { raw, message: message as Extract<ServerMessage, { type: T }> }
				}
			}
		},
	}
}

async function attach(client: ReturnType<typeof openClient>, requestId: string, rows: number) {
	await client.read('server-ready')
	client.send({ type: 'attach-target', targetId: 'default', requestId, cols, rows })
	const { raw, message: snapshot } = await client.read('snapshot')
	return {
		client,
		raw,
		snapshot,
		ack: () =>
			client.send({
				type: 'snapshot-applied',
				requestId,
				attachmentId: snapshot.attachmentId,
			}),
	}
}

async function withLateAttach(
	rows: number,
	producer: string,
	check: (fixture: {
		late: Awaited<ReturnType<typeof attach>>
		input: (data: string) => void
		watermark: number
		terminal: InstanceType<typeof XtermHeadless.Terminal>
	}) => Promise<void>,
) {
	const port = await reservePort()
	const dir = mkdtempSync(join(tmpdir(), 'herdweb-bounded-snapshot-'))
	const config = join(dir, 'herdweb.config.ts')
	let proc: ChildProcess | undefined
	const clients: WebSocket[] = []
	const terminal = new XtermHeadless.Terminal({ cols, rows, allowProposedApi: true })
	try {
		writeFileSync(config, 'export default {}')
		const args = ['serve', '--config', config, '--port', String(port)]
		const server = spawn(
			process.execPath,
			['--import', 'tsx', 'cli.ts', ...args, '--', process.execPath, '-e', producer],
			{
				cwd: join(import.meta.dirname, '..'),
				stdio: ['ignore', 'pipe', 'inherit'],
				env: { ...process.env, XDG_STATE_HOME: dir },
			},
		)
		proc = server
		const lines = createInterface({ input: server.stdout })
		let listening = false
		for await (const [line] of on(lines, 'line', {
			close: ['close'],
			signal: AbortSignal.timeout(60_000),
		})) {
			if (typeof line === 'string' && line.startsWith('herdweb: serving on ')) {
				listening = true
				break
			}
		}
		lines.close()
		if (!listening) throw new Error('Serve exited without announcing readiness')

		function connect(requestId: string) {
			const client = openClient(port)
			clients.push(client.ws)
			return attach(client, requestId, rows)
		}

		const watcher = await connect('watcher')
		expect(watcher.snapshot.historyTruncated).toBeUndefined()
		// Early input can be echoed and wrap before the producer enables raw mode.
		if (!watcher.snapshot.data.includes(inputReady)) {
			const { message } = await watcher.client.read('output')
			expect(message.data).toBe(inputReady)
		}
		watcher.ack()
		await watcher.client.read('attach-committed')
		const input = (data: string) =>
			watcher.client.send({ type: 'input', attachmentId: watcher.snapshot.attachmentId, data })
		input('f')
		let tail = ''
		let watermark = 0
		while (!tail.endsWith(ready)) {
			const { message } = await watcher.client.read('output')
			tail = (tail + message.data).slice(-ready.length)
			watermark = message.seq
		}

		const late = await connect('late')
		await new Promise<void>((resolve) => terminal.write(late.snapshot.data, resolve))
		await check({ late, input, watermark, terminal })
	} finally {
		terminal.dispose()
		for (const ws of clients) ws.terminate()
		if (proc && proc.exitCode === null && proc.signalCode === null) {
			const exit = once(proc, 'exit')
			proc.kill('SIGINT')
			await exit
		}
		rmSync(dir, { recursive: true, force: true })
	}
}

test('real late attach bounds the wire snapshot and preserves the screen and output boundary', async () => {
	const rows = 24
	// Fill 5,000 history rows, with the latest 96 dense enough to exceed the send limit.
	const producer = ptyProducer(`
    const history = 'OLDER_HISTORY\\n'.repeat(4904) + (dense + '\\n').repeat(96);
    process.stdout.write(history + (dense + '\\n').repeat(${rows - 1}) + dense +
      '\\x1b[24;1H\\x1b[0m\\x1b[2KSCREEN_READY\\x1b[4;11H\\x1b[?1h\\x1b[?1000h\\x1b[?1006h');`)
	await withLateAttach(rows, producer, async ({ late, input, watermark, terminal }) => {
		expect(late.raw.byteLength).toBeLessThanOrEqual(512 * 1024)
		expect(late.snapshot.historyTruncated).toBe(true)
		expect(late.snapshot.data).not.toContain('OLDER_HISTORY')
		expect(late.snapshot.outputWatermark).toBe(watermark)
		const screen = terminal.buffer.active
		expect(screen.baseY).toBeGreaterThan(0)
		expect(screen.baseY).toBe(5000 - (late.snapshot.linesOmitted ?? 0))
		const denseLine = screen.getLine(screen.baseY + 22)
		expect(denseLine?.translateToString()).toBe('é"'.repeat(cols / 2))
		expect(denseLine?.getCell(0)?.getFgColor()).toBe(0x00ff7f)
		expect(screen.getLine(screen.baseY + 23)?.translateToString(true)).toBe('SCREEN_READY')
		expect([screen.cursorX, screen.cursorY]).toEqual([10, 3])
		expect(terminal.modes.applicationCursorKeysMode).toBe(true)
		expect(late.snapshot.data).toContain('\x1b[?1006h')

		input('x')
		const beforeCommit = await late.client.read('output')
		expect(beforeCommit.message).toMatchObject({ seq: watermark + 1, data: 'POST_SNAPSHOT' })
		late.ack()
		expect((await late.client.read('attach-committed')).message).toMatchObject({
			requestId: 'late',
			attachmentId: late.snapshot.attachmentId,
			targetId: 'default',
		})
		input('y')
		expect((await late.client.read('output')).message).toMatchObject({
			seq: watermark + 2,
			data: 'POST_COMMIT',
		})
	})
}, 90_000)

test('real zero-history attach preserves trailing background-only rows and the cursor', async () => {
	const rows = 55
	const producer = ptyProducer(`
    // Two history rows plus 52 dense screen rows leave no room for any history.
    const stripe = '\\x1b[42m\\x1b[2K';
    process.stdout.write((dense + '\\n').repeat(${rows - 1}) + stripe +
      ('\\n' + stripe).repeat(2) + '\\x1b[0m\\x1b[4;11H');`)
	await withLateAttach(rows, producer, async ({ late, watermark, terminal }) => {
		expect(late.raw.byteLength).toBeLessThanOrEqual(512 * 1024)
		expect(late.snapshot).toMatchObject({
			historyTruncated: true,
			linesOmitted: 2,
			outputWatermark: watermark,
		})
		const screen = terminal.buffer.active
		expect(screen.baseY).toBe(0)
		expect([screen.cursorX, screen.cursorY]).toEqual([10, 3])
		late.ack()
		expect((await late.client.read('attach-committed')).message).toMatchObject({
			requestId: 'late',
			attachmentId: late.snapshot.attachmentId,
			targetId: 'default',
		})
		for (let y = rows - 3; y < rows; y++) {
			const line = screen.getLine(y)
			expect(line?.translateToString(true)).toBe('')
			const backgrounds = Array.from({ length: cols }, (_, x) => line?.getCell(x)?.getBgColor())
			expect([...new Set(backgrounds)], `screen row ${y + 1}`).toEqual([2])
		}
	})
}, 90_000)

test('an oversized screen-only frame on an empty socket is sent and logged', () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
	try {
		const raw = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), close: vi.fn() }
		const message = {
			type: 'snapshot' as const,
			attachmentId: 'attachment',
			sessionId: 'session',
			outputWatermark: 1,
			data: '\x1b[38;2;255;255;255mX'.repeat(50_000),
		}
		const payload = serialiseServerMessage(message)
		const frameBytes = Buffer.byteLength(payload)
		expect(frameBytes).toBeGreaterThan(1024 * 1024)
		createSessionClient(raw as unknown as WebSocket).send(message, 'dense')
		expect(raw.close).not.toHaveBeenCalled()
		expect(raw.send).toHaveBeenCalledExactlyOnceWith(payload)
		expect(warn).toHaveBeenCalledWith('herdweb: frame-too-large', {
			frameType: 'snapshot',
			frameBytes,
			bufferedBytes: 0,
			target: 'dense',
		})
	} finally {
		warn.mockRestore()
	}
})
