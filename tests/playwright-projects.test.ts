import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const playwrightCli = createRequire(import.meta.url).resolve('@playwright/test/cli')

function listProjects(project?: string) {
	const env = { ...process.env, HERDWEB_PW_PROJECTS: project }
	return spawnSync(process.execPath, [playwrightCli, 'test', '--list', 'smoke.spec.ts'], {
		cwd: join(import.meta.dirname, '..'),
		env,
		encoding: 'utf8',
		timeout: 15_000,
	})
}

it.each([
	[undefined, ['chromium-android', 'webkit-iphone']],
	['chromium-android', ['chromium-android']],
] as const)(
	'lists the expected Playwright projects when HERDWEB_PW_PROJECTS is %s',
	(project, names) => {
		const result = listProjects(project)
		expect(result.status, result.stderr).toBe(0)
		const listed = new Set(
			[...result.stdout.matchAll(/^\s+\[([-\w]+)\]/gm)].map((match) => match[1]),
		)
		expect(listed).toEqual(new Set(names))
	},
)

it.each(['unknown-project', ''])('rejects invalid HERDWEB_PW_PROJECTS=%j', (project) => {
	const result = listProjects(project)
	expect(result.status).toBe(1)
	expect(result.stderr).toContain(`Unknown HERDWEB_PW_PROJECTS: ${JSON.stringify(project)}`)
})
