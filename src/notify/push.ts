import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import webpush from 'web-push'
import { isRecord } from './events'
import { ensureStateDir, readJsonFile, writeJsonFileAtomic } from './state'

const VAPID_FILE = 'vapid.json'
const SUBSCRIPTIONS_FILE = 'push-subscriptions.json'
const VAPID_PUBLIC_KEY_BYTES = 65
const VAPID_PRIVATE_KEY_BYTES = 32
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/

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

interface StoredVapid {
	readonly publicKey: string
	readonly privateKey: string
	readonly subject?: string
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0
}

function isBase64UrlKey(value: string, byteLength: number): boolean {
	if (!BASE64URL_PATTERN.test(value)) return false
	const decoded = Buffer.from(value, 'base64url')
	return decoded.length === byteLength && decoded.toString('base64url') === value
}

/** A VAPID public key is an uncompressed P-256 point encoded as base64url. */
function isVapidPublicKey(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		isBase64UrlKey(value, VAPID_PUBLIC_KEY_BYTES) &&
		Buffer.from(value, 'base64url')[0] === 0x04
	)
}

function isVapidPrivateKey(value: unknown): value is string {
	return typeof value === 'string' && isBase64UrlKey(value, VAPID_PRIVATE_KEY_BYTES)
}

function isEnoent(error: unknown): boolean {
	return isRecord(error) && error.code === 'ENOENT'
}

function readStoredVapid(path: string): StoredVapid | undefined {
	let raw: string
	try {
		raw = readFileSync(path, 'utf8')
	} catch (error) {
		if (isEnoent(error)) return undefined
		throw new Error(`Invalid VAPID file ${path}`, { cause: error })
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch (error) {
		throw new Error(`Invalid VAPID file ${path}`, { cause: error })
	}
	if (!isRecord(parsed)) throw new Error(`Invalid VAPID file ${path}`)
	const { publicKey, privateKey, subject } = parsed
	if (!isVapidPublicKey(publicKey) || !isVapidPrivateKey(privateKey)) {
		throw new Error(`Invalid VAPID file ${path}`)
	}
	if (subject !== undefined && !isNonEmptyString(subject)) {
		throw new Error(`Invalid VAPID file ${path}`)
	}
	return subject === undefined ? { publicKey, privateKey } : { publicKey, privateKey, subject }
}

/** Ensure VAPID keys exist on disk; config override wins for keypair rotation; subject follows config. */
export function ensureVapidKeys(stateDir: string, override?: VapidConfig): VapidKeys {
	ensureStateDir(stateDir)
	const path = join(stateDir, VAPID_FILE)
	const existing = readStoredVapid(path)

	if (override?.publicKey && override?.privateKey) {
		const keys: VapidKeys = {
			publicKey: override.publicKey,
			privateKey: override.privateKey,
			subject: override.subject ?? DEFAULT_VAPID_SUBJECT,
		}
		writeJsonFileAtomic(path, keys, 0o600)
		return keys
	}
	if (existing !== undefined) {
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
