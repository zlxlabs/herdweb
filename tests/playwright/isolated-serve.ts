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
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnProcess } from '../../src/util/node-compat'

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

type ServeProc = ReturnType<typeof spawnProcess>

function captureRecentLines(
	stream: ServeProc['stdout'] | ServeProc['stderr'] | undefined,
	onLine?: (line: string) => void,
	maxLines = 20,
): { getLines: () => string[]; dispose: () => void } {
	if (!stream) return { getLines: () => [], dispose: () => {} }
	const lines: string[] = []
	let rest = ''
	let disposed = false
	const onData = (chunk: string): void => {
		const parts = (rest + chunk).split('\n')
		rest = parts.pop() ?? ''
		lines.push(...parts)
		if (lines.length > maxLines) lines.splice(0, lines.length - maxLines)
		if (!onLine) return
		for (const line of parts) {
			if (disposed) return
			onLine(line)
		}
		if (!disposed && rest) onLine(rest)
	}
	stream.setEncoding('utf8')
	stream.on('data', onData)
	return {
		getLines: () => (rest ? [...lines, rest].slice(-maxLines) : [...lines]),
		dispose: () => {
			disposed = true
			stream.off('data', onData)
		},
	}
}

/** `proc` present: wait for `herdweb: serving on `. One-arg calls (proxy.spec.ts) poll HTTP. */
export async function waitForHttp(
	url: string,
	proc?: ServeProc,
	hangGuardMs = HANG_GUARD_MS,
): Promise<void> {
	if (!proc) {
		const deadline = Date.now() + hangGuardMs
		while (Date.now() < deadline) {
			try {
				const response = await fetch(url)
				if (response.ok) return
			} catch {
				// proxy not ready yet
			}
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
		throw new Error(`timed out waiting for ${url} (HTTP never became ready after ${hangGuardMs}ms)`)
	}

	return new Promise<void>((resolve, reject) => {
		let settled = false
		let timer: ReturnType<typeof setTimeout> | undefined
		const disposers: Array<() => void> = []

		const settle = (fn: () => void): void => {
			if (settled) return
			settled = true
			if (timer !== undefined) {
				clearTimeout(timer)
				timer = undefined
			}
			while (disposers.length > 0) disposers.pop()?.()
			fn()
		}

		const stdout = captureRecentLines(proc.stdout, (line) => {
			if (line.startsWith(READY_LINE_PREFIX)) settle(resolve)
		})
		disposers.push(stdout.dispose)
		if (settled) {
			stdout.dispose()
			return
		}
		const stderr = captureRecentLines(proc.stderr)
		disposers.push(stderr.dispose)

		const failWithExit = (code: number): void => {
			if (settled) return
			const stderrOutput =
				stderr.getLines().length > 0 ? stderr.getLines().join('\n') : '<no stderr>'
			settle(() =>
				reject(
					new Error(
						`timed out waiting for ${url} (process exit code ${code})\nstderr:\n${stderrOutput}`,
					),
				),
			)
		}

		proc.exited.then(failWithExit, () => failWithExit(1))

		timer = setTimeout(() => {
			if (settled) return
			const stdoutOutput =
				stdout.getLines().length > 0 ? stdout.getLines().join('\n') : '<no stdout>'
			const stderrOutput =
				stderr.getLines().length > 0 ? stderr.getLines().join('\n') : '<no stderr>'
			settle(() =>
				reject(
					new Error(
						`timed out waiting for ${url}: readiness line not found (process still running after ${hangGuardMs}ms)\nstdout:\n${stdoutOutput}\nstderr:\n${stderrOutput}`,
					),
				),
			)
		}, hangGuardMs)
	})
}

interface IsolatedServe {
	port: number
	url: string
	exited: Promise<number | null>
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

	const port = await reservePort()
	const home = mkdtempSync(join(tmpdir(), 'herdweb-playwright-home-'))
	const serveTmp = isolateTmpDir ? mkdtempSync(join(tmpdir(), 'herdweb-playwright-tmp-')) : null

	const proc = spawnProcess(
		[
			process.execPath,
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
		],
		{
			cwd: repoRoot,
			env: { ...process.env, HOME: home, ...(serveTmp ? { TMPDIR: serveTmp } : {}) },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			detached,
			killWithParent,
		},
	)
	let exited = false
	void proc.exited.then(() => {
		exited = true
	})

	const cleanup = (): void => {
		rmSync(home, { recursive: true, force: true })
		if (serveTmp) rmSync(serveTmp, { recursive: true, force: true })
	}

	const url = `http://127.0.0.1:${port}${basePath ?? ''}`
	try {
		await waitForHttp(url, proc)
	} catch (error) {
		if (!exited) {
			proc.kill('SIGINT')
			await proc.exited
		}
		cleanup()
		throw error
	}

	return {
		port,
		url,
		exited: proc.exited,
		home,
		tmpDir: serveTmp,
		async close(): Promise<void> {
			if (!exited) {
				proc.kill('SIGINT')
				await proc.exited
			}
			cleanup()
		},
	}
}
