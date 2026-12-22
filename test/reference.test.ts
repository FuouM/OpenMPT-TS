// Compares the output bit by bit with that of the original engine (libopenmpt 0.8.11).
// The hashes in reference.json were created with tools/render-reference.cpp.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { type Interpolation, Module } from '../src/index.ts';

interface Reference {
	file: string; rate: number; filter: 1 | 2 | 4 | 8; separation: number; repeat: number; seconds?: number;
	type: string; tracker: string; frames: number; sha256: string;
}

const fixture = (name: string): Buffer => readFileSync(new URL(`fixtures/${name}`, import.meta.url));
const references = JSON.parse(fixture('reference.json').toString()) as Reference[];
const INTERPOLATION: Readonly<Record<Reference['filter'], Interpolation>> = { 1: 'nearest', 2: 'linear', 4: 'cubic', 8: 'sinc' };

for(const ref of references) {
	test(`${ref.file}, ${ref.rate} Hz, ${INTERPOLATION[ref.filter]}, ${ref.separation}% separation, ${ref.repeat} repeats`, () => {
		const mod = new Module(fixture(ref.file), {
			sampleRate: ref.rate, interpolation: INTERPOLATION[ref.filter], stereoSeparation: ref.separation, repeatCount: ref.repeat,
		});
		assert.equal(mod.metadata.type, ref.type);
		assert.equal(mod.metadata.tracker, ref.tracker);
		const hash = createHash('sha256');
		let frames = 0;
		// The block size matters for the last bits: the engine mixes in blocks and can end one early.
		for(let left = (ref.seconds ?? 8) * ref.rate; left > 0;) {
			const chunk = mod.read(Math.min(left, 4096));
			if(!chunk.length) break;
			hash.update(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
			frames += chunk.length / 2;
			left -= chunk.length / 2;
		}
		assert.equal(frames, ref.frames);
		assert.equal(hash.digest('hex'), ref.sha256);
	});
}
