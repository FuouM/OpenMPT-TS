// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { SONG_FORMATS, splitRow } from '../src/cli/common.ts';
import { OPERATIONS, parseOperations } from '../src/cli/edit.ts';
import { SongDocument } from '../src/editor/index.ts';
import { Module } from '../src/index.ts';

const dir = mkdtempSync(join(tmpdir(), 'openmpt-ts-')), CLI = join(import.meta.dirname, '../src/cli.ts');
after(() => rmSync(dir, { recursive: true }));

const run = (args: string[], input?: string | Uint8Array): { status: number | null; out: Buffer; err: string } => {
	const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, input: input ?? '', maxBuffer: 1 << 28 });
	return { status, out: stdout, err: stderr.toString() };
};
/** Runs a command that has to succeed and returns its JSON output. */
const json = (args: string[], input?: string | Uint8Array): any => {
	const { status, out, err } = run([...args, '--json'], input);
	assert.equal(status, 0, err);
	return JSON.parse(out.toString());
};
const failure = (status: number, args: string[], input?: string): string => {
	const result = run([...args, '--json'], input);
	assert.equal(result.status, status, result.err);
	const { error } = JSON.parse(result.err);
	assert.equal(error.kind, status === 2 ? 'usage' : 'data');
	return error.message;
};

const SONG = [
	{ op: 'song', title: 'Études', tempo: 140, speed: 4 },
	{ op: 'sample', wave: 'square', name: 'Lead', volume: 40 },
	{ op: 'sample', expression: 'sin(x * 440 * 2 * _pi / 44100)', length: 4410, loop: false },
	{ op: 'pattern', pattern: 0, rows: 32 },
	{ op: 'write', pattern: 0, step: 8, cells: ['C-5 01 v32 A04|C-4 02', '|D-4 02', 'G-5 01'] },
	{ op: 'pattern', copyOf: 0 },
	{ op: 'transpose', pattern: 1, channels: 1, semitones: 5 },
	{ op: 'orders', orders: [0, 1] },
];
const create = (name: string, ops: unknown[] = SONG): any => json(['new', name, '--channels', '4', '--force', '--ops', '-'], JSON.stringify(ops));

test('creates, shows and checks a song', () => {
	assert.deepEqual(create('song.it').problems, []);
	const info = json(['info', 'song.it']);
	assert.deepEqual([info.title, info.channels, info.tempo, info.speed, info.samples, info.sequences[0].orders], ['Études', 4, 140, 4, 2, [0, 1]]);
	const { rows } = json(['show', 'song.it', '--order', '1', '--channels', '1-2', '--skip-empty', '--describe']);
	assert.deepEqual(rows.map((r: any) => [r.row, r.cells]), [[0, ['F-5 01 v32 A04', 'C-4 02 ... ...']], [8, ['... .. ... ...', 'D-4 02 ... ...']], [16, ['C-6 01 ... ...', '... .. ... ...']]]);
	assert.match(rows[0].effects[0], /speed/i);
	assert.deepEqual(json(['check', 'song.it']), { ok: true, problems: [] });
	const samples = json(['samples', 'song.it']);
	assert.deepEqual(samples.map((s: any) => [s.name, s.length, s.volume, !!s.loop]), [['Lead', 64, 40, true], ['untitled', 4410, 64, false]]);
});

test('the text of a pattern can be written back', () => {
	create('a.it');
	const shown = run(['show', 'a.it', '--pattern', '1']).out.toString().split('\n').slice(2).filter(Boolean);
	json(['edit', 'a.it', 'b.it', '--ops', '-'], JSON.stringify([{ op: 'clear', pattern: 1 }, { op: 'write', pattern: 1, cells: shown }]));
	assert.deepEqual(readFileSync(join(dir, 'a.it')), readFileSync(join(dir, 'b.it')));
	assert.deepEqual(splitRow('|C-5 01'), { row: undefined, cells: ['', 'C-5 01'] });
	assert.deepEqual(splitRow('012 |C-5 01|... .. v32|'), { row: 12, cells: ['C-5 01', '... .. v32'] });
});

test('analyzes, renders and draws', () => {
	create('c.it');
	const result = json(['analyze', 'c.it', '--channels']);
	assert.ok(result.complete && result.peakDb > -40 && result.peakDb < 0 && result.channels.length === 2);
	assert.deepEqual(result.sections.map((s: any) => s.order), [0, 1]);
	const { seconds } = json(['render', 'c.it', 'c.wav', '--int16', '--orders', '1']), wav = readFileSync(join(dir, 'c.wav'));
	assert.equal(wav.toString('latin1', 0, 4), 'RIFF');
	assert.ok(Math.abs(seconds - 32 * 4 * 2.5 / 140) < 0.12, String(seconds));
	const piped = run(['render', '-', '-', '--orders', '1', '--int16'], readFileSync(join(dir, 'c.it')));
	assert.deepEqual(piped.out, wav);
	json(['picture', 'c.it', 'c.png', '--width', '200']);
	assert.equal(readFileSync(join(dir, 'c.png')).readUInt32BE(16), 200);
	// Like the library
	run(['c.it', 'full.wav']);
	const mod = new Module(readFileSync(join(dir, 'c.it'))), full = readFileSync(join(dir, 'full.wav'));
	assert.deepEqual(new Float32Array(new Uint8Array(full.subarray(-8 * 48000)).buffer), mod.read(48000 * 60).slice(-2 * 48000));
});

test('finds mistakes', () => {
	const codes = (ops: unknown[]): string[] => create('d.it', ops).problems.map((p: any) => p.code);
	assert.deepEqual(codes([]), ['no-notes']);
	assert.deepEqual(codes([{ op: 'write', pattern: 0, cells: ['C-5 07'] }]), ['missing-sample', 'silent']);
	assert.equal(run(['check', 'd.it']).status, 1);
	assert.ok(codes([{ op: 'sample', wave: 'square' }, { op: 'song', sampleVolume: 1000 }, { op: 'write', pattern: 0, cells: ['C-5 01'] }]).includes('clipping'));
	assert.deepEqual(codes([{ op: 'sample', wave: 'square' }, { op: 'write', pattern: 0, cells: ['C-5'] }]), ['no-instrument', 'silent'].sort((a, b) => b.localeCompare(a)));
});

test('an edit is done completely or not at all', () => {
	create('e.it');
	const before = readFileSync(join(dir, 'e.it')), edit = (...ops: unknown[]): string => failure(1, ['edit', 'e.it', 'e.it', '--force', '--ops', '-'], JSON.stringify(ops));
	assert.match(edit({ op: 'song', title: 'x' }, { op: 'write', pattern: 0, cells: ['C-5 01 v99'] }), /^Operation 2 \(write\): .*v99.*64/);
	assert.match(edit({ op: 'write', pattern: 0, cells: ['H-5'] }), /Invalid note H-5/);
	assert.match(edit({ op: 'write', pattern: 0, row: 31, cells: ['...', '...'] }), /only 32 rows/);
	assert.match(edit({ op: 'write', pattern: 9, cells: [] }), /"pattern" must be a whole number from 0 to 1/);
	assert.match(edit({ op: 'song', temp: 5 }), /Unknown field "temp".*tempo/);
	assert.match(edit({ op: 'toString' }), /Unknown operation/);
	assert.match(edit(7), /Unknown operation/);
	assert.match(failure(1, ['edit', 'e.it', 'new.it', '--ops', '-'], '[{]'), /not valid JSON/);
	assert.deepEqual(readFileSync(join(dir, 'e.it')), before);
	assert.ok(!existsSync(join(dir, 'new.it')) && !readdirSync(dir).some(name => name.startsWith('.openmpt')));
});

test('protects files and explains wrong usage', () => {
	create('f.it');
	assert.match(failure(1, ['render', 'f.it', 'f.it']), /already exists.*--force/);
	assert.match(failure(1, ['info', 'missing.it']), /not found/);
	writeFileSync(join(dir, 'text.it'), 'hello');
	assert.match(failure(1, ['info', 'text.it']), /text\.it/);
	assert.match(failure(2, ['info']), /Usage/);
	assert.match(failure(2, ['info', 'f.it', '--what']), /--what/);
	assert.match(failure(2, ['show', 'f.it', '--rows', '40']), /0-31/);
	assert.match(failure(2, ['convert', 'f.it', 'f.mp3']), /\.mptm/);
	assert.equal(run([]).status, 2);
	assert.equal(run(['--help']).status, 0);
	assert.match(run(['render', '--help']).out.toString(), /--max-seconds/);
});

test('instruments, plugins, conversion and export', () => {
	const { problems } = create('g.it', [
		...SONG,
		{ op: 'plugin', slot: 1, type: 'Echo', master: true, dry: 50, parameters: { 'Left Delay': 300, 'Pan Delay': 'yes' } },
		{ op: 'instrument', sample: 1, name: 'Soft', volumeEnvelope: { points: [[0, 64], [20, 0]], loop: [0, 1] }, newNoteAction: 'fade', map: [{ from: 'C-0', to: 'B-3', sample: 2, play: 'C-5' }] },
		{ op: 'setInstrument', pattern: 0, channels: 1, instrument: 3 },
	]);
	assert.deepEqual(problems, []);
	const [first, , soft] = json(['instruments', 'g.it']), [echo] = json(['plugins', 'g.it']);
	assert.deepEqual([first.samples, soft.samples, soft.volumeEnvelope.points, soft.newNoteAction], [[1], [1, 2], [[0, 64], [20, 0]], 'fade']);
	assert.ok(Math.abs(Number.parseFloat(echo.parameters['Left Delay']) - 300) < 0.2 && echo.parameters['Pan Delay'] === 'Yes' && echo.master);
	for(const format of SONG_FORMATS) {
		json(['convert', 'g.it', `g.${format}`, '--force', '--no-check']);
		assert.equal(new Module(readFileSync(join(dir, `g.${format}`))).metadata.type, format);
	}
	json(['midi', 'g.it', 'g.mid']);
	json(['extract', 'g.it', 'g.wav', '--sample', '1']);
	json(['extract', 'g.it', 'g.iti', '--instrument', '3']);
	json(['edit', 'g.it', 'h.it', '--ops', '-'], '{"op": "sample", "file": "g.wav"}\n{"op": "instrument", "file": "g.iti"}\n{"op": "cleanup"}');
});

test('help covers everything', () => {
	assert.deepEqual(Object.keys(json(['ops'])), Object.keys(OPERATIONS));
	for(const format of SONG_FORMATS) assert.ok(json(['effects', format]).effects.length > 10);
	assert.ok(json(['plugins']).length > 5);
	const example = run(['ops']).out.toString();
	const ops = parseOperations(example.slice(example.indexOf('\n[\n'), example.indexOf('\n]\n') + 2));
	assert.deepEqual(create('i.it', ops).problems, []);
});

test('keeps accents of old modules', () => {
	create('j.it');
	// Without the version of OpenMPT, names are in the character set of DOS.
	const doc = SongDocument.load(readFileSync(join(dir, 'j.it')));
	doc.snd.charset = 'cp437';
	doc.snd.m_songName = doc.snd.Samples[1].name = '\x90t\x81de';
	const saved = SongDocument.load(doc.save()).snd;
	assert.deepEqual([saved.m_songName, saved.Samples[1].name, saved.charset], ['\xC9t\xFCde', '\xC9t\xFCde', 'windows-1252']);
	assert.equal(doc.snd.m_songName, '\x90t\x81de');
});

test('finds the position at a time', () => {
	create('k.it');
	// 4 ticks of 2.5 / 140 s per row
	const row = 4 * 2.5 / 140, at = (time: number): number[] => { const { order, row: r } = json(['show', 'k.it', '--time', String(time)]); return [order, r]; };
	assert.deepEqual([at(0), at(row * 5.5), at(row * 31.9), at(row * 40.2), at(row * 63.5)], [[0, 0], [0, 5], [0, 31], [1, 8], [1, 31]]);
	assert.match(failure(1, ['show', 'k.it', '--time', '100']), /ends before/);
	assert.match(failure(1, ['show', 'k.it', '--order', '9']), /last one is 1/);
});

test('changes parts of a song', () => {
	create('l.it');
	json(['edit', 'l.it', 'm.it', '--ops', '-'], JSON.stringify([
		{ op: 'swapOrders', position: 0, with: 1 }, { op: 'insertOrders', position: 1, orders: [0, 0, '+'] }, { op: 'removeOrders', position: 2 }, { op: 'pattern', copyOf: 0 },
		{ op: 'amplify', channels: 1, percent: 50 }, { op: 'write', row: 3, cells: ['C-5 02'] },
	]));
	assert.deepEqual(json(['info', 'm.it']).sequences[0].orders, [1, 0, '+', 0]);
	const { rows } = json(['show', 'm.it', '--pattern', '2', '--channels', '1', '--skip-empty']);
	assert.deepEqual(rows.map((r: any) => r.cells[0]), ['C-5 01 v16 A04', 'C-5 02 ... ...', 'G-5 01 v20 ...']);
	const edit = (op: unknown): string => failure(1, ['edit', 'l.it', 'n.it', '--ops', '-'], JSON.stringify(op));
	assert.match(edit({ op: 'transpose', pattern: 0, semitones: 70 }), /out of range/);
	assert.match(edit({ op: 'clear', pattern: 0, rows: '20-90' }), /0-31/);
	assert.match(edit({ op: 'plugin', slot: 1, type: 'Echo', parameters: { Feedback: 101 } }), /0\.00 to 100\.00/);
});

test('samples only loop when it makes sense, and limited values are reported', () => {
	const { messages } = create('o.it', [
		{ op: 'sample', wave: 'saw' }, { op: 'sample', wave: 'noise' }, { op: 'sample', expression: 'x / len', length: 100 }, { op: 'sample', expression: '3 * sin(x)', length: 100, loop: true },
	]);
	assert.deepEqual(json(['samples', 'o.it']).map((s: any) => !!s.loop), [true, false, false, true]);
	assert.match(messages[3], /limited/);
	assert.doesNotMatch(messages[2], /limited/);
});

test('measures WAV files as they are and reports losses', () => {
	create('p.it', [...SONG, { op: 'instrument', sample: 1, pitchEnvelope: { points: [[0, 32], [9, 40]] }, newNoteAction: 'off' }, { op: 'plugin', slot: 1, type: 'Echo' }]);
	json(['render', 'p.it', 'p.wav']);
	const song = json(['analyze', 'p.it']), wav = json(['analyze', 'p.wav']);
	for(const key of ['seconds', 'peakDb', 'rmsDb']) assert.equal(wav[key], song[key], key);
	const messages = (format: string): string => json(['convert', 'p.it', `p.${format}`]).messages.join('\n');
	assert.match(messages('xm'), /Pitch or filter envelopes.*3\n.*New note actions.*3/s);
	assert.match(messages('mod'), /plugins are lost.*do not have 64 rows: 0 1/s);
});
