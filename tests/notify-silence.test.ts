import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { NotifyEvent } from '../src/notify/events'
import { createNotifyService } from '../src/notify/service'
import { createSilenceDetector } from '../src/notify/silence'

const BASE_CONFIG = {
	enabled: true,
	busyMs: 30_000,
	quietMs: 180_000,
	cooldownMs: 600_000,
}

const DECISION_PREFIX = 'herdweb: notify decision'

let logSpy: ReturnType<typeof vi.spyOn>

function decisionLines(): string[] {
	return logSpy.mock.calls
		.map((args) => String(args[0]))
		.filter((line) => line.startsWith(DECISION_PREFIX))
}

function makeHarness(
	overrides: {
		bytesInWindow?: (windowMs: number) => number
		lastOutputAt?: () => number | undefined
		lastEventAt?: (targetId: string, sessionKey?: string) => number | undefined
		enabled?: boolean
	} = {},
) {
	const dispatched: NotifyEvent[] = []
	let nowMs = 0
	const bytesInWindow = overrides.bytesInWindow ?? (() => 0)
	const lastOutputAt = overrides.lastOutputAt
	const lastEventAt = overrides.lastEventAt ?? (() => undefined)

	const detector = createSilenceDetector({
		sessionKey: 'dev',
		config: { ...BASE_CONFIG, enabled: overrides.enabled ?? true },
		bytesInWindow,
		...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
		dispatch: (event) => dispatched.push(event),
		lastEventAt,
		now: () => nowMs,
		setIntervalMs: 30_000,
	})

	return {
		dispatched,
		advance(ms: number) {
			nowMs += ms
			vi.advanceTimersByTime(ms)
		},
		dispose: () => detector.dispose(),
	}
}

describe('createSilenceDetector', () => {
	beforeEach(() => {
		vi.useFakeTimers()
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
	})

	afterEach(() => {
		logSpy.mockRestore()
		vi.useRealTimers()
	})

	test('never busy — never triggers', () => {
		const h = makeHarness({ bytesInWindow: () => 512 })
		h.advance(600_000)
		expect(h.dispatched).toHaveLength(0)
		expect(decisionLines()).toEqual([])
		h.dispose()
	})

	test('busy then 180s quiet — triggers once', () => {
		let busy = true
		let lastOut = 0
		const h = makeHarness({
			bytesInWindow: () => (busy ? 1500 : 0),
			lastOutputAt: () => (busy ? lastOut : lastOut),
		})
		h.advance(30_000)
		busy = false
		lastOut = 0
		h.advance(180_000)
		expect(h.dispatched).toHaveLength(1)
		expect(h.dispatched[0]?.kind).toBe('silence')
		expect(h.dispatched[0]?.title).toBe('herdweb · dev 可能完工/卡住')
		expect(h.dispatched[0]?.body).toBe('已 180 秒无输出')
		expect(h.dispatched[0]?.session).toBe('dev')
		expect(decisionLines()).toEqual([])
		h.dispose()
	})

	test('service logs exactly one accepted decision for a persisted silence event', () => {
		const stateDir = mkdtempSync(join(tmpdir(), 'herdweb-silence-accepted-'))
		const service = createNotifyService({ stateDir, historyLimit: 10 })
		const event = {
			v: 1,
			id: 'silence:dev:3',
			kind: 'silence',
			session: 'dev',
			title: 'herdweb · dev 可能完工/卡住',
			body: '已 180 秒无输出',
			ts: 210_000,
		} as const
		try {
			service.emit(event)
			expect(readFileSync(join(stateDir, 'events.jsonl'), 'utf8')).toBe(
				`${JSON.stringify(event)}\n`,
			)
			expect(
				decisionLines().filter((line) => line.startsWith(`${DECISION_PREFIX} accepted `)),
			).toEqual([
				'herdweb: notify decision accepted kind=silence id=silence:dev:3 reason=armed-quiet',
			])
		} finally {
			service.dispose()
			rmSync(stateDir, { recursive: true, force: true })
		}
	})

	test('after trigger — no re-trigger within cooldown without new busy', () => {
		let busy = true
		const lastOut = 0
		const h = makeHarness({
			bytesInWindow: () => (busy ? 1500 : 0),
			lastOutputAt: () => lastOut,
		})
		h.advance(30_000)
		busy = false
		h.advance(180_000)
		expect(h.dispatched).toHaveLength(1)
		expect(decisionLines()).toEqual([])
		h.advance(600_000)
		expect(h.dispatched).toHaveLength(1)
		expect(decisionLines().filter((line) => line.includes('skipped'))).toEqual([])
		h.dispose()
	})

	test('cooldown reset on new busy — can trigger again', () => {
		let busy = true
		let lastOut = 0
		const h = makeHarness({
			bytesInWindow: () => (busy ? 1500 : 0),
			lastOutputAt: () => lastOut,
		})
		h.advance(30_000)
		busy = false
		h.advance(180_000)
		expect(h.dispatched).toHaveLength(1)
		const firstTs = h.dispatched[0]?.ts ?? 0

		busy = true
		lastOut = firstTs + 30_000
		h.advance(30_000)
		busy = false
		lastOut = firstTs + 30_000
		h.advance(180_000)
		expect(h.dispatched).toHaveLength(2)
		expect(decisionLines().filter((line) => line.includes('reason=cooldown'))).toEqual([])
		expect(decisionLines()).toEqual([])
		h.dispose()
	})

	test('yields when other lane event within cooldown window', () => {
		let busy = true
		const lastOut = 0
		const h = makeHarness({
			bytesInWindow: () => (busy ? 1500 : 0),
			lastOutputAt: () => lastOut,
			lastEventAt: () => 0,
		})
		h.advance(30_000)
		busy = false
		h.advance(180_000)
		expect(h.dispatched).toHaveLength(0)
		expect(decisionLines()).toEqual([
			'herdweb: notify decision skipped kind=silence reason=lane-cooldown remainingMs=390000',
		])
		h.dispose()
	})

	test('enabled=false — never arms', () => {
		const h = makeHarness({ enabled: false, bytesInWindow: () => 9999 })
		h.advance(600_000)
		expect(h.dispatched).toHaveLength(0)
		expect(decisionLines()).toEqual([])
		h.dispose()
	})

	test('quiet not yet full — no decision log', () => {
		let busy = true
		let lastOut = 0
		const h = makeHarness({
			bytesInWindow: () => (busy ? 1500 : 0),
			lastOutputAt: () => lastOut,
		})
		h.advance(30_000)
		busy = false
		lastOut = 30_000
		h.advance(150_000)
		expect(h.dispatched).toHaveLength(0)
		expect(decisionLines()).toEqual([])
		h.dispose()
	})

	test('silence id uses minute bucket', () => {
		let busy = true
		const h = makeHarness({
			bytesInWindow: () => (busy ? 1500 : 0),
			lastOutputAt: () => (busy ? 0 : 0),
		})
		h.advance(30_000)
		busy = false
		h.advance(180_000)
		expect(h.dispatched[0]?.id).toBe('silence:dev:3')
		h.dispose()
	})
})
