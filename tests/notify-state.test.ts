import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { NotifyEventError, parseNotifyEvent } from '../src/notify/events'
import {
	NOTIFY_SETTINGS_FILE,
	appendEventLine,
	readNotifySettings,
	resolveNotifyStateDir,
	writeJsonFileAtomic,
	writeNotifySettings,
} from '../src/notify/state'

const validBase = {
	v: 1,
	id: 'evt-1',
	kind: 'asking',
	title: 'Need input',
	ts: 1_700_000_000_000,
} as const

describe('parseNotifyEvent', () => {
	test.each([
		['asking', 'asking'],
		['done', 'done'],
		['ci-red', 'ci-red'],
		['silence', 'silence'],
		['health', 'health'],
		['test', 'test'],
	])('accepts kind=%s', (kind, expected) => {
		const event = parseNotifyEvent(JSON.stringify({ ...validBase, kind }))
		expect(event.kind).toBe(expected)
	})

	test.each([
		['failed kind', { ...validBase, kind: 'failed' }],
		['unknown kind', { ...validBase, kind: 'unknown' }],
		['wrong version', { ...validBase, v: 2 }],
		['missing id for non-test', { v: 1, kind: 'asking', title: 'T', ts: 1_700_000_000_000 }],
	])('rejects %s with 400', (_label, payload) => {
		expect(() => parseNotifyEvent(JSON.stringify(payload))).toThrow(NotifyEventError)
		try {
			parseNotifyEvent(JSON.stringify(payload))
		} catch (error) {
			expect(error).toBeInstanceOf(NotifyEventError)
			expect((error as NotifyEventError).statusCode).toBe(400)
		}
	})

	test('truncates title/body/reason', () => {
		const event = parseNotifyEvent(
			JSON.stringify({
				...validBase,
				title: 't'.repeat(200),
				body: 'b'.repeat(300),
				reason: 'r'.repeat(200),
			}),
		)
		expect(event.title).toHaveLength(120)
		expect(event.body).toHaveLength(200)
		expect(event.reason).toHaveLength(120)
	})

	test('rejects raw payload over 16 KiB with 413', () => {
		const huge = JSON.stringify({ ...validBase, body: 'x'.repeat(17 * 1024) })
		expect(() => parseNotifyEvent(huge)).toThrow(NotifyEventError)
		try {
			parseNotifyEvent(huge)
		} catch (error) {
			expect((error as NotifyEventError).statusCode).toBe(413)
		}
	})

	test('allows test without id', () => {
		const event = parseNotifyEvent(
			JSON.stringify({ v: 1, kind: 'test', title: 'T', ts: 1_700_000_000_000 }),
		)
		expect(event.id).toBe('')
	})
})

describe('notify state', () => {
	let stateDir: string | undefined

	afterEach(() => {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
		if (stateDir) rmSync(stateDir, { recursive: true, force: true })
		stateDir = undefined
	})

	test('resolveNotifyStateDir uses port segment', () => {
		expect(resolveNotifyStateDir(7781)).toContain(`${join('herdweb', '7781')}`)
	})

	test('appendEventLine skips test kind and trims when over 2x limit', async () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-notify-state-'))
		for (let i = 0; i < 25; i++) {
			appendEventLine(stateDir, { ...validBase, id: `e${i}`, kind: 'done', title: `t${i}` }, 10)
		}
		await new Promise<void>((resolve) => setImmediate(resolve))
		const lines = readFileSync(join(stateDir, 'events.jsonl'), 'utf-8').trim().split('\n')
		expect(lines).toHaveLength(10)
		appendEventLine(stateDir, { ...validBase, kind: 'test', title: 'skip' }, 10)
		await new Promise<void>((resolve) => setImmediate(resolve))
		const afterTest = readFileSync(join(stateDir, 'events.jsonl'), 'utf-8').trim().split('\n')
		expect(afterTest).toHaveLength(10)
	})

	test('empty XDG_STATE_HOME resolves like an unset variable; nonempty overrides it', () => {
		const defaultDir = join(homedir(), '.local', 'state', 'herdweb', '7781')
		vi.stubEnv('XDG_STATE_HOME', undefined)
		expect(resolveNotifyStateDir(7781)).toBe(defaultDir)
		vi.stubEnv('XDG_STATE_HOME', '')
		expect(resolveNotifyStateDir(7781)).toBe(defaultDir)
		vi.stubEnv('XDG_STATE_HOME', tmpdir())
		expect(resolveNotifyStateDir(7781)).toBe(join(tmpdir(), 'herdweb', '7781'))
	})

	test('trims past a torn last line and retains the newest event on successive compactions', async () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-notify-state-'))
		const path = join(stateDir, 'events.jsonl')
		writeFileSync(path, `${JSON.stringify(validBase)}\n{"v":1,`)
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		for (const ids of [['first'], ['second', 'third'], ['fourth', 'fifth']]) {
			for (const id of ids) appendEventLine(stateDir, { ...validBase, id }, 1)
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(readFileSync(path, 'utf8')).toBe(
				`${JSON.stringify({ ...validBase, id: ids.at(-1) })}\n`,
			)
		}
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn).toHaveBeenCalledWith(
			`herdweb: notify-trim-bad-lines path=${JSON.stringify(path)} count=1`,
		)
	})

	test('a failed temporary write leaves the live JSONL bytes unchanged', async () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-notify-state-'))
		const path = join(stateDir, 'events.jsonl')
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		vi.spyOn(Date, 'now').mockReturnValue(123)
		mkdirSync(`${path}.tmp-${process.pid}-123`)
		for (const id of ['first', 'second', 'third'])
			appendEventLine(stateDir, { ...validBase, id }, 1)
		const before = readFileSync(path)
		await new Promise<void>((resolve) => setImmediate(resolve))
		expect(readFileSync(path)).toEqual(before)
		expect(error).toHaveBeenCalledWith(
			`herdweb: notify-trim-failed path=${JSON.stringify(path)} code=EISDIR`,
		)
	})

	test('writeJsonFileAtomic preserves explicit file mode from tmp write', () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-notify-state-'))
		const path = join(stateDir, 'sample.json')
		writeJsonFileAtomic(path, { ok: true }, 0o600)
		const mode = statSync(path).mode & 0o777
		expect(mode).toBe(0o600)
		expect(readFileSync(path, 'utf-8')).toContain('"ok":true')
	})

	test('appendEventLine defers trim via setImmediate', async () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-notify-state-'))
		for (let i = 0; i < 25; i++) {
			appendEventLine(stateDir, { ...validBase, id: `e${i}`, kind: 'done', title: `t${i}` }, 10)
		}
		const beforeTrim = readFileSync(join(stateDir, 'events.jsonl'), 'utf-8').trim().split('\n')
		expect(beforeTrim).toHaveLength(25)
		await new Promise<void>((resolve) => setImmediate(resolve))
		const afterTrim = readFileSync(join(stateDir, 'events.jsonl'), 'utf-8').trim().split('\n')
		expect(afterTrim).toHaveLength(10)
	})
})

describe('notify settings', () => {
	let stateDir: string | undefined

	afterEach(() => {
		if (stateDir) rmSync(stateDir, { recursive: true, force: true })
		stateDir = undefined
	})

	test('missing file falls back to awayMode=false', () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-notify-settings-'))
		expect(readNotifySettings(stateDir)).toEqual({ awayMode: false })
	})

	test('corrupt file falls back to awayMode=false', () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-notify-settings-'))
		writeFileSync(join(stateDir, NOTIFY_SETTINGS_FILE), '{not json', 'utf-8')
		expect(readNotifySettings(stateDir)).toEqual({ awayMode: false })
	})

	test('wrong shape falls back to awayMode=false', () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-notify-settings-'))
		writeJsonFileAtomic(join(stateDir, NOTIFY_SETTINGS_FILE), { awayMode: 'yes' })
		expect(readNotifySettings(stateDir)).toEqual({ awayMode: false })
	})

	test('write then read round-trips with mode 0644', () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-notify-settings-'))
		writeNotifySettings(stateDir, { awayMode: true })
		expect(readNotifySettings(stateDir)).toEqual({ awayMode: true })
		const mode = statSync(join(stateDir, NOTIFY_SETTINGS_FILE)).mode & 0o777
		expect(mode).toBe(0o644)
		writeNotifySettings(stateDir, { awayMode: false })
		expect(readNotifySettings(stateDir)).toEqual({ awayMode: false })
	})
})
