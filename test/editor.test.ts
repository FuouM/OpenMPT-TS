import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { suite, test } from 'node:test';
import * as D from '../src/defs.ts';
import { copyOrders, copySelection, paste } from '../src/editor/clipboard.ts';
import { EditError, type NewSongType, SongDocument } from '../src/editor/document.ts';
import { createFixedMacros, describeEffect, describeVolumeCommand, EFFECTS, effectParamToSlider, effectSliderRange, effectsOf, fixedMacroType, parameteredMacroType, sliderToEffectParam } from '../src/editor/effectinfo.ts';
import { PatternEntry } from '../src/editor/entry.ts';
import { findAll, findNext, replaceAll } from '../src/editor/findreplace.ts';
import * as P from '../src/editor/pattern.ts';
import { cellToClipboard, formatCell, noteName, parseNote } from '../src/editor/patternformat.ts';
import { autotuneSample, detectSamplePitch } from '../src/editor/autotune.ts';
import { CLEANUP_PRESETS, cleanupSong } from '../src/editor/cleanup.ts';
import { enableEnvelope, envelopeToText, getEnvelope, insertEnvelopePoint, moveEnvelopePoint, pasteEnvelope, removeEnvelopePoint, scaleEnvelope } from '../src/editor/envelope.ts';
import { exportMidi } from '../src/editor/midiexport.ts';
import { createOPLSample, decodeOPLPatch, encodeOPLPatch, setOPLPatch } from '../src/editor/oplpatch.ts';
import { analyzeSampleUsage, renderableParts, renderSong, renderToSample, renderWav } from '../src/editor/render.ts';
import * as S from '../src/editor/sampleedit.ts';
import { exportInstrument, exportSample, importInstrument, importSample, isInstrumentFile, readInstrumentFile, readRawSample, readSampleFile } from '../src/editor/samplefiles.ts';
import { checkExpression, generateSample, SAMPLE_PRESETS } from '../src/editor/samplegen.ts';
import { stretchSample } from '../src/editor/timestretch.ts';
import '../src/editor/index.ts';
import { ModCommand } from '../src/modcommand.ts';
import { Module } from '../src/module.ts';
import { ModSpecs } from '../src/specifications.ts';

const FORMATS: readonly NewSongType[] = ['mod', 'mod-pc', 's3m', 'xm', 'it', 'mptm'];
const fixture = (name: string): Uint8Array => readFileSync(new URL(`fixtures/${name}`, import.meta.url));
const load = (name: string): SongDocument => SongDocument.load(fixture(name));

/** Everything that an edit may change: the saved file and the state that is not part of it. */
const fingerprint = ({ snd }: SongDocument): unknown => ({
	type: snd.m_nType,
	song: [snd.m_songName, snd.m_songMessage, snd.m_SongFlags, snd.m_nDefaultGlobalVolume, [...snd.m_playBehaviour]],
	orders: snd.Sequences.map(seq => ({ ...seq, orders: [...seq.orders] })),
	channels: snd.ChnSettings.map(chn => ({ ...chn })),
	patterns: snd.Patterns.map(pat => pat && [pat.numRows, pat.numChannels, pat.name, pat.rowsPerBeat, Buffer.from(pat.cells).toString('base64')]),
	samples: snd.Samples.slice(1, snd.m_nSamples + 1).map(({ data, start, ...smp }) => {
		const content = data?.slice(start, start + smp.nLength * (smp.uFlags & D.CHN_STEREO ? 2 : 1));
		return [{ ...smp, cues: [...smp.cues], adlib: [...smp.adlib] }, content && [content.constructor.name, Buffer.from(content.buffer).toString('base64')]];
	}),
	instruments: snd.Instruments.slice(1, snd.m_nInstruments + 1).map(ins => structuredClone({ ...ins, pTuning: null })),
});

/** Runs an edit and verifies that undo restores the previous and redo the new state. */
function edit<T>(doc: SongDocument, fn: () => T): T {
	const before = fingerprint(doc);
	const result = fn();
	const after = fingerprint(doc);
	assert.notDeepEqual(after, before, 'the edit had no effect');
	assert.ok(doc.undo());
	assert.deepEqual(fingerprint(doc), before, 'undo');
	assert.ok(doc.redo());
	assert.deepEqual(fingerprint(doc), after, 'redo');
	return result;
}
/** Sets cells from clipboard-like texts such as `C-501v64A06`, one per row. */
function setCells(doc: SongDocument, channel: number, cells: readonly string[], pat = 0): void {
	const format = { [D.MOD_TYPE_MOD]: 'MOD', [D.MOD_TYPE_S3M]: 'S3M', [D.MOD_TYPE_XM]: ' XM', [D.MOD_TYPE_IT]: ' IT' }[doc.snd.m_nType] ?? 'MPT';
	paste(doc, `ModPlug Tracker ${format}\r\n${cells.map(c => `|${c}`).join('\r\n')}\r\n`, { pattern: pat, channel });
}
const cells = (doc: SongDocument, channel: number, rows: number, pat = 0): string[] =>
	Array.from({ length: rows }, (_, row) => cellToClipboard(doc.specs, doc.getPattern(pat).get(row, channel)));
const column = (firstRow: number, lastRow: number, channel: number, first: P.Column = 0, last: P.Column = 4): P.Selection =>
	({ firstRow, lastRow, firstChannel: channel, lastChannel: channel, firstColumn: first, lastColumn: last });

suite('documents', () => {
	for(const format of FORMATS) {
		test(`new ${format} song can be saved, loaded and played`, () => {
			const doc = SongDocument.create(format);
			setCells(doc, 0, ['C-501......', '...........']);
			const mod = new Module(doc.save());
			assert.equal(mod.soundFile.m_nType, doc.snd.m_nType);
			assert.equal(mod.soundFile.GetNumChannels(), doc.snd.GetNumChannels());
			assert.equal(mod.soundFile.Patterns[0]!.get(0, 0).note, D.NOTE_MIDDLEC);
			mod.read(1000);
			assert.ok(doc.modified);
		});
	}

	test('patterns, orders and sequences', () => {
		const doc = SongDocument.create('mptm', 4);
		setCells(doc, 1, ['C-501......']);
		const b = edit(doc, () => doc.insertPattern(32, 1));
		assert.deepEqual([b, doc.order.orders], [1, [0, 1]]);
		const copy = edit(doc, () => doc.duplicatePattern(0));
		assert.equal(cells(doc, 1, 1, copy)[0], 'C-501......');
		edit(doc, () => doc.insertOrders(2, [copy, 0]));
		assert.equal(edit(doc, () => doc.makeUnique(3)), 3);
		edit(doc, () => doc.resizePattern(1, 48));
		edit(doc, () => doc.resizePattern(0, 65, true));
		assert.equal(cells(doc, 1, 2)[1], 'C-501......');
		edit(doc, () => doc.moveOrder(0, 3));
		edit(doc, () => doc.duplicateOrders(0, 1));
		edit(doc, () => doc.addSequence(true));
		assert.equal(doc.snd.currentSequence, 1);
		edit(doc, () => doc.rearrangePatterns([1, 0]));
		assert.equal(doc.getPattern(0).numRows, 48);
		edit(doc, () => doc.removeSequence());
		edit(doc, () => doc.removeOrders(0));
		edit(doc, () => doc.removePattern(1));
		assert.throws(() => doc.resizePattern(0, 5000), EditError);
	});

	test('failed edits have no effect', () => {
		const doc = SongDocument.create('mod');
		const before = fingerprint(doc);
		assert.throws(() => doc.edit('Test', 'pattern:0', () => {
			doc.getPattern(0).cells.fill(1);
			doc.insertPattern();
			throw new EditError('failed');
		}), EditError);
		assert.deepEqual(fingerprint(doc), before);
		assert.equal(doc.undo(), null);
		assert.equal(doc.modified, false);
	});

	for(const name of ['test.mod', 'random2.s3m', 'random3.xm', 'random3.it']) {
		test(`channels, samples and instruments of ${name}`, () => {
			const doc = load(name), { snd } = doc;
			const channels = snd.GetNumChannels();
			edit(doc, () => doc.moveChannel(0, 2));
			edit(doc, () => doc.insertChannels(1, 1));
			edit(doc, () => doc.duplicateChannels([0]));
			edit(doc, () => doc.removeChannels([1, 2]));
			assert.equal(snd.GetNumChannels(), channels);
			edit(doc, () => doc.setChannelProperties(0, { nVolume: 32, nPan: 16 }));
			const first = snd.Samples.findIndex((smp, i) => i > 0 && smp.data), { data, name: sampleName } = snd.Samples[first];
			edit(doc, () => doc.rearrangeSamples([...Array(snd.m_nSamples).keys()].map(i => i + 1).filter(i => i !== first).concat(first)));
			assert.equal(snd.Samples[snd.m_nSamples].data, data);
			assert.equal(snd.Samples[snd.m_nSamples].name, sampleName);
			edit(doc, () => doc.removeSample(snd.m_nSamples));
			if(doc.specs.instrumentsMax) {
				if(!snd.m_nInstruments) edit(doc, () => doc.convertSamplesToInstruments());
				edit(doc, () => doc.insertInstrument());
				edit(doc, () => doc.insertInstrument({ duplicate: 1 }));
				edit(doc, () => doc.rearrangeInstruments([...Array(snd.m_nInstruments).keys()].map(i => i + 1).reverse()));
				edit(doc, () => doc.removeInstrument(1));
			}
			const saved = doc.save();
			assert.equal(new Module(saved).soundFile.m_nSamples > 0, true);
		});
		test(`random edits of ${name} during playback`, () => {
			const mod = new Module(fixture(name)), doc = new SongDocument(mod.soundFile), before = fingerprint(doc);
			const play = (): void => { mod.read(2000).every(Number.isFinite) || assert.fail(); };
			play();
			doc.removePattern(mod.position.pattern);
			play();
			doc.insertChannels(1, 0);
			play();
			doc.removeSample(1);
			doc.setSequenceProperties({ tempo: 140, speed: 3 });
			play();
			doc.insertPattern(64, 0);
			doc.convert(name.endsWith('.it') ? 'xm' : 'it');
			play();
			while(doc.undo()) play();
			assert.deepEqual(fingerprint(doc), before);
			while(doc.redo()) play();
		});
	}

	test('merged and scoped undo steps', () => {
		const doc = SongDocument.create('it');
		for(const vol of [100, 90, 80]) doc.setSongProperties({ globalVolume: vol }, { merge: 'volume' });
		assert.equal(doc.history.steps.length, 1);
		setCells(doc, 0, ['C-501......']);
		doc.setSongProperties({ title: 'Title' });
		assert.equal(doc.undo('pattern'), 'Paste');
		assert.equal(doc.snd.m_songName, 'Title');
		assert.equal(cells(doc, 0, 1)[0], '...........');
		doc.undo();
		doc.undo();
		assert.equal(doc.snd.m_nDefaultGlobalVolume, 256);
	});
});

suite('pattern editing', () => {
	test('cell texts', () => {
		assert.equal(noteName(D.NOTE_MIDDLEC + 1), 'C#5');
		assert.equal(noteName(D.NOTE_MIDDLEC + 1, 'flat'), 'Db5');
		for(const note of [0, 1, 61, 128, 251, 252, 253, 254, 255]) {
			assert.equal(parseNote(noteName(note)), note);
			assert.equal(parseNote(noteName(note, 'flat')), note);
		}
		const m = Object.assign(new ModCommand(), { note: 61, instr: 105, volcmd: D.VOLCMD_VOLUME, vol: 64, command: D.CMD_TEMPO, param: 0x7D });
		assert.deepEqual(formatCell(ModSpecs.it, m), { note: 'C-5', instr: 'A5', volume: 'v64', effect: 'T', param: '7D' });
		assert.deepEqual(formatCell(ModSpecs.it, m, { hexVolume: true }).volume, 'v40');
		assert.equal(formatCell(ModSpecs.xm, m).effect, 'F');
		assert.equal(formatCell(ModSpecs.it, new ModCommand(), { defaultVolume: 48 }).volume, 'v48');
	});

	test('transpose, set instrument, clear and adjust values', () => {
		const doc = SongDocument.create('it');
		const init = ['C-501v32A06', '===........', '^^^..p10...', 'D-9........'];
		setCells(doc, 0, init);
		edit(doc, () => P.transpose(doc, 0, column(0, 3, 0), P.OCTAVE));
		assert.deepEqual(cells(doc, 0, 4), ['C-601v32A06', '===........', '^^^..p10...', 'B-9........']);
		edit(doc, () => P.setInstrument(doc, 0, column(0, 3, 0), 7, true));
		assert.deepEqual(cells(doc, 0, 4), ['C-607v32A06', '===........', '^^^..p10...', 'B-907......']);
		edit(doc, () => P.adjustValues(doc, 0, column(0, 2, 0, 2), 1, true));
		assert.deepEqual(cells(doc, 0, 3), ['C-607v42A06', '===........', '^^^..p20...']);
		edit(doc, () => P.adjustValues(doc, 0, column(0, 2, 0, 4), -1, true));
		assert.equal(cells(doc, 0, 1)[0], 'C-607v42A01');
		edit(doc, () => P.clearSelection(doc, 0, column(0, 3, 0, 0, 0), { instrumentWithNote: true }));
		assert.deepEqual(cells(doc, 0, 4), ['.....v42A01', '...........', '.....p20...', '...........']);
	});

	test('interpolation', () => {
		const doc = SongDocument.create('it');
		setCells(doc, 0, ['C-501v00G01', '...........', '...........', '...........', 'E-501v64G11']);
		for(const col of [P.Column.Note, P.Column.Volume, P.Column.Effect]) edit(doc, () => P.interpolate(doc, 0, column(0, 4, 0), col));
		assert.deepEqual(cells(doc, 0, 5), ['C-501v00G01', 'C#501v16G05', 'D-501v32G09', 'D#501v48G0D', 'E-501v64G11']);
		setCells(doc, 1, ['...........', '.....v10...', '...........', '.....v20...']);
		const sel = edit(doc, () => P.interpolate(doc, 0, column(2, 2, 1, 2, 2)));
		assert.deepEqual([sel?.firstRow, sel?.lastRow], [1, 3]);
		assert.equal(cells(doc, 1, 3)[2], '.....v15...');
		assert.equal(P.interpolate(doc, 0, column(10, 20, 1), P.Column.Note), null);
	});

	test('amplify', () => {
		const doc = SongDocument.create('it');
		setCells(doc, 0, ['C-501......', '.....v64...', '...........', '...........']);
		edit(doc, () => P.amplify(doc, 0, column(0, 1, 0), { factor: 50 }));
		assert.deepEqual(cells(doc, 0, 2), ['C-501v32...', '.....v32...']);
		edit(doc, () => P.amplify(doc, 0, column(0, 3, 0), { fadeOut: 0 }));
		assert.deepEqual(cells(doc, 0, 4), ['C-501v32...', '.....v24...', '.....v16...', '.....v08...']);
	});

	test('grow, shrink, expand, split, rows and moving', () => {
		const doc = SongDocument.create('it', 4);
		const init = ['C-501......', 'D-501......', 'E-501......', 'F-501......'];
		setCells(doc, 0, init);
		const grown = edit(doc, () => P.growSelection(doc, 0, column(0, 3, 0)));
		assert.deepEqual(cells(doc, 0, 7), [init[0], '...........', init[1], '...........', init[2], '...........', init[3]]);
		edit(doc, () => P.shrinkSelection(doc, 0, grown));
		assert.deepEqual(cells(doc, 0, 5), [...init, '...........']);
		edit(doc, () => P.expandPattern(doc, 0));
		assert.equal(doc.getPattern(0).numRows, 128);
		edit(doc, () => P.shrinkPattern(doc, 0));
		assert.deepEqual(cells(doc, 0, 5), [...init, '...........']);
		edit(doc, () => P.insertRows(doc, 0, column(1, 1, 0)));
		assert.deepEqual(cells(doc, 0, 3), [init[0], '...........', init[1]]);
		edit(doc, () => P.deleteRows(doc, 0, column(1, 1, 0)));
		edit(doc, () => P.moveSelection(doc, 0, column(0, 1, 0), 2, 1));
		assert.deepEqual(cells(doc, 1, 4), ['...........', '...........', init[0], init[1]]);
		assert.equal(edit(doc, () => P.splitPattern(doc, 0, 3)), 1);
		assert.deepEqual(doc.order.orders, [0, 1]);
		assert.equal(cells(doc, 1, 1, 1)[0], init[1]);
		doc.insertOrders(2, [1]);
		edit(doc, () => P.insertRows(doc, 0, column(2, 2, 1), { order: 0 }));
		// The second pattern is used twice, so that the rows are pushed into a copy
		assert.deepEqual(doc.order.orders, [0, 2, 1]);
		assert.equal(cells(doc, 1, 1, 2)[0], init[0]);
	});

	test('clipboard', () => {
		const doc = SongDocument.create('it', 4);
		setCells(doc, 0, ['C-501v64A06', 'PCs03123456', '~~~........']);
		assert.equal(cells(doc, 0, 2)[1], '...........', 'IT does not support parameter control notes');
		const text = copySelection(doc.snd, 0, { ...column(0, 2, 0, 1), lastChannel: 1, lastColumn: 0 });
		assert.equal(text, 'ModPlug Tracker  IT\r\n|   01v64A06|...        \r\n|   ........|...        \r\n|   ........|...        \r\n');
		assert.equal(paste(doc, 'some text', { pattern: 0 }), null);

		setCells(doc, 2, ['D-5.....G10']);
		const target = { pattern: 0, channel: 2 }, clip = copySelection(doc.snd, 0, column(0, 0, 0));
		edit(doc, () => paste(doc, clip, target, { mode: 'mix' }));
		assert.equal(cells(doc, 2, 1)[0], 'D-501v64G10');
		edit(doc, () => paste(doc, clip, target, { mode: 'pushForward' }));
		assert.deepEqual(cells(doc, 2, 2), ['C-501v64A06', 'D-501v64G10']);
		edit(doc, () => paste(doc, clip, { ...target, row: 3 }, { mode: 'flood' }));
		assert.equal(cells(doc, 2, 64)[63], 'C-501v64A06');
		setCells(doc, 3, ['.....v10...']);
		edit(doc, () => paste(doc, clip, { pattern: 0, channel: 3 }, { mode: 'mixIT' }));
		assert.equal(cells(doc, 3, 1)[0], '.....v10A06');

		doc.insertPattern(32, 1);
		const wide = copySelection(doc.snd, 0, column(0, 63, 2));
		const result = edit(doc, () => paste(doc, wide, { pattern: 0, order: 0, row: 62 }, { overflow: true }));
		assert.deepEqual([result?.pattern, result?.order, result?.selection?.lastRow], [1, 1, 31]);

		const all = copyOrders(doc.snd, 0, 1);
		const other = SongDocument.create('mptm', 4);
		edit(other, () => paste(other, all, { pattern: 0, order: 0 }));
		assert.deepEqual(other.order.orders, [0, 1, 2]);
		assert.deepEqual(other.getPattern(1).cells, doc.getPattern(0).cells);
		assert.equal(other.getPattern(2).numRows, 32);
		assert.equal(copyOrders(other.snd, 1, 2, true), 'ModPlug Tracker MPT\r\nOrders: 1,2');

		// Effects are converted
		const xm = SongDocument.create('xm', 4);
		paste(xm, clip.replace('A06', 'D0F'), { pattern: 0 });
		assert.equal(cells(xm, 0, 1)[0], 'C-501v64A0F');
		paste(xm, clip.replace('A06', 'T7D'), { pattern: 0 });
		assert.equal(xm.getPattern(0).get(0, 0).command, D.CMD_TEMPO);
	});

	test('find and replace', () => {
		const doc = SongDocument.create('it');
		setCells(doc, 0, ['C-501v64SD1', 'D-502v32SD2', 'C-601...SC1', '...........']);
		setCells(doc, 3, ['C-501......']);
		assert.equal(findAll(doc, { note: [61, 61] }).length, 2);
		const find = { instr: [1, 1] as const };
		const first = findNext(doc, find)!, second = findNext(doc, find, first)!;
		assert.deepEqual([first.channel, second.channel, findNext(doc, find, second)?.row], [0, 3, 2]);
		assert.equal(edit(doc, () => replaceAll(doc, { command: D.CMD_S3MCMDEX, subCommand: 0xD0 }, { param: { add: 14 } })), 2);
		assert.deepEqual(cells(doc, 0, 3).map(c => c.slice(8)), ['SDF', 'SDF', 'SC1']);
		edit(doc, () => replaceAll(doc, { note: [1, 128], selection: column(0, 1, 0) }, { note: { add: P.OCTAVE }, vol: { scale: 50 } }));
		assert.deepEqual(cells(doc, 0, 3).map(c => c.slice(0, 8)), ['C-601v32', 'D-602v16', 'C-601...']);
	});

	test('entry', () => {
		const doc = SongDocument.create('it'), entry = new PatternEntry(doc), pos = { pattern: 0, row: 0, channel: 0 };
		const typed = (col: P.Column, text: string): string => {
			for(const c of text) entry.type(pos, col, c);
			return cells(doc, 0, 1)[0];
		};
		edit(doc, () => entry.note(pos, 61, { instr: 1, volume: 40 }));
		assert.equal(typed(1, '12'), 'C-512v40...');
		assert.equal(typed(2, 'p32'), 'C-512p32...');
		assert.equal(typed(0, '6'), 'C-612p32...');
		assert.equal(typed(3, 't'), 'C-612p32T..');
		assert.equal(typed(4, '7d'), 'C-612p32T7D');
		entry.setCell({ ...pos, row: 1 }, { command: 0, param: 0 });
		entry.effect({ ...pos, row: 1 }, D.CMD_TEMPO);
		assert.equal(cells(doc, 0, 2)[1], '........T7D');
		entry.noteOff({ ...pos, row: 2 });
		assert.equal(cells(doc, 0, 3)[2], '^^^........');
		assert.deepEqual(entry.chordNotes({ key: 0, notes: [4, 7] }, 61), [61, 65, 68]);
		edit(doc, () => entry.chord({ ...pos, row: 4 }, [61, 65, 68], 1));
		assert.equal(cells(doc, 2, 5)[4], 'G-501......');

		const xm = new PatternEntry(SongDocument.create('mptm'));
		xm.note(pos, D.NOTE_PC);
		for(const c of '123') xm.type(pos, 2, c);
		for(const c of '4567') xm.type(pos, 3, c);
		assert.equal(cells(xm['doc'], 0, 1)[0], 'PC ..123567');
	});

	test('effect descriptions', () => {
		const { snd } = SongDocument.create('it');
		const effect = (command: number, param: number): string | undefined => describeEffect(snd, Object.assign(new ModCommand(), { command, param }));
		assert.equal(effect(D.CMD_VOLUMESLIDE, 0x3F), 'Volume Slide: fine +3');
		assert.equal(effect(D.CMD_S3MCMDEX, 0xD3), 'Note Delay: 3 ticks');
		assert.equal(effect(D.CMD_S3MCMDEX, 0x9E), 'Sound Control: 9E: Play Forward');
		assert.equal(effect(D.CMD_TEMPO, 0x7D), 'Set Tempo: 125 bpm');
		assert.equal(effect(D.CMD_PANNING8, 0x40), 'Set Panning: 64 (64 L)');
		assert.equal(effect(D.CMD_OFFSET, 0xFF), 'Set Offset to 255');
		assert.equal(describeVolumeCommand(snd, Object.assign(new ModCommand(), { volcmd: D.VOLCMD_TONEPORTAMENTO, vol: 3 })), 'Tone portamento: 3 (G08)');
		for(const format of FORMATS) {
			const doc = SongDocument.create(format), type = doc.snd.m_nType;
			for(const e of effectsOf(type)) {
				const [min, max] = effectSliderRange(doc.snd, e);
				for(let pos = min; pos <= max; pos++) assert.equal(effectParamToSlider(type, e, sliderToEffectParam(type, e, pos)), pos, e.name);
			}
			for(const { command } of EFFECTS) for(let param = 0; param < 256; param++) describeEffect(doc.snd, Object.assign(new ModCommand(), { command, param }));
		}
		assert.equal(parameteredMacroType(snd.m_MidiCfg, 0).kind, 'cutoff');
		assert.equal(fixedMacroType(snd.m_MidiCfg), 'resonance4bit');
		assert.equal(createFixedMacros('cutoff')[127], 'F0F0007F');
	});
});

/** Song with a 16-bit sine wave of 64 points per period in sample 1 */
function sineSong(format: NewSongType = 'mptm', length = 6400, rate = 16744): SongDocument {
	const doc = SongDocument.create(format);
	if(!doc.snd.m_nSamples) doc.insertSample();
	generateSample(doc, 1, { expression: 'sin(x * _pi / 32) * 0.5', length, rate, clipping: 'clip' });
	return doc;
}
const points = (doc: SongDocument, index = 1): number[] => [...S.waveform(doc.snd.Samples[index])];
const zeroCrossings = (wave: readonly number[]): number => wave.reduce((count, v, i) => count + (i && wave[i - 1] < 0 && v >= 0 ? 1 : 0), 0);

suite('samples', () => {
	test('simple operations', () => {
		const doc = sineSong(), smp = doc.snd.Samples[1], original = points(doc);
		assert.equal(Math.max(...original), 16383);
		edit(doc, () => S.normalizeSample(doc, 1));
		assert.equal(Math.max(...points(doc)), 32766);
		edit(doc, () => S.reverseSample(doc, 1, { start: 10, end: 20 }));
		edit(doc, () => S.invertSample(doc, 1));
		edit(doc, () => S.unsignSample(doc, 1));
		edit(doc, () => S.silenceSample(doc, 1, { start: 100, end: 200 }));
		edit(doc, () => S.amplifySample(doc, 1, { factor: 0.5, fadeOut: 0 }));
		S.drawSample(doc, 1, 0, [2000, 0.5], [5000, 0.5]);
		edit(doc, () => S.removeDCOffset(doc, 1));
		edit(doc, () => S.setLoop(doc, 1, { start: 640, end: 1280 }));
		edit(doc, () => S.setCuePoint(doc, 1, 0, 1000));
		edit(doc, () => S.removeRange(doc, 1, { start: 0, end: 100 }));
		assert.deepEqual([smp.nLength, smp.nLoopStart, smp.nLoopEnd, smp.cues[0]], [6300, 540, 1180, 900]);
		edit(doc, () => S.insertSilence(doc, 1, 100));
		assert.deepEqual([smp.nLength, smp.nLoopStart, smp.nLoopEnd, smp.cues[0]], [6400, 640, 1280, 1000]);
		edit(doc, () => S.crossfadeLoop(doc, 1, { length: 200 }));
		edit(doc, () => S.setLoop(doc, 1, { pingpong: true }));
		edit(doc, () => S.unrollPingPongLoop(doc, 1));
		assert.equal(smp.uFlags & D.CHN_PINGPONGLOOP, 0);
		edit(doc, () => S.swapLoops(doc, 1));
		S.swapLoops(doc, 1);
		edit(doc, () => S.trimToLoopEnd(doc, 1));
		edit(doc, () => S.trimSample(doc, 1, { start: 50, end: 150 }));
		assert.equal(smp.nLength, 100);
		edit(doc, () => S.resizeSample(doc, 1, 200));
		edit(doc, () => S.drawSample(doc, 1, 0, [0, 0], [10, 1]));
		assert.equal(points(doc)[10], 32767);
		edit(doc, () => S.setBitDepth(doc, 1, 8));
		assert.equal(points(doc)[10], 127);
		edit(doc, () => S.setSampleProperties(doc, 1, { nVolume: 128, nGlobalVol: 32 }));
		while(doc.undo()) { /* everything */ }
		assert.equal(smp.nLength, 0);
	});

	test('stereo', () => {
		const doc = sineSong(), original = points(doc), smp = doc.snd.Samples[1];
		edit(doc, () => S.convertToStereo(doc, 1));
		edit(doc, () => S.amplifySample(doc, 1, { factor: 0.5 }, { start: 0, end: smp.nLength, channel: 1 }));
		assert.deepEqual(points(doc).filter((_, i) => i % 2 === 0), original);
		edit(doc, () => S.changeStereoSeparation(doc, 1, 50));
		doc.undo();
		const right = edit(doc, () => S.splitStereo(doc, 1));
		assert.deepEqual(points(doc), original);
		assert.equal(Math.max(...points(doc, right)), 8192);
		edit(doc, () => S.convertToStereo(doc, 1));
		edit(doc, () => S.convertToMono(doc, 1));
		assert.deepEqual(points(doc), original);
	});

	test('extract, slice and paste', () => {
		const doc = sineSong(), original = points(doc);
		const index = edit(doc, () => S.extractSample(doc, 1, { start: 64, end: 128 }));
		assert.deepEqual(points(doc, index), original.slice(64, 128));
		const slices = edit(doc, () => S.sliceSample(doc, 1, S.gridPoints(6400, 1600)));
		assert.deepEqual(slices.flatMap(i => points(doc, i)).length + (slices.includes(1) ? 0 : 1600), 6400);
		doc.undo();
		const part = S.copySelection(doc, 1, { start: 16, end: 32 });
		edit(doc, () => S.pasteSample(doc, 1, part, { start: 0, end: 0 }, { mode: 'insert' }));
		assert.deepEqual(points(doc), [...original.slice(16, 32), ...original]);
		edit(doc, () => S.pasteSample(doc, 1, part, { start: 16, end: 32 }, { mode: 'mix' }));
		assert.equal(points(doc)[16 + 8], Math.max(-32768, Math.min(32767, original[8] + original[24])));
		edit(doc, () => S.pasteSample(doc, 1, part));
		assert.deepEqual(points(doc), original.slice(16, 32));
	});

	test('resampling and stretching', () => {
		for(const mode of ['best', 'nearest', 'linear', 'cubic', 'sinc', 'sincLowpass'] as const) {
			const doc = sineSong(), smp = doc.snd.Samples[1];
			doc.insertInstrument({ sample: 1 });
			setCells(doc, 0, ['C-501...O10', '...........']);
			edit(doc, () => S.resampleSample(doc, 1, 33488, { mode, updateOffsets: true, updateNotes: true }));
			assert.equal(smp.nLength, 12800);
			assert.equal(zeroCrossings(points(doc)), 99, mode);
			assert.ok(Math.abs(Math.max(...points(doc).slice(200, -200)) - 16384) < 200, mode);
			assert.equal(doc.getPattern(0).get(0, 0).param, 0x20);
		}
		// The upper half of the spectrum disappears when halving the sample rate.
		const doc = sineSong();
		generateSample(doc, 1, { expression: 'sin(x * _pi * 0.8)', length: 4000, rate: 44100 });
		S.resampleSample(doc, 1, 22050);
		assert.ok(Math.max(...points(doc).slice(200, -200).map(Math.abs)) < 100);

		const stretched = sineSong();
		edit(stretched, () => stretchSample(stretched, 1, { stretch: 2 }));
		assert.ok(Math.abs(stretched.snd.Samples[1].nLength - 12800) <= 1);
		assert.ok(Math.abs(zeroCrossings(points(stretched)) - 200) < 20);
	});

	test('autotune', () => {
		// 16744 Hz / 64 is a slightly wrong C.
		const doc = sineSong('it', 32000, 17000);
		const pitch = detectSamplePitch(doc, 1)!;
		assert.ok(Math.abs(pitch - 17000 / 64) < 2);
		edit(doc, () => autotuneSample(doc, 1));
		assert.ok(Math.abs(doc.snd.Samples[1].nC5Speed - 16744) < 40);
	});

	test('sample generator', () => {
		const doc = sineSong();
		for(const { expression, name } of SAMPLE_PRESETS) {
			assert.equal(checkExpression(expression), null, name);
			generateSample(doc, 1, { expression, length: 1000, rate: 8363, random: () => 0.5 });
		}
		generateSample(doc, 1, { expression: 'x < 2 ? -0.25 : 2^-1 * (1 + 0) - 0 * 3', length: 4, rate: 8363, clipping: 'clip' });
		assert.deepEqual(points(doc), [-8191, -8191, 16383, 16383]);
		for(const wrong of ['', 'sin(', 'foo', '1 +', 'min()', 'constructor', '1 2']) assert.notEqual(checkExpression(wrong), null, wrong);
	});

	test('sample files', () => {
		for(const stereo of [false, true]) {
			for(const bits of [8, 16] as const) {
				const doc = sineSong(), smp = doc.snd.Samples[1];
				if(stereo) {
					S.convertToStereo(doc, 1);
					S.amplifySample(doc, 1, { factor: 0.5 }, { start: 0, end: smp.nLength, channel: 1 });
				}
				S.setBitDepth(doc, 1, bits);
				S.removeRange(doc, 1, { start: 0, end: 1 });
				S.setLoop(doc, 1, { start: 100, end: 200, pingpong: true });
				S.setSampleProperties(doc, 1, { name: 'Sine', nVolume: 128, nGlobalVol: 50 });
				for(const format of ['wav', 'iff', 'its', 's3i', 'raw'] as const) {
					for(const compress of format === 'its' ? [false, true] : [false]) {
						const data = exportSample(doc, 1, format, { compress }), label = `${format} ${bits} ${stereo}`;
						const file = format === 'raw' ? readRawSample(data, { bits, stereo, interleaved: true, encoding: 'signed' }, { rate: 16744 }) : readSampleFile(data);
						assert.ok(file, label);
						const target = SongDocument.create('mptm');
						target.insertSample();
						edit(target, () => importSample(target, 1, file));
						const result = target.snd.Samples[1];
						assert.deepEqual(points(target), points(doc), label);
						assert.equal(result.nC5Speed, 16744, label);
						if(format === 'raw') continue;
						assert.equal(result.name, 'Sine', label);
						assert.equal(result.nVolume, 128, label);
						assert.deepEqual([result.nLoopStart, result.nLoopEnd], [100, 200], label);
						if(format === 'wav' || format === 'its') assert.deepEqual([result.uFlags & D.CHN_PINGPONGLOOP, result.nGlobalVol], [D.CHN_PINGPONGLOOP, 50], label);
					}
				}
			}
		}
	});
	test('sustain loops, cue points and vibrato in WAV files', () => {
		const doc = sineSong(), smp = doc.snd.Samples[1];
		S.setLoop(doc, 1, { enabled: false });
		S.setLoop(doc, 1, { start: 10, end: 20, enabled: true }, true);
		S.setCuePoint(doc, 1, 0, 1234);
		S.setSampleProperties(doc, 1, { name: 'B\xF6se', nVibDepth: 5, nVibRate: 6, nVibSweep: 7 });
		const loaded = readSampleFile(exportSample(doc, 1, 'wav'))!.Samples[1];
		for(const key of ['name', 'nSustainStart', 'nSustainEnd', 'nVibDepth', 'nVibRate', 'nVibSweep'] as const) assert.equal(loaded[key], smp[key], key);
		assert.equal(loaded.uFlags & (D.CHN_LOOP | D.CHN_SUSTAINLOOP), D.CHN_SUSTAINLOOP);
		assert.equal(loaded.cues[0], 1234);
	});
});

suite('instruments', () => {
	test('envelopes', () => {
		const doc = sineSong('it');
		doc.insertInstrument({ sample: 1 });
		const env = (): number[][] => getEnvelope(doc, 1, 'volume').nodes.map(({ tick, value }) => [tick, value]);
		edit(doc, () => enableEnvelope(doc, 1, 'volume', true));
		edit(doc, () => insertEnvelopePoint(doc, 1, 'volume', 20, 10));
		const point = edit(doc, () => insertEnvelopePoint(doc, 1, 'volume', 30, 50));
		assert.deepEqual(env()[point], [30, 50]);
		edit(doc, () => moveEnvelopePoint(doc, 1, 'volume', point, { tick: 40, value: 60 }));
		assert.deepEqual(env()[point], [40, 60]);
		const text = envelopeToText(getEnvelope(doc, 1, 'volume')), before = env();
		edit(doc, () => scaleEnvelope(doc, 1, 'volume', { ticks: 2 }));
		assert.equal(env()[point][0], 80);
		edit(doc, () => pasteEnvelope(doc, 1, 'volume', text));
		assert.deepEqual(env(), before);
		edit(doc, () => removeEnvelopePoint(doc, 1, 'volume', point));
		assert.equal(env().length, before.length - 1);
	});

	test('OPL patches', () => {
		const doc = SongDocument.create('mptm'), index = doc.insertSample();
		edit(doc, () => createOPLSample(doc, index));
		const data = Uint8Array.of(0x21, 0xF3, 0x5A, 0x95, 0xF1, 0x7E, 0x24, 0xB6, 3, 6, 0x0B, 0);
		assert.deepEqual(encodeOPLPatch(decodeOPLPatch(data)), data);
		edit(doc, () => setOPLPatch(doc, index, { feedback: 5, carrier: { attack: 3 } }));
		assert.equal(decodeOPLPatch(doc.snd.Samples[index].adlib).carrier.attack, 3);
		for(const format of ['its', 's3i'] as const) assert.deepEqual(readSampleFile(exportSample(doc, index, format))!.Samples[1].adlib, doc.snd.Samples[index].adlib, format);
		assert.throws(() => exportSample(doc, index, 'wav'), EditError);
	});

	test('instrument files', () => {
		for(const format of ['xm', 'it', 'mptm'] as const) {
			const doc = sineSong(format);
			const second = S.extractSample(doc, 1, { start: 0, end: 333 }), index = doc.insertInstrument({ sample: 1 });
			doc.edit('Test', `instrument:${index}`, () => {
				const ins = doc.snd.Instruments[index]!;
				ins.name = 'Test';
				ins.nFadeOut = 1024;
				ins.Keyboard.fill(second, 70, 120);
			});
			enableEnvelope(doc, index, 'volume', true);
			insertEnvelopePoint(doc, index, 'volume', 20, 10);
			for(const file of ['xi', 'iti'] as const) {
				for(const compress of file === 'iti' ? [false, true] : [false]) {
					const data = exportInstrument(doc, index, file, { compress }), label = `${format} ${file}`;
					assert.ok(isInstrumentFile(data));
					const target = SongDocument.create(format), source = readInstrumentFile(data);
					assert.ok(source, label);
					edit(target, () => importInstrument(target, 0, source));
					const ins = target.snd.Instruments[target.snd.m_nInstruments]!, original = doc.snd.Instruments[index]!;
					assert.deepEqual([ins.name, ins.nFadeOut], ['Test', 1024], label);
					assert.deepEqual(ins.VolEnv.nodes, original.VolEnv.nodes, label);
					assert.deepEqual(points(target, ins.Keyboard[60]), points(doc), label);
					assert.deepEqual(points(target, ins.Keyboard[75]), points(doc, second), label);
					const [a, b] = [target.snd.Samples[ins.Keyboard[60]], doc.snd.Samples[1]];
					assert.ok(Math.abs(S.sampleRate(target.snd, a) / S.sampleRate(doc.snd, b) - 1) < 0.002, label);
					assert.deepEqual(points(doc), S.waveform(readSampleFile(data)!.Samples[1]) && [...S.waveform(readSampleFile(data)!.Samples[1])], label);
					// Replacing the instrument uses the same samples again.
					const { m_nSamples } = target.snd;
					importInstrument(target, target.snd.m_nInstruments, source);
					assert.equal(target.snd.m_nSamples, m_nSamples, label);
				}
			}
		}
	});

	test('Gravis patches', () => {
		const data = new Uint8Array(129 + 63 + 47 + 96 + 200), view = new DataView(data.buffer);
		const str = (pos: number, text: string): void => { for(let i = 0; i < text.length; i++) data[pos + i] = text.charCodeAt(i); };
		str(0, 'GF1PATCH110\0ID#000002\0');
		data[82] = 1;
		view.setUint16(85, 1, true);
		str(131, 'Piano');
		data[129 + 63 + 6] = 1;
		const smp = 129 + 63 + 47;
		str(smp, 'Wave');
		view.setUint32(smp + 8, 200, true);
		view.setUint32(smp + 12, 20, true);
		view.setUint32(smp + 16, 120, true);
		view.setUint16(smp + 20, 22050, true);
		view.setUint32(smp + 30, 261625, true);
		data[smp + 36] = 7;
		data[smp + 55] = 1 | 4;
		view.setUint16(smp + 58, 1024, true);
		for(let i = 0; i < 100; i++) view.setInt16(smp + 96 + i * 2, i * 100, true);
		const snd = readInstrumentFile(data)!;
		assert.deepEqual([snd.Instruments[1]!.name, snd.Samples[1].name, snd.Samples[1].nLength, snd.Samples[1].nLoopStart, snd.Samples[1].nLoopEnd], ['Piano', 'Wave', 100, 10, 60]);
		assert.equal(S.waveform(snd.Samples[1])[99], 9900);
		assert.ok(snd.Instruments[1]!.Keyboard.subarray(0, 120).every(s => s === 1));
	});

	test('SFZ instruments', () => {
		const doc = sineSong(), wav = exportSample(doc, 1, 'wav');
		const files: Record<string, Uint8Array> = { 'sounds/my piano.wav': wav, 'more.sfz': new TextEncoder().encode('<region> sample=*saw lokey=c5 hikey=127\n#include "more.sfz"') };
		const text = `// Comment
			/* another
			one */ <control> default_path=sounds\\
			#define $REL 0.5
			<global> global_label=My Piano
			<group> ampeg_attack=0.2 ampeg_sustain=50 ampeg_release=$REL
			<region> sample=my piano.wav region_label=Piano 1 lokey=0 hikey=b4 pitch_keycenter=c4 tune=10 loop_mode=loop_continuous loop_start=64 loop_end=127 volume=-6
			#include "more.sfz"`;
		const data = new TextEncoder().encode(text);
		assert.ok(isInstrumentFile(data));
		const snd = readInstrumentFile(data, { loadFile: path => files[path] ?? null })!, ins = snd.Instruments[1]!;
		assert.equal(ins.name, 'My Piano');
		assert.equal(snd.m_nSamples, 2);
		assert.deepEqual([ins.Keyboard[60], ins.Keyboard[71], ins.Keyboard[72]], [1, 1, 2]);
		const [, a, b] = snd.Samples;
		assert.deepEqual([a.name, a.nLength, a.nLoopStart, a.nLoopEnd, a.nGlobalVol], ['Piano 1', 6400, 64, 128, 32]);
		assert.equal(b.nLength, 256);
		assert.ok(ins.VolEnv.dwFlags & D.ENV_ENABLED);
		edit(doc, () => importInstrument(doc, 0, snd));
		assert.equal(readInstrumentFile(new TextEncoder().encode('Hello = World')), null);
	});
});

suite('songs', () => {
	test('cleanup does not change the sound', () => {
		for(const name of ['test.mod', 'random2.s3m', 'random3.xm', 'random3.it']) {
			const doc = load(name), options = { sampleRate: 11025, maxSeconds: 5 }, before = renderSong(doc.snd, options);
			assert.ok(before.length);
			cleanupSong(doc, CLEANUP_PRESETS.song);
			assert.ok(Buffer.from(renderSong(doc.snd, options).buffer).equals(Buffer.from(before.buffer)), name);
			const state = fingerprint(doc);
			while(doc.undo()) { /* everything */ }
			assert.deepEqual(fingerprint(doc), fingerprint(load(name)), name);
			while(doc.redo()) { /* everything */ }
			assert.deepEqual(fingerprint(doc), state, name);
		}
		const doc = load('random3.it');
		cleanupSong(doc, CLEANUP_PRESETS.compo);
		assert.ok(new Module(doc.save()));
	});

	test('rendering', () => {
		const doc = sineSong('it');
		setCells(doc, 0, ['C-501......', '...........']);
		setCells(doc, 1, ['E-501......', '...........']);
		const options = { sampleRate: 16000, maxSeconds: 1 }, before = fingerprint(doc);
		const all = renderSong(doc.snd, options), parts = renderableParts(doc, 'channel');
		assert.deepEqual(parts.map(p => p.index), [0, 1]);
		const [a, b] = parts.map(({ index }) => renderSong(doc.snd, { ...options, channel: index }));
		assert.ok(all.some(v => Math.abs(v) > 0.01));
		all.forEach((v, i) => assert.ok(Math.abs(v - a[i] - b[i]) < 1e-3));
		assert.deepEqual(fingerprint(doc), before);
		const wav = readSampleFile(renderWav(doc.snd, { ...options, format: 'int16' }))!;
		assert.deepEqual([wav.Samples[1].nLength, wav.Samples[1].nC5Speed, wav.Samples[1].numChannels], [all.length / 2, 16000, 2]);
		edit(doc, () => renderToSample(doc, options));
		assert.ok(analyzeSampleUsage(doc.snd).playedLength[1] > 0);
	});

	test('MIDI export', () => {
		const doc = sineSong('it');
		setCells(doc, 0, ['C-501......', '...........', 'E-501......', '===........']);
		const midi = exportMidi(doc.snd);
		assert.equal(String.fromCharCode(...midi.subarray(0, 4)), 'MThd');
		const { soundFile } = new Module(midi), notes = soundFile.Patterns.flatMap(p => (p ? Array.from({ length: p.numRows }, (_, row) => Array.from({ length: p.numChannels }, (__, c) => p.get(row, c).note)).flat() : []));
		assert.deepEqual(notes.filter(n => n && n <= D.NOTE_MAX), [D.NOTE_MIDDLEC, D.NOTE_MIDDLEC + 4]);
	});
});
