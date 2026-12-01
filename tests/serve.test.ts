import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type WebSocket from 'ws'
import { writeSubscriptions } from '../src/notify/push'
import { createNotifyService, notifyDrain } from '../src/notify/service'
import {
	buildSecurityHeaders,
	createSessionClient,
	describeCommandForLogs,
	isAllowedOrigin,
	isLoopbackHost,
	parseHostHeader,
	resolveRequestAuthority,
	spawnCaffeinate,
	withSecurityHeaders,
	writeImageDrop,
} from '../src/serve'
import { type ServerMessage, serialiseServerMessage } from '../src/session-protocol'
import * as nodeCompat from '../src/util/node-compat'
import { type SpawnedProcess, sleep, spawnProcess } from '../src/util/node-compat'

const repoRoot = join(import.meta.dirname, '..')
const runningProcesses: ReturnType<typeof spawnProcess>[] = []
const tempDirs: string[] = []

type FakeRaw = {
	readyState: number
	bufferedAmount: number
	send: ReturnType<typeof vi.fn>
	close: ReturnType<typeof vi.fn>
}

function createFakeRaw(bufferedAmount = 0): FakeRaw {
	return {
		readyState: 1,
		bufferedAmount,
		send: vi.fn(),
		close: vi.fn(),
	}
}

describe('websocket outbound backlog', () => {
	test('uses serialized UTF-8 payload bytes at the exact outbound limit', () => {
		const message: ServerMessage = { type: 'error', attachmentId: 'attachment-1', message: '雪' }
		const payload = serialiseServerMessage(message)
		const payloadBytes = Buffer.byteLength(payload, 'utf8')
		const limit = 1 * 1024 * 1024

		const exactRaw = createFakeRaw(limit - payloadBytes)
		createSessionClient(exactRaw as unknown as WebSocket).send(message)
		expect(exactRaw.send).toHaveBeenCalledTimes(1)
		expect(exactRaw.send).toHaveBeenCalledWith(payload)

		const overRaw = createFakeRaw(limit - payloadBytes + 1)
		createSessionClient(overRaw as unknown as WebSocket).send(message)
		expect(overRaw.send).not.toHaveBeenCalled()
		expect(overRaw.close).toHaveBeenCalledWith(1013, 'slow-client')
	})

	test('isolates a slow binding while a healthy sibling receives the same broadcast', () => {
		const message: ServerMessage = {
			type: 'error',
			attachmentId: 'attachment-1',
			message: 'fan-out 雪',
		}
		const payload = serialiseServerMessage(message)
		const limit = 1 * 1024 * 1024
		const slowRaw = createFakeRaw(limit - Buffer.byteLength(payload, 'utf8') + 1)
		const healthyRaw = createFakeRaw()

		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			createSessionClient(slowRaw as unknown as WebSocket).send(message, 'fan-out')
			createSessionClient(healthyRaw as unknown as WebSocket).send(message, 'fan-out')

			expect(slowRaw.send).not.toHaveBeenCalled()
			expect(slowRaw.close).toHaveBeenCalledWith(1013, 'slow-client')
			expect(healthyRaw.send).toHaveBeenCalledWith(payload)
			expect(healthyRaw.close).not.toHaveBeenCalled()
			expect(warn).toHaveBeenCalledExactlyOnceWith('herdweb: slow-client', {
				frameType: 'error',
				frameBytes: Buffer.byteLength(payload, 'utf8'),
				bufferedBytes: slowRaw.bufferedAmount,
				target: 'fan-out',
			})
		} finally {
			warn.mockRestore()
		}
	})
})

afterEach(async () => {
	vi.unstubAllEnvs()
	while (runningProcesses.length > 0) {
		const proc = runningProcesses.pop()
		if (!proc) continue
		proc.kill('SIGINT')
		await proc.exited
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()
		if (dir) rmSync(dir, { recursive: true, force: true })
	}
})

async function reservePort(): Promise<number> {
	const server = createServer()
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => resolve())
	})
	const address = server.address()
	if (!address || typeof address === 'string') {
		server.close()
		throw new Error('failed to reserve test port')
	}
	await new Promise<void>((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()))
	})
	return address.port
}

const READY_LINE_PREFIX = 'herdweb: serving on '
const HANG_GUARD_MS = 60_000

function captureRecentLines(
	stream: SpawnedProcess['stdout'] | SpawnedProcess['stderr'] | undefined,
	maxLines = 20,
): () => string[] {
	if (!stream) return () => []
	const lines: string[] = []
	let rest = ''
	stream.setEncoding('utf8')
	stream.on('data', (chunk: string) => {
		const parts = (rest + chunk).split('\n')
		rest = parts.pop() ?? ''
		lines.push(...parts)
		if (lines.length > maxLines) lines.splice(0, lines.length - maxLines)
	})
	return () => (rest ? [...lines, rest].slice(-maxLines) : [...lines])
}

function formatHttpWaitError(
	url: string,
	processState: string,
	stderrLines: readonly string[],
): Error {
	const stderrOutput = stderrLines.length > 0 ? stderrLines.join('\n') : '<no stderr>'
	return new Error(
		`timed out waiting for ${url} (process ${processState})\nstderr:\n${stderrOutput}`,
	)
}

function formatHangGuardError(
	url: string,
	hangGuardMs: number,
	stdoutLines: readonly string[],
	stderrLines: readonly string[],
): Error {
	const stdoutOutput = stdoutLines.length > 0 ? stdoutLines.join('\n') : '<no stdout>'
	const stderrOutput = stderrLines.length > 0 ? stderrLines.join('\n') : '<no stderr>'
	return new Error(
		`timed out waiting for ${url}: 就绪行未出现 (process still running after ${hangGuardMs}ms)\nstdout:\n${stdoutOutput}\nstderr:\n${stderrOutput}`,
	)
}

async function waitForHttp(
	url: string,
	proc?: SpawnedProcess,
	hangGuardMs = HANG_GUARD_MS,
): Promise<void> {
	const getStdout = captureRecentLines(proc?.stdout)
	const getStderr = captureRecentLines(proc?.stderr)
	let exitStatus: { code: number } | null = null
	proc?.exited.then(
		(code) => {
			exitStatus = { code }
		},
		() => {
			exitStatus = { code: 1 }
		},
	)
	const getExitStatus = (): { code: number } | null => exitStatus
	const deadline = Date.now() + hangGuardMs
	while (Date.now() < deadline) {
		const earlyExit = getExitStatus()
		if (earlyExit !== null) {
			throw formatHttpWaitError(url, `exit code ${earlyExit.code}`, getStderr())
		}
		if (getStdout().some((line) => line.startsWith(READY_LINE_PREFIX))) return
		await sleep(100)
	}
	const finalExit = getExitStatus()
	if (finalExit !== null) {
		throw formatHttpWaitError(url, `exit code ${finalExit.code}`, getStderr())
	}
	throw formatHangGuardError(url, hangGuardMs, getStdout(), getStderr())
}

function requestResource(
	url: string,
): Promise<{ statusCode: number; cacheControl?: string; contentType?: string }> {
	return new Promise((resolve, reject) => {
		const request = httpRequest(url, (response) => {
			response.resume()
			response.once('end', () =>
				resolve({
					statusCode: response.statusCode ?? 0,
					cacheControl: response.headers['cache-control'],
					contentType: response.headers['content-type'],
				}),
			)
		})
		request.once('error', reject)
		request.end()
	})
}

async function startServe(
	asrEnabled: boolean,
	options: { extraArgs?: string[]; dropDir?: string } = {},
): Promise<{ port: number; url: string }> {
	const port = await reservePort()
	const configDir = mkdtempSync(join(tmpdir(), 'herdweb-serve-test-'))
	tempDirs.push(configDir)
	const configPath = join(configDir, 'herdweb.config.ts')
	writeFileSync(
		configPath,
		`export default ${JSON.stringify({
			asr: { enabled: asrEnabled, doubao: { apiKey: 'serve-test-key' } },
		})}`,
	)
	if (options.dropDir !== undefined) tempDirs.push(options.dropDir)
	const proc = spawnProcess(
		[
			'pnpm',
			'exec',
			'tsx',
			'cli.ts',
			'serve',
			'--config',
			configPath,
			'--port',
			String(port),
			...(options.extraArgs ?? []),
			'--',
			'bash',
			'--norc',
			'--noprofile',
		],
		{
			cwd: repoRoot,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			env: { ...process.env, ...(options.dropDir ? { TMPDIR: options.dropDir } : {}) },
		},
	)
	runningProcesses.push(proc)
	const url = `http://127.0.0.1:${port}`
	await waitForHttp(url, proc)
	return { port, url }
}

describe('isLoopbackHost', () => {
	test('accepts loopback hosts', () => {
		expect(isLoopbackHost('127.0.0.1')).toBe(true)
		expect(isLoopbackHost('::1')).toBe(true)
		expect(isLoopbackHost('localhost')).toBe(true)
	})

	test('rejects non-loopback hosts', () => {
		expect(isLoopbackHost('0.0.0.0')).toBe(false)
		expect(isLoopbackHost('192.168.1.10')).toBe(false)
	})
})

describe('isAllowedOrigin', () => {
	test('allows matching origin and host', () => {
		expect(isAllowedOrigin('https://term.example.ts.net', 'term.example.ts.net')).toBe(true)
		expect(isAllowedOrigin('http://localhost:7681', 'localhost:7681')).toBe(true)
		expect(isAllowedOrigin('https://[fd7a:115c:a1e0::1]:8443', '[fd7a:115c:a1e0::1]:8443')).toBe(
			true,
		)
	})

	test('rejects mismatched or invalid origins', () => {
		expect(isAllowedOrigin('https://evil.example', 'localhost:7681')).toBe(false)
		expect(isAllowedOrigin('not a url', 'localhost:7681')).toBe(false)
		expect(isAllowedOrigin('https://term.example.ts.net', undefined)).toBe(false)
	})

	test('allows requests without an origin header on loopback', () => {
		expect(isAllowedOrigin(undefined, 'localhost:7681')).toBe(true)
		expect(isAllowedOrigin(undefined, '127.0.0.1:7681')).toBe(true)
	})

	test('rejects requests without an origin header on non-loopback', () => {
		expect(isAllowedOrigin(undefined, 'term.example.ts.net')).toBe(false)
		expect(isAllowedOrigin(undefined, '0.0.0.0:7681')).toBe(false)
		expect(isAllowedOrigin(undefined, undefined)).toBe(false)
	})
})

describe('parseHostHeader', () => {
	test('accepts plain hosts and host:port authorities', () => {
		expect(parseHostHeader('term.example.ts.net')).toBe('term.example.ts.net')
		expect(parseHostHeader('localhost:7681')).toBe('localhost:7681')
		expect(parseHostHeader('[::1]:7681')).toBe('[::1]:7681')
	})

	test('rejects malformed host headers', () => {
		expect(parseHostHeader(undefined)).toBeNull()
		expect(parseHostHeader('')).toBeNull()
		expect(parseHostHeader('bad host')).toBeNull()
		expect(parseHostHeader('evil.example/path')).toBeNull()
		expect(parseHostHeader('::1:7681')).toBeNull()
		expect(parseHostHeader('localhost:not-a-port')).toBeNull()
	})
})

describe('resolveRequestAuthority', () => {
	test('prefers the request host over the backend listen address', () => {
		expect(resolveRequestAuthority('127.0.0.1:19000', '127.0.0.1', 17685)).toBe('127.0.0.1:19000')
	})

	test('falls back to the listen host when the request host is missing or invalid', () => {
		expect(resolveRequestAuthority(undefined, '127.0.0.1', 17685)).toBe('127.0.0.1:17685')
		expect(resolveRequestAuthority('bad host', '127.0.0.1', 17685)).toBe('127.0.0.1:17685')
		expect(resolveRequestAuthority(undefined, '::1', 17685)).toBe('[::1]:17685')
	})
})

describe('buildSecurityHeaders', () => {
	test('scopes connect-src to the browser-facing request host:port', () => {
		const headers = buildSecurityHeaders('127.0.0.1:19000', '127.0.0.1', 17685, 'nonce-123')
		const csp = headers['content-security-policy']
		expect(csp).toContain('ws://127.0.0.1:19000')
		expect(csp).toContain('wss://127.0.0.1:19000')
		expect(csp).toContain("script-src 'self' 'nonce-nonce-123'")
		expect(csp).toContain("style-src 'self' 'unsafe-inline' https:")
		expect(csp).not.toMatch(/\bws:\b(?!\/\/)/)
		expect(csp).not.toMatch(/\bwss:\b(?!\/\/)/)
	})

	test('falls back to the listen host:port when the request host is invalid', () => {
		const headers = buildSecurityHeaders('bad host', '192.168.1.10', 7681, 'nonce-123')
		const csp = headers['content-security-policy']
		expect(csp).toContain('ws://192.168.1.10:7681')
		expect(csp).toContain('wss://192.168.1.10:7681')
	})

	test('does not grant microphone or Doubao access when ASR is disabled', () => {
		const headers = buildSecurityHeaders('127.0.0.1:7681', '127.0.0.1', 7681, 'nonce-123', false)
		expect(headers['content-security-policy']).toBe(
			"default-src 'self'; script-src 'self' 'nonce-nonce-123'; style-src 'self' 'unsafe-inline' https:; font-src 'self' https:; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:7681 wss://127.0.0.1:7681; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
		)
		expect(headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()')
		expect(headers['content-security-policy']).not.toContain('*')
		expect(headers['content-security-policy']).not.toMatch(/\bwss:(?:\s|;|$)/)
	})

	test('grants only microphone and the Doubao origin when ASR is enabled', () => {
		const headers = buildSecurityHeaders('127.0.0.1:7681', '127.0.0.1', 7681, 'nonce-123', true)
		expect(headers['content-security-policy']).toBe(
			"default-src 'self'; script-src 'self' 'nonce-nonce-123'; style-src 'self' 'unsafe-inline' https:; font-src 'self' https:; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:7681 wss://127.0.0.1:7681 wss://openspeech.bytedance.com; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
		)
		expect(headers['permissions-policy']).toBe('camera=(), microphone=(self), geolocation=()')
		expect(headers['content-security-policy']).not.toContain('*')
		expect(headers['content-security-policy']).not.toMatch(/\bwss:(?:\s|;|$)/)
	})
})

describe('withSecurityHeaders', () => {
	test('adds hardening headers without dropping existing ones', async () => {
		const securityHeaders = buildSecurityHeaders('127.0.0.1:7681', '127.0.0.1', 7681, 'nonce-123')
		const response = withSecurityHeaders(
			new Response('ok', {
				headers: { 'content-type': 'text/plain' },
				status: 200,
			}),
			securityHeaders,
		)

		expect(response.headers.get('content-type')).toBe('text/plain')
		expect(response.headers.get('x-frame-options')).toBe('DENY')
		expect(response.headers.get('x-content-type-options')).toBe('nosniff')
		expect(response.headers.get('referrer-policy')).toBe('no-referrer')
		expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin')
		expect(response.headers.get('permissions-policy')).toContain('camera=()')
		expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
		expect(response.headers.get('content-security-policy')).toContain(
			"script-src 'self' 'nonce-nonce-123'",
		)
		expect(response.headers.get('content-security-policy')).toContain('ws://127.0.0.1:7681')
		expect(await response.text()).toBe('ok')
	})
})

describe('serve document route', () => {
	test('does not allow enabled-ASR HTML to be cached', async () => {
		const { url } = await startServe(true)
		const response = await requestResource(url)

		expect(response.statusCode).toBe(200)
		expect(response.cacheControl).toBe('private, no-store')
		expect(response.contentType).toBe('text/html; charset=UTF-8')
	})

	test('serves the worklet only when ASR is enabled', async () => {
		const { url } = await startServe(true)
		const response = await requestResource(`${url}/asr-worklet.js`)

		expect(response.statusCode).toBe(200)
		expect(response.contentType).toBe('text/javascript')
	})

	test('does not serve the worklet when ASR is disabled', async () => {
		const { url } = await startServe(false)
		const response = await requestResource(`${url}/asr-worklet.js`)

		expect(response.statusCode).toBe(404)
	})
})

describe('describeCommandForLogs', () => {
	test('omits argv contents from log output', () => {
		expect(describeCommandForLogs(['bash', '-lc', 'echo secret-token'])).toBe('bash (2 args)')
	})

	test('handles single-word commands', () => {
		expect(describeCommandForLogs(['tmux'])).toBe('tmux')
	})
})

describe('notifyDrain shutdown', () => {
	let stateDir: string | undefined

	afterEach(() => {
		if (stateDir) rmSync(stateDir, { recursive: true, force: true })
		stateDir = undefined
		vi.useRealTimers()
	})

	test('waits for in-flight push before returning', async () => {
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-drain-'))
		writeSubscriptions(stateDir, [
			{
				endpoint: 'https://push.example/ok',
				keys: { p256dh: 'k', auth: 'a' },
				lastSuccessAt: 0,
			},
		])
		let resolvePush!: () => void
		const sendPush = vi.fn().mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					resolvePush = resolve
				}),
		)
		const notifyService = createNotifyService({ stateDir, historyLimit: 200, sendPush })
		notifyService.dispatchEvent({
			v: 1,
			id: 'drain-1',
			kind: 'done',
			title: 'T',
			ts: 1,
		})
		const drainPromise = notifyDrain(notifyService)
		await sleep(50)
		expect(sendPush).toHaveBeenCalled()
		resolvePush()
		await drainPromise
		notifyService.dispose()
	})

	test('rejects after 10s when push hangs', async () => {
		vi.useFakeTimers()
		stateDir = mkdtempSync(join(tmpdir(), 'herdweb-drain-'))
		writeSubscriptions(stateDir, [
			{
				endpoint: 'https://push.example/ok',
				keys: { p256dh: 'k', auth: 'a' },
				lastSuccessAt: 0,
			},
		])
		const sendPush = vi.fn().mockImplementation(() => new Promise<void>(() => {}))
		const notifyService = createNotifyService({ stateDir, historyLimit: 200, sendPush })
		notifyService.dispatchEvent({
			v: 1,
			id: 'drain-2',
			kind: 'done',
			title: 'T',
			ts: 1,
		})
		const drainPromise = notifyDrain(notifyService)
		const rejection = expect(drainPromise).rejects.toThrow('timed out')
		await vi.advanceTimersByTimeAsync(10_000)
		await rejection
		notifyService.dispose()
	})
})

describe('serve health on PTY exit', () => {
	test('caffeinate follows the herdweb process', async () => {
		const realSpawn = nodeCompat.spawnProcess
		const spawn = vi.spyOn(nodeCompat, 'spawnProcess').mockImplementation(() => realSpawn(['true']))
		await spawnCaffeinate(123)?.exited
		expect(spawn.mock.calls[0]?.[0]).toEqual(['caffeinate', '-s', '-w', '123'])
		spawn.mockRestore()
	})
})

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02])
describe('image drop write', () => {
	test('writeImageDrop removes only its own partial file when the write fails', async () => {
		const dropDir = mkdtempSync(join(tmpdir(), 'herdweb-drop-test-'))
		tempDirs.push(dropDir)
		vi.stubEnv('TMPDIR', dropDir)
		const probe = await open(join(dropDir, 'probe'), 'w')
		const writeFileSpy = vi
			.spyOn(Object.getPrototypeOf(probe), 'writeFile')
			.mockRejectedValueOnce(new Error('injected image drop write failure'))
		await probe.close()
		await expect(writeImageDrop(PNG_BYTES, 'png')).rejects.toThrow(
			'injected image drop write failure',
		)
		writeFileSpy.mockRestore()
		rmSync(join(dropDir, 'probe'))
		expect(readdirSync(dropDir)).toEqual([])
	})
})

describe('waitForHttp failure instrumentation', () => {
	test('waitForHttp fails fast with exit code and stderr on early process exit', async () => {
		const port = await reservePort()
		const proc = spawnProcess(
			['node', '-e', 'process.stderr.write("fatal crash before listen\\n"); process.exit(3)'],
			{ stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
		)
		runningProcesses.push(proc)
		const start = Date.now()
		const error = await waitForHttp(`http://127.0.0.1:${port}`, proc).catch((err) => err)
		expect(error).toBeInstanceOf(Error)
		expect((error as Error).message).toContain(`http://127.0.0.1:${port}`)
		expect((error as Error).message).toContain('exit code 3')
		expect((error as Error).message).toContain('fatal crash before listen')
		expect(Date.now() - start).toBeLessThan(4_000)
	})

	test('waitForHttp reports running process status and stderr on timeout', async () => {
		const port = await reservePort()
		const proc = spawnProcess(
			['node', '-e', 'process.stderr.write("booting slowly\\n"); setInterval(() => {}, 1000)'],
			{ stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
		)
		runningProcesses.push(proc)
		const stderr = proc.stderr
		if (!stderr) throw new Error('stderr pipe missing')
		if (stderr.readableLength === 0) {
			await new Promise<void>((resolve, reject) => {
				stderr.once('readable', () => resolve())
				void proc.exited.then(() => reject(new Error('process exited before stderr')))
			})
		}
		const error = await waitForHttp(`http://127.0.0.1:${port}`, proc, 200).catch((err) => err)
		expect(error).toBeInstanceOf(Error)
		expect((error as Error).message).toContain(`http://127.0.0.1:${port}`)
		expect((error as Error).message).toContain('就绪行未出现')
		expect((error as Error).message).toContain('still running after 200ms')
		expect((error as Error).message).toContain('booting slowly')
	})

	test('waitForHttp reports <no stderr> when process emits no stderr on exit', async () => {
		const port = await reservePort()
		const proc = spawnProcess(['node', '-e', 'process.exit(2)'], {
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		})
		runningProcesses.push(proc)
		const error = await waitForHttp(`http://127.0.0.1:${port}`, proc, 5_000).catch((err) => err)
		expect(error).toBeInstanceOf(Error)
		expect((error as Error).message).toContain(`http://127.0.0.1:${port}`)
		expect((error as Error).message).toContain('exit code 2')
		expect((error as Error).message).toContain('<no stderr>')
	})
})
