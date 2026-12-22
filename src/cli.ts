#!/usr/bin/env node
// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Command line program. It is made for people and for programs such as AI agents: every command can write JSON and never asks questions.

import { parseArgs, type ParseArgsConfig } from 'node:util';
import { analyze, analyzeAudio, check, problemText } from './cli/analyze.ts';
import { CommandError, formatOfPath, loadSong, parseInteger, parseNumber, parseSpan, readAudio, readInput, round, SONG_FORMATS, type SongFormat, UsageError, writeOutput } from './cli/common.ts';
import { applyOperations, convertSong, OPERATIONS, parseOperations } from './cli/edit.ts';
import { drawAudio } from './cli/picture.ts';
import { info, listEffects, listPlugins, listInstruments, listPatterns, listSamples, type Result, showPattern } from './cli/view.ts';
import { defaultMidiInstruments, exportInstrument, exportMidi, exportSample, normalizeAudio, renderSong, type RenderOptions, SongDocument } from './editor/index.ts';
import type { Interpolation } from './module.ts';
import { encodeWav } from './wav.ts';

type Options = NonNullable<ParseArgsConfig['options']>;
type Values = Readonly<Record<string, string | boolean | undefined>>;
interface Context { args: string[]; values: Values; text: (name: string) => string | undefined; on: (name: string) => boolean }

interface Command {
	/** Arguments after the name of the command */
	usage: string;
	summary: string;
	details?: string;
	options?: Options;
	args: readonly [min: number, max: number];
	/** May set process.exitCode. */
	run: (c: Context) => Result;
}

const text = { type: 'string' } as const, flag = { type: 'boolean' } as const;
const SELECT: Options = { subsong: text, orders: text, 'max-seconds': text };
const RENDER: Options = { ...SELECT, channel: text, instrument: text, rate: text, interpolation: text, separation: text, repeat: text };
const RENDER_HELP = `  --subsong <n>            Subsong as listed by "info" (default: 0)
  --orders <first-last>    Render only this part of the order list
  --channel <n>            Render only this channel (from 1)
  --instrument <n>         Render only this instrument, or sample if there are no instruments
  --max-seconds <s>        Stop after this time (default: 3600)
  --repeat <count>         Number of repetitions (default: 0)
  --rate <hz>              Sample rate (default: 48000)
  --interpolation <mode>   nearest, linear, cubic or sinc (default: sinc)
  --separation <percent>   Stereo separation from 0 to 200 (default: 100)`;

/** Audio of the input if it is a WAV file */
const wavInput = (c: Context): ReturnType<typeof readAudio> => (/\.wav$/i.test(c.args[0]) ? readAudio(readInput(c.args[0])) : null);

/** Order list and the first position of a subsong */
function subsong(doc: SongDocument, c: Context): { sequence: number; startOrder: number; startRow: number } {
	const songs = doc.snd.GetAllSubSongs(), index = parseInteger(c.text('subsong'), '--subsong') ?? 0;
	return songs[index] ?? (index ? fail(`Subsong ${index} does not exist; there are ${songs.length}`) : { sequence: doc.snd.currentSequence, startOrder: 0, startRow: 0 });
}
const fail = (message: string): never => { throw new CommandError(message); };

function renderOptions(doc: SongDocument, c: Context): RenderOptions & { sampleRate: number; maxSeconds: number } {
	const { snd } = doc, { sequence, startOrder } = subsong(doc, c), { length } = snd.Sequences[sequence], interpolation = c.text('interpolation'), modes = ['nearest', 'linear', 'cubic', 'sinc'];
	if(interpolation !== undefined && !modes.includes(interpolation)) throw new UsageError(`--interpolation must be one of ${modes.join(', ')}`);
	const channel = parseInteger(c.text('channel'), '--channel', 1, snd.GetNumChannels()), separation = parseNumber(c.text('separation'), '--separation', 0, 200);
	if(separation !== undefined) snd.stereoSeparation = Math.trunc((separation * 128) / 100);
	return {
		sequence, interpolation: interpolation as Interpolation | undefined, channel: channel && channel - 1, sampleRate: parseInteger(c.text('rate'), '--rate', 1000, 768000) ?? 48000,
		orders: c.text('orders') !== undefined ? parseSpan(c.text('orders'), '--orders', 0, Math.max(0, length - 1)) : startOrder ? [startOrder, length] : undefined,
		instrument: parseInteger(c.text('instrument'), '--instrument', 1, snd.m_nInstruments || snd.m_nSamples),
		repeatCount: parseInteger(c.text('repeat'), '--repeat', 0, 1000), maxSeconds: parseNumber(c.text('max-seconds'), '--max-seconds', 0.001, 36000) ?? 3600,
	};
}

const songAudio = (c: Context): { audio: Float32Array; sampleRate: number } => {
	const doc = loadSong(c.args[0]), options = renderOptions(doc, c);
	return { audio: renderSong(doc.snd, options), sampleRate: options.sampleRate };
};
function render(c: Context): Result {
	const [input, output] = c.args, doc = loadSong(input), options = renderOptions(doc, c), audio = renderSong(doc.snd, options);
	if(c.on('normalize')) normalizeAudio(audio);
	const data = encodeWav(audio, options.sampleRate, c.on('int16') ? 'int16' : 'float32'), duration = round(audio.length / 2 / options.sampleRate, 3);
	writeOutput(output, data, c.on('force'));
	return written(output, data, { seconds: duration, sampleRate: options.sampleRate }, `${duration} s`);
}
const written = (path: string, data: Uint8Array, more: object = {}, note = ''): Result =>
	({ data: { file: path, bytes: data.length, ...more }, text: `Wrote ${path} (${note ? `${note}, ` : ''}${data.length} bytes)` });

function save(doc: SongDocument, output: string, c: Context, messages: string[]): Result {
	const data = doc.save(), format = doc.specs.fileExtension;
	const problems = c.on('no-check') ? [] : check(doc);
	writeOutput(output, data, c.on('force'));
	const lines = [...messages, ...problems.filter(p => p.severity !== 'info').map(problemText), `Wrote ${output} (${format}, ${data.length} bytes)`];
	return { data: { file: output, format, bytes: data.length, messages, problems }, text: lines.join('\n') };
}
/** Converts a document to the format of a file name, or the given one, and returns the warnings. */
function convertFor(doc: SongDocument, output: string, format = formatOfPath(output) as string | undefined): string[] {
	if(format === undefined) {
		if(output === '-') return convertSong(doc, doc.snd.GetBestSaveFormat() === doc.snd.m_nType ? doc.specs.fileExtension as SongFormat : 'it');
		throw new UsageError(`The name of the output file must end with one of ${SONG_FORMATS.map(f => `.${f}`).join(', ')}, or use --format`);
	}
	if(!SONG_FORMATS.includes(format as SongFormat)) throw new UsageError(`Unknown format "${format}". Choose one of ${SONG_FORMATS.join(', ')}.`);
	// Other formats have a type that can also be saved, but not with the same extension.
	return doc.snd.formatType === format ? [] : convertSong(doc, format as SongFormat);
}

const view = (summary: string, fn: (doc: SongDocument) => Result): Command => ({ usage: '<module>', summary, args: [1, 1], run: c => fn(loadSong(c.args[0])) });

const COMMANDS: Readonly<Record<string, Command>> = {
	info: view('Show the title, length, order list, message and other properties', info),
	patterns: view('List the patterns with their effects', listPatterns),
	samples: view('List the samples', listSamples),
	instruments: view('List the instruments with their envelopes', listInstruments),
	show: {
		usage: '<module> [options]', summary: 'Show the content of a pattern', args: [1, 1],
		details: `  --pattern <n>            Pattern number
  --order <n>              Position in the order list (instead of --pattern)
  --time <seconds>         What is played at this time (instead of --pattern)
  --rows <first-last>      Rows (from 0)
  --channels <first-last>  Channels (from 1)
  --describe               Explain the effects in words
  --skip-empty             Leave out empty rows`,
		options: { pattern: text, order: text, time: text, rows: text, channels: text, describe: flag, 'skip-empty': flag },
		run: c => showPattern(loadSong(c.args[0]), {
			pattern: parseInteger(c.text('pattern'), '--pattern'), order: parseInteger(c.text('order'), '--order'), time: parseNumber(c.text('time'), '--time'), rows: c.text('rows'), channels: c.text('channels'), describe: c.on('describe'), skipEmpty: c.on('skip-empty'),
		}),
	},
	effects: {
		usage: '<format>', summary: 'List the limits and explain the volume commands and effects of a format (mod, s3m, xm, it, mptm)', args: [1, 1],
		run: c => listEffects(c.args[0].toLowerCase() as SongFormat),
	},
	plugins: {
		usage: '[module]', summary: 'List the effect plugins of a module with their settings, or all available ones', args: [0, 1],
		run: c => listPlugins(c.args.length ? loadSong(c.args[0]) : null),
	},
	analyze: {
		usage: '<module> [options]', summary: 'Measure loudness, clipping, balance, frequencies and silence', args: [1, 1],
		details: `  --channels               Measure every channel separately, too (takes longer)
${RENDER_HELP}

The module can also be a WAV file, which is measured as it is.
"stereo" is the correlation of both sides: 1 = mono, 0 = unrelated, -1 = opposite phase.
"balance" compares the energy of both sides: -100 = only left, 0 = centre, 100 = only right. A channel with pan 90 of 256 is at about -57.
"low", "mid" and "high" are the parts of the energy in the frequency bands.`,
		options: { ...RENDER, channels: flag },
		run: c => {
			const wav = wavInput(c);
			if(wav) return analyzeAudio(wav.audio, wav.sampleRate);
			const doc = loadSong(c.args[0]);
			return analyze(doc, { ...renderOptions(doc, c), eachChannel: c.on('channels') });
		},
	},
	check: {
		usage: '<module> [--strict]', summary: 'Look for mistakes such as missing samples, silence or clipping', args: [1, 1],
		details: '  --strict                 Warnings also result in exit code 1', options: { strict: flag },
		run: c => {
			const problems = check(loadSong(c.args[0])), isBad = problems.some(p => p.severity === 'error' || (c.on('strict') && p.severity === 'warning'));
			if(isBad) process.exitCode = 1;
			return { data: { ok: !isBad, problems }, text: problems.length ? problems.map(problemText).join('\n') : 'No problems found' };
		},
	},
	picture: {
		usage: '<module> <output.png> [options]', summary: 'Draw the waveform and spectrogram as an image', args: [2, 2],
		details: `  --width <pixels>         Width of the image (default: 1200)\n${RENDER_HELP}\n\nThe upper quarter is the waveform with a full scale from -1 to 1; clipping is red. Below is the spectrogram: time from left to right over the whole duration,\n30 Hz at the bottom to 20 kHz at the top (logarithmic, so every octave has the same height), and -90 dB (dark) to 0 dB (bright). The input can also be a WAV file.`, options: { ...RENDER, width: text, force: flag },
		run: c => {
			const width = parseInteger(c.text('width'), '--width', 100, 8000), { audio, sampleRate } = wavInput(c) ?? songAudio(c);
			if(!audio.length) fail('There is nothing to draw');
			const data = drawAudio(audio, sampleRate, width);
			writeOutput(c.args[1], data, c.on('force'));
			return written(c.args[1], data, { seconds: round(audio.length / 2 / sampleRate, 3) });
		},
	},
	render: {
		usage: '<module> <output.wav> [options]', summary: 'Render to a WAV file', args: [2, 2],
		details: `${RENDER_HELP}\n  --int16                  Write 16-bit integer instead of 32-bit float samples\n  --normalize              Scale the loudest point to full scale`,
		options: { ...RENDER, int16: flag, normalize: flag, force: flag }, run: render,
	},
	convert: {
		usage: '<module> <output> [options]', summary: 'Save in another format, chosen by the file name', args: [2, 2],
		details: '  --format <format>        mod, s3m, xm, it or mptm, if the file name has no such ending\n  --no-check               Do not look for mistakes', options: { format: text, 'no-check': flag, force: flag },
		run: c => {
			const doc = loadSong(c.args[0]);
			return save(doc, c.args[1], c, convertFor(doc, c.args[1], c.text('format')?.toLowerCase()));
		},
	},
	midi: {
		usage: '<module> <output.mid> [--subsong <n>]', summary: 'Export the notes as a MIDI file',
		details: '  --subsong <n>            Subsong as listed by "info" (default: 0)\n\nSet "midiChannel" and "midiProgram" of the instruments with "edit" to choose the sounds. Others play notes with the default sound of the MIDI device.', args: [2, 2], options: { subsong: text, force: flag },
		run: c => {
			const { snd } = loadSong(c.args[0]), instruments = [...defaultMidiInstruments(snd)].map(([number, { channel, program }]) => ({ number, channel, program })), unset = instruments.filter(i => !i.program).map(i => i.number);
			const data = exportMidi(snd, { subsong: parseInteger(c.text('subsong'), '--subsong') }), { data: file, text: line } = written(c.args[1], data, { instruments });
			writeOutput(c.args[1], data, c.on('force'));
			return { data: file, text: [...(unset.length ? [`${snd.m_nInstruments ? 'Instruments' : 'Samples'} without a MIDI program, which play with the default sound: ${unset.join(' ')}`] : []), line].join('\n') };
		},
	},
	extract: {
		usage: '<module> <output> --sample <n> | --instrument <n>', summary: 'Save a sample (wav, iff, raw, its, s3i) or an instrument (xi, iti)', args: [2, 2],
		options: { sample: text, instrument: text, force: flag },
		run: c => {
			const doc = loadSong(c.args[0]), [, output] = c.args, ext = /\.([^./\\]+)$/.exec(output)?.[1].toLowerCase() ?? '', { snd } = doc;
			const sample = parseInteger(c.text('sample'), '--sample', 1, snd.m_nSamples), instrument = parseInteger(c.text('instrument'), '--instrument', 1, snd.m_nInstruments);
			if((sample === undefined) === (instrument === undefined)) throw new UsageError('Either --sample or --instrument is needed');
			const formats = sample ? ['wav', 'iff', 'raw', 'its', 's3i'] as const : ['xi', 'iti'] as const, format = formats.find(f => f === ext);
			if(!format) throw new UsageError(`The name of the output file must end with one of ${formats.map(f => `.${f}`).join(', ')}`);
			const data = format === 'xi' || format === 'iti' ? exportInstrument(doc, instrument!, format) : exportSample(doc, sample!, format);
			writeOutput(output, data, c.on('force'));
			return written(output, data);
		},
	},
	new: {
		usage: '<output> [options]', summary: 'Create a song, optionally with a list of operations', args: [1, 1],
		details: `  --format <format>        mod, s3m, xm, it or mptm, if the file name has no such ending
  --channels <n>           Number of channels (default: as in the tracker)
  --ops <file>             JSON file with operations, or - for the standard input; see "openmpt-ts ops"
  --no-check               Do not look for mistakes`,
		options: { format: text, channels: text, ops: text, 'no-check': flag, force: flag },
		run: c => {
			const [output] = c.args, format = (c.text('format')?.toLowerCase() ?? formatOfPath(output)) as SongFormat;
			if(!SONG_FORMATS.includes(format)) throw new UsageError(`Unknown format. Choose one of ${SONG_FORMATS.join(', ')} with the file name or --format.`);
			const doc = SongDocument.create(format), { specs } = doc, channels = parseInteger(c.text('channels'), '--channels', specs.channelsMin, specs.channelsMax);
			if(channels) doc.rearrangeChannels(Array.from({ length: channels }, () => null));
			return save(doc, output, c, applyOperations(doc, c.text('ops') === undefined ? [] : parseOperations(new TextDecoder().decode(readInput(c.text('ops')!)))));
		},
	},
	edit: {
		usage: '<module> <output> --ops <file>', summary: 'Change a song with a list of operations', args: [2, 2],
		details: `  --ops <file>             JSON file with operations, or - for the standard input; see "openmpt-ts ops"
  --no-check               Do not look for mistakes

Nothing is written if one of the operations fails. Use --force to write to the same file.`,
		options: { ops: text, 'no-check': flag, force: flag },
		run: c => {
			const doc = loadSong(c.args[0]), ops = c.text('ops');
			if(ops === undefined) throw new UsageError('--ops is missing');
			const messages = convertFor(doc, c.args[1]);
			return save(doc, c.args[1], c, [...messages, ...applyOperations(doc, parseOperations(new TextDecoder().decode(readInput(ops))))]);
		},
	},
	ops: {
		usage: '[name]', summary: 'Explain the operations for "new" and "edit"', args: [0, 1],
		run: c => {
			const [name] = c.args, list = Object.entries(OPERATIONS).filter(([key]) => name === undefined || key === name);
			if(!list.length) fail(`Unknown operation "${name}". Possible are: ${Object.keys(OPERATIONS).join(', ')}`);
			return { data: Object.fromEntries(list.map(([key, { help }]) => [key, help])), text: [...(name === undefined ? [OPS_HELP] : []), ...list.map(([key, { help }]) => `${key}\n    ${help}`)].join('\n') };
		},
	},
};
const OPS_HELP = `The list is a JSON array of objects such as {"op": "write", ...}, or one object per line. Operations are performed in order.
Patterns, rows and orders are counted from 0; channels, samples, instruments and plugins from 1. All fields that are not needed can be left out.
A cell is "note instrument volume effect", for example "C-5 01 v64 A0F"; the effect letters depend on the format (see "openmpt-ts effects it").
Notes: C-5, F#4, === (note off), ^^^ (cut), ~~~ (fade). Example:

[
  {"op": "song", "title": "Demo", "tempo": 125, "speed": 6},
  {"op": "sample", "sample": 1, "wave": "saw", "name": "Lead", "volume": 40},
  {"op": "pattern", "pattern": 0, "rows": 32},
  {"op": "write", "pattern": 0, "row": 0, "step": 4, "cells": ["C-5 01|C-3 01 v32", "E-5 01", "G-5 01|G-3 01 v32", "=== |==="]},
  {"op": "orders", "orders": [0, 0]}
]
`;

const usage = (): string => `Usage: openmpt-ts <command> [arguments] [options]

${Object.entries(COMMANDS).map(([name, { summary }]) => `  ${name.padEnd(12)} ${summary}`).join('\n')}

"openmpt-ts <command> --help" explains a command. "openmpt-ts <module> [output.wav]" is short for "info" and "render".

  --json                   Write one JSON value to the standard output; errors are {"error": {"message", "kind"}} on the error output
  --force                  Replace existing output files
  --help                   Show this text

A module or output called "-" is the standard input or output. Any format that OpenMPT can read is supported as input.
Exit codes: 0 = success, 1 = the file or an operation has a problem, 2 = wrong usage`;

function main(argv: string[]): void {
	const first = argv.find(a => !a.startsWith('-') || a === '-');
	if(first === undefined || first === 'help') {
		const topic = first && argv[argv.indexOf('help') + 1];
		if(topic && Object.hasOwn(COMMANDS, topic)) return main([topic, '--help']);
		console.log(usage());
		if(!first && !argv.includes('--help') && !argv.includes('-h')) process.exitCode = 2;
		return;
	}
	const isCommand = Object.hasOwn(COMMANDS, first), rest = isCommand ? argv.filter((_, i) => i !== argv.indexOf(first)) : argv;
	const common: Options = { json: flag, help: { type: 'boolean', short: 'h' } };
	const parse = (options: Options): { values: Values; positionals: string[] } => {
		try {
			return parseArgs({ args: rest, allowPositionals: true, options: { ...options, ...common } }) as { values: Values; positionals: string[] };
		} catch(e) {
			throw new UsageError((e as Error).message.split('. ')[0]);
		}
	};
	const { values, positionals: args } = parse(isCommand ? COMMANDS[first].options ?? {} : COMMANDS.render.options!);
	const command = isCommand ? COMMANDS[first] : args.length > 1 ? COMMANDS.render : COMMANDS.info, name = isCommand ? first : args.length > 1 ? 'render' : 'info';
	if(values.help) {
		console.log(`Usage: openmpt-ts ${name} ${command.usage}\n\n${command.summary}${command.details ? `\n\n${command.details}` : ''}${command.options?.force ? '\n  --force                  Replace an existing output file' : ''}\n  --json                   Write JSON`);
		return;
	}
	const [min, max] = command.args;
	if(args.length < min || args.length > max) {
		const hint = !isCommand && args.length > max ? ` ("${first}" is not a command)` : '';
		throw new UsageError(`Usage: openmpt-ts ${name} ${command.usage}${hint}`);
	}
	const { data, text: output } = command.run({ args, values, text: key => values[key] as string | undefined, on: key => values[key] === true });
	// The standard output may already be used for the file.
	const isPiped = args.length > (command === COMMANDS.new ? 0 : 1) && args.at(-1) === '-' && command.options?.force !== undefined;
	(isPiped ? console.error : console.log)(values.json ? JSON.stringify(data) : output);
}

process.stdout.on('error', (e: NodeJS.ErrnoException) => { if(e.code !== 'EPIPE') throw e; });
try {
	main(process.argv.slice(2));
} catch(e) {
	const isUsage = e instanceof UsageError, message = e instanceof Error ? e.message : String(e);
	console.error(process.argv.includes('--json') ? JSON.stringify({ error: { message, kind: isUsage ? 'usage' : 'data' } }) : `Error: ${message}`);
	process.exitCode = isUsage ? 2 : 1;
}
