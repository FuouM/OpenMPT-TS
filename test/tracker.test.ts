// Settings and dialogs of the tracker: keys, chords, macros, tunings, swing, compatibility, preview and playback modes.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { suite, test } from 'node:test';
import * as D from '../src/defs.ts';
import * as E from '../src/editor/index.ts';
import { Module } from '../src/module.ts';
import type { LFOPlugin } from '../src/plugins/lfo.ts';
import { PLUGINS, type PluginType } from '../src/plugins/manager.ts';
import { SWING_UNITY } from '../src/temposwing.ts';
import { createTuning12TET, Tuning } from '../src/tuning.ts';

const { SongDocument, PatternEntry, KeyBindings, EditError } = E;
const fixture = (name: string): Uint8Array => readFileSync(new URL(`fixtures/${name}`, import.meta.url));
const near = (a: number, b: number, epsilon = 1e-4): void => assert.ok(Math.abs(a - b) < epsilon, `${a} != ${b}`);

/** Runs an edit and verifies that undo and redo restore the saved file. */
function edit<T>(doc: E.SongDocument, fn: () => T, description?: string): T {
	const before = Buffer.from(doc.save()), result = fn(), after = Buffer.from(doc.save());
	assert.ok(!after.equals(before), 'the edit had no effect');
	if(description) assert.equal(doc.history.undoName(), description);
	doc.undo();
	assert.ok(Buffer.from(doc.save()).equals(before), 'undo');
	doc.redo();
	assert.ok(Buffer.from(doc.save()).equals(after), 'redo');
	return result;
}
const plugin = (name: string): PluginType => PLUGINS.find(t => t.name === name)!;
/** Song with a looped sample and one note per row */
function song(rows = 4): E.SongDocument {
	const doc = SongDocument.create('mptm', 4);
	E.generateSample(doc, 1, { expression: E.SAMPLE_PRESETS[0].expression, length: 4000, rate: 8000 });
	doc.resizePattern(0, 16);
	const entry = new PatternEntry(doc);
	for(let row = 0; row < rows; row++) entry.note({ pattern: 0, row, channel: row % 4 }, D.NOTE_MIDDLEC + row, { instr: 1 });
	return doc;
}

suite('keyboard shortcuts', () => {
	const press = (code: string, key: string, modifiers = ''): E.KeyPress => ({ code, key, ctrlKey: modifiers.includes('c'), altKey: modifiers.includes('a'), shiftKey: modifiers.includes('s'), metaKey: false });
	const create = (): E.KeyBindings => {
		const keys = new KeyBindings();
		keys.add({ undo: { label: 'Undo', group: 'Edit', keys: ['Ctrl+Z'] }, up: { label: 'Up', group: 'Pattern', page: 'pattern', keys: ['ArrowUp'] }, zoom: { label: 'Zoom', group: 'Sample', page: 'samples', keys: ['ArrowUp'] } });
		keys.add(E.noteCommands(E.KEYBOARD_LAYOUTS.rows));
		return keys;
	};

	test('names of keys', () => {
		assert.equal(E.keyName(press('KeyZ', 'y', 'c')), 'Ctrl+Y');
		assert.equal(E.keyName(press('Digit5', '%', 'cs')), 'Ctrl+Shift+5');
		assert.equal(E.keyName(press('NumpadAdd', '+')), 'Num+');
		assert.equal(E.keyName(press('KeyQ', 'й')), 'Q');
		assert.equal(E.noteKeyName(press('KeyZ', 'y', 's')), 'Shift+KeyZ');
		assert.ok(E.isModifier({ key: 'Control' }) && !E.isModifier({ key: 'c' }));
	});
	test('finding, changing and resetting', () => {
		const keys = create();
		let changes = 0;
		keys.onChange = () => { changes++; };
		assert.equal(keys.find('ArrowUp', 'pattern'), 'up');
		assert.equal(keys.find('ArrowUp', 'samples'), 'zoom');
		assert.equal(keys.find('ArrowUp'), undefined);
		assert.equal(keys.find('Ctrl+Z', 'pattern'), 'undo');
		assert.equal(keys.find('KeyW', E.NOTES), 'note.1');
		assert.equal(keys.find('Ctrl+Z', E.NOTES), undefined);
		keys.set('up', ['Alt+U']);
		assert.deepEqual([keys.find('Alt+U', 'pattern'), keys.find('ArrowUp', 'pattern')], ['up', undefined]);
		assert.ok(keys.isChanged('up'));
		keys.set('up', ['ArrowUp']);
		assert.ok(!keys.hasChanges, 'the default is not a change');
		keys.unassign('undo', 'Ctrl+Z');
		assert.deepEqual(keys.keys('undo'), []);
		keys.reset();
		assert.deepEqual(keys.keys('undo'), ['Ctrl+Z']);
		assert.equal(changes, 4);
	});
	test('conflicts', () => {
		const keys = create();
		assert.equal(keys.allConflicts().size, 0);
		assert.deepEqual(keys.conflicts('up', 'Ctrl+Z'), ['undo']);
		assert.deepEqual(keys.conflicts('undo', 'ArrowUp'), ['up', 'zoom']);
		assert.deepEqual(keys.conflicts('undo', 'Q'), ['note.0']);
		assert.deepEqual(keys.conflicts('note.0', 'Minus'), ['note.pcs']);
		keys.assign('up', 'Ctrl+Z', true);
		assert.deepEqual([keys.keys('up'), keys.keys('undo')], [['ArrowUp', 'Ctrl+Z'], []]);
		keys.assign('undo', 'Q', true);
		assert.deepEqual(keys.keys('note.0'), []);
		keys.assign('up', 'Q');
		assert.deepEqual([...keys.allConflicts()], [['undo', ['up']], ['up', ['undo']]]);
	});
	test('files', () => {
		const keys = create(), other = create();
		keys.set('undo', ['F2', 'Ctrl+Z']);
		keys.set('note.0', ['KeyA']);
		assert.equal(other.import(JSON.parse(JSON.stringify(keys.export()))), 0);
		assert.deepEqual([other.keys('undo'), other.keys('note.0')], [['F2', 'Ctrl+Z'], ['KeyA']]);
		assert.equal(other.import({ ...keys.export(), keys: { undo: [5], nothing: ['A'], up: [] } }), 2);
		assert.deepEqual([other.keys('undo'), other.keys('up')], [['Ctrl+Z'], []]);
		for(const data of [null, 5, {}, { format: 'openmpt-ts-keys' }]) assert.throws(() => other.import(data), /does not contain/);
	});
});

suite('chords and split keyboard', () => {
	test('notes of chords', () => {
		const doc = SongDocument.create('mptm', 4), entry = new PatternEntry(doc), chords = E.defaultChords(), C5 = D.NOTE_MIDDLEC;
		assert.equal(chords.length, E.NUM_CHORDS);
		// Major chords for the first octave, minor chords for the second one
		assert.deepEqual(entry.chordNotes(chords[0], C5, 0, C5), [C5, C5 + 4, C5 + 7, C5 + 10]);
		assert.deepEqual(entry.chordNotes(chords[2], C5 + 2, 0, C5), [C5 + 2, C5 + 6, C5 + 9, C5 + 12]);
		assert.deepEqual(entry.chordNotes(chords[12], C5 + 12, 0, C5), [C5 + 12, C5 + 15, C5 + 19, C5 + 22]);
		const relative: E.Chord = { key: 'relative', notes: [3, 7] };
		assert.deepEqual(entry.chordNotes(relative, C5, 70), [70, 73, 77]);
		assert.deepEqual(entry.chordNotes(relative, C5, D.NOTE_KEYOFF), [C5, C5 + 3, C5 + 7]);
		edit(doc, () => entry.chord({ pattern: 0, row: 0, channel: 2 }, [C5, C5 + 4, C5 + 7], 1), 'Chord Entry');
		assert.deepEqual([0, 1, 2, 3].map(chn => doc.getPattern(0).get(0, chn).note), [0, 0, C5, C5 + 4]);
	});
	test('changing and storing chords', () => {
		let chord: E.Chord = { key: 0, notes: [7] };
		for(const note of [4, -5, 9, 50]) chord = E.toggleChordNote(chord, note);
		assert.deepEqual(chord.notes, [-5, 4, 7]);
		assert.deepEqual(E.toggleChordNote(chord, 4).notes, [-5, 7]);
		const parsed = E.parseChords([{ key: 'relative', notes: [1, 100, 'x', 2] }, { key: 99, notes: [] }, null]);
		assert.deepEqual(parsed[0], { key: 'relative', notes: [1, 2] });
		assert.deepEqual(parsed.slice(1), E.defaultChords().slice(1));
		assert.deepEqual(E.parseChords('nonsense'), E.defaultChords());
	});
	test('split keyboard', () => {
		const doc = SongDocument.create('it', 4), split = { ...E.defaultSplit(), note: 60, octaves: -1, instr: 5, volume: 40 };
		assert.deepEqual(E.splitNote(doc, split, 60, 1, 64), { note: 48, instr: 5, volume: 40 });
		assert.deepEqual(E.splitNote(doc, split, 61, 1, 64), { note: 61, instr: 1, volume: 64 });
		assert.deepEqual(E.splitNote(doc, { ...split, octaves: -9, instr: 0, volume: 0 }, 60, 1), { note: doc.specs.noteMin, instr: 1, volume: undefined });
		assert.deepEqual(E.splitNote(doc, E.defaultSplit(), 5, 1), { note: 5, instr: 1, volume: undefined });
		assert.deepEqual(E.parseSplit({ note: 50, octaves: 40, instr: 'x' }), { note: 50, octaves: 9, instr: 0, volume: 0 });
	});
});

suite('song settings', () => {
	test('macros', () => {
		const doc = SongDocument.create('mptm'), { m_MidiCfg: config } = doc.snd;
		doc.setPlugin(0, plugin('Echo'));
		edit(doc, () => E.setParameteredMacro(doc, 1, 'pluginParameter', 2), 'Change Macros');
		assert.equal(config.SFx[1], 'F0F082z');
		assert.deepEqual(E.macroTargets(doc.snd, 1), [{ plugin: 0, name: doc.snd.m_plugins[0]!.getParameterName(2) }]);
		assert.match(E.describeMacro(doc.snd, 1), /^Param 2: \w/);
		E.setParameteredMacro(doc, 2, 'midiCC', 39);
		assert.equal(E.describeMacro(doc.snd, 2), 'MIDI CC 39: Volume (Fine)');
		edit(doc, () => E.setFixedMacros(doc, 'cutoff'));
		assert.equal(E.fixedMacroType(config), 'cutoff');
		edit(doc, () => E.setMacros(doc, { parametered: { 3: '9c n v 80 c n 00' }, fixed: { 127: 'F0F07F' } }));
		assert.deepEqual([E.parameteredMacroType(config, 3).kind, E.fixedMacroType(config), config.Zxx[127]], ['custom', 'custom', 'F0F07F']);
		assert.deepEqual(new Module(doc.save()).soundFile.m_MidiCfg.SFx.slice(0, 4), config.SFx.slice(0, 4));
		edit(doc, () => E.resetMacros(doc));
		assert.ok(config.isDefault());

		assert.equal(E.checkMacro('F0F000z'), null);
		assert.match(E.checkMacro('f0')!, /uppercase/);
		assert.match(E.checkMacro('F0?')!, /not allowed/);
		assert.match(E.checkMacro('0'.repeat(32))!, /31 characters/);
		for(const changes of [{ parametered: { 16: '' } }, { fixed: { 128: '' } }, { fixed: { 0: 'Q' } }] as E.MacroChanges[]) assert.throws(() => E.setMacros(doc, changes), EditError);
		assert.throws(() => E.setMacros(SongDocument.create('mod'), {}), /MOD/);
	});

	test('tempo swing', () => {
		const doc = SongDocument.create('mptm');
		doc.setSongProperties({ tempoMode: D.TempoMode.Modern });
		assert.deepEqual(E.getTempoSwing(doc), [1, 1, 1, 1]);
		edit(doc, () => E.setTempoSwing(doc, [1.5, 1, 1.5, 1]));
		E.getTempoSwing(doc).forEach((v, i) => near(v, i % 2 ? 0.8 : 1.2));
		assert.equal(doc.snd.m_tempoSwing.reduce((a, b) => a + b), SWING_UNITY * 4);
		assert.deepEqual(new Module(doc.save()).soundFile.m_tempoSwing, doc.snd.m_tempoSwing);
		edit(doc, () => E.setTempoSwing(doc, [1, 1, 1, 1], 0));
		assert.deepEqual([doc.getPattern(0).tempoSwing.length, doc.getPattern(0).rowsPerBeat], [4, 4]);
		assert.deepEqual(E.getTempoSwing(doc, 0), [1, 1, 1, 1]);
		// The same as in the song
		edit(doc, () => E.setTempoSwing(doc, E.getTempoSwing(doc), 0));
		assert.equal(doc.getPattern(0).tempoSwing.length, 0);
		edit(doc, () => E.setTempoSwing(doc, [2, 2, 2, 2]));
		assert.equal(doc.snd.m_tempoSwing.length, 0);
		assert.throws(() => E.setTempoSwing(SongDocument.create('it'), [1.5, 1, 1, 1]), EditError);
	});

	test('compatibility settings', () => {
		for(const type of ['mod', 's3m', 'xm', 'it', 'mptm'] as const) {
			const doc = SongDocument.create(type), list = E.playBehaviours(doc);
			assert.ok(list.length > 3 && list.every(b => b.isSupported && b.description), type);
			if(type === 'mod' || type === 's3m') continue;
			const { index, enabled } = list.find(b => b.isDefault)!;
			edit(doc, () => doc.setSongProperties({ playBehaviour: { [index]: !enabled } }));
			const changed = E.playBehaviours(doc).find(b => b.index === index)!;
			assert.deepEqual([changed.enabled, changed.isDefault], [!enabled, false]);
			edit(doc, () => doc.setSongProperties({ playBehaviour: E.defaultPlayBehaviours(doc) }));
			assert.ok(E.playBehaviours(doc).every(b => b.isDefault));
		}
		const text = (type: 'it' | 'xm'): string => E.playBehaviours(SongDocument.create(type)).find(b => b.index === D.kITFT2DontResetNoteOffOnPorta)!.description;
		assert.notEqual(text('it'), text('xm'));
	});

	test('channel colours', () => {
		// This file contains colours.
		const doc = SongDocument.load(fixture('test.xm'));
		assert.deepEqual(doc.snd.ChnSettings.map(c => c.color), [0xA8A8FF, 0x7BFEFF]);
		assert.deepEqual(new Module(doc.save()).soundFile.ChnSettings.map(c => c.color), [0xA8A8FF, 0x7BFEFF]);
		edit(doc, () => doc.setChannelProperties(0, { color: null }));
		assert.deepEqual(new Module(doc.save()).soundFile.ChnSettings.map(c => c.color), [undefined, 0x7BFEFF]);

		const other = SongDocument.create('it'), before = Buffer.from(other.save());
		assert.ok(!before.includes('CCOL'));
		edit(other, () => other.setChannelProperties(1, { color: 0x123456 }));
		assert.ok(Buffer.from(other.save()).includes('CCOL'));
		other.setChannelProperties(1, { color: null });
		assert.ok(Buffer.from(other.save()).equals(before), 'files without colours do not change');
	});

	test('muting notifies the listeners', () => {
		const doc = SongDocument.create('mptm'), calls: string[] = [];
		doc.onChange(parts => calls.push(parts.join()));
		doc.muteChannel(1, true);
		doc.soloChannel(2);
		assert.ok(!doc.isChannelMuted(2) && doc.isChannelMuted(1));
		doc.muteChannels(() => false);
		assert.ok(!doc.isChannelMuted(0));
		assert.deepEqual([...new Set(calls)], ['channels']);
		assert.equal(calls.length, 3);
	});
});

suite('tunings', () => {
	const scl = (text: string, name = 'test.scl'): Tuning => E.importTunings(new TextEncoder().encode(text), name)[0];

	test('creating, changing and assigning', () => {
		const doc = SongDocument.create('mptm');
		doc.insertInstrument();
		const [first] = edit(doc, () => E.addTunings(doc, [E.createTuning('groupGeometric', 'Mine')]), 'Add Tuning');
		assert.equal(E.addTunings(doc, [E.createTuning('geometric', 'Mine')])[0].name, 'Mine (2)');
		edit(doc, () => E.assignTuning(doc, 1, first));
		assert.deepEqual(E.instrumentsWithTuning(doc, first), [1]);
		const changed = edit(doc, () => E.editTuning(doc, first, t => { t.SetNoteName(0, 'Do'); return t.SetRatio(2, 9 / 8); }), 'Change Tuning');
		assert.notEqual(changed, first);
		assert.equal(doc.snd.Instruments[1]!.pTuning, changed);
		near(changed.GetRatio(14), 9 / 4);
		near(first.GetRatio(2), 2 ** (2 / 12));
		assert.equal(new Module(doc.save()).soundFile.Instruments[1]!.pTuning!.GetNoteName(0), 'Do5');
		assert.equal(E.editTuning(doc, changed, () => {}), changed, 'nothing changed');
		assert.throws(() => E.editTuning(doc, first, () => {}), /anymore/);
		assert.throws(() => E.editTuning(doc, changed, t => t.ChangeGroupsize(0)), /Invalid/);
		assert.equal(E.editTuning(doc, changed, t => { t.name = 'Mine (2)'; }).name, 'Mine (2) (2)');
		edit(doc, () => E.removeTuning(doc, doc.snd.m_tunings.tunings[0]), 'Remove Tuning');
		assert.deepEqual([doc.snd.m_tunings.tunings.length, doc.snd.Instruments[1]!.pTuning], [1, null]);
		assert.throws(() => E.addTunings(SongDocument.create('it'), [first]), /IT/);
		assert.deepEqual((['groupGeometric', 'geometric', 'general'] as const).map(kind => E.tuningKind(E.createTuning(kind))), ['groupGeometric', 'geometric', 'general']);
	});

	test('tuning files', () => {
		const tuning = createTuning12TET('Größe');
		const [loaded] = E.importTunings(E.exportTuning(tuning), 'a.tun');
		assert.ok(loaded.equals(tuning));
		const doc = SongDocument.create('mptm');
		E.addTunings(doc, [tuning, E.createTuning('general', 'Free')]);
		assert.deepEqual(E.importTunings(E.exportTuningCollection(doc, 'All'), 'a.tc').map(t => t.name), ['Größe', 'Free']);
		assert.throws(() => E.importTunings(new Uint8Array(20), 'a.tun'), /not a tuning file/);
		assert.throws(() => E.importTunings(E.exportTuning(tuning).subarray(0, 40), 'a.tun'), /damaged/);
	});

	test('Scala files', () => {
		const text = '! meanquar.scl\r\n!\r\n1/4-comma meantone scale. Pietro Aaron\r\n 5\r\n!\r\n 76.04900\r\n 193.15686 cents\r\n 5/4 ! third\r\n 3/2\r\n 2 octave\r\n';
		const tuning = scl(text);
		assert.equal(tuning.name, '1/4-comma meantone scale. Pietro Aaron');
		assert.deepEqual([tuning.GetGroupSize(), tuning.GetGroupRatio(), tuning.GetRatio(3), tuning.GetRatio(4)], [5, 2, 1.25, 1.5]);
		near(E.ratioToCents(tuning.GetRatio(2)), 193.15686, 1e-3);
		assert.deepEqual([tuning.GetNoteName(0), tuning.GetNoteName(3, false)], ['octave5', 'third']);

		// Twelve notes without names get the usual ones
		const regular = Array.from({ length: 12 }, (_, i) => `${(i + 1) * 100}.0`).join('\n');
		assert.equal(scl(`!\n\n12\n${regular}`, 'dir/My Scale.scl').name, 'My Scale');
		assert.equal(scl(`!\n\n12\n${regular}`).GetNoteName(1), 'C#5');

		const exported = E.exportScala(tuning, 'out.scl'), again = E.importScala(exported);
		assert.match(new TextDecoder().decode(exported), /^! out\.scl\r\n!\r\n1\/4-comma.*\r\n 5\r\n!\r\n 76\.049/);
		for(let note = -10; note < 10; note++) near(again.GetRatio(note), tuning.GetRatio(note));
		assert.equal(again.GetNoteName(3), tuning.GetNoteName(3));
		for(const kind of ['geometric', 'general'] as const) assert.equal(E.importScala(E.exportScala(E.createTuning(kind), 'x')).GetGroupSize(), kind === 'general' ? 128 + 1 : 12);

		for(const broken of ['', 'x\n0\n', 'x\n300\n', 'x\n2\n3/2\n', 'x\n1\n1/0\n', 'x\n1\nabc\n', 'x\n1\n99999999999/2\n']) assert.throws(() => scl(broken), EditError, broken);
	});
});

suite('playback modes', () => {
	/** Processes and renders one tick. */
	function tick({ snd }: E.SongDocument): boolean {
		if(!snd.prepareTick()) return false;
		const frames = snd.m_PlayState.m_nBufferCount;
		snd.render(new Float32Array(frames * 2), frames);
		return true;
	}
	/** Rows that are played, as `pattern:row` */
	function play(doc: E.SongDocument, ticks: number): string[] {
		const { snd } = doc, rows: string[] = [];
		for(let i = 0; i < ticks; i++) {
			if(!tick(doc)) break;
			const s = snd.m_PlayState, row = `${s.m_nPattern}:${s.m_nRow}`;
			if(rows.at(-1) !== row) rows.push(row);
		}
		return rows;
	}
	test('pattern loop', () => {
		const doc = song(), second = doc.insertPattern(3, 1);
		doc.snd.LoopPattern(second);
		assert.deepEqual(play(doc, 6 * 7).slice(0, 7), [`${second}:0`, `${second}:1`, `${second}:2`, `${second}:0`, `${second}:1`, `${second}:2`, `${second}:0`]);
		doc.snd.LoopPattern(0, 14);
		assert.deepEqual(play(doc, 6 * 4).slice(0, 3), ['0:14', '0:15', '0:0']);
	});
	test('single row', () => {
		const doc = song();
		doc.snd.LoopPattern(0, 2, { singleRow: true });
		assert.deepEqual(play(doc, 50), ['0:2']);
		assert.ok(doc.snd.paused);
	});
	test('preview notes while the song is paused', () => {
		const doc = song(), { snd } = doc;
		snd.paused = true;
		const channel = E.playNote(snd, D.NOTE_MIDDLEC, { instr: 1 });
		assert.ok(channel >= snd.GetNumChannels());
		const row = snd.m_PlayState.m_nRow;
		for(let i = 0; i < 20; i++) tick(doc);
		assert.ok(snd.m_nMixChannels > 0);
		assert.equal(snd.m_PlayState.m_nRow, row);
		E.releaseNote(snd, D.NOTE_MIDDLEC, channel);
		for(let i = 0; i < 20; i++) tick(doc);
		assert.equal(snd.m_nMixChannels, 0);
		assert.equal(E.playNote(snd, D.NOTE_KEYOFF, { instr: 1 }), -1);
	});
});

suite('plugins', () => {
	test('names and values of parameters', () => {
		const doc = SongDocument.create('mptm');
		for(const type of PLUGINS) {
			const { name } = type;
			edit(doc, () => doc.setPlugin(0, type));
			const plugin = doc.snd.m_plugins[0]!;
			for(let i = 0; i < plugin.numParameters; i++) {
				assert.ok(plugin.getParameterName(i), `${name} ${i}`);
				assert.doesNotMatch(plugin.getParameterDisplay(i), /NaN|undefined/, `${name} ${i}`);
			}
		}
	});
	test('target of an LFO', () => {
		const doc = SongDocument.create('mptm');
		doc.setPlugin(0, plugin('LFO'));
		doc.setPlugin(1, plugin('Echo'));
		doc.setPluginProperties(0, { outputPlugin: 1 });
		edit(doc, () => doc.setLfoTarget(0, 3));
		const target = (): unknown => (doc.snd.m_plugins[0] as LFOPlugin).targetParameter;
		assert.equal(target(), 3);
		edit(doc, () => doc.setLfoTarget(0, null));
		assert.equal(target(), null);
	});
});
