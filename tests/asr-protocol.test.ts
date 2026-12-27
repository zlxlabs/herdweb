import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import {
	decodeFrame,
	encodeAudioFrame,
	encodeEndFrame,
	encodeFullRequest,
} from '../src/asr/doubao/protocol'

const fixtureRoot = 'tests/fixtures/asr/20260819T052830488Z-query-seedasr-duration-2b7d8bd5'
const variantRoot =
	'tests/fixtures/asr/20260819T052830811Z-query-seedasr-duration-end-variant-neg-no-seq-73fd940e'
const liveSmokeRoot = 'tests/fixtures/asr/2026-08-19T1230Z-live-smoke'

function fixture(root: string, name: string): Uint8Array {
	const hex = readFileSync(`${root}/${name}`, 'utf8').replace(/\s+/g, '')
	return Uint8Array.from(Buffer.from(hex, 'hex'))
}

describe('doubao SAUC protocol', () => {
	test('encodes the real full request bytes', () => {
		const golden = fixture(fixtureRoot, '000-send-full-client-request.hex')
		expect(encodeFullRequest(golden.slice(8))).toEqual(golden)
		expect((golden[0] ?? 0) >> 4).toBe(1)
		expect((golden[0] ?? 0) & 0x0f).toBe(1)
		expect((golden[1] ?? 0) >> 4).toBe(1)
		expect((golden[1] ?? 0) & 0x0f).toBe(0)
		expect((golden[2] ?? 0) >> 4).toBe(1)
		expect((golden[2] ?? 0) & 0x0f).toBe(0)
		expect(new DataView(golden.buffer).getUint32(4)).toBe(178)
	})

	test('encodes real PCM audio bytes without changing little-endian samples', () => {
		const golden = fixture(fixtureRoot, '001-send-audio-1.hex')
		expect(encodeAudioFrame(golden.slice(8))).toEqual(golden)
		expect(new DataView(golden.buffer).getUint32(4)).toBe(3200)
		expect(new DataView(golden.buffer, 8).getInt16(2, true)).toBe(0x080f)
	})

	test('decodes sequence end and server partial/final frames', () => {
		const end = decodeFrame(fixture(fixtureRoot, '011-send-end-neg-with-seq.hex'))
		expect(end).toMatchObject({ kind: 'audio', flags: 3, sequence: -12, payload: new Uint8Array() })

		const partial = decodeFrame(fixture(fixtureRoot, '012-recv-server-partial.hex'))
		expect(partial).toMatchObject({ kind: 'server-response', flags: 0 })
		if (partial.kind !== 'server-response') throw new Error('expected server response')
		expect(partial.payloadText).toContain('log_id')

		const final = decodeFrame(fixture(fixtureRoot, '013-recv-server-final.hex'))
		expect(final).toMatchObject({ kind: 'server-response', flags: 3, sequence: 1 })
		if (final.kind !== 'server-response') throw new Error('expected server response')
		expect(final.json).toMatchObject({ audio_info: { duration: 1000 } })
	})

	test('decodes live no-sequence and sequenced server responses', () => {
		const noSequence = decodeFrame(fixture(liveSmokeRoot, 'recv-001-mt9f0.hex'))
		expect(noSequence).toMatchObject({ kind: 'server-response', flags: 0 })

		const partial = decodeFrame(fixture(liveSmokeRoot, 'recv-002-mt9f1.hex'))
		expect(partial).toMatchObject({ kind: 'server-response', flags: 1, sequence: 1 })
		if (partial.kind !== 'server-response') throw new Error('expected server response')
		expect(partial.payloadText).toContain('"text":"The."')
	})

	test.each([4, 5, 6, 7, 8, 9, 10, 11])(
		'rejects truncated flags=1 sequenced response at length %i',
		(length) => {
			const bytes = new Uint8Array(length)
			bytes.set([0x11, 0x91, 0x10, 0])
			expect(() => decodeFrame(bytes)).toThrow('Invalid SAUC frame')
		},
	)

	test.each([0, 1, 3])('rejects flags=1 response with mismatched payload length %i', (length) => {
		const payload = new TextEncoder().encode('{}')
		const bytes = new Uint8Array(12 + payload.byteLength)
		bytes.set([0x11, 0x91, 0x10, 0])
		new DataView(bytes.buffer).setInt32(4, 7)
		new DataView(bytes.buffer).setUint32(8, length)
		bytes.set(payload, 12)
		expect(() => decodeFrame(bytes)).toThrow('payload length')
	})

	test('decodes a flags=1 response sequence and exact payload boundary', () => {
		const payload = new TextEncoder().encode('{"result":{"text":"partial"}}')
		const bytes = new Uint8Array(12 + payload.byteLength)
		bytes.set([0x11, 0x91, 0x10, 0])
		new DataView(bytes.buffer).setInt32(4, 7)
		new DataView(bytes.buffer).setUint32(8, payload.byteLength)
		bytes.set(payload, 12)
		expect(decodeFrame(bytes)).toMatchObject({
			kind: 'server-response',
			flags: 1,
			sequence: 7,
			payload,
		})
	})

	test('decodes the accepted no-sequence end variant', () => {
		const frame = decodeFrame(fixture(variantRoot, '011-send-end-neg-no-seq.hex'))
		expect(frame).toMatchObject({ kind: 'audio', flags: 2, payload: new Uint8Array() })
		expect('sequence' in frame).toBe(false)
	})

	test('decodes protocol error code and payload at offset 12', () => {
		const frame = decodeFrame(
			fixture(
				'tests/fixtures/asr/20260819T052831301Z-query-seedasr-duration-protocol-error-de477207',
				'002-recv-protocol-error.hex',
			),
		)
		expect(frame).toMatchObject({ kind: 'error', errorCode: 0x02aea540 })
		if (frame.kind !== 'error') throw new Error('expected error frame')
		expect(frame.payloadText).toContain('body too short')
	})

	test('preserves the exact non-JSON error payload and its code', () => {
		const payload = new TextEncoder().encode('quota exceeded')
		const bytes = new Uint8Array(12 + payload.byteLength)
		bytes.set([0x11, 0xf0, 0x00, 0])
		new DataView(bytes.buffer).setUint32(4, 45000292)
		new DataView(bytes.buffer).setUint32(8, payload.byteLength)
		bytes.set(payload, 12)
		expect(decodeFrame(bytes)).toEqual({
			kind: 'error',
			flags: 0,
			errorCode: 45000292,
			payload,
			payloadText: 'quota exceeded',
		})
	})

	test('rejects a server response with invalid JSON payload', () => {
		const bytes = Uint8Array.from([0x11, 0x90, 0x10, 0, 0, 0, 0, 1, 0x7b])
		expect(() => decodeFrame(bytes)).toThrow('payload is not valid JSON')
	})

	test('rejects a server response with unsupported flags 2', () => {
		const payload = new TextEncoder().encode('{}')
		const bytes = new Uint8Array(8 + payload.byteLength)
		bytes.set([0x11, 0x92, 0x10, 0])
		new DataView(bytes.buffer).setUint32(4, payload.byteLength)
		bytes.set(payload, 8)
		expect(() => decodeFrame(bytes)).toThrow('unsupported server response flags')
	})

	test.each([
		new Uint8Array(),
		Uint8Array.from([0x11, 0x10, 0x10, 0]),
		Uint8Array.from([0x11, 0x20, 0x10, 0, 0, 0, 0, 2, 1]),
		Uint8Array.from([0x11, 0x21, 0x10, 0, 0, 0, 0, 0]),
		Uint8Array.from([0x11, 0x20, 0x11, 0, 0, 0, 0, 0]),
		Uint8Array.from([0x11, 0x90, 0x10, 0, 0, 0, 0, 1]),
	])('rejects malformed frame %#', (bytes) => {
		expect(() => decodeFrame(bytes)).toThrow('Invalid SAUC frame')
	})

	test.each([4, 5, 6, 7, 8, 9, 10, 11])(
		'rejects truncated sequence audio frame of length %i',
		(length) => {
			const bytes = new Uint8Array(length)
			bytes.set([0x11, 0x23, 0x10, 0])
			expect(() => decodeFrame(bytes)).toThrow('Invalid SAUC frame')
		},
	)

	test.each([4, 5, 6, 7, 8, 9, 10, 11])(
		'rejects truncated sequence response frame of length %i',
		(length) => {
			const bytes = new Uint8Array(length)
			bytes.set([0x11, 0x93, 0x10, 0])
			expect(() => decodeFrame(bytes)).toThrow('Invalid SAUC frame')
		},
	)

	test('does not mutate input payloads during encoding', () => {
		const source = Uint8Array.from([1, 2, 3])
		const result = encodeAudioFrame(source)
		expect(result.slice(8)).toEqual(source)
		source[0] = 9
		expect(result[8]).toBe(1)
	})

	test('encodes the sequence end frame with the signed sequence field', () => {
		const frame = encodeEndFrame(-12)
		expect(frame).toEqual(fixture(fixtureRoot, '011-send-end-neg-with-seq.hex'))
	})
})
