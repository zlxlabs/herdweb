import webpush from 'web-push'
import type { NotifyChannel } from '../types'
import {
	DONE_COALESCE_MS,
	PRESENCE_DEFER_MS,
	decideOutbound,
	isFreshLikelyPresent,
} from './attention-policy'
import { sendNotifyChannels } from './channels'
import { type NotifyDecisionReason, logNotifyDecision } from './decision-log'
import {
	type NotifyEvent,
	NotifyEventError,
	isRecord,
	targetIdForNotifyEvent,
	validateNotifyEventForMode,
} from './events'
import { coalesceSessionKey, dedupEventKey, lastEventIdentityKey } from './identity'
import {
	type PushSubscriptionRecord,
	STALE_SUBSCRIPTION_MS,
	type VapidConfig,
	type VapidKeys,
	ensureVapidKeys,
	readSubscriptions,
	writeSubscriptions,
} from './push'
import { appendEventLine } from './state'

const PUSH_TTL_SECONDS = 86400
const STALE_SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000

function readStatusCode(error: unknown): number | undefined {
	if (!isRecord(error) || typeof error.statusCode !== 'number') return undefined
	return error.statusCode
}

/** Sentinel thrown only by pushToAll for 404/410; never derived from upstream error shape. */
class SubscriptionGoneError extends Error {
	constructor() {
		super('subscription gone')
		this.name = 'SubscriptionGoneError'
	}
}

function formatEndpointForLog(endpoint: string): string {
	try {
		return new URL(endpoint).host
	} catch {
		return endpoint.slice(0, 40)
	}
}

interface NotifyServiceDeps {
	readonly stateDir: string
	readonly historyLimit: number
	readonly targetMode?: 'single' | 'explicit'
	readonly targetIds?: readonly string[]
	readonly vapidOverride?: VapidConfig
	readonly sendPush?: typeof webpush.sendNotification
	readonly channels?: readonly NotifyChannel[]
	readonly now?: () => number
	readonly isAwayMode?: () => boolean
}

interface SubscriptionDelta {
	readonly snapshot: PushSubscriptionRecord
	readonly lastSuccessAt?: number
	readonly remove: boolean
}

function acceptedReasonFor(event: NotifyEvent): NotifyDecisionReason | undefined {
	if (event.kind === 'silence') return 'armed-quiet'
	if (event.kind === 'health') {
		return event.reason !== undefined ? 'session-end' : 'service-restart'
	}
	return undefined
}

function logAcceptedDecision(event: NotifyEvent): void {
	logNotifyDecision({
		outcome: 'accepted',
		kind: event.kind,
		id: event.id,
		reason: acceptedReasonFor(event),
	})
}

function sameSubscriptionRecord(
	left: PushSubscriptionRecord,
	right: PushSubscriptionRecord,
): boolean {
	return (
		left.endpoint === right.endpoint &&
		left.keys.p256dh === right.keys.p256dh &&
		left.keys.auth === right.keys.auth &&
		left.lastSuccessAt === right.lastSuccessAt
	)
}

/** Apply delivery/prune deltas to the newest on-disk subscription ledger. */
function mergeSubscriptionDeltas(
	stateDir: string,
	deltas: ReadonlyMap<string, SubscriptionDelta>,
): void {
	if (deltas.size === 0) return

	const latest = readSubscriptions(stateDir)
	const merged = latest.flatMap((sub) => {
		const delta = deltas.get(sub.endpoint)
		if (delta === undefined || !sameSubscriptionRecord(sub, delta.snapshot)) {
			return [sub]
		}
		if (delta.remove) return []
		return [{ ...sub, lastSuccessAt: delta.lastSuccessAt ?? sub.lastSuccessAt }]
	})
	writeSubscriptions(stateDir, merged)
}

export type NotifyDispatchResult =
	/** Immediate outbound dispatch triggered; see Push notifications delivery contract in docs/configuration.md */
	| { readonly outcome: 'dispatched'; readonly reason: null }
	/** Intentionally suppressed by attention policy; see Push notifications delivery contract in docs/configuration.md */
	| {
			readonly outcome: 'withheld'
			readonly reason: 'not-attention' | 'child-done' | 'fyi'
	  }
	/** Deferred for 300s due to active user presence; see Push notifications delivery contract in docs/configuration.md */
	| { readonly outcome: 'deferred'; readonly reason: 'user-present' }
	/** Coalesced for 600s with trailing done event; see Push notifications delivery contract in docs/configuration.md */
	| { readonly outcome: 'coalesced'; readonly reason: 'done-coalesced' }
	/** Dropped as duplicate against recent accepted events in memory. */
	| { readonly outcome: 'duplicate'; readonly reason: 'duplicate' }

export type NotifyEventResult =
	| NotifyDispatchResult
	| { readonly outcome: 'invalid'; readonly reason: string }
	| { readonly outcome: 'persistence-failed'; readonly reason: string }

export interface NotifyService {
	dispatchEvent(event: NotifyEvent): NotifyEventResult
	emit(event: NotifyEvent): void
	awaitInFlight(timeoutMs: number): Promise<void>
	flushDeferredPresence(): void
	lastEventAt(targetId: string, session?: string): number | undefined
	dispose(): void
}

class DedupStore {
	private readonly ids = new Set<string>()
	private readonly fifo: string[] = []
	private readonly capacity: number

	constructor(capacity: number) {
		this.capacity = capacity
	}

	has(id: string): boolean {
		return this.ids.has(id)
	}

	add(id: string): void {
		if (this.ids.has(id)) return
		this.ids.add(id)
		this.fifo.push(id)
		while (this.fifo.length > this.capacity) {
			const evicted = this.fifo.shift()
			if (evicted !== undefined) this.ids.delete(evicted)
		}
	}
}

export function createNotifyService(deps: NotifyServiceDeps): NotifyService {
	const now = deps.now ?? Date.now
	const targetMode = deps.targetMode ?? 'single'
	const targetIds = deps.targetIds ?? ['default']
	let testCounter = 0
	const dedup = new DedupStore(1000)
	const inFlight = new Set<Promise<void>>()
	const lastByIdentity = new Map<string, number>()
	let vapid: VapidKeys | undefined
	let staleScanTimer: ReturnType<typeof setInterval> | undefined
	const pendingCoalesce = new Map<
		string,
		{ event: NotifyEvent; timer: ReturnType<typeof setTimeout> }
	>()
	const pendingPresence = new Map<
		string,
		{ event: NotifyEvent; timer: ReturnType<typeof setTimeout> }
	>()

	function awayMode(): boolean {
		return deps.isAwayMode?.() ?? false
	}

	function ensureVapid(): VapidKeys {
		vapid ??= ensureVapidKeys(deps.stateDir, deps.vapidOverride)
		webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey)
		return vapid
	}

	function normalizeEvent(event: NotifyEvent): NotifyEvent {
		if (event.kind === 'test' && event.id.length === 0) {
			testCounter += 1
			return { ...event, id: `test:${testCounter}` }
		}
		return event
	}

	async function pushToAll(event: NotifyEvent): Promise<void> {
		ensureVapid()
		const subs = readSubscriptions(deps.stateDir)
		if (subs.length === 0) {
			console.log('herdweb: notify push skipped — no subscriptions')
			return
		}

		const { v, id, kind, level, title, body, session, ts } = event
		const payload = JSON.stringify({
			v,
			...(event.v === 2 ? { targetId: event.targetId } : {}),
			id,
			kind,
			level,
			title,
			body,
			session,
			ts,
		})
		if (Buffer.byteLength(payload) > 3993) {
			console.error(
				`herdweb: notify push failed payload-too-large bytes=${Buffer.byteLength(payload)} failed=${subs.length}`,
			)
			return
		}
		const send = deps.sendPush ?? webpush.sendNotification.bind(webpush)
		const results = await Promise.allSettled(
			subs.map(async (sub) => {
				try {
					const options =
						event.kind === 'asking' || event.level === 'act_now'
							? { TTL: PUSH_TTL_SECONDS, urgency: 'high' as const }
							: { TTL: PUSH_TTL_SECONDS }
					await send(
						{
							endpoint: sub.endpoint,
							keys: sub.keys,
						},
						payload,
						options,
					)
					return now()
				} catch (error: unknown) {
					const statusCode = readStatusCode(error)
					if (statusCode === 401 || statusCode === 403) {
						console.error(`herdweb: VAPID-AUTH-FAILED status=${statusCode} check VAPID subject`)
					}
					if (statusCode === 404 || statusCode === 410) {
						throw new SubscriptionGoneError()
					}
					throw error
				}
			}),
		)

		const deltas = new Map<string, SubscriptionDelta>()
		for (let i = 0; i < results.length; i++) {
			const result = results[i]
			const sub = subs[i]
			if (result === undefined || sub === undefined) continue
			if (result.status === 'fulfilled') {
				deltas.set(sub.endpoint, {
					snapshot: sub,
					lastSuccessAt: result.value,
					remove: false,
				})
				console.log(`herdweb: notify push delivered → ${formatEndpointForLog(sub.endpoint)}`)
			}
			if (result.status === 'rejected') {
				const reason = result.reason
				if (reason instanceof SubscriptionGoneError) {
					deltas.set(sub.endpoint, { snapshot: sub, remove: true })
					console.log(
						`herdweb: notify subscription removed (stale ) → ${formatEndpointForLog(sub.endpoint)}`,
					)
				} else {
					const status = readStatusCode(reason)
					console.log(
						`herdweb: notify push failed → ${formatEndpointForLog(sub.endpoint)} (status=${status ?? 'network'})`,
					)
				}
			}
		}
		mergeSubscriptionDeltas(deps.stateDir, deltas)
	}

	function pruneStaleSubscriptions(): void {
		if (inFlight.size > 0) return
		const subs = readSubscriptions(deps.stateDir)
		const cutoff = now() - STALE_SUBSCRIPTION_MS
		const deltas = new Map<string, SubscriptionDelta>()
		for (const sub of subs) {
			if (sub.lastSuccessAt < cutoff) {
				deltas.set(sub.endpoint, { snapshot: sub, remove: true })
			}
		}
		mergeSubscriptionDeltas(deps.stateDir, deltas)
	}

	staleScanTimer = setInterval(pruneStaleSubscriptions, STALE_SCAN_INTERVAL_MS)
	if (typeof staleScanTimer === 'object' && 'unref' in staleScanTimer) {
		staleScanTimer.unref()
	}

	function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
		if (typeof timer === 'object' && 'unref' in timer) timer.unref()
	}

	function deliverOutbound(event: NotifyEvent): void {
		logAcceptedDecision(event)
		const pushPromise = pushToAll(event)
			.catch((error: unknown) => {
				console.error('herdweb: notify push failed', error)
			})
			.finally(() => {
				inFlight.delete(pushPromise)
			})
		inFlight.add(pushPromise)
		if (deps.channels !== undefined && deps.channels.length > 0) {
			const channelPromise = sendNotifyChannels(deps.channels, event).finally(() => {
				inFlight.delete(channelPromise)
			})
			inFlight.add(channelPromise)
		}
	}

	function queueCoalesce(event: NotifyEvent): void {
		logNotifyDecision({
			outcome: 'skipped',
			kind: event.kind,
			id: event.id,
			reason: 'done-coalesced',
		})
		const key = coalesceSessionKey(event)
		const existing = pendingCoalesce.get(key)
		if (existing !== undefined) {
			clearTimeout(existing.timer)
		}
		const timer = setTimeout(() => {
			const current = pendingCoalesce.get(key)
			if (current === undefined) return
			pendingCoalesce.delete(key)
			deliverOutbound(current.event)
		}, DONE_COALESCE_MS)
		unrefTimer(timer)
		pendingCoalesce.set(key, { event, timer })
	}

	function flushAllCoalesced(): void {
		const pending = [...pendingCoalesce.values()]
		pendingCoalesce.clear()
		for (const item of pending) {
			clearTimeout(item.timer)
			deliverOutbound(item.event)
		}
	}

	/** Re-run the role rules for a released presence-deferred event. */
	function releaseDeferred(event: NotifyEvent): void {
		const decision = decideOutbound(event, {
			awayMode: awayMode(),
			now: now(),
			ignorePresence: true,
		})
		if (decision.action === 'withhold') {
			logNotifyDecision({
				outcome: 'skipped',
				kind: event.kind,
				id: event.id,
				reason: decision.reason,
			})
			return
		}
		if (decision.action === 'coalesce') {
			queueCoalesce(event)
			return
		}
		deliverOutbound(event)
	}

	function queuePresenceDefer(event: NotifyEvent): void {
		logNotifyDecision({
			outcome: 'skipped',
			kind: event.kind,
			id: event.id,
			reason: 'user-present',
		})
		const key = coalesceSessionKey(event)
		const existing = pendingPresence.get(key)
		if (existing !== undefined) {
			clearTimeout(existing.timer)
		}
		const timer = setTimeout(() => {
			const current = pendingPresence.get(key)
			if (current === undefined) return
			pendingPresence.delete(key)
			releaseDeferred(current.event)
		}, PRESENCE_DEFER_MS)
		unrefTimer(timer)
		pendingPresence.set(key, { event, timer })
	}

	function flushDeferredPresenceFor(key: string): void {
		const existing = pendingPresence.get(key)
		if (existing === undefined) return
		pendingPresence.delete(key)
		clearTimeout(existing.timer)
		releaseDeferred(existing.event)
	}

	function flushAllDeferredPresence(): void {
		const pending = [...pendingPresence.values()]
		pendingPresence.clear()
		for (const item of pending) {
			clearTimeout(item.timer)
			releaseDeferred(item.event)
		}
	}

	function commitEvent(event: NotifyEvent): NotifyEventResult | undefined {
		if (event.kind === 'test') return undefined
		const key = dedupEventKey(event)
		if (dedup.has(key)) {
			logNotifyDecision({
				outcome: 'duplicate',
				kind: event.kind,
				id: event.id,
				reason: 'duplicate',
			})
			return { outcome: 'duplicate', reason: 'duplicate' }
		}
		try {
			appendEventLine(deps.stateDir, event, deps.historyLimit)
		} catch (error) {
			if (!isRecord(error) || typeof error.code !== 'string') throw error
			return { outcome: 'persistence-failed', reason: error.code }
		}
		dedup.add(key)
		return undefined
	}

	const service: NotifyService = {
		dispatchEvent(event: NotifyEvent): NotifyEventResult {
			try {
				validateNotifyEventForMode(event, targetMode, targetIds)
			} catch (error) {
				if (!(error instanceof NotifyEventError)) throw error
				return { outcome: 'invalid', reason: error.message }
			}
			const normalized = normalizeEvent(event)
			const blocked = commitEvent(normalized)
			if (blocked !== undefined) return blocked

			lastByIdentity.set(
				lastEventIdentityKey(targetIdForNotifyEvent(normalized), normalized.session),
				normalized.ts,
			)
			// Only an explicit absence signal (likely-away / unknown / stale
			// presenceAt) or away mode releases the session's deferred event;
			// a missing presence field means the producer made no inference and
			// must not flush. The flush runs before this event's own gate so
			// send calls are initiated in dispatch order (delivery itself is
			// concurrent and its arrival order is not guaranteed).
			const nowMs = now()
			const explicitAbsence =
				normalized.presence === 'likely-away' ||
				normalized.presence === 'unknown' ||
				(normalized.presence === 'likely-present' && !isFreshLikelyPresent(normalized, nowMs))
			if (awayMode() || explicitAbsence) {
				flushDeferredPresenceFor(coalesceSessionKey(normalized))
			}
			const decision = decideOutbound(normalized, { awayMode: awayMode(), now: nowMs })
			if (decision.action === 'withhold') {
				logNotifyDecision({
					outcome: 'skipped',
					kind: normalized.kind,
					id: normalized.id,
					reason: decision.reason,
				})
				return { outcome: 'withheld', reason: decision.reason }
			}
			if (decision.action === 'coalesce') {
				queueCoalesce(normalized)
				return { outcome: 'coalesced', reason: decision.reason }
			}
			if (decision.action === 'defer') {
				queuePresenceDefer(normalized)
				return { outcome: 'deferred', reason: decision.reason }
			}
			deliverOutbound(normalized)
			return { outcome: 'dispatched', reason: null }
		},

		emit(event: NotifyEvent): void {
			let reason: string
			try {
				const result = service.dispatchEvent(event)
				if (result.outcome !== 'invalid' && result.outcome !== 'persistence-failed') {
					if (event.kind === 'silence' && result.outcome !== 'duplicate') logAcceptedDecision(event)
					return
				}
				reason = result.reason
			} catch (error) {
				reason = error instanceof Error ? (error.stack ?? error.message) : String(error)
			}
			console.error(
				`herdweb: notify-emit-failed ${JSON.stringify({ kind: event.kind, targetId: targetIdForNotifyEvent(event), id: event.id, reason })}`,
			)
		},

		async awaitInFlight(timeoutMs: number): Promise<void> {
			flushAllDeferredPresence()
			flushAllCoalesced()
			const pending = [...inFlight]
			if (pending.length === 0) return
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				await Promise.race([
					Promise.allSettled(pending),
					new Promise<void>((_, reject) => {
						timer = setTimeout(
							() => reject(new Error(`notify drain timed out after ${timeoutMs}ms`)),
							timeoutMs,
						)
						timer.unref()
					}),
				])
			} finally {
				if (timer !== undefined) clearTimeout(timer)
			}
		},

		lastEventAt(targetId: string, session?: string): number | undefined {
			return lastByIdentity.get(lastEventIdentityKey(targetId, session))
		},

		flushDeferredPresence(): void {
			flushAllDeferredPresence()
		},

		dispose(): void {
			flushAllDeferredPresence()
			flushAllCoalesced()
			if (staleScanTimer !== undefined) {
				clearInterval(staleScanTimer)
				staleScanTimer = undefined
			}
		},
	}
	return service
}

/** Drain hook for serve shutdown — card 2 inserts last-session / health here. */
export async function notifyDrain(service: NotifyService): Promise<void> {
	await service.awaitInFlight(10_000)
}
