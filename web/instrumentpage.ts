// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Instrument editor, based on mptrack/Ctrl_ins.cpp.

import * as D from '../src/defs.ts';
import { exportInstrument, type InstrumentFileFormat, noteName } from '../src/editor/index.ts';
import type { ModInstrument } from '../src/instrument.ts';
import type { Tuning } from '../src/tuning.ts';
import { clamp } from '../src/util.ts';
import { affects, type App } from './app.ts';
import { attempt, button, checkControl, type Control, formDialog, group, h, iconButton, type MenuItem, numberControl, selectControl, showMenu, sliderControl, textControl, toast } from './dom.ts';
import { EnvelopeView } from './envelopeview.ts';
import { download, type Files } from './files.ts';
import type { Page, PageContext } from './pages.ts';
import { pluginOptions } from './plugins.ts';
import { panText } from './samplepage.ts';
import { tuningDialog } from './tuningdialog.ts';

/** Notes in the note map */
const NUM_NOTES = 120;
const options = (names: readonly string[]) => (): [string, string][] => names.map((name, i) => [String(i), name]);

export class InstrumentPage implements Page {
	readonly el: HTMLElement;
	private readonly app: App;
	private readonly files: Files;
	private readonly controls: Control[];
	private readonly envelope: EnvelopeView;
	private readonly empty: HTMLElement;
	private readonly body: HTMLElement;
	private readonly map = h('div', { class: 'note-map', tabindex: '0', role: 'listbox', 'aria-label': 'Note map', title: 'Digits set the sample, note keys the note that is played' });
	private mapNote = D.NOTE_MIDDLEC - D.NOTE_MIN;

	constructor({ app, files }: PageContext) {
		this.app = app;
		this.files = files;
		this.envelope = new EnvelopeView(app);
		const type = (): number => app.snd.m_nType, isIT = (): boolean => (type() & (D.MOD_TYPE_IT | D.MOD_TYPE_MPT)) !== 0, isMPT = (): boolean => type() === D.MOD_TYPE_MPT;
		type NumericKey = { [K in keyof ModInstrument]: ModInstrument[K] extends number ? K : never }[keyof ModInstrument];
		const set = (key: NumericKey) => (v: number, merge?: string): void => this.change(ins => { (ins[key] as number) = Math.round(v); }, merge);
		const slider = (label: string, key: NumericKey, max: number, more: { min?: number; enabled?: () => boolean; format?: (v: number) => string; title?: string } = {}): Control =>
			sliderControl({ label, min: 0, max, get: () => this.ins[key], set: set(key), ...more });
		const number = (label: string, key: NumericKey, min: number, max: number, more: { enabled?: () => boolean; title?: string } = {}): Control => numberControl({ label, min, max, get: () => this.ins[key], set: set(key), ...more });
		const select = (label: string, key: NumericKey, list: () => readonly (readonly [string, string])[], enabled?: () => boolean): Control => selectControl({ label, options: list, enabled, get: () => String(this.ins[key]), set: v => set(key)(Number(v)) });
		const filter = (label: string, key: 'nIFC' | 'nIFR', swing: 'nCutSwing' | 'nResSwing'): Control[] => [
			checkControl({ label, enabled: isIT, get: () => (this.ins[key] & 0x80) !== 0, set: v => this.change(ins => { ins[key] = v ? (ins[key] & 0x7F || (key === 'nIFC' ? 0x7F : 0)) | 0x80 : ins[key] & 0x7F; }) }),
			sliderControl({ label: 'Value', min: 0, max: 127, enabled: () => isIT() && (this.ins[key] & 0x80) !== 0, get: () => this.ins[key] & 0x7F, set: (v, merge) => this.change(ins => { ins[key] = v | 0x80; }, merge) }),
			slider('Random variation', swing, 64, { enabled: isMPT }),
		];

		this.controls = [
			selectControl({
				label: 'Instrument', get: () => String(app.instrument), set: v => app.selectInstrument(Number(v)),
				options: () => Array.from({ length: app.snd.m_nInstruments }, (_, i) => [String(i + 1), `${String(i + 1).padStart(2, '0')}: ${app.instrumentName(i + 1)}`] as const),
			}),
			group('General', [
				textControl({ label: 'Name', maxLength: () => app.doc.specs.instrNameLengthMax, get: () => app.text(this.ins.name), set: v => this.change(ins => { ins.name = app.encode(v); }) }),
				textControl({ label: 'File name', enabled: () => app.doc.specs.instrFilenameLengthMax > 0, maxLength: () => app.doc.specs.instrFilenameLengthMax, get: () => app.text(this.ins.filename), set: v => this.change(ins => { ins.filename = app.encode(v); }) }),
				slider('Global volume', 'nGlobalVol', 64, { enabled: isIT }),
				checkControl({ label: 'Set the panning', enabled: isIT, get: () => (this.ins.dwFlags & D.INS_SETPANNING) !== 0, set: v => this.change(ins => { ins.dwFlags = v ? ins.dwFlags | D.INS_SETPANNING : ins.dwFlags & ~D.INS_SETPANNING; }) }),
				slider('Panning', 'nPan', 256, { enabled: () => isIT() && (this.ins.dwFlags & D.INS_SETPANNING) !== 0, format: panText }),
				numberControl({ label: 'Fade out', min: 0, max: 32768, step: 32, title: 'Speed at which notes fade out after their end; 0 = no fade out', get: () => this.ins.nFadeOut, set: v => this.change(ins => { ins.nFadeOut = clamp(Math.round(v), 0, type() === D.MOD_TYPE_XM ? 4095 : isMPT() ? 32768 : 8192); }) }),
			]),
			group('New Notes', [
				select('Previous note', 'nNNA', options(['Cut', 'Continue', 'Note off', 'Fade out']), isIT),
				select('Duplicates of', 'nDCT', () => options(['Nothing', 'Note', 'Sample', 'Instrument', 'Plugin'])().slice(0, isMPT() ? 5 : 4), isIT),
				select('Duplicate action', 'nDNA', options(['Cut', 'Note off', 'Fade out']), () => isIT() && this.ins.nDCT > 0),
				slider('Volume variation', 'nVolSwing', 100, { enabled: isIT, format: v => `${v}%` }), slider('Pan variation', 'nPanSwing', 64, { enabled: isIT }),
				slider('Pitch/pan separation', 'nPPS', 32, { min: -32, enabled: isIT, title: 'Higher notes are moved to the right' }),
				selectControl({ label: 'Centre note', enabled: () => isIT() && this.ins.nPPS !== 0, options: () => Array.from({ length: NUM_NOTES }, (_, i) => [String(i), noteName(i + D.NOTE_MIN, app.settings.noteNames)] as const), get: () => String(this.ins.nPPC), set: v => set('nPPC')(Number(v)) }),
			]),
			group('Filter', [
				...filter('Cutoff', 'nIFC', 'nCutSwing'), ...filter('Resonance', 'nIFR', 'nResSwing'),
				select('Type', 'filterMode', () => [[String(D.FilterMode.Unchanged), 'Of the channel'], [String(D.FilterMode.LowPass), 'Low-pass'], [String(D.FilterMode.HighPass), 'High-pass']], isMPT),
			]),
			group('Sound', [
				slider('Attack ramping', 'nVolRampUp', 2000, { enabled: isMPT, format: v => (v ? `${(v / 100).toFixed(2)} ms` : 'Default') }),
				select('Interpolation', 'resampling', () => [[String(D.SRCMODE_DEFAULT), 'Default'], [String(D.SRCMODE_NEAREST), 'None'], [String(D.SRCMODE_LINEAR), 'Linear'], [String(D.SRCMODE_CUBIC), 'Cubic'], [String(D.SRCMODE_SINC8), 'Sinc'], [String(D.SRCMODE_SINC8LP), 'Sinc with low-pass'], [String(D.SRCMODE_AMIGA), 'Amiga']], isMPT),
				selectControl({
					label: 'Tuning', enabled: isMPT, options: () => [['', 'Regular'], ...this.tunings.map((t, i) => [String(i), t.name] as const)],
					get: () => (this.ins.pTuning ? String(this.tunings.indexOf(this.ins.pTuning)) : ''), set: v => this.change(ins => { ins.pTuning = v === '' ? null : this.tunings[Number(v)]; }),
				}),
				h('div', { class: 'row' }, button('Edit Tunings…', () => { void tuningDialog(app); }, { class: 'tuning-button' })),
				numberControl({ label: 'Lock pitch to BPM', min: 0, max: 1000, digits: 4, enabled: isMPT, title: 'The pitch follows the tempo; 0 = off', get: () => this.ins.pitchToTempoLock / D.TEMPO_FRACT, set: v => this.change(ins => { ins.pitchToTempoLock = Math.round(v * D.TEMPO_FRACT); }) }),
			]),
			group('Plugin and MIDI', [
				selectControl({ label: 'Plugin', enabled: () => app.doc.specs.supportsPlugins, options: () => pluginOptions(app, 'None'), get: () => String(this.ins.nMixPlug), set: v => set('nMixPlug')(Number(v)) }),
				select('Note volume', 'pluginVelocityHandling', options(['Uses the volume command', 'Uses the volume as velocity']), () => app.doc.specs.supportsPlugins && this.ins.nMixPlug > 0),
				select('Volume commands', 'pluginVolumeHandling', options(['MIDI volume', 'Dry/wet ratio', 'Ignored']), () => app.doc.specs.supportsPlugins && this.ins.nMixPlug > 0),
				select('MIDI channel', 'nMidiChannel', () => [['0', 'None'], ...Array.from({ length: 16 }, (_, i) => [String(i + 1), String(i + 1)] as const), ['17', 'Mapped']]),
				number('MIDI program', 'nMidiProgram', 0, 128, { title: '0 = none' }), number('MIDI bank', 'wMidiBank', 0, 16384, { title: '0 = none' }),
				number('Pitch bend range', 'midiPWD', -128, 127),
			]),
			{ el: h('fieldset', {}, h('legend', {}, 'Note Map'), this.map, h('div', { class: 'row' }, button('Change', e => showMenu(this.mapMenu(), e.currentTarget as HTMLElement), { class: 'dropdown', 'aria-haspopup': 'menu' }))), update: () => this.updateMap() },
		];
		this.empty = h('div', { class: 'empty' });
		this.body = h('div', { class: 'scroll' }, h('div', { class: 'columns' }, this.envelope.el, ...this.controls.slice(1).map(c => c.el)));
		this.el = h('section', { class: 'page', 'aria-label': 'Instruments' },
			h('div', { class: 'toolbar' }, this.controls[0].el, h('span', { class: 'button-group' },
				iconButton('add', 'New instrument', () => attempt(() => app.selectInstrument(app.doc.insertInstrument()))),
				iconButton('open', 'Load a file into this instrument', () => { void files.importSamples(this.isEmpty ? undefined : { instrument: app.instrument }); }),
				iconButton('save', 'Export this instrument', () => { void this.export(); })),
			button('Edit', e => showMenu(this.menu(), e.currentTarget as HTMLElement), { class: 'dropdown', 'aria-haspopup': 'menu' })),
			this.empty, this.body);

		this.map.addEventListener('pointerdown', e => {
			const row = (e.target as HTMLElement).closest('[role=option]');
			if(!row) return;
			this.selectNote([...this.map.children].indexOf(row));
			if(e.button === 0) this.playMap('map');
		});
		this.map.addEventListener('pointerup', () => app.release('map'));
		this.map.addEventListener('pointerleave', () => app.release('map'));
		this.map.addEventListener('contextmenu', e => {
			e.preventDefault();
			showMenu(this.mapMenu(), { x: e.clientX, y: e.clientY });
		});
		this.map.addEventListener('keydown', e => this.mapKey(e));

		for(const event of ['document', 'select', 'page'] as const) app.on(event, () => this.update());
		app.on('change', parts => { if(affects(parts, 'instrument', 'sample', 'song')) this.update(); });
	}
	private get isEmpty(): boolean { return !this.app.snd.Instruments[this.app.instrument] || !this.app.snd.m_nInstruments; }
	private get ins(): ModInstrument { return this.app.snd.Instruments[this.app.instrument]!; }
	private get tunings(): Tuning[] { return this.app.snd.m_tunings.tunings; }
	private change(fn: (ins: ModInstrument) => void, merge?: string): void {
		this.app.doc.edit('Instrument Properties', `instrument:${this.app.instrument}`, () => fn(this.ins), { merge });
	}

	private update(): void {
		const { app, files } = this;
		if(app.page !== 'instruments') return;
		const { isEmpty } = this;
		this.empty.hidden = !isEmpty;
		this.body.hidden = isEmpty;
		this.controls[0].update();
		if(!isEmpty) {
			for(const control of this.controls.slice(1)) control.update();
			this.envelope.update();
			return;
		}
		if(!app.doc.specs.instrumentsMax) {
			this.empty.replaceChildren(h('p', {}, `The ${app.doc.formatName} format has no instruments, only samples.`), h('div', { class: 'row' }, button('Convert the Song…', () => { void files.convert(); })));
		} else {
			this.empty.replaceChildren(h('p', {}, app.snd.m_nInstruments ? 'No instrument is selected.' : 'This song uses its samples directly. Instruments add envelopes, note maps and filters to them.'), h('div', { class: 'row' },
				...(app.snd.m_nInstruments ? [] : [button('Convert Samples to Instruments', () => attempt(() => { app.doc.convertSamplesToInstruments(); app.selectInstrument(Math.max(1, app.instrument)); }), { class: 'primary' })]),
				button('New Instrument', () => attempt(() => app.selectInstrument(app.doc.insertInstrument()))), button('Load Instrument…', () => { void files.importSamples(); })));
		}
	}
	animate(): void { if(!this.isEmpty) this.envelope.animate(); }
	restyle(): void { this.envelope.invalidate(); }

	// ---------------------------------------------------------------- Note map

	private updateMap(): void {
		const { app, map, ins } = this;
		if(!map.childElementCount) for(let i = 0; i < NUM_NOTES; i++) map.append(h('div', { role: 'option', id: `map-${i}` }, h('span'), h('span'), h('span')));
		for(let i = 0; i < NUM_NOTES; i++) {
			const row = map.children[i], sample = ins.Keyboard[i];
			const texts = [noteName(i + D.NOTE_MIN, app.settings.noteNames), noteName(ins.NoteMap[i], app.settings.noteNames), sample ? `${String(sample).padStart(2, '0')} ${app.text(app.snd.Samples[sample]?.name ?? '')}` : '··'];
			texts.forEach((text, k) => { if(row.children[k].textContent !== text) row.children[k].textContent = text; });
			row.setAttribute('aria-selected', String(i === this.mapNote));
		}
		if(map.dataset.instrument !== String(app.instrument)) map.scrollTop = (this.mapNote - 5) * 18;
		map.dataset.instrument = String(app.instrument);
	}
	private selectNote(note: number): void {
		this.mapNote = clamp(note, 0, NUM_NOTES - 1);
		this.updateMap();
		this.map.setAttribute('aria-activedescendant', `map-${this.mapNote}`);
		this.map.children[this.mapNote].scrollIntoView({ block: 'nearest' });
	}
	private playMap(id: string): void { this.app.press(id, this.mapNote + D.NOTE_MIN, { instr: this.app.instrument }); }
	private setMap(name: string, notes: readonly number[], change: (ins: ModInstrument, note: number) => void): void {
		this.app.doc.edit(name, `instrument:${this.app.instrument}`, () => { for(const note of notes) change(this.ins, note); });
	}
	private mapKey(e: KeyboardEvent): void {
		const { app, mapNote } = this;
		if(e.ctrlKey || e.altKey || e.metaKey) return;
		const move = { ArrowUp: -1, ArrowDown: 1, PageUp: -12, PageDown: 12, Home: -NUM_NOTES, End: NUM_NOTES }[e.key], note = e.shiftKey ? 0 : app.noteOfKey(e.code);
		if(move) {
			this.selectNote(mapNote + move);
		} else if(/^\d$/.test(e.key)) {
			attempt(() => this.setMap('Note Map', [mapNote], ins => {
				const sample = (ins.Keyboard[mapNote] * 10 + Number(e.key)) % (app.snd.m_nSamples > 99 ? 1000 : 100);
				ins.Keyboard[mapNote] = sample <= app.snd.m_nSamples ? sample : Number(e.key);
			}));
		} else if(note) {
			if(!e.repeat) attempt(() => {
				this.setMap('Note Map', [mapNote], ins => { ins.NoteMap[mapNote] = note; });
				this.playMap(e.code);
			});
		} else if(e.key === 'Delete') {
			attempt(() => this.setMap('Note Map', [mapNote], ins => { ins.Keyboard[mapNote] = 0; }));
		} else {
			return;
		}
		e.preventDefault();
		e.stopPropagation();
	}
	private mapMenu(): MenuItem[] {
		const { app, mapNote } = this, all = Array.from({ length: NUM_NOTES }, (_, i) => i), octave = all.filter(i => Math.floor(i / 12) === Math.floor(mapNote / 12));
		const run = (name: string, notes: readonly number[], change: (ins: ModInstrument, note: number) => void) => () => { attempt(() => this.setMap(name, notes, change)); };
		const sample = this.ins.Keyboard[mapNote], two = String(sample).padStart(2, '0'), isXM = app.snd.m_nType === D.MOD_TYPE_XM;
		const transpose = (n: number) => run('Transpose Note Map', all, (ins, i) => { ins.NoteMap[i] = clamp(ins.NoteMap[i] + n, D.NOTE_MIN, D.NOTE_MIN + NUM_NOTES - 1); });
		return [
			{ label: `Choose Sample for ${noteName(mapNote + D.NOTE_MIN)}…`, run: () => {
				void formDialog('Note Map', {
					sample: { label: 'Sample', type: 'select', value: String(sample), options: [['0', 'None'], ...Array.from({ length: app.snd.m_nSamples }, (_, i) => [String(i + 1), `${String(i + 1).padStart(2, '0')}: ${app.text(app.snd.Samples[i + 1].name)}`] as const)] },
					range: { label: 'Notes', type: 'select', value: 'note', options: [['note', 'This note'], ['octave', 'This octave'], ['below', 'This and all lower notes'], ['above', 'This and all higher notes'], ['all', 'All notes']] },
				}, 'Apply').then(v => {
					if(v) run('Note Map', v.range === 'note' ? [mapNote] : v.range === 'octave' ? octave : v.range === 'all' ? all : all.filter(i => (v.range === 'below' ? i <= mapNote : i >= mapNote)), (ins, i) => { ins.Keyboard[i] = Number(v.sample); })();
				});
			} },
			{ label: `Use Sample ${two} for All Notes`, disabled: !sample, run: run('Note Map', all, (ins, i) => { ins.Keyboard[i] = sample; }) },
			{ label: `Use Sample ${two} for This Octave`, disabled: !sample, run: run('Note Map', octave, (ins, i) => { ins.Keyboard[i] = sample; }) },
			{ label: 'Edit Sample', disabled: !sample, run: () => { app.selectSample(sample); app.show('samples'); } },
			'-',
			{ label: 'Transpose +1', disabled: isXM, run: transpose(1) }, { label: 'Transpose −1', disabled: isXM, run: transpose(-1) },
			{ label: 'Transpose +1 Octave', disabled: isXM, run: transpose(12) }, { label: 'Transpose −1 Octave', disabled: isXM, run: transpose(-12) },
			{ label: 'Reset Notes', run: run('Reset Note Map', all, (ins, i) => { ins.NoteMap[i] = i + D.NOTE_MIN; }) },
			{ label: 'Remove All Samples', run: run('Note Map', all, (ins, i) => { ins.Keyboard[i] = 0; }) },
		];
	}

	// ---------------------------------------------------------------- Menu

	menu(): MenuItem[] {
		const { app, isEmpty } = this, run = (fn: () => void) => () => { attempt(fn); };
		return [
			{ label: 'New Instrument', disabled: !app.doc.specs.instrumentsMax, run: run(() => app.selectInstrument(app.doc.insertInstrument())) },
			{ label: 'Duplicate Instrument', disabled: isEmpty, run: run(() => app.selectInstrument(app.doc.insertInstrument({ duplicate: app.instrument }))) },
			{ label: 'Remove Instrument', disabled: isEmpty, run: run(() => app.doc.removeInstrument(app.instrument)) },
			'-',
			{ label: 'Load Instrument…', run: () => { void this.files.importSamples(isEmpty ? undefined : { instrument: app.instrument }); } },
			{ label: 'Export Instrument…', disabled: isEmpty, run: () => { void this.export(); } },
			'-',
			{ label: 'Convert Samples to Instruments', disabled: app.snd.m_nInstruments > 0 || !app.doc.specs.instrumentsMax, run: run(() => app.doc.convertSamplesToInstruments()) },
			{ label: 'Convert Instruments to Samples', disabled: !app.snd.m_nInstruments || app.snd.m_nType === D.MOD_TYPE_XM, run: run(() => app.doc.convertInstrumentsToSamples()) },
		];
	}
	private async export(): Promise<void> {
		const { app } = this;
		if(this.isEmpty) return toast('There is no instrument to export.');
		const v = await formDialog('Export Instrument', { format: { label: 'Format', type: 'select', value: app.snd.m_nType === D.MOD_TYPE_XM ? 'xi' : 'iti', options: [['iti', 'Impulse Tracker (ITI)'], ['xi', 'FastTracker 2 (XI)']] } }, 'Export');
		if(!v) return;
		attempt(() => {
			const name = (app.text(this.ins.name).trim() || `${app.fileName} ${String(app.instrument).padStart(2, '0')}`).replace(/[\\/:*?"<>|]/g, '_');
			download(exportInstrument(app.doc, app.instrument, v.format as InstrumentFileFormat), `${name}.${v.format}`);
			toast(`“${name}.${v.format}” has been exported.`);
		});
	}
	copyText(): string | null { return !this.isEmpty && this.envelope.hasFocus ? this.envelope.copyText() : null; }
	pasteText(text: string): void { if(!this.isEmpty && text.startsWith('ModPlug Tracker Envelope')) this.envelope.pasteText(text); }
	clear(): void {}
}
