import type { TargetMode } from '../types'
import { logNotifyDecision } from './decision-log'
import type { NotifyEvent } from './events'
import { healthEventId } from './identity'
import type { LastSessionEntry } from './state'

const RESTART_ANNOUNCE_GAP_MS = 120_000

export function shouldAnnounceRestart(
	prev: LastSessionEntry | undefined,
	currentSessionId: string,
	now: number,
): boolean {
	if (prev === undefined) return false
	if (prev.sessionId === currentSessionId) return false
	return now - prev.exitedAt > RESTART_ANNOUNCE_GAP_MS
}

/** Log a restart-gap skip at the call site; keeps `shouldAnnounceRestart` pure. */
export function considerRestartAnnouncement(input: {
	readonly prev: LastSessionEntry | undefined
	readonly currentSessionId: string
	readonly now: number
	readonly announce: () => void
}): void {
	if (shouldAnnounceRestart(input.prev, input.currentSessionId, input.now)) {
		input.announce()
		return
	}
	if (input.prev === undefined || input.prev.sessionId === input.currentSessionId) {
		return
	}
	logNotifyDecision({
		outcome: 'skipped',
		kind: 'health',
		reason: 'restart-gap',
		remainingMs: RESTART_ANNOUNCE_GAP_MS - (input.now - input.prev.exitedAt),
	})
}

export function formatExitReason(exitCode: number, signal: number | null): string {
	if (signal !== null) {
		return `signal ${signal}`
	}
	return `exit ${exitCode}`
}

function eventIdentity(targetMode: TargetMode | undefined, targetId: string | undefined) {
	if (targetMode === 'explicit') {
		if (targetId === undefined) throw new Error('explicit notify event requires targetId')
		return { v: 2 as const, targetId }
	}
	return { v: 1 as const }
}

export function buildSessionEndEvent(deps: {
	readonly sessionKey: string
	readonly startTime: number
	readonly exitCode: number
	readonly signal: number | null
	readonly ts: number
	readonly targetMode?: TargetMode
	readonly targetId?: string
}): NotifyEvent {
	return {
		...eventIdentity(deps.targetMode, deps.targetId),
		id: healthEventId('session-end', deps.sessionKey, deps.startTime),
		kind: 'health',
		session: deps.sessionKey,
		title: `herdweb · ${deps.sessionKey} 会话结束`,
		reason: formatExitReason(deps.exitCode, deps.signal),
		ts: deps.ts,
	}
}

export function buildRestartEvent(deps: {
	readonly sessionKey: string
	readonly startTime: number
	readonly ts: number
	readonly targetMode?: TargetMode
	readonly targetId?: string
}): NotifyEvent {
	return {
		...eventIdentity(deps.targetMode, deps.targetId),
		id: healthEventId('restart', deps.sessionKey, deps.startTime),
		kind: 'health',
		session: deps.sessionKey,
		title: `herdweb · ${deps.sessionKey} 服务已重启`,
		ts: deps.ts,
	}
}
