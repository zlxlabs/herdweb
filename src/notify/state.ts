import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { type NotifyEvent, isRecord } from './events'

const EVENTS_FILE = 'events.jsonl'

/** Resolve per-port notify state directory under XDG_STATE_HOME. */
export function resolveNotifyStateDir(port: number): string {
	const base = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state')
	return join(base, 'herdweb', String(port))
}

export function ensureStateDir(stateDir: string): void {
	mkdirSync(stateDir, { recursive: true, mode: 0o700 })
	if (process.platform !== 'win32') {
		// Best-effort: tighten permissions on existing dirs.
		try {
			mkdirSync(stateDir, { mode: 0o700 })
		} catch {
			// ignore
		}
	}
}

/** Read JSON file; returns undefined when missing or unreadable. */
export function readJsonFile<T>(path: string): T | undefined {
	if (!existsSync(path)) return undefined
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf-8'))
		return parsed
	} catch {
		return undefined
	}
}

function isLastSessionEntry(value: unknown): value is LastSessionEntry {
	if (!isRecord(value)) return false
	return (
		typeof value.sessionId === 'string' &&
		typeof value.exitedAt === 'number' &&
		Number.isFinite(value.exitedAt) &&
		typeof value.exitCode === 'number' &&
		(value.signal === null || typeof value.signal === 'number')
	)
}

function isLastSessionStore(value: unknown): value is LastSessionStore {
	if (!isRecord(value)) return false
	for (const entry of Object.values(value)) {
		if (!isLastSessionEntry(entry)) return false
	}
	return true
}

function writeTextFileAtomic(path: string, text: string, mode: number): void {
	const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}`
	writeFileSync(tmpPath, text, { encoding: 'utf-8', mode })
	renameSync(tmpPath, path)
}

/** Atomic JSON write via tmp+rename with explicit file mode. */
export function writeJsonFileAtomic(path: string, value: unknown, mode = 0o644): void {
	ensureStateDir(dirname(path))
	writeTextFileAtomic(path, `${JSON.stringify(value)}\n`, mode)
}

function trimEventsFile(stateDir: string, limit: number): void {
	const path = join(stateDir, EVENTS_FILE)
	if (!existsSync(path)) return
	try {
		const lines = readFileSync(path, 'utf-8')
			.split('\n')
			.filter((line) => line.length > 0)
		if (lines.length <= limit * 2) return
		const counts = new Map<string, number>()
		const kept: string[] = []
		let badLines = 0
		for (const line of lines.reverse()) {
			let parsed: unknown
			try {
				parsed = JSON.parse(line)
			} catch {
				badLines += 1
				continue
			}
			const lane =
				isRecord(parsed) && parsed.v === 2 && typeof parsed.targetId === 'string'
					? parsed.targetId
					: 'default'
			const count = counts.get(lane) ?? 0
			if (count >= limit) continue
			counts.set(lane, count + 1)
			kept.push(line)
		}
		if (badLines > 0) {
			console.warn(`herdweb: notify-trim-bad-lines path=${JSON.stringify(path)} count=${badLines}`)
		}
		writeTextFileAtomic(path, kept.length === 0 ? '' : `${kept.reverse().join('\n')}\n`, 0o644)
	} catch (error) {
		const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'unknown'
		console.error(`herdweb: notify-trim-failed path=${JSON.stringify(path)} code=${code}`)
	}
}

/** Append one event line; kind=test is a no-op. Trims when line count exceeds 2×limit. */
export function appendEventLine(stateDir: string, event: NotifyEvent, limit: number): void {
	if (event.kind === 'test') return
	ensureStateDir(stateDir)
	const path = join(stateDir, EVENTS_FILE)
	const line = `${JSON.stringify(event)}\n`
	const fd = openSync(path, 'a+', 0o644)
	try {
		// Separate a torn last line from the event being committed now.
		const { size } = fstatSync(fd)
		const tail = Buffer.alloc(1)
		const hasTail = size > 0 && readSync(fd, tail, 0, 1, size - 1) === 1
		appendFileSync(fd, hasTail && tail[0] !== 10 ? `\n${line}` : line, 'utf-8')
	} finally {
		closeSync(fd)
	}
	setImmediate(() => trimEventsFile(stateDir, limit))
}

const LAST_SESSION_FILE = 'last-session.json'

export const NOTIFY_SETTINGS_FILE = 'notify-settings.json'

export interface NotifySettings {
	readonly awayMode: boolean
}

function isNotifySettings(value: unknown): value is NotifySettings {
	return isRecord(value) && typeof value.awayMode === 'boolean'
}

/** Read the runtime notify settings; missing/corrupt file means defaults. */
export function readNotifySettings(stateDir: string): NotifySettings {
	const parsed = readJsonFile(join(stateDir, NOTIFY_SETTINGS_FILE))
	return isNotifySettings(parsed) ? { awayMode: parsed.awayMode } : { awayMode: false }
}

export function writeNotifySettings(stateDir: string, value: NotifySettings): void {
	writeJsonFileAtomic(join(stateDir, NOTIFY_SETTINGS_FILE), value, 0o644)
}

export interface LastSessionEntry {
	readonly sessionId: string
	readonly exitedAt: number
	readonly exitCode: number
	readonly signal: number | null
}

type LastSessionStore = Record<string, LastSessionEntry>

export function readLastSessionStore(stateDir: string): LastSessionStore {
	const parsed = readJsonFile(join(stateDir, LAST_SESSION_FILE))
	return isLastSessionStore(parsed) ? parsed : {}
}

export function writeLastSessionStore(stateDir: string, store: LastSessionStore): void {
	writeJsonFileAtomic(join(stateDir, LAST_SESSION_FILE), store)
}

export function updateLastSessionEntry(
	stateDir: string,
	sessionKey: string,
	entry: LastSessionEntry,
): void {
	const store = readLastSessionStore(stateDir)
	store[sessionKey] = entry
	writeLastSessionStore(stateDir, store)
}
