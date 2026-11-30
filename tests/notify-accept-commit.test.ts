// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { expect, test, vi } from 'vitest'
import { writeSubscriptions } from '../src/notify/push'
import { registerNotifyRoutes } from '../src/notify/routes'
import { createNotifyService } from '../src/notify/service'

test('invalid internal event returns a failure without recording or sending it', () => {
	const stateDir = mkdtempSync(join(tmpdir(), 'herdweb-accept-invalid-'))
	const sendPush = vi.fn().mockResolvedValue({})
	const notifyService = createNotifyService({ stateDir, historyLimit: 10, sendPush })
	const event = {
		v: 2,
		targetId: 'local',
		id: 'invalid',
		kind: 'health',
		title: 'Invalid',
		ts: 1_700_000_000_000,
	} as const
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	try {
		expect(notifyService.dispatchEvent(event)).toEqual({
			outcome: 'invalid',
			reason: 'single mode requires v1',
		})
		notifyService.emit(event)
		expect(log.mock.calls).toEqual([
			[
				'herdweb: notify-emit-failed {"kind":"health","targetId":"local","id":"invalid","reason":"single mode requires v1"}',
			],
		])
		expect(readdirSync(stateDir)).toEqual([])
		expect(sendPush).not.toHaveBeenCalled()
	} finally {
		log.mockRestore()
		notifyService.dispose()
		rmSync(stateDir, { recursive: true, force: true })
	}
})

test('emit logs an unexpected Error stack on one line without throwing', () => {
	const stateDir = mkdtempSync(join(tmpdir(), 'herdweb-emit-stack-'))
	const error = new Error('clock broke')
	const notifyService = createNotifyService({
		stateDir,
		historyLimit: 10,
		now: () => {
			throw error
		},
	})
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	try {
		notifyService.emit({ v: 1, id: 'stack', kind: 'test', title: 'T', ts: 1_700_000_000_000 })
		expect(error.stack).toContain('\n')
		expect(log.mock.calls).toEqual([
			[
				`herdweb: notify-emit-failed ${JSON.stringify({ kind: 'test', targetId: 'default', id: 'stack', reason: error.stack })}`,
			],
		])
	} finally {
		log.mockRestore()
		notifyService.dispose()
		rmSync(stateDir, { recursive: true, force: true })
	}
})

test('failed HTTP append allows replay of the exact producer request bytes', async () => {
	const stateDir = mkdtempSync(join(tmpdir(), 'herdweb-accept-'))
	const history = join(stateDir, 'events.jsonl')
	const bytes = readFileSync(new URL('./fixtures/notify-producer-host-event.json', import.meta.url))
	const sendPush = vi.fn().mockResolvedValue({})
	const targets = { targetMode: 'explicit' as const, targetIds: ['local'] }
	const notifyService = createNotifyService({ stateDir, historyLimit: 10, sendPush, ...targets })
	const app = new Hono()
	registerNotifyRoutes(app, {
		basePath: '/',
		stateDir,
		notifyService,
		...targets,
		securityHeadersForRequest: () => ({}),
		routeVariants: (_, path) => [path],
		withSecurityHeaders: (response) => response,
		isAllowedOrigin: () => true,
	})
	const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
		const listener = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () =>
			resolve(listener),
		)
	})
	try {
		const address = server.address()
		if (!address || typeof address === 'string') throw new Error('expected listening socket')
		const post = () =>
			fetch(`http://127.0.0.1:${address.port}/api/events`, { method: 'POST', body: bytes })
		writeSubscriptions(stateDir, [
			{
				endpoint: 'https://push.example/device',
				keys: { p256dh: 'k', auth: 'a' },
				lastSuccessAt: Date.now(),
			},
		])
		mkdirSync(history)
		expect((await post()).status).toBe(500)
		expect(sendPush).not.toHaveBeenCalled()
		rmSync(history, { recursive: true })
		const replay = await post()
		expect(replay.status).toBe(202)
		expect(await replay.json()).toMatchObject({ outcome: 'dispatched' })
		await notifyService.awaitInFlight(1000)
		const recorded = readFileSync(history, 'utf8')
		expect(recorded.split('\n')).toHaveLength(2)
		expect(JSON.parse(recorded)).toMatchObject({
			id: 'producer-host-1',
			targetId: 'local',
			kind: 'asking',
			title: '[vm-a] Need input',
			ts: 1700000000000,
		})
		expect(JSON.parse(recorded)).not.toHaveProperty('host')
		expect(sendPush).toHaveBeenCalledTimes(1)
		expect(sendPush.mock.calls[0]?.[1]).toBe(recorded.trimEnd())
	} finally {
		server.close()
		notifyService.dispose()
		rmSync(stateDir, { recursive: true, force: true })
	}
})
