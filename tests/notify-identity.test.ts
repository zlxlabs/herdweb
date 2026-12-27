// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { DONE_COALESCE_MS, PRESENCE_DEFER_MS } from '../src/notify/attention-policy'
import type { NotifyEvent } from '../src/notify/events'
import { buildRestartEvent, buildSessionEndEvent } from '../src/notify/health'
import { writeSubscriptions } from '../src/notify/push'
import { createNotifyService } from '../src/notify/service'

const base = {
	v: 2,
	targetId: 'alpha',
	session: 'shared',
	title: 'T',
	ts: 1_700_000_000_000,
} as const
let stateDir: string
let service: ReturnType<typeof createNotifyService>
const sendPush = vi.fn<NonNullable<Parameters<typeof createNotifyService>[0]['sendPush']>>()

beforeEach(() => {
	stateDir = mkdtempSync(join(tmpdir(), 'herdweb-identity-'))
	writeSubscriptions(stateDir, [
		{
			endpoint: 'https://push.example/device',
			keys: { p256dh: 'k', auth: 'a' },
			lastSuccessAt: Date.now(),
		},
	])
	sendPush.mockReset().mockResolvedValue({ statusCode: 201, headers: {}, body: '' })
})

function startService(targetMode: 'single' | 'explicit' = 'explicit'): void {
	service = createNotifyService({
		stateDir,
		historyLimit: 10,
		targetMode,
		targetIds: targetMode === 'explicit' ? ['alpha', 'beta'] : ['default'],
		sendPush,
	})
}

afterEach(async () => {
	await service.awaitInFlight(1000)
	service.dispose()
	vi.useRealTimers()
	rmSync(stateDir, { recursive: true, force: true })
})

function pushed(): NotifyEvent[] {
	return sendPush.mock.calls.map(([, payload]) => JSON.parse(String(payload)))
}

test('restart and session end for the same target and start time each persist and push', async () => {
	startService()
	const info = {
		targetMode: 'explicit',
		targetId: 'alpha',
		sessionKey: 'shared',
		startTime: base.ts,
		ts: base.ts,
	} as const
	const restart = buildRestartEvent(info)
	const end = buildSessionEndEvent({ ...info, ts: info.ts + 1, exitCode: 7, signal: null })
	expect(service.dispatchEvent(restart).outcome).toBe('dispatched')
	expect(service.dispatchEvent(end).outcome).toBe('dispatched')
	expect(restart.id).not.toBe(end.id)
	await service.awaitInFlight(1000)
	expect(readFileSync(join(stateDir, 'events.jsonl'), 'utf8')).toBe(
		`${JSON.stringify(restart)}\n${JSON.stringify(end)}\n`,
	)
	expect(pushed()).toEqual(
		[restart, { ...end, reason: undefined }].map((e) => JSON.parse(JSON.stringify(e))),
	)
})

test('dedup requires the same target, kind and id', () => {
	startService()
	const asking = { ...base, id: 'same', kind: 'asking' } as const
	const ciRed = { ...asking, kind: 'ci-red' } as const
	const beta = { ...asking, targetId: 'beta' }
	expect(
		[asking, ciRed, beta, asking].map((event) => service.dispatchEvent(event).outcome),
	).toEqual(['dispatched', 'dispatched', 'dispatched', 'duplicate'])
})

test('done coalesces only within the same target and session', async () => {
	startService()
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	const first = { ...base, id: 'alpha-first', kind: 'done' } as const
	const last = { ...first, id: 'alpha-last' }
	const beta = { ...first, targetId: 'beta', id: 'beta' }
	for (const event of [first, last, beta])
		expect(service.dispatchEvent(event).outcome).toBe('coalesced')
	expect(pushed()).toEqual([])
	vi.advanceTimersByTime(DONE_COALESCE_MS)
	expect(pushed()).toEqual([last, beta])
})

test('beta absence does not release alpha presence deferral in the same named session', async () => {
	startService()
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	const alpha = { ...base, id: 'alpha', kind: 'asking', presence: 'likely-present' } as const
	const beta = { ...alpha, targetId: 'beta', id: 'beta' }
	for (const event of [beta, alpha]) expect(service.dispatchEvent(event).outcome).toBe('deferred')
	expect(pushed()).toEqual([])
	service.dispatchEvent({ ...beta, id: 'beta-away', presence: 'likely-away', level: 'fyi' })
	const { presence: _betaPresence, ...projectedBeta } = beta
	const { presence: _alphaPresence, ...projectedAlpha } = alpha
	expect(pushed()).toEqual([projectedBeta])
	vi.advanceTimersByTime(PRESENCE_DEFER_MS)
	expect(pushed()).toEqual([projectedBeta, projectedAlpha])
})

const v1 = { v: 1, title: 'T', ts: base.ts } as const

test('v1 done with omitted and explicit default sessions coalesce to the last event', () => {
	startService('single')
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	const first = { ...v1, id: 'omitted', kind: 'done' } as const
	const last = { ...first, id: 'explicit', session: 'default', ts: first.ts + 1 }
	expect(service.dispatchEvent(first).outcome).toBe('coalesced')
	expect(service.dispatchEvent(last).outcome).toBe('coalesced')
	expect(pushed()).toEqual([])
	vi.advanceTimersByTime(DONE_COALESCE_MS)
	expect(pushed()).toEqual([last])
	// Sharing a queue must not merge the timestamps used by silence detection.
	expect(service.lastEventAt('default')).toBe(first.ts)
	expect(service.lastEventAt('default', '')).toBe(first.ts)
	expect(service.lastEventAt('default', 'default')).toBe(last.ts)
})

test('v1 explicit default absence immediately releases an asking with omitted session', () => {
	startService('single')
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	const asking = { ...v1, id: 'waiting', kind: 'asking', presence: 'likely-present' } as const
	expect(service.dispatchEvent(asking).outcome).toBe('deferred')
	expect(pushed()).toEqual([])
	service.dispatchEvent({
		...asking,
		id: 'away',
		session: 'default',
		presence: 'likely-away',
		level: 'fyi',
	})
	const { presence: _presence, ...projected } = asking
	expect(pushed()).toEqual([projected])
	vi.advanceTimersByTime(PRESENCE_DEFER_MS)
	expect(pushed()).toEqual([projected])
})
