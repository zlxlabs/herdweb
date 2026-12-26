import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { parseCliArgs } from '../src/cli/args'

const repoRoot = join(import.meta.dirname, '..')
const debugUnitPath = join(repoRoot, 'systemd/herdweb-debug.service')
const prodUnitPath = join(repoRoot, 'systemd/herdweb.service')

function readExecStart(unitPath: string): string {
	const text = readFileSync(unitPath, 'utf8')
	const line = text.split('\n').find((entry) => entry.startsWith('ExecStart='))
	if (!line) throw new Error(`no ExecStart in ${unitPath}`)
	return line.slice('ExecStart='.length)
}

function cliArgvFromExecStart(execStart: string): string[] {
	const marker = ' serve'
	const idx = execStart.indexOf(marker)
	if (idx === -1) {
		throw new Error(`ExecStart has no serve invocation: ${execStart}`)
	}
	return execStart
		.slice(idx + 1)
		.trim()
		.split(/\s+/)
}

describe('deploy unit CLI contract', () => {
	test('debug unit ExecStart is accepted by parseCliArgs', () => {
		const argv = cliArgvFromExecStart(readExecStart(debugUnitPath))
		const parsed = parseCliArgs(argv)
		expect(parsed.ok).toBe(true)
		if (parsed.ok) {
			expect(parsed.value.command).toBe('serve')
			expect(parsed.value.configPath).toBeDefined()
		}
	})

	test('prod unit ExecStart is accepted by parseCliArgs', () => {
		const argv = cliArgvFromExecStart(readExecStart(prodUnitPath))
		const parsed = parseCliArgs(argv)
		expect(parsed.ok).toBe(true)
		if (parsed.ok) {
			expect(parsed.value.command).toBe('serve')
			expect(parsed.value.command_.length).toBeGreaterThan(0)
		}
	})

})
