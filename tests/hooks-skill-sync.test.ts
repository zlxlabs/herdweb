import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const repoRoot = process.cwd()

function unionLiterals(definition: string): string[] {
	return [...definition.matchAll(/'([^']+)'/g)]
		.map((match) => match[1])
		.filter((literal): literal is string => literal !== undefined)
}

describe('hook skill source reference', () => {
	it('keeps the documented SendSource literals equal to the source union', () => {
		const source = readFileSync(resolve(repoRoot, 'src/hooks/registry.ts'), 'utf8')
		const reference = readFileSync(
			resolve(repoRoot, '.agents/skills/herdweb-setup/references/hooks.md'),
			'utf8',
		)
		const sourceDefinition = source.match(/^export type SendSource = ([^\n]+)$/m)?.[1]
		const referenceDefinition = reference.match(/^type SendSource = ([^\n`]+)$/m)?.[1]

		expect(sourceDefinition, 'source SendSource union must exist').toBeDefined()
		expect(referenceDefinition, 'reference SendSource union must exist').toBeDefined()
		expect(unionLiterals(referenceDefinition ?? '')).toEqual(unionLiterals(sourceDefinition ?? ''))
	})
})
