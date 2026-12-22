import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { encodeWav, Module } from '../src/index.ts';

const fixture = (name: string): Buffer => readFileSync(new URL(`fixtures/${name}`, import.meta.url));

function readAll(mod: Module): Float32Array {
	const chunks: number[] = [];
	for(let c = mod.read(4096); c.length; c = mod.read(4096)) for(const v of c) chunks.push(v);
	return Float32Array.from(chunks);
}

test('rejects data that is not a module', () => {
	assert.throws(() => new Module(new Uint8Array(0)), /Not a supported module/);
	assert.throws(() => new Module(new Uint8Array(5000).fill(0x55)), /Not a supported module/);
});

test('rejects invalid options', () => {
	const data = fixture('test.mod');
	assert.throws(() => new Module(data, { sampleRate: 0 }), RangeError);
	assert.throws(() => new Module(data, { stereoSeparation: 201 }), RangeError);
	assert.throws(() => new Module(data, { interpolation: 'best' as 'sinc' }), RangeError);
});

test('does not fail on truncated or damaged files', () => {
	for(const name of ['random1.mod', 'random2.s3m', 'random3.xm', 'random3.it']) {
		const data = fixture(name);
		for(let i = 1; i < 12; i++) {
			const damaged = Uint8Array.from(i % 2 ? data.subarray(0, Math.floor((data.length * i) / 12)) : data);
			for(let k = 0; k < 40; k++) damaged[(k * 7919 * i) % Math.min(damaged.length, 3000)] ^= (k * 31 + i) & 0xFF;
			let mod: Module;
			try {
				mod = new Module(damaged);
			} catch(e) {
				assert.match((e as Error).message, /Not a supported module/);
				continue;
			}
			assert.ok(mod.read(4800).every(Number.isFinite));
		}
	}
});

test('duration matches the rendered length', () => {
	for(const name of ['test.mod', 'test.xm', 'random1.mod', 'random3.xm', 'random3.it']) {
		const mod = new Module(fixture(name));
		const { duration } = mod;
		const rendered = readAll(mod).length / 2 / mod.sampleRate;
		// Rendering adds a short fade-out
		assert.ok(rendered >= duration && rendered < duration + 0.11, `${name}: ${duration} s, rendered ${rendered} s`);
	}
});

test('reads nothing more after the end until rewound', () => {
	const mod = new Module(fixture('test.mod'));
	const first = readAll(mod);
	assert.equal(mod.read(100).length, 0);
	mod.rewind();
	assert.deepEqual(readAll(mod), first);
});

test('seeking continues like normal playback', () => {
	for(const name of ['random1.mod', 'random2.s3m', 'random3.xm', 'random3.it']) {
		const mod = new Module(fixture(name));
		const all = readAll(mod);
		const wanted = mod.duration * 0.6;
		const start = mod.seek(wanted);
		assert.ok(start <= wanted && start > wanted - 0.2);
		const offset = Math.round(start * mod.sampleRate) * 2;
		mod.read(4800).forEach((v, i) => assert.ok(Math.abs(v - all[offset + i]) < 0.01, `${name}, value ${i}`));
	}
});

test('encodes WAV files', () => {
	const wav = encodeWav(Float32Array.of(0, 0.5, -1, 2), 44100, 'int16');
	const view = new DataView(wav.buffer);
	assert.equal(Buffer.from(wav.subarray(0, 4)).toString(), 'RIFF');
	assert.equal(view.getUint32(4, true), wav.length - 8);
	assert.equal(view.getUint32(24, true), 44100);
	assert.deepEqual([44, 46, 48, 50].map(i => view.getInt16(i, true)), [0, 16384, -32768, 32767]);
	assert.equal(new DataView(encodeWav(Float32Array.of(0.25), 48000, 'float32', 1).buffer).getFloat32(44, true), 0.25);
});
