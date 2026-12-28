/**
 * Spin up a private `herdweb serve` instance for specs that need
 * process/session-specific terminal state (foreground processes, live mouse
 * modes) without sharing a PTY with another test.
 * Uses a temp HOME so the user's real ~/.config/herdweb/ config can't leak in.
 *
 * Serve runs from the bundle built by Playwright global setup or by the Vitest
 * lifecycle test. Spawning `tsx cli.ts serve` per test paid a full cold TypeScript
 * compile (~12s) inside every spec's 30s budget (#267).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

const repoRoot = join(import.meta.dirname, '../..')
/**
 * Prebuilt serve entry and browser assets shared by both test runners.
 * Lives in node_modules/.cache: pnpm- and git-ignored, and outside the biome scan
 * (`files.ignore`) so `pnpm run check` never lints generated bundle output.
 */
export const PREBUILT_SERVE_DIR = join(repoRoot, 'node_modules/.cache/herdweb-playwright')
export const PREBUILT_SERVE_ENTRY = join(PREBUILT_SERVE_DIR, 'cli.mjs')
const READY_LINE_PREFIX = 'herdweb: serving on '
const HANG_GUARD_MS = 60_000

export async function reservePort(): Promise<number> {
	const server = createNetServer()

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
		server.close((error) => {
			if (error) {
				reject(error)
				return
			}
			resolve()
		})
	})

	return address.port
}

function captureRecentLines(
	stream: Readable,
	onLine?: (line: string) => void,
	maxLines = 20,
): { getLines: () => string[]; dispose: () => void } {
	const lines: string[] = []
	let rest = ''
	const onData = (chunk: string): void => {
		const parts = (rest + chunk).split('\n')
		rest = parts.pop() ?? ''
		lines.push(...parts)
		if (lines.length > maxLines) lines.splice(0, lines.length - maxLines)
		for (const line of parts) onLine?.(line)
	}
	stream.setEncoding('utf8')
	stream.on('data', onData)
	return {
		getLines: () => (rest ? [...lines, rest].slice(-maxLines) : [...lines]),
		dispose: () => stream.off('data', onData),
	}
}

/** The proxy spec polls HTTP because the proxy has no serve readiness line. */
export async function waitForHttp(url: string): Promise<void> {
	const deadline = Date.now() + HANG_GUARD_MS
	while (Date.now() < deadline) {
		try {
			const response = await fetch(url)
			if (response.ok) return
		} catch {
			// proxy not ready yet
		}
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
	throw new Error(`timed out waiting for ${url} (HTTP never became ready after ${HANG_GUARD_MS}ms)`)
}

interface IsolatedServe {
	port: number
	url: string
	/** Rejects promptly on unexpected exit, including after readiness. */
	exited: Promise<number>
	/** Isolated HOME passed to the serve process (state lives under here). */
	home: string
	/**
	 * Isolated TMPDIR of the serve process when `isolateTmpDir` was requested —
	 * image drops land here instead of the real /tmp; removed by close().
	 */
	tmpDir: string | null
	close(): Promise<void>
}

export async function startIsolatedServe(
	options: {
		basePath?: string
		command?: string[]
		configPath?: string
		detached?: boolean
		isolateTmpDir?: boolean
		killWithParent?: boolean
	} = {},
): Promise<IsolatedServe> {
	const {
		basePath,
		command = ['bash', '--norc', '--noprofile'],
		configPath,
		detached = true,
		isolateTmpDir,
		killWithParent = true,
	} = options
	if (!existsSync(PREBUILT_SERVE_ENTRY)) {
		throw new Error(
			`PREBUILT-SERVE-MISSING: ${PREBUILT_SERVE_ENTRY}. Build it with tests/playwright/global-setup.ts before starting isolated serve.`,
		)
	}

	if (killWithParent && (!detached || process.platform === 'win32')) {
		throw new Error('isolated serve killWithParent requires a detached POSIX process')
	}

	const port = await reservePort()
	const home = mkdtempSync(join(tmpdir(), 'herdweb-playwright-home-'))
	const serveTmp = isolateTmpDir ? mkdtempSync(join(tmpdir(), 'herdweb-playwright-tmp-')) : null
	const args = [
		// tsx keeps `--config <path>.ts` resolution identical to the old `tsx cli.ts` spawn.
		'--import',
		'tsx',
		PREBUILT_SERVE_ENTRY,
		'serve',
		...(configPath ? ['--config', configPath] : []),
		'--port',
		String(port),
		...(basePath ? ['--base-path', basePath] : []),
		// Explicit-target configs reject a trailing command; pass [] to omit it.
		...(command.length > 0 ? ['--', ...command] : []),
	]
	// The parent-death watchdog must not inherit either capture pipe: keeping one
	// open after the server crashes delays Node's `close` and loses the diagnosis.
	const watchdog =
		'exec 3<&0; pgid=$$; (cat <&3; kill -TERM -"$pgid") >/dev/null 2>&1 & exec "$@" </dev/null 3<&-'
	const proc = spawn(
		killWithParent ? 'sh' : process.execPath,
		killWithParent ? ['-c', watchdog, 'herdweb-parent-watchdog', process.execPath, ...args] : args,
		{
			cwd: repoRoot,
			env: { ...process.env, HOME: home, ...(serveTmp ? { TMPDIR: serveTmp } : {}) },
			stdio: ['pipe', 'pipe', 'pipe'],
			detached,
		},
	)
	if (!killWithParent) proc.stdin.end()
	const url = `http://127.0.0.1:${port}${basePath ?? ''}`
	const stderr = captureRecentLines(proc.stderr)
	let closing = false
	const exited = new Promise<number>((resolve, reject) => {
		proc.once('error', reject)
		proc.once('close', (code, signal) => {
			stderr.dispose()
			if (closing && code === 0) {
				resolve(code)
				return
			}
			reject(
				new Error(
					`isolated serve ${url}: process exit code ${code}${signal ? ` (${signal})` : ''}\nstderr:\n${stderr.getLines().join('\n') || '<no stderr>'}`,
				),
			)
		})
	})

	const close = async (): Promise<void> => {
		const shouldSignal =
			!closing && proc.exitCode === null && proc.signalCode === null && proc.pid !== undefined
		if (shouldSignal) closing = true
		try {
			if (shouldSignal && proc.pid !== undefined) {
				if (detached && process.platform !== 'win32') process.kill(-proc.pid, 'SIGTERM')
				else proc.kill('SIGTERM')
			}
			await exited
		} finally {
			rmSync(home, { recursive: true, force: true })
			if (serveTmp) rmSync(serveTmp, { recursive: true, force: true })
		}
	}

	let ready!: () => void
	const readiness = new Promise<void>((resolve) => {
		ready = resolve
	})
	const stdout = captureRecentLines(proc.stdout, (line) => {
		if (line.startsWith(READY_LINE_PREFIX)) ready()
	})
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(
				new Error(
					`timed out waiting for ${url}: readiness line not found after ${HANG_GUARD_MS}ms\nstdout:\n${stdout.getLines().join('\n') || '<no stdout>'}\nstderr:\n${stderr.getLines().join('\n') || '<no stderr>'}`,
				),
			)
		}, HANG_GUARD_MS)
	})
	try {
		await Promise.race([readiness, exited, timeout])
	} catch (error) {
		// Preserve the startup diagnosis rather than replacing it with a teardown error.
		await close().catch(() => undefined)
		throw error
	} finally {
		clearTimeout(timer)
		stdout.dispose()
		proc.stdout.resume()
	}

	return { port, url, exited, home, tmpDir: serveTmp, close }
}
