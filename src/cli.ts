#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { encodeWav, type Interpolation, Module } from './index.ts';

const USAGE = `Usage: openmpt-ts [options] <module> [output.wav]

Renders a MOD, S3M, XM or IT file to a WAV file. Without an output file, only information about the module is shown.

  --rate <hz>              Sample rate (default: 48000)
  --interpolation <mode>   nearest, linear, cubic or sinc (default: sinc)
  --separation <percent>   Stereo separation from 0 to 200 (default: 100)
  --repeat <count>         Number of repetitions (default: 0)
  --int16                  Write 16-bit integer instead of 32-bit float samples
  --help                   Show this text`;

function main(): void {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			rate: { type: 'string' }, interpolation: { type: 'string' }, separation: { type: 'string' },
			repeat: { type: 'string' }, int16: { type: 'boolean' }, help: { type: 'boolean' },
		},
	});
	const [input, output] = positionals;
	if(values.help || !input || positionals.length > 2) {
		console.log(USAGE);
		process.exitCode = values.help ? 0 : 2;
		return;
	}
	const repeatCount = Number(values.repeat ?? 0);
	if(!Number.isInteger(repeatCount) || repeatCount < 0) throw new RangeError('--repeat must be a non-negative integer');
	const mod = new Module(readFileSync(input), {
		sampleRate: Number(values.rate ?? 48000),
		interpolation: values.interpolation as Interpolation | undefined,
		stereoSeparation: Number(values.separation ?? 100),
		repeatCount,
	});
	const { title, format, tracker, message } = mod.metadata;
	console.log(`Title:    ${title}\nFormat:   ${format}\nTracker:  ${tracker}\nChannels: ${mod.numChannels}\nDuration: ${mod.duration.toFixed(2)} s`);
	if(message) console.log(`Message:\n${message}`);
	if(!output) return;

	const chunks: Float32Array[] = [];
	let length = 0;
	for(let chunk = mod.read(mod.sampleRate); chunk.length > 0; chunk = mod.read(mod.sampleRate)) {
		chunks.push(chunk);
		length += chunk.length;
	}
	const samples = new Float32Array(length);
	let pos = 0;
	for(const chunk of chunks) {
		samples.set(chunk, pos);
		pos += chunk.length;
	}
	writeFileSync(output, encodeWav(samples, mod.sampleRate, values.int16 ? 'int16' : 'float32'));
	console.log(`Wrote ${output}`);
}

try {
	main();
} catch(e) {
	console.error(e instanceof Error ? e.message : e);
	process.exitCode = 1;
}
