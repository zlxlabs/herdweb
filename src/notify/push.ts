import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import webpush from 'web-push'
import { ensureStateDir, readJsonFile, writeJsonFileAtomic } from './state'

const VAPID_FILE = 'vapid.json'
const SUBSCRIPTIONS_FILE = 'push-subscriptions.json'

/** Apple-valid default — format-legal mailto contact (not a reserved TLD like localhost). */
export const DEFAULT_VAPID_SUBJECT = 'mailto:admin@example.com'

export interface VapidConfig {
	readonly subject?: string
	readonly publicKey?: string
	readonly privateKey?: string
}

export interface VapidKeys {
	readonly publicKey: string
	readonly privateKey: string
	readonly subject: string
}

export interface PushSubscriptionRecord {
	readonly endpoint: string
	readonly keys: { readonly p256dh: string; readonly auth: string }
	lastSuccessAt: number
}

/** Ensure VAPID keys exist on disk; config override wins for keypair rotation; subject follows config. */
export function ensureVapidKeys(stateDir: string, override?: VapidConfig): VapidKeys {
	ensureStateDir(stateDir)
	const path = join(stateDir, VAPID_FILE)

	if (override?.publicKey && override?.privateKey) {
		const subject = override.subject ?? DEFAULT_VAPID_SUBJECT
		const keys: VapidKeys = {
			publicKey: override.publicKey,
			privateKey: override.privateKey,
			subject,
		}
		writeJsonFileAtomic(path, keys, 0o600)
		return keys
	}

	let existing: VapidKeys | undefined
	try {
		const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
		if (
			typeof value !== 'object' ||
			value === null ||
			!('publicKey' in value) ||
			typeof value.publicKey !== 'string' ||
			!value.publicKey ||
			!('privateKey' in value) ||
			typeof value.privateKey !== 'string' ||
			!value.privateKey ||
			('subject' in value && (typeof value.subject !== 'string' || !value.subject))
		) {
			throw new Error('invalid fields')
		}
		existing = value as VapidKeys
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw new Error(`Invalid VAPID file ${path}`, { cause: error })
		}
	}
	if (existing?.publicKey && existing?.privateKey) {
		const subject = override?.subject ?? existing.subject ?? DEFAULT_VAPID_SUBJECT
		const keys: VapidKeys = {
			publicKey: existing.publicKey,
			privateKey: existing.privateKey,
			subject,
		}
		if (subject !== existing.subject) {
			writeJsonFileAtomic(path, keys, 0o600)
		}
		return keys
	}

	const subject = override?.subject ?? DEFAULT_VAPID_SUBJECT
	const generated = webpush.generateVAPIDKeys()
	const keys: VapidKeys = {
		publicKey: generated.publicKey,
		privateKey: generated.privateKey,
		subject,
	}
	writeJsonFileAtomic(path, keys, 0o600)
	return keys
}

export function readSubscriptions(stateDir: string): PushSubscriptionRecord[] {
	const path = join(stateDir, SUBSCRIPTIONS_FILE)
	const data = readJsonFile<PushSubscriptionRecord[]>(path)
	return Array.isArray(data) ? data : []
}

export function writeSubscriptions(stateDir: string, records: PushSubscriptionRecord[]): void {
	const path = join(stateDir, SUBSCRIPTIONS_FILE)
	writeJsonFileAtomic(path, records, 0o644)
}

export const STALE_SUBSCRIPTION_MS = 90 * 24 * 60 * 60 * 1000
