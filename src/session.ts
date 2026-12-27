import { randomUUID } from 'node:crypto'
import { SerializeAddon } from '@xterm/addon-serialize'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import XtermHeadless from '@xterm/headless'
import { type IPty, isClosedPtyError, spawnPty } from './pty'
import {
	type InputRejectedReason,
	type SnapshotMessage,
	serialiseServerMessage,
} from './session-protocol'

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
const TERMINAL_ERROR = 'Terminal failed; restart herdweb.'
const MIRROR_HIGH_WATERMARK_BYTES = 1 * 1024 * 1024
const MIRROR_LOW_WATERMARK_BYTES = 512 * 1024
const SNAPSHOT_BUDGET_BYTES = 512 * 1024
// A sequence this long without a terminator is not awaited forever: the snapshot
// degrades to the pre-sequence screen until the mirror returns to the ground state.
const MAX_UNSETTLED_OUTPUT_BYTES = 4096
// 7-bit and 8-bit forms: ESC, CSI, OSC, DCS, SOS, PM and APC start a sequence.
const SEQUENCE_INTRODUCERS = ['\x1b', '\x9b', '\x9d', '\x90', '\x98', '\x9e', '\x9f']
// BEL, ST (ESC \\ or 0x9C), CAN and SUB end a string sequence; ESC leaves it for the next byte.
const SEQUENCE_TERMINATORS = [...SEQUENCE_INTRODUCERS.slice(0, 1), '\x07', '\x9c', '\x18', '\x1a']

function lastIndexOfAny(data: string, chars: readonly string[]): number {
	let last = -1
	for (const char of chars) {
		last = Math.max(last, data.lastIndexOf(char))
	}
	return last
}

function indexOfAny(data: string, chars: readonly string[]): number {
	let first = -1
	for (const char of chars) {
		const at = data.indexOf(char)
		if (at >= 0 && (first < 0 || at < first)) first = at
	}
	return first
}

const HeadlessTerminal = XtermHeadless.Terminal
type HeadlessTerminalInstance = InstanceType<typeof HeadlessTerminal>

export type SessionInputMessage =
	| { readonly type: 'input'; readonly data: string }
	| { readonly type: 'resize'; readonly cols: number; readonly rows: number }
	| { readonly type: 'input-action'; readonly id: string; readonly data: string }

type SessionSnapshot = Omit<SnapshotMessage, 'attachmentId'>

export type SessionServerMessage =
	| SessionSnapshot
	| { readonly type: 'output'; readonly data: string; readonly seq: number }
	| { readonly type: 'exit'; readonly exitCode: number; readonly signal: number | null }
	| { readonly type: 'error'; readonly message: string }
	| { readonly type: 'input-accepted'; readonly id: string }
	| { readonly type: 'input-rejected'; readonly id: string; readonly reason: InputRejectedReason }

// Typed view of the xterm internal the snapshot relies on: the serialize
// addon replays mouse *tracking* modes but the public IModes exposes no
// mouse *encoding*, so it is read from the parser state instead. All
// members optional — if the internals move in a future xterm bump, the
// snapshot degrades to appending nothing rather than crashing. Not
// consumer-visible: package exports have no "./session" entry.
declare module '@xterm/headless' {
	interface Terminal {
		_core?: {
			coreMouseService?: { activeEncoding?: string }
			_inputHandler?: { _parser?: { currentState?: number } }
		}
	}
}

export interface SessionClient {
	send(message: SessionServerMessage): void
	close(): void
}

interface SessionExit {
	readonly exitCode: number
	readonly signal: number | null
}

function normaliseCommand(command: readonly string[]): { file: string; args: string[] } {
	const [file, ...args] = command
	if (!file) {
		throw new Error('herdweb serve requires a command to start')
	}
	return { file, args: [...args] }
}

function toSignalValue(signal: number | undefined): number | null {
	return typeof signal === 'number' ? signal : null
}

// Herdr's scrub_herdr_runtime_env removes nested-client, routing and plugin state,
// not the user's configuration. Pane runtime IDs are also local to the parent pane.
const HERDR_RUNTIME_ENV = new Set([
	'HERDR_ENV',
	'HERDR_SESSION',
	'HERDR_SOCKET_PATH',
	'HERDR_CLIENT_SOCKET_PATH',
	'HERDR_BIN_PATH',
	'HERDR_WORKSPACE_ID',
	'HERDR_TAB_ID',
	'HERDR_PANE_ID',
	'HERDR_PANE_RUNTIME_ID',
])

export function buildSessionEnv(sourceEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const rest = Object.fromEntries(
		Object.entries(sourceEnv).filter(
			([key]) => !HERDR_RUNTIME_ENV.has(key) && !key.startsWith('HERDR_PLUGIN_'),
		),
	)
	return { ...rest, TERM: 'xterm-256color' }
}

interface ActivityRecord {
	readonly bytes: number
	readonly ts: number
}

export class SharedTerminalSession {
	private readonly sessionId = randomUUID()
	private readonly startedAt = Date.now()
	private readonly pty: IPty
	private readonly mirror: HeadlessTerminalInstance
	private readonly serializeAddon: SerializeAddon
	private readonly clients = new Map<SessionClient, 'awaiting-snapshot' | 'attached'>()
	private readonly exitPromise: Promise<SessionExit>
	private exitResolve: ((exit: SessionExit) => void) | null = null
	private exited: SessionExit | null = null
	private readonly joining = new Set<Promise<void>>()
	private mirrorOutputSeq = 0
	private pendingMirrorBytes = 0
	private mirrorPaused = false
	private outputSeq = 0
	private unsettledOutput = ''
	private unsettledOverflowed = false
	private terminalFailed = false
	private readonly inputActions = new Map<string, string>()
	private readonly activityRecords: ActivityRecord[] = []

	constructor(command: readonly string[]) {
		const { file, args } = normaliseCommand(command)

		this.pty = spawnPty(file, args, {
			name: 'xterm-256color',
			cols: DEFAULT_COLS,
			rows: DEFAULT_ROWS,
			cwd: process.cwd(),
			env: buildSessionEnv(process.env),
		})

		this.mirror = new HeadlessTerminal({
			allowProposedApi: true,
			cols: DEFAULT_COLS,
			rows: DEFAULT_ROWS,
			scrollback: 5000,
		})
		this.serializeAddon = new SerializeAddon()
		this.mirror.loadAddon(this.serializeAddon)
		const unicode11 = new Unicode11Addon()
		this.mirror.loadAddon(unicode11)
		this.mirror.unicode.activeVersion = '11'

		this.exitPromise = new Promise<SessionExit>((resolve) => {
			this.exitResolve = resolve
		})

		this.pty.onData((data) => {
			const seq = ++this.outputSeq
			this.recordActivity(data)
			this.enqueueMirrorWrite(data, seq)

			this.broadcast({ type: 'output', data, seq })
		})

		this.pty.onExit(({ exitCode, signal }) => {
			const exit: SessionExit = { exitCode, signal: toSignalValue(signal) }
			this.exited = exit
			for (const [client, state] of this.clients) {
				// A joining client still needs its final snapshot before its exit frame.
				if (state === 'awaiting-snapshot') continue
				this.clients.delete(client)
				client.send({ type: 'exit', ...exit })
				client.close()
			}
			// serve drops every frame for a target once its exit is published, so the
			// exit is published only once joining clients hold their snapshot and exit.
			const publishExit = async (): Promise<void> => {
				// Joins started while waiting are awaited too; a failing join is reported by
				// its own addClient caller and must not strand or crash the exit.
				while (this.joining.size > 0) {
					await Promise.allSettled(this.joining)
				}
				this.exitResolve?.(exit)
				this.exitResolve = null
			}
			void publishExit()
		})
	}

	get pid(): number {
		return this.pty.pid
	}

	get onExit(): Promise<SessionExit> {
		return this.exitPromise
	}

	/** Stable per-process identity for health notifications. */
	get id(): string {
		return this.sessionId
	}

	/** PTY spawn timestamp (ms) for deterministic health event ids. */
	get startTime(): number {
		return this.startedAt
	}

	/** Sum of PTY output bytes in the trailing window (ms from now). */
	bytesInWindow(windowMs: number, now = Date.now()): number {
		const cutoff = now - windowMs
		this.pruneActivity(cutoff)
		let total = 0
		for (const record of this.activityRecords) {
			if (record.ts >= cutoff) {
				total += record.bytes
			}
		}
		return total
	}

	/** Timestamp of the most recent PTY output chunk, or undefined when silent. */
	lastOutputAt(now = Date.now()): number | undefined {
		this.pruneActivity(now - 60_000)
		const last = this.activityRecords.at(-1)
		return last?.ts
	}

	// Standalone session consumers have no WebSocket attachment ID.
	async addClient(client: SessionClient, attachmentId = ''): Promise<void> {
		if (this.terminalFailed) {
			this.rejectUnavailable(client)
			return
		}

		const join = this.join(client, attachmentId)
		this.joining.add(join)
		try {
			await join
		} finally {
			this.joining.delete(join)
		}
	}

	removeClient(client: SessionClient): void {
		this.clients.delete(client)
	}

	handleClientMessage(client: SessionClient, message: SessionInputMessage): void {
		switch (message.type) {
			case 'input':
				if (this.exited || this.terminalFailed) return
				this.writePty(message.data)
				return

			case 'resize':
				if (this.exited) return
				try {
					this.pty.resize(message.cols, message.rows)
				} catch (error) {
					if (isClosedPtyError(error)) return
					throw error
				}
				this.mirror.resize(message.cols, message.rows)
				return

			case 'input-action':
				this.handleInputAction(client, message.id, message.data)
				return
		}
	}

	async dispose(): Promise<void> {
		if (this.mirrorPaused) {
			this.pty.resume()
			this.mirrorPaused = false
		}
		for (const client of this.clients.keys()) {
			client.close()
		}
		this.clients.clear()

		if (this.exited === null) {
			this.pty.kill()
			await this.exitPromise
		}
	}

	private async join(client: SessionClient, attachmentId: string): Promise<void> {
		this.clients.set(client, 'awaiting-snapshot')
		const snapshot = await this.snapshot(attachmentId)
		// Disconnect, dispose and terminal failure all remove waiting clients.
		if (!this.clients.has(client)) return
		this.clients.set(client, 'attached')
		client.send(snapshot)

		if (this.exited && this.clients.delete(client)) {
			client.send({ type: 'exit', ...this.exited })
			client.close()
		}
	}

	private async snapshot(attachmentId: string): Promise<SessionSnapshot> {
		// One FIFO barrier suffices even when more output is queued behind it.
		await new Promise<void>((resolve) => this.mirror.write('', resolve))
		// xterm may parse more chunks in the same turn before this continuation.
		// Serialize the current mirror and watermark only the chunks it has parsed.
		const linesTotal = this.mirror.buffer.normal.baseY
		const mouseEncoding = this.serializeMouseEncoding()
		const outputWatermark = this.mirrorOutputSeq
		const candidate = (scrollback: number): SessionSnapshot => ({
			type: 'snapshot',
			data: this.serializeAddon.serialize({ scrollback }) + mouseEncoding + this.unsettledOutput,
			sessionId: this.sessionId,
			outputWatermark,
			...(scrollback < linesTotal && {
				historyTruncated: true,
				linesOmitted: linesTotal - scrollback,
			}),
		})
		const fits = (snapshot: SessionSnapshot): boolean =>
			Buffer.byteLength(serialiseServerMessage({ ...snapshot, attachmentId }), 'utf8') <=
			SNAPSHOT_BUDGET_BYTES

		const full = candidate(linesTotal)
		if (linesTotal === 0 || fits(full)) return full
		let best = candidate(0)
		// The screen and terminal state are mandatory, even if they exceed the budget.
		if (!fits(best)) return best
		let low = 0
		let high = linesTotal
		while (high - low > 1) {
			const mid = Math.floor((low + high) / 2)
			const snapshot = candidate(mid)
			if (fits(snapshot)) {
				low = mid
				best = snapshot
			} else {
				high = mid
			}
		}
		return best
	}

	private enqueueMirrorWrite(data: string, seq: number): void {
		if (this.terminalFailed) return
		const bytes = Buffer.byteLength(data, 'utf8')
		this.pendingMirrorBytes += bytes
		if (this.pendingMirrorBytes >= MIRROR_HIGH_WATERMARK_BYTES && !this.mirrorPaused) {
			this.pty.pause()
			this.mirrorPaused = true
		}
		try {
			this.mirror.write(data, () => {
				this.mirrorOutputSeq = seq
				this.trackUnsettledOutput(data)
				this.pendingMirrorBytes -= bytes
				if (this.mirrorPaused && this.pendingMirrorBytes < MIRROR_LOW_WATERMARK_BYTES) {
					this.pty.resume()
					this.mirrorPaused = false
				}
			})
		} catch {
			this.failTerminal()
		}
	}

	// xterm executes an escape sequence only once its final byte arrives, so a chunk
	// ending mid-sequence is parsed yet invisible to serialize(). A client replaying
	// from that watermark would lose the prefix, so the snapshot re-feeds the pending
	// bytes after the serialized screen, leaving the client's parser where the mirror's is.
	private trackUnsettledOutput(data: string): void {
		const parserState = this.mirror._core?._inputHandler?._parser?.currentState
		if (parserState === undefined || parserState === 0) {
			this.unsettledOutput = ''
			this.unsettledOverflowed = false
			return
		}
		let consumed: string
		if (this.unsettledOverflowed) {
			// The pending sequence is already lost; only a terminator can resynchronise.
			const terminator = lastIndexOfAny(data, SEQUENCE_TERMINATORS)
			if (terminator < 0) return
			this.unsettledOverflowed = false
			consumed = data.slice(terminator)
		} else if (this.unsettledOutput === '') {
			consumed = data
		} else {
			// A terminator ends the pending sequence, so anything before it is rendered.
			const terminator = lastIndexOfAny(data, SEQUENCE_TERMINATORS)
			consumed = terminator < 0 ? this.unsettledOutput + data : data.slice(terminator)
		}
		// Only a sequence in progress can follow the last introducer. A trailing ESC
		// is itself the introducer of an ST or escape waiting for its next byte.
		const start = indexOfAny(consumed, SEQUENCE_INTRODUCERS)
		this.unsettledOutput = start < 0 ? '' : consumed.slice(start)
		if (Buffer.byteLength(this.unsettledOutput, 'utf8') > MAX_UNSETTLED_OUTPUT_BYTES) {
			this.unsettledOverflowed = true
			this.unsettledOutput = ''
		}
	}

	private writePty(data: string): boolean {
		try {
			this.pty.write(data)
			return true
		} catch (error) {
			if (isClosedPtyError(error)) return false
			throw error
		}
	}

	private handleInputAction(client: SessionClient, id: string, data: string): void {
		if (this.exited || this.terminalFailed) {
			this.sendInputRejected(client, id, 'session-unavailable')
			client.close()
			this.clients.delete(client)
			return
		}

		const recordedData = this.inputActions.get(id)
		if (recordedData !== undefined) {
			if (recordedData === data) {
				client.send({ type: 'input-accepted', id })
			} else {
				this.sendInputRejected(client, id, 'id-conflict')
			}
			return
		}

		try {
			if (!this.writePty(data)) {
				this.sendInputRejected(client, id, 'session-unavailable')
				return
			}
		} catch {
			this.sendInputRejected(client, id, 'session-unavailable')
			this.failTerminal()
			return
		}

		this.inputActions.set(id, data)
		if (this.inputActions.size > 128) {
			const oldestId = this.inputActions.keys().next().value
			if (oldestId !== undefined) this.inputActions.delete(oldestId)
		}
		client.send({ type: 'input-accepted', id })
	}

	private sendInputRejected(client: SessionClient, id: string, reason: InputRejectedReason): void {
		client.send({ type: 'input-rejected', id, reason })
	}

	private rejectUnavailable(client: SessionClient): void {
		client.send({ type: 'error', message: TERMINAL_ERROR })
		client.close()
	}

	private failTerminal(): void {
		if (this.terminalFailed) return
		this.terminalFailed = true
		if (this.mirrorPaused) {
			this.pty.resume()
			this.mirrorPaused = false
		}
		this.broadcast({ type: 'error', message: TERMINAL_ERROR })
		for (const client of this.clients.keys()) {
			client.close()
		}
		this.clients.clear()
	}

	// Without ?1006h in the snapshot, late-joining browser clients fall back
	// to legacy X10 encoding and their mouse reports arrive via term.onBinary,
	// which the client does not forward — taps in mouse-driven apps (e.g.
	// herdr's tab bar) are silently dropped.
	private serializeMouseEncoding(): string {
		switch (this.mirror._core?.coreMouseService?.activeEncoding) {
			case 'SGR':
				return '\x1b[?1006h'
			case 'SGR_PIXELS':
				return '\x1b[?1016h'
			default:
				return ''
		}
	}

	private broadcast(message: SessionServerMessage): void {
		for (const client of this.clients.keys()) {
			client.send(message)
		}
	}

	private recordActivity(data: string): void {
		const ts = Date.now()
		this.activityRecords.push({ bytes: Buffer.byteLength(data, 'utf8'), ts })
		this.pruneActivity(ts - 60_000)
	}

	private pruneActivity(cutoff: number): void {
		let first = this.activityRecords[0]
		while (first !== undefined && first.ts < cutoff) {
			this.activityRecords.shift()
			first = this.activityRecords[0]
		}
	}
}
