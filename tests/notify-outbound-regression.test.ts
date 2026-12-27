// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { afterEach, expect, test, vi } from 'vitest'
import { sendNotifyChannels } from '../src/notify/channels'
import { parseNotifyEvent } from '../src/notify/events'
import { readSubscriptions, writeSubscriptions } from '../src/notify/push'
import { registerNotifyRoutes } from '../src/notify/routes'
import { createNotifyService } from '../src/notify/service'

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

const event = {
	v: 1,
	id: 'outbound',
	kind: 'asking',
	title: 'Need input',
	ts: 1700000000000,
} as const

test.each([401, 403, 410])('push status %i preserves only valid subscriptions', async (status) => {
	const dir = mkdtempSync(join(tmpdir(), 'push-status-'))
	const subs = [
		{
			endpoint: 'https://push.example/a',
			keys: { p256dh: 'k', auth: 'a' },
			lastSuccessAt: Date.now(),
		},
	]
	writeSubscriptions(dir, subs)
	const before = readFileSync(join(dir, 'push-subscriptions.json'), 'utf8')
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	const service = createNotifyService({
		stateDir: dir,
		historyLimit: 10,
		sendPush: vi.fn().mockRejectedValue({ statusCode: status }),
	})
	try {
		service.dispatchEvent(event)
		await service.awaitInFlight(1000)
		const after = readFileSync(join(dir, 'push-subscriptions.json'), 'utf8')
		if (status === 410) expect(JSON.parse(after)).toEqual([])
		else {
			expect(after).toBe(before)
			expect(log.mock.calls.flat().join(' ')).toContain(`VAPID-AUTH-FAILED status=${status}`)
		}
	} finally {
		service.dispose()
		rmSync(dir, { recursive: true, force: true })
	}
})

test.each([401, 403])(
	'push status %i carrying an endpoint property still preserves subscription',
	async (status) => {
		const dir = mkdtempSync(join(tmpdir(), 'push-status-endpoint-'))
		writeSubscriptions(dir, [
			{
				endpoint: 'https://push.example/a',
				keys: { p256dh: 'k', auth: 'a' },
				lastSuccessAt: Date.now(),
			},
		])
		const before = readFileSync(join(dir, 'push-subscriptions.json'), 'utf8')
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		const service = createNotifyService({
			stateDir: dir,
			historyLimit: 10,
			sendPush: vi
				.fn()
				.mockRejectedValue({ statusCode: status, endpoint: 'https://push.example/a' }),
		})
		try {
			service.dispatchEvent(event)
			await service.awaitInFlight(1000)
			expect(readFileSync(join(dir, 'push-subscriptions.json'), 'utf8')).toBe(before)
			expect(readSubscriptions(dir)).toHaveLength(1)
			expect(log.mock.calls.flat().join(' ')).toContain(`VAPID-AUTH-FAILED status=${status}`)
		} finally {
			service.dispose()
			rmSync(dir, { recursive: true, force: true })
		}
	},
)

test.each([
	['wecom', '<html>', false],
	['wecom', '{"errcode":93000}', false],
	['wecom', '{"errcode":0}', true],
	['message-pusher', '{"success":false,"message":"user not found"}', false],
	['message-pusher', 'html', false],
	['message-pusher', '{"success":true}', true],
] as const)('%s response %s', async (type, body, success) => {
	const log = vi.spyOn(console, 'log').mockImplementation(() => {})
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
	const channel =
		type === 'wecom'
			? { type, url: 'https://wecom.example/hook' }
			: { type, url: 'https://push.example', user: 'u', token: 't' }
	await sendNotifyChannels([channel], event)
	const output = log.mock.calls.flat().join(' ')
	expect(output).toContain(success ? 'delivered' : 'failed')
	expect(output).not.toContain(success ? 'failed' : 'delivered')
	expect(output).not.toContain('user not found')
})

test('message-pusher failure log keeps structured metadata without upstream body', async () => {
	const log = vi.spyOn(console, 'log').mockImplementation(() => {})
	vi.stubGlobal(
		'fetch',
		vi
			.fn()
			.mockResolvedValue(
				new Response('{"success":false,"message":"token=secret-token user not found"}'),
			),
	)
	await sendNotifyChannels(
		[{ type: 'message-pusher', url: 'https://push.example', user: 'u', token: 't' }],
		event,
	)
	const output = log.mock.calls.flat().join(' ')
	expect(output).toContain('failed')
	expect(output).toContain('success=false')
	expect(output).not.toContain('secret-token')
	expect(output).not.toContain('user not found')
})

function eventForProjectedBytes(targetBytes: number) {
	const base = {
		v: 1,
		id: 'budget',
		kind: 'done',
		title: 'T',
		session: '',
		ts: 1700000000000,
	}
	const overhead = Buffer.byteLength(JSON.stringify(base))
	return parseNotifyEvent(JSON.stringify({ ...base, session: 's'.repeat(targetBytes - overhead) }))
}

test.each([3993, 3994])('push payload budget boundary %i bytes', async (targetBytes) => {
	const dir = mkdtempSync(join(tmpdir(), 'push-budget-'))
	writeSubscriptions(dir, [
		{
			endpoint: 'https://push.example/a',
			keys: { p256dh: 'k', auth: 'a' },
			lastSuccessAt: Date.now(),
		},
	])
	const sendPush = vi.fn().mockResolvedValue({})
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	const service = createNotifyService({ stateDir: dir, historyLimit: 10, sendPush })
	try {
		service.dispatchEvent(eventForProjectedBytes(targetBytes))
		await service.awaitInFlight(1000)
		const output = log.mock.calls.flat().join(' ')
		if (targetBytes === 3993) {
			expect(sendPush).toHaveBeenCalledTimes(1)
			expect(Buffer.byteLength(String(sendPush.mock.calls[0]?.[1]))).toBe(3993)
			expect(output).not.toContain('payload-too-large')
		} else {
			expect(sendPush).not.toHaveBeenCalled()
			expect(output).toContain('payload-too-large')
			expect(output).toContain('bytes=3994')
			expect(readSubscriptions(dir)).toHaveLength(1)
		}
	} finally {
		service.dispose()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('wecom body read failure is failed', async () => {
	const log = vi.spyOn(console, 'log').mockImplementation(() => {})
	vi.stubGlobal(
		'fetch',
		vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			text: () => Promise.reject(new Error('read failed')),
		}),
	)
	await sendNotifyChannels([{ type: 'wecom', url: 'https://wecom.example' }], event)
	expect(log.mock.calls.flat().join(' ')).toContain('failed')
})

test('API event delivers projected push and full markdown to WeCom', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'push-api-'))
	writeSubscriptions(dir, [
		{
			endpoint: 'https://push.example/a',
			keys: { p256dh: 'k', auth: 'a' },
			lastSuccessAt: Date.now(),
		},
	])
	const sendPush = vi.fn().mockResolvedValue({})
	let wecomBody = ''
	const realFetch = globalThis.fetch
	vi.stubGlobal(
		'fetch',
		vi.fn(async (request: Request) => {
			wecomBody = await request.text()
			return new Response('{"errcode":0}')
		}),
	)
	const options = { targetMode: 'explicit' as const, targetIds: ['local'] }
	const service = createNotifyService({
		stateDir: dir,
		historyLimit: 10,
		sendPush,
		channels: [{ type: 'wecom', url: 'https://wecom.example/hook' }],
		...options,
	})
	const app = new Hono()
	registerNotifyRoutes(app, {
		basePath: '/',
		stateDir: dir,
		notifyService: service,
		...options,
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
	const markdown = 'x'.repeat(4096)
	const body = JSON.stringify({
		...event,
		v: 2,
		targetId: 'local',
		session: 'dev',
		body: 'Hello',
		contentMarkdown: markdown,
	})
	try {
		const address = server.address()
		if (!address || typeof address === 'string') throw new Error('expected socket')
		expect(
			(await realFetch(`http://127.0.0.1:${address.port}/api/events`, { method: 'POST', body }))
				.status,
		).toBe(202)
		await service.awaitInFlight(1000)
		expect(sendPush).toHaveBeenCalledTimes(1)
		const payload = String(sendPush.mock.calls[0]?.[1])
		expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(3993)
		expect(JSON.parse(payload)).toEqual({
			v: 2,
			targetId: 'local',
			id: 'outbound',
			kind: 'asking',
			title: 'Need input',
			body: 'Hello',
			session: 'dev',
			ts: 1700000000000,
		})
		expect(JSON.parse(wecomBody).markdown_v2.content).toBe(markdown)
	} finally {
		server.close()
		service.dispose()
		rmSync(dir, { recursive: true, force: true })
	}
})
