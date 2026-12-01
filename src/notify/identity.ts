import { type NotifyEvent, targetIdForNotifyEvent } from './events'

export function dedupEventKey(event: NotifyEvent): string {
	return JSON.stringify([targetIdForNotifyEvent(event), event.kind, event.id])
}

function sessionIdentityKey(targetId: string, session: string | undefined): string {
	return JSON.stringify([targetId, session])
}

export function lastEventIdentityKey(targetId: string, session?: string): string {
	return sessionIdentityKey(targetId, session ?? '')
}

export function coalesceSessionKey(event: NotifyEvent): string {
	// The v1 queue treats an omitted session as the named default session.
	const session = event.v === 1 ? (event.session ?? 'default') : event.session
	return sessionIdentityKey(targetIdForNotifyEvent(event), session)
}

export function healthEventId(
	kind: 'restart' | 'session-end',
	session: string,
	startTime: number,
): string {
	return `health:${kind}:${session}:${startTime}`
}
