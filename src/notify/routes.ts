import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context, Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { type NotifyDecisionReason, logNotifyDecision } from './decision-log'
import { NotifyEventError, type ParsedNotifyEvent, isRecord, parseNotifyEvent } from './events'
import { parseHistoryLimitParam, readEventHistory } from './history'
import {
	type PushSubscriptionRecord,
	ensureVapidKeys,
	readSubscriptions,
	writeSubscriptions,
} from './push'
import { SlidingWindowRateLimiter } from './rate-limit'
import type { NotifyEventResult, NotifyService } from './service'
import { type NotifySettings, readNotifySettings, writeNotifySettings } from './state'

const EVENTS_RATE_LIMIT = 60
const EVENTS_WINDOW_MS = 60_000

function isLoopbackAddress(address: string): boolean {
	return (
		address === '127.0.0.1' ||
		address === '::1' ||
		address === 'localhost' ||
		address === '::ffff:127.0.0.1'
	)
}

interface NotifyRouteDeps {
	readonly basePath: string
	readonly notifyService: NotifyService
	readonly stateDir: string
	readonly targetMode?: 'single' | 'explicit'
	readonly targetIds?: readonly string[]
	readonly token?: string
	readonly vapidOverride?: Parameters<typeof ensureVapidKeys>[1]
	readonly securityHeadersForRequest: (hostHeader: string | undefined) => Record<string, string>
	readonly routeVariants: (basePath: string, path: string) => readonly string[]
	readonly withSecurityHeaders: (response: Response, headers: Record<string, string>) => Response
	readonly isAllowedOrigin: (origin: string | undefined, host: string | undefined) => boolean
}

function isLoopbackRequest(c: Context): boolean {
	try {
		const info = getConnInfo(c)
		const address = info.remote.address ?? ''
		return isLoopbackAddress(address)
	} catch {
		return false
	}
}

function checkBearerToken(c: Context, token: string | undefined): boolean {
	if (token === undefined || token.length === 0) return true
	const header = c.req.header('authorization')
	return header === `Bearer ${token}`
}

function deny(
	c: Context,
	deps: NotifyRouteDeps,
	securityHeaders: Record<string, string>,
	message: string,
	status: ContentfulStatusCode,
): Response {
	return deps.withSecurityHeaders(c.text(message, status), securityHeaders)
}

function denyInboundEvent(
	c: Context,
	deps: NotifyRouteDeps,
	securityHeaders: Record<string, string>,
	message: string,
	status: ContentfulStatusCode,
	reason: NotifyDecisionReason,
	detail?: string,
): Response {
	logNotifyDecision({ outcome: 'rejected', reason, status, detail })
	return deny(c, deps, securityHeaders, message, status)
}

function dispatchFailureResponse(
	c: Context,
	deps: NotifyRouteDeps,
	securityHeaders: Record<string, string>,
	result: NotifyEventResult,
): Response | undefined {
	if (result.outcome === 'invalid') {
		return denyInboundEvent(
			c,
			deps,
			securityHeaders,
			result.reason,
			400,
			'invalid-event',
			result.reason,
		)
	}
	if (result.outcome === 'persistence-failed') {
		logNotifyDecision({ outcome: 'rejected', status: 500, detail: result.reason })
		return deny(c, deps, securityHeaders, 'Internal Server Error', 500)
	}
	return undefined
}

async function handleInboundEvent(
	c: Context,
	deps: NotifyRouteDeps,
	eventsLimiter: SlidingWindowRateLimiter,
): Promise<Response> {
	const securityHeaders = deps.securityHeadersForRequest(c.req.header('host'))
	if (!isLoopbackRequest(c)) {
		return denyInboundEvent(c, deps, securityHeaders, 'Forbidden', 403, 'not-loopback')
	}
	if (!checkBearerToken(c, deps.token)) {
		return denyInboundEvent(c, deps, securityHeaders, 'Unauthorized', 401, 'unauthorized')
	}
	if (!eventsLimiter.allow()) {
		return denyInboundEvent(c, deps, securityHeaders, 'Too Many Requests', 429, 'rate-limited')
	}

	const raw = await c.req.text()
	let parsed: ParsedNotifyEvent
	try {
		parsed = parseNotifyEvent(raw)
	} catch (error) {
		if (error instanceof NotifyEventError) {
			return denyInboundEvent(
				c,
				deps,
				securityHeaders,
				error.message,
				error.statusCode,
				error.statusCode === 413 ? 'payload-too-large' : 'invalid-event',
				error.message,
			)
		}
		return denyInboundEvent(c, deps, securityHeaders, 'invalid event', 400, 'invalid-event')
	}

	const result = deps.notifyService.dispatchEvent(parsed)
	const failure = dispatchFailureResponse(c, deps, securityHeaders, result)
	if (failure !== undefined) return failure
	const ignoredFields = parsed.ignoredFields
	if (ignoredFields.length > 0 && result.outcome !== 'duplicate') {
		logNotifyDecision({
			outcome: 'accepted',
			kind: parsed.kind,
			id: parsed.id,
			ignoredFields: ignoredFields.join(','),
		})
	}
	const body = ignoredFields.length === 0 ? result : { ...result, ignoredFields }
	return deps.withSecurityHeaders(c.json(body, 202), securityHeaders)
}

function requireOrigin(
	c: Context,
	deps: NotifyRouteDeps,
	securityHeaders: Record<string, string>,
): Response | null {
	if (!deps.isAllowedOrigin(c.req.header('origin'), c.req.header('host'))) {
		return deny(c, deps, securityHeaders, 'Forbidden', 403)
	}
	return null
}

interface PushSubscribeBody {
	readonly endpoint?: unknown
	readonly keys?: { readonly p256dh?: unknown; readonly auth?: unknown }
}

function isPushSubscribeBody(value: unknown): value is PushSubscribeBody {
	return isRecord(value)
}

function isUnsubscribeBody(value: unknown): value is { readonly endpoint?: unknown } {
	return isRecord(value)
}

async function readJsonBody(c: Context): Promise<unknown> {
	try {
		return await c.req.json()
	} catch {
		return null
	}
}

function parseSubscriptionBody(body: PushSubscribeBody): PushSubscriptionRecord | null {
	if (typeof body.endpoint !== 'string' || body.endpoint.length === 0) return null
	if (
		typeof body.keys?.p256dh !== 'string' ||
		body.keys.p256dh.length === 0 ||
		typeof body.keys?.auth !== 'string' ||
		body.keys.auth.length === 0
	) {
		return null
	}
	return {
		endpoint: body.endpoint,
		keys: { p256dh: body.keys.p256dh, auth: body.keys.auth },
		lastSuccessAt: Date.now(),
	}
}

/** Register notify HTTP routes on every base-path variant. */
export function registerNotifyRoutes(app: Hono, deps: NotifyRouteDeps): void {
	const targetMode = deps.targetMode ?? 'single'
	const targetIds = deps.targetIds ?? ['default']
	const eventsLimiter = new SlidingWindowRateLimiter(EVENTS_RATE_LIMIT, EVENTS_WINDOW_MS)
	const pushLimiter = new SlidingWindowRateLimiter(EVENTS_RATE_LIMIT, EVENTS_WINDOW_MS)

	for (const route of deps.routeVariants(deps.basePath, '/api/events')) {
		app.post(route, (c) => handleInboundEvent(c, deps, eventsLimiter))
	}

	for (const route of deps.routeVariants(deps.basePath, '/api/events/history')) {
		app.get(route, (c) => {
			const securityHeaders = deps.securityHeadersForRequest(c.req.header('host'))
			if (!pushLimiter.allow()) {
				return deny(c, deps, securityHeaders, 'Too Many Requests', 429)
			}
			const requestedTargetId = c.req.query('targetId')
			const targetId =
				targetMode === 'single' ? (requestedTargetId ?? 'default') : requestedTargetId
			if (targetId === undefined || !targetIds.includes(targetId)) {
				return deny(c, deps, securityHeaders, 'unknown targetId', 400)
			}
			const limit = parseHistoryLimitParam(c.req.query('limit'))
			const events = readEventHistory(deps.stateDir, limit, targetId)
			return deps.withSecurityHeaders(c.json({ events }), securityHeaders)
		})
	}

	for (const route of deps.routeVariants(deps.basePath, '/api/push/vapid-key')) {
		app.get(route, (c) => {
			const securityHeaders = deps.securityHeadersForRequest(c.req.header('host'))
			if (!pushLimiter.allow()) {
				return deny(c, deps, securityHeaders, 'Too Many Requests', 429)
			}
			const keys = ensureVapidKeys(deps.stateDir, deps.vapidOverride)
			return deps.withSecurityHeaders(c.json({ publicKey: keys.publicKey }), securityHeaders)
		})
	}

	for (const route of deps.routeVariants(deps.basePath, '/api/push/test')) {
		app.post(route, (c) => {
			const securityHeaders = deps.securityHeadersForRequest(c.req.header('host'))
			const denied = requireOrigin(c, deps, securityHeaders)
			if (denied) return denied
			if (!pushLimiter.allow()) {
				return deny(c, deps, securityHeaders, 'Too Many Requests', 429)
			}

			const requestedTargetId = c.req.query('targetId')
			const targetId =
				targetMode === 'single' ? (requestedTargetId ?? 'default') : requestedTargetId
			if (!targetId || !targetIds.includes(targetId)) {
				return deny(c, deps, securityHeaders, 'unknown targetId', 400)
			}
			const parsed = parseNotifyEvent(
				JSON.stringify({
					v: targetMode === 'explicit' ? 2 : 1,
					...(targetMode === 'explicit' ? { targetId } : {}),
					kind: 'test',
					title: 'herdweb test',
					body: 'Test notification from panel',
					ts: Date.now(),
				}),
			)
			const result = deps.notifyService.dispatchEvent(parsed)
			return (
				dispatchFailureResponse(c, deps, securityHeaders, result) ??
				deps.withSecurityHeaders(c.body(null, 202), securityHeaders)
			)
		})
	}

	for (const route of deps.routeVariants(deps.basePath, '/api/push/subscribe')) {
		app.post(route, async (c) => {
			const securityHeaders = deps.securityHeadersForRequest(c.req.header('host'))
			const denied = requireOrigin(c, deps, securityHeaders)
			if (denied) return denied
			if (!pushLimiter.allow()) {
				return deny(c, deps, securityHeaders, 'Too Many Requests', 429)
			}

			const body = await readJsonBody(c)
			const record = isPushSubscribeBody(body) ? parseSubscriptionBody(body) : null
			if (!record) {
				return deny(c, deps, securityHeaders, 'invalid subscription', 400)
			}

			const subs = readSubscriptions(deps.stateDir)
			const existing = subs.findIndex((sub) => sub.endpoint === record.endpoint)
			if (existing >= 0) {
				const previous = subs[existing]
				subs[existing] = {
					...record,
					lastSuccessAt: previous?.lastSuccessAt ?? Date.now(),
				}
			} else {
				subs.push(record)
			}
			writeSubscriptions(deps.stateDir, subs)
			return deps.withSecurityHeaders(c.body(null, 201), securityHeaders)
		})
	}

	for (const route of deps.routeVariants(deps.basePath, '/api/push/subscription')) {
		app.delete(route, async (c) => {
			const securityHeaders = deps.securityHeadersForRequest(c.req.header('host'))
			const denied = requireOrigin(c, deps, securityHeaders)
			if (denied) return denied
			if (!pushLimiter.allow()) {
				return deny(c, deps, securityHeaders, 'Too Many Requests', 429)
			}

			const body = await readJsonBody(c)
			if (
				!isUnsubscribeBody(body) ||
				typeof body.endpoint !== 'string' ||
				body.endpoint.length === 0
			) {
				return deny(c, deps, securityHeaders, 'invalid subscription', 400)
			}

			const subs = readSubscriptions(deps.stateDir)
			const kept = subs.filter((sub) => sub.endpoint !== body.endpoint)
			if (kept.length !== subs.length) {
				writeSubscriptions(deps.stateDir, kept)
			}
			return deps.withSecurityHeaders(c.body(null, 204), securityHeaders)
		})
	}

	for (const route of deps.routeVariants(deps.basePath, '/api/notify/settings')) {
		app.get(route, (c) => {
			const securityHeaders = deps.securityHeadersForRequest(c.req.header('host'))
			if (!pushLimiter.allow()) {
				return deny(c, deps, securityHeaders, 'Too Many Requests', 429)
			}
			return deps.withSecurityHeaders(c.json(readNotifySettings(deps.stateDir)), securityHeaders)
		})
		app.put(route, async (c) => {
			const securityHeaders = deps.securityHeadersForRequest(c.req.header('host'))
			const denied = requireOrigin(c, deps, securityHeaders)
			if (denied) return denied
			if (!pushLimiter.allow()) {
				return deny(c, deps, securityHeaders, 'Too Many Requests', 429)
			}
			const body = await readJsonBody(c)
			if (!isRecord(body)) {
				return deny(c, deps, securityHeaders, 'invalid settings', 400)
			}
			for (const key of Object.keys(body)) {
				if (key !== 'awayMode') {
					return deny(c, deps, securityHeaders, `unknown field: ${key}`, 400)
				}
			}
			if (typeof body.awayMode !== 'boolean') {
				return deny(c, deps, securityHeaders, 'awayMode must be a boolean', 400)
			}
			const settings: NotifySettings = { awayMode: body.awayMode }
			writeNotifySettings(deps.stateDir, settings)
			if (settings.awayMode) {
				deps.notifyService.flushDeferredPresence()
			}
			return deps.withSecurityHeaders(c.json(settings), securityHeaders)
		})
	}
}
