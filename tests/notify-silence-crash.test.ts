// @vitest-environment node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import WebSocket from 'ws'

async function reservePort(): Promise<number> {
	const listener = createServer().listen(0, '127.0.0.1')
	await once(listener, 'listening')
	const address = listener.address()
	if (!address || typeof address === 'string') throw new Error('expected listening socket')
	listener.close()
	await once(listener, 'close')
	return address.port
}

test.each(['silence', 'restart', 'session-end'] as const)(
	'%s append failure keeps serve alive and accepting events',
	async (producer) => {
		const port = await reservePort()
		const stateRoot = mkdtempSync(join(tmpdir(), 'herdweb-internal-notify-'))
		const stateDir = join(stateRoot, 'herdweb', String(port))
		const history = join(stateDir, 'events.jsonl')
		const lastSession = join(stateDir, 'last-session.json')
		const configPath = join(stateRoot, 'config.ts')
		mkdirSync(history, { recursive: true })
		if (producer === 'restart') {
			writeFileSync(
				lastSession,
				JSON.stringify({
					default: {
						sessionId: 'previous',
						exitedAt: Date.now() - 180_000,
						exitCode: 0,
						signal: null,
					},
				}),
			)
		}
		writeFileSync(
			configPath,
			`export default ${JSON.stringify({ notify: { silence: { enabled: producer === 'silence', busyMs: 100, quietMs: 200 } } })}`,
		)
		const command =
			producer === 'silence'
				? "for i in {1..20}; do printf '%2048s\\n' x; sleep 0.025; done; read -r"
				: producer === 'session-end'
					? 'sleep 0.3; exit 7'
					: 'read -r'
		const child = spawn(
			process.execPath,
			[
				'--import',
				'tsx',
				'cli.ts',
				'serve',
				'--host',
				'127.0.0.1',
				'--config',
				configPath,
				'--port',
				String(port),
				'--',
				'bash',
				'--noprofile',
				'--norc',
				'-c',
				command,
			],
			{
				cwd: join(import.meta.dirname, '..'),
				env: { ...process.env, XDG_STATE_HOME: stateRoot, XDG_CONFIG_HOME: stateRoot },
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		)
		const closed = once(child, 'close')
		let stdout = ''
		let stderr = ''
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			stdout += chunk
		})
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
			stderr += chunk
		})
		const url = `http://127.0.0.1:${port}`
		let ws: WebSocket | undefined
		try {
			await vi.waitFor(() => expect(stdout).toContain('herdweb: serving on '), { timeout: 60_000 })
			ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: url })
			await once(ws, 'open')
			ws.send(
				JSON.stringify({
					type: 'attach-target',
					requestId: 'notify-attach',
					targetId: 'default',
					cols: 80,
					rows: 24,
				}),
			)
			const prefix = producer === 'silence' ? 'silence:' : `health:${producer}:`
			const failed = new RegExp(
				`^herdweb: notify-emit-failed .*"kind":"${producer === 'silence' ? 'silence' : 'health'}".*"targetId":"default".*"id":"${prefix}default:[0-9]+".*"reason":"EISDIR".*$`,
				'm',
			)
			await vi.waitFor(() => expect(stderr).toMatch(failed), { timeout: 10_000 })
			expect(stderr.match(/notify-emit-failed/g)).toHaveLength(1)
			expect(stderr).not.toContain('target exit fact write failed')
			expect(child.exitCode).toBeNull()
			expect((await fetch(url)).status).toBe(200)
			if (producer === 'session-end') {
				expect(JSON.parse(readFileSync(lastSession, 'utf8')).default).toMatchObject({ exitCode: 7 })
			}
			if (producer === 'silence')
				expect(stdout).not.toContain('notify decision accepted kind=silence')
			rmSync(history, { recursive: true })
			const event = {
				v: 1,
				id: 'after-failure',
				kind: 'asking',
				title: 'Recovered',
				ts: Date.now(),
			}
			const response = await fetch(`${url}/api/events`, {
				method: 'POST',
				body: JSON.stringify(event),
			})
			expect(response.status).toBe(202)
			expect(JSON.parse(readFileSync(history, 'utf8'))).toEqual(event)
		} finally {
			ws?.terminate()
			child.kill('SIGTERM')
			await closed
			rmSync(stateRoot, { recursive: true, force: true })
		}
	},
	75_000,
)
