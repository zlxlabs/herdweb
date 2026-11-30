import { type NotifyEvent, targetIdForNotifyEvent } from './events'

export function dedupEventKey(event: NotifyEvent): string {
	return JSON.stringify([targetIdForNotifyEvent(event), event.kind, event.id])
}

export function sessionIdentityKey(targetId: string, session?: string): string {
	return JSON.stringify([targetId, session])
}

export function coalesceSessionKey(event: NotifyEvent): string {
	return sessionIdentityKey(targetIdForNotifyEvent(event), event.session)
}

export function healthEventId(
	kind: 'restart' | 'session-end',
	session: string,
	startTime: number,
): string {
	return `health:${kind}:${session}:${startTime}`
}
