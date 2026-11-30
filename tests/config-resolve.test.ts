import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, test } from 'vitest'
import { resolveButtonArray } from '../src/config-resolve'
import type { ControlButton } from '../src/types'

function btn(id: string): ControlButton {
	return { id, label: id, description: id, action: { type: 'send', data: id } }
}

const A = btn('a')
const B = btn('b')
const C = btn('c')
const X = btn('x')
const Y = btn('y')

describe('resolveButtonArray', () => {
	test('undefined returns defaults unchanged', () => {
		const defaults = [A, B, C]
		expect(resolveButtonArray(defaults, undefined)).toBe(defaults)
	})

	test('plain array replaces defaults entirely', () => {
		const result = resolveButtonArray([A, B, C], [X, Y])
		expect(result).toEqual([X, Y])
	})

	test('empty array replaces defaults with empty', () => {
		const result = resolveButtonArray([A, B, C], [])
		expect(result).toEqual([])
	})

	test('function form receives defaults and returns transformed array', () => {
		const result = resolveButtonArray([A, B, C], (defaults) => defaults.filter((b) => b.id !== 'b'))
		expect(result).toEqual([A, C])
	})

	test('function form can append', () => {
		const result = resolveButtonArray([A, B], (defaults) => [...defaults, X])
		expect(result).toEqual([A, B, X])
	})

	test('function form can prepend', () => {
		const result = resolveButtonArray([A, B], (defaults) => [X, ...defaults])
		expect(result).toEqual([X, A, B])
	})

	test('function form can reorder', () => {
		const result = resolveButtonArray([A, B, C], (defaults) => [...defaults].reverse())
		expect(result).toEqual([C, B, A])
	})

	test('function form can replace by id', () => {
		const B2 = { ...B, label: 'b-new' }
		const result = resolveButtonArray([A, B, C], (defaults) =>
			defaults.map((b) => (b.id === 'b' ? B2 : b)),
		)
		expect(result).toEqual([A, B2, C])
	})
})

test.each(['herdweb', 're' + 'mobi'])(
	'discovers %s config with empty, unset, and explicit XDG_CONFIG_HOME',
	(app) => {
		const root = mkdtempSync(join(tmpdir(), 'herdweb-xdg-'))
		const cwd = join(root, 'cwd')
		const home = join(root, 'home')
		const xdg = join(root, 'xdg')
		const cli = join(import.meta.dirname, '..', 'cli.ts')
		const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
		try {
			// Each config identifies itself and stops before the CLI can start a server.
			for (const [dir, marker] of [
				[join(home, '.config'), 'fixture: home config'],
				[xdg, 'fixture: explicit XDG config'],
				[cwd, 'fixture: unexpected relative XDG config'],
			] as const) {
				const configDir = join(dir, app)
				mkdirSync(configDir, { recursive: true })
				writeFileSync(
					join(configDir, `${app}.config.ts`),
					`throw new Error(${JSON.stringify(marker)})`,
				)
			}

			for (const [value, expected] of [
				[undefined, 'fixture: home config'],
				[xdg, 'fixture: explicit XDG config'],
				['', 'fixture: home config'],
			] as const) {
				const result = spawnSync(process.execPath, ['--import', loader, cli, 'serve'], {
					cwd,
					env: {
						HOME: home,
						USERPROFILE: home,
						...(value === undefined ? {} : { XDG_CONFIG_HOME: value }),
					},
					encoding: 'utf8',
					timeout: 10_000,
				})
				expect(result.error).toBeUndefined()
				expect(result.status).toBe(1)
				expect(result.stderr).toContain(`Error: ${expected}`)
			}
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	},
)
