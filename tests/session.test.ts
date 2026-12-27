import { SerializeAddon } from '@xterm/addon-serialize'
import XtermHeadless from '@xterm/headless'
import { describe, expect, test, vi } from 'vitest'
import { type IPty, spawnPty } from '../src/pty'
import { type SessionServerMessage, SharedTerminalSession, buildSessionEnv } from '../src/session'

function createClientRecorder() {
	const messages: SessionServerMessage[] = []
	let closeCount = 0

	return {
		client: {
			send(message: SessionServerMessage) {
				messages.push(message)
			},
			close() {
				closeCount += 1
			},
		},
		getMessages() {
			return messages
		},
		getCloseCount() {
			return closeCount
		},
	}
}

type ClientRecorder = ReturnType<typeof createClientRecorder>

function receivedText(recorder: ClientRecorder): string {
	return recorder
		.getMessages()
		.map((message) => ('data' in message ? message.data : ''))
		.join('')
}

// Emit an escape sequence into the PTY, wait until it has demonstrably
// reached the session (a watcher client sees the marker), then connect a
// late client and return its snapshot.
async function lateJoinSnapshot(sequence: string): Promise<string> {
	const session = new SharedTerminalSession([
		'bash',
		'--norc',
		'--noprofile',
		'-lc',
		`printf "${sequence}sequence-applied"; sleep 5`,
	])
	try {
		const watcher = createClientRecorder()
		await session.addClient(watcher.client)
		await vi.waitFor(() => {
			expect(receivedText(watcher)).toContain('sequence-applied')
		})

		const lateClient = createClientRecorder()
		await session.addClient(lateClient.client)
		const snapshot = lateClient.getMessages().find((message) => message.type === 'snapshot')
		expect(snapshot).toBeDefined()
		return snapshot?.type === 'snapshot' ? snapshot.data : ''
	} finally {
		await session.dispose()
	}
}

// Print each step as its own PTY chunk, taking a snapshot while the PTY waits between
// steps. Returns, per step, what a late client rebuilds from "snapshot + later output".
async function snapshotAcrossSplit(...steps: string[]) {
	const prints = steps.map((_, index) => `printf %s "$${index + 1}"`).join('; read -r; ')
	const session = new SharedTerminalSession(['bash', '-c', `stty -echo; ${prints}`, '_', ...steps])
	const watcher = createClientRecorder()
	const lateClients = steps.map(() => createClientRecorder())
	try {
		await session.addClient(watcher.client)
		for (const [index, late] of lateClients.entries()) {
			// The tty turns each newline of a step into CRLF.
			await vi.waitFor(() => {
				const printed = receivedText(watcher).replaceAll('\r\n', '\n')
				expect(printed.endsWith(steps.slice(0, index + 1).join(''))).toBe(true)
			})
			await session.addClient(late.client)
			if (index < lateClients.length - 1) {
				session.handleClientMessage(watcher.client, { type: 'input', data: '\n' })
			}
		}
		await session.onExit
		const rebuilt: string[] = []
		for (const late of lateClients) {
			const snapshot = late.getMessages()[0]
			if (snapshot?.type !== 'snapshot') throw new Error('snapshot missing')
			const terminal = new XtermHeadless.Terminal({
				allowProposedApi: true,
				cols: 80,
				rows: 24,
				scrollback: 5000,
			})
			const rebuilder = new SerializeAddon()
			terminal.loadAddon(rebuilder)
			const later = late
				.getMessages()
				.filter(
					(message): message is Extract<SessionServerMessage, { type: 'output' }> =>
						message.type === 'output' && message.seq > snapshot.outputWatermark,
				)
				.map((message) => message.data)
				.join('')
			terminal.write(snapshot.data + later)
			await new Promise<void>((resolve) => terminal.write('', resolve))
			rebuilt.push(rebuilder.serialize())
		}
		const { serializeAddon } = session as unknown as { serializeAddon: { serialize(): string } }
		return {
			session,
			data: lateClients.map((late) => {
				const snapshot = late.getMessages()[0]
				return snapshot?.type === 'snapshot' ? snapshot.data : ''
			}),
			rebuilt,
			mirror: serializeAddon.serialize(),
		}
	} finally {
		await session.dispose()
	}
}

// Hold every snapshot barrier of a session; the PTY keeps running and broadcasting.
function holdSnapshotBarriers(session: SharedTerminalSession): {
	held: number
	releaseNext(): void
} {
	const { mirror } = session as unknown as { mirror: { write: MirrorWrite } }
	const write = mirror.write.bind(mirror)
	const held: Array<() => void> = []
	vi.spyOn(mirror, 'write').mockImplementation((data, callback) => {
		if (data === '') held.push(callback)
		else write(data, callback)
	})
	return {
		get held() {
			return held.length
		},
		releaseNext() {
			held.shift()?.()
		},
	}
}

function createMirrorBacklogProbe() {
	const session = new SharedTerminalSession(['bash', '--norc', '--noprofile', '-lc', 'sleep 5'])
	const pty = (session as unknown as { pty: IPty }).pty
	const mirror = (session as unknown as { mirror: { write: MirrorWrite } }).mirror
	const callbacks: Array<() => void> = []
	mirror.write = (_data, callback) => callbacks.push(callback)
	const enqueue = (
		session as unknown as { enqueueMirrorWrite(data: string, seq: number): void }
	).enqueueMirrorWrite.bind(session)
	let seq = 0
	return {
		session,
		mirror,
		pause: vi.spyOn(pty, 'pause'),
		resume: vi.spyOn(pty, 'resume'),
		callbacks,
		enqueue(data: string) {
			enqueue(data, ++seq)
		},
		chunk: 'a'.repeat(512 * 1024),
	}
}

type MirrorWrite = (data: string, callback: () => void) => void

const herdrRuntimeEnv = {
	HERDR_ENV: 'nested',
	HERDR_SESSION: 'main',
	HERDR_SOCKET_PATH: '/fixture/herdr.sock',
	HERDR_CLIENT_SOCKET_PATH: '/fixture/client.sock',
	HERDR_BIN_PATH: '/fixture/bin/herdr',
	HERDR_WORKSPACE_ID: 'w1',
	HERDR_TAB_ID: 'w1:t1',
	HERDR_PANE_ID: 'w1:p1',
	HERDR_PANE_RUNTIME_ID: 'runtime',
	HERDR_PLUGIN_FIXTURE: 'plugin-runtime',
}
const herdrUserEnv = {
	HERDR_CONFIG_PATH: '/fixture/herdr.toml',
	HERDR_PROCESS_DETECTION: '1',
	HERDR_DISABLE_SOUND: '1',
}

describe('SharedTerminalSession', () => {
	test('backpressured PTY input yields to the event loop and delivers all bytes in order', async () => {
		const chunks = ['a'.repeat(128 * 1024), '终'.repeat(64 * 1024)]
		const fixture = `
			process.stdin.setRawMode(true);
			process.stdin.setEncoding('utf8');
			const guard = setTimeout(() => process.exit(1), 5000);
			const expected = 'a'.repeat(128 * 1024) + '终'.repeat(64 * 1024);
			let received = '';
			let draining = false;
			function drain(marker) {
				if (draining) return;
				draining = true;
				process.stdin.on('data', chunk => {
					received += chunk;
					if (received.length < expected.length) return;
					clearTimeout(guard);
					process.stdin.pause();
					process.stdout.write(received === expected ? marker : 'input-mismatch');
				});
			}
			// Drain anyway on failure so a synchronous TTY write cannot wedge the runner.
			const startGuard = setTimeout(() => drain('input-blocked'), 2000);
			process.once('SIGUSR2', () => {
				clearTimeout(startGuard);
				drain('input-ok');
			});
			process.stdout.write('pty-ready');
		`
		const pty = spawnPty(process.execPath, ['-e', fixture], { cwd: process.cwd() })
		const exited = new Promise<number>((resolve) => pty.onExit(({ exitCode }) => resolve(exitCode)))
		let output = ''
		pty.onData((data) => {
			output += data
		})
		try {
			await vi.waitFor(() => expect(output).toContain('pty-ready'))
			for (const chunk of chunks) pty.write(chunk)
			// The parent must regain control while the child is still not reading.
			await new Promise<void>((resolve) => setImmediate(resolve))
			process.kill(pty.pid, 'SIGUSR2')
			expect(await exited).toBe(0)
			expect(output).not.toContain('input-blocked')
			expect(output).toContain('input-ok')
			expect(() => pty.write('closed')).toThrow(expect.objectContaining({ code: 'EBADF' }))
		} finally {
			pty.kill()
			await exited
		}
	}, 8_000)

	test('mirror backlog pauses at high watermark and resumes below low watermark', async () => {
		const { session, pause, resume, callbacks, enqueue, chunk } = createMirrorBacklogProbe()

		try {
			enqueue(chunk)
			enqueue(chunk)
			expect(pause).toHaveBeenCalledTimes(1)
			await vi.waitFor(() => expect(callbacks).toHaveLength(2))
			callbacks[0]?.()
			expect(resume).not.toHaveBeenCalled()
			callbacks[1]?.()
			expect(resume).toHaveBeenCalledTimes(1)
		} finally {
			await session.dispose()
		}
	})

	test('mirror backlog failure resumes PTY and keeps terminal failure close behavior', async () => {
		const { session, mirror, pause, resume, enqueue, chunk } = createMirrorBacklogProbe()
		const recorder = createClientRecorder()
		let writes = 0
		mirror.write = (data, callback) => {
			if (data === '') {
				callback()
				return
			}
			writes += 1
			if (writes === 2) throw new Error('mirror contains terminal data')
		}
		try {
			await session.addClient(recorder.client)
			enqueue(chunk)
			enqueue(chunk)
			await vi.waitFor(() => expect(writes).toBe(2))
			expect(pause).toHaveBeenCalledTimes(1)
			expect(resume).toHaveBeenCalledTimes(1)
			expect(recorder.getMessages()).toContainEqual({
				type: 'error',
				message: 'Terminal failed; restart herdweb.',
			})
			expect(recorder.getCloseCount()).toBe(1)
		} finally {
			await session.dispose()
		}
	})

	test('mirror backlog disposal resumes a paused PTY', async () => {
		const { session, mirror, pause, resume, enqueue, chunk } = createMirrorBacklogProbe()
		mirror.write = () => {}

		enqueue(chunk)
		enqueue(chunk)
		expect(pause).toHaveBeenCalledTimes(1)
		await session.dispose()
		expect(resume).toHaveBeenCalledTimes(1)
	})

	test('buildSessionEnv strips only Herdr runtime variables before launching the command', () => {
		const env = buildSessionEnv({
			SHELL: '/bin/zsh',
			HOME: '/tmp/herdweb-fixture',
			PATH: '/usr/bin',
			...herdrRuntimeEnv,
			...herdrUserEnv,
			HERDR_FUTURE_VAR: 'user-defined',
		})

		expect(env).toEqual({
			SHELL: '/bin/zsh',
			HOME: '/tmp/herdweb-fixture',
			PATH: '/usr/bin',
			TERM: 'xterm-256color',
			...herdrUserEnv,
			HERDR_FUTURE_VAR: 'user-defined',
		})
	})

	test('buildSessionEnv does not strip non-HERDR multiplexer variables', () => {
		const env = buildSessionEnv({
			SHELL: '/bin/zsh',
			TMUX: '/tmp/tmux-1000/default,1860,0',
			TMUX_PANE: '%42',
			ZELLIJ: '0',
		})

		expect(env.TMUX).toBe('/tmp/tmux-1000/default,1860,0')
		expect(env.TMUX_PANE).toBe('%42')
		expect(env.ZELLIJ).toBe('0')
	})

	test('launches a real PTY with the Herdr markers stripped and other fixture variables intact', async () => {
		// With an isolated parent environment, the child can report exact fixture values.
		const fixture = `
			process.stdout.write(JSON.stringify(Object.fromEntries(
				Object.entries(process.env).filter(([key]) => key.startsWith('HERDR_') || ['TERM', 'TMUX'].includes(key))
			)));
		`
		for (const markers of [true, false]) {
			const originalEnv = process.env
			let session: SharedTerminalSession
			try {
				// Replace the source only for the synchronous PTY spawn; don't inspect host values.
				process.env = {
					TERM: 'dumb',
					TMUX: 'fake',
					...(markers ? { ...herdrRuntimeEnv, ...herdrUserEnv } : {}),
				}
				session = new SharedTerminalSession([process.execPath, '-e', fixture])
			} finally {
				process.env = originalEnv
			}
			try {
				const recorder = createClientRecorder()
				await session.addClient(recorder.client)
				expect((await session.onExit).exitCode).toBe(0)
				const output = recorder
					.getMessages()
					.map((message) => (message.type === 'output' ? message.data : ''))
					.join('')
				expect(JSON.parse(output), `parent Herdr markers present: ${markers}`).toEqual({
					...(markers ? herdrUserEnv : {}),
					TMUX: 'fake',
					TERM: 'xterm-256color',
				})
			} finally {
				await session.dispose()
			}
		}
	})

	test('sends a final snapshot and closes a joining client once when the PTY exits', async () => {
		const session = new SharedTerminalSession(['bash', '-c', 'read -r; printf session-live'])
		const recorder = createClientRecorder()
		const watcher = createClientRecorder()
		const { mirror } = session as unknown as { mirror: { write: MirrorWrite } }
		const write = mirror.write.bind(mirror)
		let releaseBarrier: (() => void) | undefined

		try {
			await session.addClient(watcher.client)
			vi.spyOn(mirror, 'write').mockImplementation((data, callback) => {
				if (data === '') releaseBarrier = callback
				else write(data, callback)
			})
			const attach = session.addClient(recorder.client)
			expect(releaseBarrier).toBeTypeOf('function')
			session.handleClientMessage(recorder.client, { type: 'input', data: '\n' })
			await vi.waitFor(() => {
				expect(watcher.getMessages().at(-1)).toMatchObject({ type: 'exit', exitCode: 0 })
			})
			expect(watcher.getCloseCount()).toBe(1)
			expect(recorder.getCloseCount()).toBe(0)
			// Publishing the exit makes serve drop the target's frames, so it must wait.
			let published = false
			void session.onExit.then(() => {
				published = true
			})
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(published).toBe(false)

			await new Promise<void>((resolve) => write('', resolve))
			releaseBarrier?.()
			await attach
			expect(await session.onExit).toMatchObject({ exitCode: 0 })
			expect(recorder.getMessages().slice(-2)).toMatchObject([
				{ type: 'snapshot', data: expect.stringContaining('session-live') },
				{ type: 'exit', exitCode: 0 },
			])
			expect(recorder.getMessages().filter((message) => message.type === 'exit')).toHaveLength(1)
			expect(recorder.getCloseCount()).toBe(1)
		} finally {
			releaseBarrier?.()
			await session.dispose()
		}
	})

	test('handleClientMessage silently ignores input and resize after PTY exit', async () => {
		const session = new SharedTerminalSession(['bash', '--norc', '--noprofile', '-lc', 'exit 0'])

		await session.onExit

		const recorder = createClientRecorder()

		// pty.resize() throws EBADF after exit — these must not throw
		session.handleClientMessage(recorder.client, { type: 'input', data: 'hello' })
		session.handleClientMessage(recorder.client, { type: 'resize', cols: 120, rows: 40 })

		expect(recorder.getMessages()).toEqual([])
	})

	test('handles a closed PTY before onExit, but propagates unrelated PTY errors', async () => {
		const session = new SharedTerminalSession(['cat'])
		const { client, getMessages } = createClientRecorder()
		const { pty } = session as unknown as { pty: IPty }
		const resize = { type: 'resize', cols: 120, rows: 40 } as const
		vi.spyOn(pty, 'resize')
			.mockImplementationOnce(() => {
				throw new Error('ioctl(2) failed, EBADF')
			})
			.mockImplementationOnce(() => {
				throw new Error('ioctl(2) failed, EINVAL')
			})
		vi.spyOn(pty, 'write')
			.mockImplementationOnce(() => {
				throw Object.assign(new Error('write failed'), { code: 'EIO' })
			})
			.mockImplementationOnce(() => {
				throw Object.assign(new Error('write failed'), { code: 'ESRCH' })
			})
		try {
			expect(() =>
				session.handleClientMessage(client, { type: 'input', data: 'input' }),
			).not.toThrow()
			expect(() => session.handleClientMessage(client, resize)).not.toThrow()
			session.handleClientMessage(client, { type: 'input-action', id: 'race', data: 'input' })
			expect(getMessages()).toEqual([
				{ type: 'input-rejected', id: 'race', reason: 'session-unavailable' },
			])
			expect(() => session.handleClientMessage(client, resize)).toThrow('EINVAL')
		} finally {
			await session.dispose()
		}
	})

	test('attach resize settles PTY and mirror before the snapshot is delivered', async () => {
		// Exercise the geometry handshake without a racing PTY startup banner.
		const session = new SharedTerminalSession(['sleep', '5'])
		const recorder = createClientRecorder()

		try {
			session.handleClientMessage(recorder.client, { type: 'resize', cols: 137, rows: 43 })
			await session.addClient(recorder.client)

			const internals = session as unknown as {
				pty: { cols: number; rows: number }
				mirror: { cols: number; rows: number }
			}
			expect(internals.pty).toMatchObject({ cols: 137, rows: 43 })
			expect(internals.mirror).toMatchObject({ cols: 137, rows: 43 })
			expect(recorder.getMessages()[0]).toMatchObject({ type: 'snapshot' })
		} finally {
			await session.dispose()
		}
	})

	test('snapshot identifies the session and watermarks sequenced output', async () => {
		const session = new SharedTerminalSession(['bash', '--norc', '--noprofile', '-lc', 'cat'])
		const recorder = createClientRecorder()

		try {
			await session.addClient(recorder.client)
			const initialSnapshot = recorder.getMessages()[0]
			expect(initialSnapshot).toMatchObject({
				type: 'snapshot',
				sessionId: expect.stringMatching(
					/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
				),
				outputWatermark: 0,
			})

			session.handleClientMessage(recorder.client, {
				type: 'input',
				data: 'printf "seq-marker"\n',
			})
			await vi.waitFor(() => {
				expect(receivedText(recorder)).toContain('seq-marker')
			})

			const outputs = recorder
				.getMessages()
				.filter(
					(message): message is Extract<SessionServerMessage, { type: 'output' }> =>
						message.type === 'output',
				)
			expect(outputs.map((message) => message.seq)).toEqual(outputs.map((_, index) => index + 1))
		} finally {
			await session.dispose()
		}
	})

	test('snapshot plus post-barrier PTY increments includes each output exactly once', async () => {
		const session = new SharedTerminalSession([
			'bash',
			'-c',
			'stty -echo; printf "before-barrier"; read -r; printf "after-barrier"; sleep 5',
		])
		const recorder = createClientRecorder()
		const watcher = createClientRecorder()
		const { mirror } = session as unknown as { mirror: { write: MirrorWrite } }
		let releaseBarrier: (() => void) | undefined

		try {
			await session.addClient(watcher.client)
			await vi.waitFor(() => expect(receivedText(watcher)).toContain('before-barrier'))
			const before = watcher
				.getMessages()
				.filter((message) => message.type === 'output')
				.at(-1)
			const write = mirror.write.bind(mirror)
			vi.spyOn(mirror, 'write').mockImplementation((data, callback) => {
				if (data === '') {
					write(data, () => {
						releaseBarrier = callback
					})
				}
				// Hold subsequent output unparsed even though the PTY has broadcast it.
			})

			const attach = session.addClient(recorder.client)
			await vi.waitFor(() => expect(releaseBarrier).toBeTypeOf('function'))
			session.handleClientMessage(recorder.client, { type: 'input', data: '\n' })
			await vi.waitFor(() => expect(receivedText(recorder)).toContain('after-barrier'))
			releaseBarrier?.()
			await attach

			const snapshot = recorder.getMessages().find((message) => message.type === 'snapshot')
			if (before?.type !== 'output' || snapshot?.type !== 'snapshot') {
				throw new Error('expected PTY output and snapshot')
			}
			expect(snapshot.data).toContain('before-barrier')
			expect(snapshot.outputWatermark).toBe(before.seq)
			const increments = recorder
				.getMessages()
				.filter((message) => message.type === 'output')
				.filter((message) => message.seq > snapshot.outputWatermark)
			expect(increments.map((message) => message.seq)).toEqual(
				increments.map((_, index) => snapshot.outputWatermark + index + 1),
			)
			const reconstructed = snapshot.data + increments.map((message) => message.data).join('')
			expect(reconstructed.match(/before-barrier/g)).toHaveLength(1)
			expect(reconstructed.match(/after-barrier/g)).toHaveLength(1)
		} finally {
			releaseBarrier?.()
			await session.dispose()
		}
	})

	test('mirror failure is sticky, fail-loud, and makes later action clients unavailable', async () => {
		const session = new SharedTerminalSession(['bash', '--norc', '--noprofile', '-lc', 'cat'])
		const watcher = createClientRecorder()
		const mirror = (
			session as unknown as {
				mirror: { write(data: string, callback: () => void): void }
			}
		).mirror
		await session.addClient(watcher.client)
		mirror.write = () => {
			throw new Error('mirror contains terminal data')
		}

		try {
			session.handleClientMessage(watcher.client, { type: 'input', data: 'secret-marker' })
			await vi.waitFor(() => {
				expect(watcher.getMessages()).toContainEqual({
					type: 'error',
					message: 'Terminal failed; restart herdweb.',
				})
			})
			expect(watcher.getMessages()).not.toContainEqual(
				expect.objectContaining({ message: expect.stringContaining('secret-marker') }),
			)
			expect(watcher.getCloseCount()).toBe(1)

			const lateClient = createClientRecorder()
			await session.addClient(lateClient.client)
			expect(lateClient.getMessages()).toEqual([
				{ type: 'error', message: 'Terminal failed; restart herdweb.' },
			])
			expect(lateClient.getCloseCount()).toBe(1)

			session.handleClientMessage(watcher.client, {
				type: 'input-action',
				id: 'unavailable-action',
				data: 'secret-marker',
			})
			expect(watcher.getMessages().at(-1)).toEqual({
				type: 'input-rejected',
				id: 'unavailable-action',
				reason: 'session-unavailable',
			})
			const messageCount = watcher.getMessages().length
			session.handleClientMessage(watcher.client, { type: 'input', data: 'ignored' })
			expect(watcher.getMessages()).toHaveLength(messageCount)
		} finally {
			await session.dispose()
		}
	})

	test('snapshot replays SGR mouse encoding for late clients', async () => {
		expect(await lateJoinSnapshot('\\e[?1002h\\e[?1006h')).toContain('\x1b[?1006h')
	})

	test('snapshot replays SGR pixels mouse encoding for late clients', async () => {
		expect(await lateJoinSnapshot('\\e[?1002h\\e[?1016h')).toContain('\x1b[?1016h')
	})

	test('snapshot omits mouse encoding when no mouse modes were set', async () => {
		const data = await lateJoinSnapshot('plain-output')
		expect(data).not.toContain('\x1b[?1006h')
		expect(data).not.toContain('\x1b[?1016h')
	})

	test('snapshot omits mouse encoding after the app turns it off again', async () => {
		expect(await lateJoinSnapshot('\\e[?1006h\\e[?1006l')).not.toContain('\x1b[?1006h')
	})

	test('snapshot carries a 7-bit escape sequence split across PTY chunks', async () => {
		const { data, rebuilt, mirror } = await snapshotAcrossSplit('pre-\x1b[31', 'm-red\x1b[0m\n')
		expect(data[0]?.endsWith('pre-\x1b[31')).toBe(true)
		expect(rebuilt[0]).toBe(mirror)
	})

	test('snapshot carries an 8-bit C1 sequence split across PTY chunks', async () => {
		const { data, rebuilt, mirror } = await snapshotAcrossSplit('pre-\x9b31', 'm-red\x9b0m\n')
		expect(data[0]?.endsWith('pre-\x9b31')).toBe(true)
		expect(mirror).toContain('-red')
		expect(rebuilt[0]).toBe(mirror)
	})

	test('snapshot keeps a lone ESC that is the first half of a split ST', async () => {
		for (const pending of ['\x1b]0;title', '\x1bP1;2qpayload']) {
			const { data, rebuilt, mirror } = await snapshotAcrossSplit(
				pending,
				'\x1b',
				'\\after\x1b[0m\n',
			)
			expect(data[1]?.endsWith(`${pending}\x1b`), pending).toBe(true)
			expect(mirror, pending).toContain('after')
			expect(rebuilt[1], pending).toBe(mirror)
		}
	})

	test('snapshot drops a sequence that the chunk ended and keeps the new one', async () => {
		const { data, rebuilt, mirror } = await snapshotAcrossSplit(
			'\x1b]0;old-title',
			'\x07visible\x1b[31',
			'mred\x1b[0m\n',
		)
		expect(data[1]).toContain('visible')
		expect(data[1]).not.toContain('old-title')
		expect(data[1]?.endsWith('visible\x1b[31')).toBe(true)
		expect(rebuilt[1]).toBe(mirror)
		expect(rebuilt[2]).toBe(mirror)
	})

	test('snapshot replays only the unfinished sequence after completed output', async () => {
		const { data, rebuilt, mirror } = await snapshotAcrossSplit(
			'\x1b[32mgreen-\x1b[31',
			'mred\x1b[0m\n',
		)
		expect(data[0]).toContain('green-')
		expect(data[0]?.indexOf('green-')).toBe(data[0]?.lastIndexOf('green-'))
		expect(data[0]?.endsWith('\x1b[31')).toBe(true)
		expect(mirror).toContain('green-')
		expect(rebuilt[0]).toBe(mirror)
		expect(rebuilt[1]).toBe(mirror)
	})

	test('snapshot bounds an unterminated string sequence and recovers on its terminator', async () => {
		const { data, rebuilt, mirror } = await snapshotAcrossSplit(
			`\x1b]0;${'x'.repeat(5000)}`,
			`${'y'.repeat(20_000)}tail-payload`,
			'\x07after-osc',
			'\x1b[31',
			'mred\x1b[0m\n',
		)
		expect(data[0]?.length).toBeLessThan(4096)
		expect(data[0]).not.toContain('xxxx')
		// The opener keeps the client parser inside the OSC so later payload is swallowed.
		expect(data[0]?.endsWith('\x1b]')).toBe(true)
		expect(rebuilt[0]).toContain('after-osc')
		expect(rebuilt[0]).not.toContain('tail-payload')
		expect(rebuilt[1]).not.toContain('tail-payload')
		expect(rebuilt[0]).toBe(mirror)
		expect(rebuilt[1]).toBe(mirror)
		expect(data[3]?.endsWith('after-osc\x1b[31')).toBe(true)
		expect(rebuilt[3]).toBe(mirror)
		expect(rebuilt[4]).toBe(mirror)
		expect(mirror).toContain('mred')
	})

	test('a failing join neither causes an unhandled rejection nor strands the exit', async () => {
		// No echo: only the snapshot itself may reach the failing client.
		const session = new SharedTerminalSession([
			'bash',
			'-c',
			'stty -echo; read -r; printf exit-marker',
		])
		const watcher = createClientRecorder()
		const failing = createClientRecorder()
		const send = failing.client.send.bind(failing.client)
		failing.client.send = (message: SessionServerMessage) => {
			if (message.type === 'snapshot') throw new Error('fixture send failure')
			send(message)
		}
		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on('unhandledRejection', onUnhandled)
		try {
			await session.addClient(watcher.client)
			const barrier = holdSnapshotBarriers(session)
			const attach = session.addClient(failing.client)
			await vi.waitFor(() => expect(barrier.held).toBe(1))
			session.handleClientMessage(watcher.client, { type: 'input', data: '\n' })
			await vi.waitFor(() =>
				expect(watcher.getMessages().at(-1)).toMatchObject({ type: 'exit', exitCode: 0 }),
			)
			barrier.releaseNext()
			await expect(attach).rejects.toThrow('fixture send failure')
			expect(await session.onExit).toMatchObject({ exitCode: 0 })
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(unhandled).toEqual([])
		} finally {
			process.off('unhandledRejection', onUnhandled)
			await session.dispose()
		}
	})

	test('joins started during the exit wait are settled before the exit is published', async () => {
		const session = new SharedTerminalSession(['bash', '-c', 'printf join-marker; read -r'])
		const watcher = createClientRecorder()
		const first = createClientRecorder()
		const second = createClientRecorder()
		try {
			await session.addClient(watcher.client)
			const barrier = holdSnapshotBarriers(session)
			const firstJoin = session.addClient(first.client)
			await vi.waitFor(() => expect(barrier.held).toBe(1))
			session.handleClientMessage(watcher.client, { type: 'input', data: '\n' })
			await vi.waitFor(() =>
				expect(watcher.getMessages().at(-1)).toMatchObject({ type: 'exit', exitCode: 0 }),
			)

			const secondJoin = session.addClient(second.client)
			await vi.waitFor(() => expect(barrier.held).toBe(2))
			let published = false
			void session.onExit.then(() => {
				published = true
			})
			barrier.releaseNext()
			await firstJoin
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(published).toBe(false)
			expect(second.getMessages()).toEqual([])

			barrier.releaseNext()
			await secondJoin
			const settled = [
				{ type: 'snapshot', data: expect.stringContaining('join-marker') },
				{ type: 'exit', exitCode: 0 },
			]
			// The first join also holds the PTY's echo of the newline that ended it.
			const frames = (recorder: ClientRecorder) =>
				recorder.getMessages().filter((message) => message.type !== 'output')
			expect(frames(first)).toMatchObject(settled)
			expect(frames(second)).toMatchObject(settled)
			expect(frames(first)).toHaveLength(2)
			expect(frames(second)).toHaveLength(2)
			expect(await session.onExit).toMatchObject({ exitCode: 0 })
		} finally {
			await session.dispose()
		}
	})

	test('late clients receive the final snapshot and exit after the PTY is gone', async () => {
		const session = new SharedTerminalSession([
			'bash',
			'--norc',
			'--noprofile',
			'-lc',
			'printf "session-finished\\n"; exit 0',
		])

		const exit = await session.onExit
		const recorder = createClientRecorder()
		await session.addClient(recorder.client)

		expect(exit.exitCode).toBe(0)
		expect(recorder.getMessages()[0]).toMatchObject({ type: 'snapshot' })
		expect(recorder.getMessages()[1]).toEqual({ type: 'exit', ...exit })
		expect(recorder.getCloseCount()).toBe(1)
	})
})
