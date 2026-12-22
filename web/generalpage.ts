// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Properties of the song and its channels, based on mptrack/Ctrl_gen.cpp, mptrack/View_gen.cpp and mptrack/dlg_misc.cpp.

import * as D from '../src/defs.ts';
import { type SongProperties } from '../src/editor/index.ts';
import { affects, type App } from './app.ts';
import { attempt, button, checkControl, colorToCss, type Control, cssToColor, group, h, iconButton, newMergeKey, numberControl, selectControl, sliderControl, textControl } from './dom.ts';
import type { Page, PageContext } from './pages.ts';
import { behaviourDialog, macroDialog, swingDialog } from './songdialogs.ts';
import { pluginOptions } from './plugins.ts';

const FLAGS: readonly (readonly [number, string, string?])[] = [
	[D.SONG_LINEARSLIDES, 'Linear frequency slides'], [D.SONG_FASTVOLSLIDES, 'Fast volume slides', 'Volume slides also work on the first tick'], [D.SONG_ITOLDEFFECTS, 'Old effects (IT)'], [D.SONG_ITCOMPATGXX, 'Compatible portamento Gxx (IT)'],
	[D.SONG_EXFILTERRANGE, 'Extended filter range'], [D.SONG_AMIGALIMITS, 'Amiga frequency limits'], [D.SONG_ISAMIGA, 'Amiga resampling'],
];

export class GeneralPage implements Page {
	readonly el: HTMLElement;
	private readonly app: App;
	private readonly controls: Control[];
	private readonly channels = h('tbody');
	private channelControls: Control[] = [];
	private channelKey = '';

	constructor({ app, files }: PageContext) {
		this.app = app;
		const set = <K extends keyof SongProperties>(key: K) => (v: SongProperties[K], merge?: string): void => app.doc.setSongProperties({ [key]: v }, { merge });
		const specs = () => app.doc.specs, hasExtras = (): boolean => (app.snd.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_IT | D.MOD_TYPE_MPT)) !== 0;
		this.controls = [
			group('Song', [
				textControl({ label: 'Title', maxLength: () => specs().modNameLengthMax, get: () => app.text(app.snd.m_songName), set: v => set('title')(app.encode(v)) }),
				textControl({ label: 'Artist', enabled: () => specs().hasArtistName, get: () => app.text(app.snd.m_songArtist), set: v => set('artist')(app.encode(v)) }),
				{ el: h('div', { class: 'prop' }, h('span', { style: 'color: var(--muted)' }, 'Format'), h('span', { class: 'format-name' })), update: () => {
					this.el.querySelector('.format-name')!.textContent = `${app.doc.formatName}${app.text(app.snd.trackerName) ? `, made with ${app.text(app.snd.trackerName)}` : ''}`;
				} },
				h('div', { class: 'row' }, button('Convert to Another Format…', () => { void files.convert(); })),
			]),
			group('Subsong', [
				selectControl({ label: 'Subsong', options: () => app.snd.Sequences.map((seq, i) => [String(i), `${i + 1}: ${app.text(seq.name) || 'untitled'}`] as const), get: () => String(app.snd.currentSequence), set: v => {
					app.playback.stop();
					app.doc.selectSequence(Number(v));
					app.setOrder(0, 0);
				} }),
				textControl({ label: 'Name', enabled: () => specs().sequencesMax > 1, get: () => app.text(app.doc.order.name), set: v => app.doc.setSequenceProperties({ name: app.encode(v) }) }),
				numberControl({ label: 'Tempo', min: 1, max: 1000, step: 1, digits: 4, get: () => app.doc.order.defaultTempo / D.TEMPO_FRACT, set: v => app.doc.setSequenceProperties({ tempo: v }) }),
				numberControl({ label: 'Speed (ticks/row)', min: 1, max: 255, get: () => app.doc.order.defaultSpeed, set: v => app.doc.setSequenceProperties({ speed: v }) }),
				numberControl({ label: 'Restart position', min: 0, enabled: () => specs().hasRestartPos, get: () => app.doc.order.restartPos, set: v => app.doc.setSequenceProperties({ restartPos: v }) }),
			]),
			group('Volume', [
				sliderControl({ label: 'Global volume', min: 0, max: 256, format: v => `${Math.round((v * 100) / 256)}%`, enabled: () => app.snd.m_nType !== D.MOD_TYPE_MOD, get: () => app.snd.m_nDefaultGlobalVolume, set: set('globalVolume') }),
				sliderControl({ label: 'Sample volume', min: 0, max: 256, get: () => app.snd.m_nSamplePreAmp, set: set('samplePreAmp'), title: 'Volume of the samples in the mix' }),
				sliderControl({ label: 'Synth volume', min: 0, max: 256, get: () => app.snd.m_nVSTiVolume, set: set('synthVolume'), title: 'Volume of OPL instruments and plugins' }),
				selectControl({ label: 'Mix levels', enabled: hasExtras, options: () => ['Original', '1.17 RC1', '1.17 RC2', '1.17 RC3', 'Compatible', 'Compatible (FT2 panning)'].map((name, i) => [String(i), name] as const), get: () => String(app.snd.m_nMixLevels), set: v => set('mixLevels')(Number(v)) }),
				selectControl({ label: 'Interpolation', enabled: () => specs().hasDefaultResampling, options: () => [[String(D.SRCMODE_DEFAULT), 'As in the settings'], [String(D.SRCMODE_NEAREST), 'None'], [String(D.SRCMODE_LINEAR), 'Linear'], [String(D.SRCMODE_CUBIC), 'Cubic'], [String(D.SRCMODE_SINC8), 'Sinc'], [String(D.SRCMODE_SINC8LP), 'Sinc with low-pass'], [String(D.SRCMODE_AMIGA), 'Amiga']], get: () => String(app.snd.m_nResampling), set: v => set('resampling')(Number(v)) }),
			]),
			group('Timing', [
				selectControl({ label: 'Tempo mode', enabled: hasExtras, options: () => [['0', 'Classic'], ['1', 'Alternative'], ['2', 'Modern (exact BPM)']], get: () => String(app.snd.m_nTempoMode), set: v => set('tempoMode')(Number(v)) }),
				numberControl({ label: 'Rows per beat', min: 1, max: D.MAX_ROWS_PER_BEAT, get: () => app.snd.m_nDefaultRowsPerBeat, set: set('rowsPerBeat') }),
				numberControl({ label: 'Rows per measure', min: 1, max: D.MAX_ROWS_PER_MEASURE, get: () => app.snd.m_nDefaultRowsPerMeasure, set: set('rowsPerMeasure') }),
				h('div', { class: 'row' }, button('Tempo Swing…', () => { void swingDialog(app); })),
				{ el: h('p', { class: 'bpm', style: 'margin: 8px 0 0; color: var(--muted)' }), update: () => {
					const { defaultTempo, defaultSpeed } = app.doc.order, bpm = defaultTempo / D.TEMPO_FRACT, isModern = app.snd.m_nTempoMode === D.TempoMode.Modern, perBeat = defaultSpeed * app.snd.m_nDefaultRowsPerBeat;
					this.el.querySelector('.bpm')!.textContent = `The song starts with ${(isModern ? bpm : app.snd.m_nTempoMode === D.TempoMode.Alternative ? (bpm * 60) / perBeat : (bpm * 24) / perBeat).toFixed(2)} beats per minute.`;
				} },
			]),
			group('Playback', [...FLAGS.map(([flag, label, title]) => checkControl({
				label, title, enabled: () => (specs().songFlags & flag) !== 0, get: () => (app.snd.m_SongFlags & flag) !== 0, set: v => app.doc.setSongProperties(v ? { setFlags: flag } : { clearFlags: flag }),
			})), h('div', { class: 'row' }, button('Compatibility…', () => { void behaviourDialog(app); }), button('Macros…', () => { void macroDialog(app); }))]),
		];
		const tools = h('div', { class: 'row' }, button('Add Channel', () => attempt(() => app.doc.insertChannels())), button('Remove Unused Channels', () => attempt(() => { const unused = app.doc.unusedChannels(), rest = Math.max(0, app.snd.GetNumChannels() - app.doc.specs.channelsMin); app.doc.removeChannels(unused.slice(-rest)); })));
		this.el = h('section', { class: 'page', 'aria-label': 'General' }, h('div', { class: 'scroll' }, h('div', { class: 'columns' }, ...this.controls.map(c => c.el)),
			h('fieldset', { style: 'margin-top: 10px' }, h('legend', {}, 'Channels'),
				h('div', { class: 'table-scroll' }, h('table', { class: 'channel-table' }, h('thead', {}, h('tr', {}, ...['', 'Name', 'Colour', 'Mute', 'Volume', 'Panning', 'Surround', 'Plugin'].map(t => h('th', { scope: 'col' }, t)))), this.channels)), tools)));
		for(const event of ['document', 'page'] as const) app.on(event, () => this.update());
		app.on('change', parts => { if(affects(parts, 'song', 'orders', 'channels')) this.update(); });
	}

	private update(): void {
		if(this.app.page !== 'general') return;
		for(const control of this.controls) control.update();
		this.updateChannels();
	}
	private updateChannels(): void {
		const { app } = this, count = app.snd.GetNumChannels(), key = `${count}`;
		if(key !== this.channelKey) {
			this.channelKey = key;
			this.channelControls = [];
			this.channels.replaceChildren(...Array.from({ length: count }, (_, i) => this.channelRow(i)));
		}
		for(const control of this.channelControls) control.update();
	}
	private colorControl(chn: number): HTMLElement {
		const { app } = this, get = (): number | undefined => app.snd.ChnSettings[chn]?.color, set = (color: number | null, merge?: string): void => app.doc.setChannelProperties(chn, { color }, { merge });
		let merge = newMergeKey();
		const input = h('input', { type: 'color', 'aria-label': `Colour of channel ${chn + 1}`, oninput: () => attempt(() => set(cssToColor(input.value), merge)), onchange: () => { merge = newMergeKey(); } });
		const remove = iconButton('close', `Remove the colour of channel ${chn + 1}`, () => attempt(() => set(null)));
		const el = h('span', { class: 'channel-color' }, input, remove);
		this.channelControls.push({ el, update: () => {
			const color = get();
			input.value = color === undefined ? '#808080' : colorToCss(color);
			input.classList.toggle('unset', color === undefined);
			input.disabled = !app.doc.hasChannelColors;
			input.title = color === undefined ? 'No colour' : colorToCss(color);
			remove.style.visibility = color === undefined ? 'hidden' : '';
		} });
		return el;
	}
	private channelRow(chn: number): HTMLElement {
		const { app } = this, settings = () => app.snd.ChnSettings[chn] ?? app.snd.ChnSettings[0], type = (): number => app.snd.m_nType;
		const cell = (control: Control, label: string): HTMLElement => {
			this.channelControls.push(control);
			// The heading of the column is the visible label.
			const input = control.el.querySelector('input, select')!;
			input.setAttribute('aria-label', `${label} of channel ${chn + 1}`);
			control.el.querySelector('label')!.remove();
			control.el.className = '';
			return h('td', {}, control.el);
		};
		const isIT = (): boolean => (type() & (D.MOD_TYPE_IT | D.MOD_TYPE_MPT)) !== 0;
		return h('tr', {}, h('th', { scope: 'row' }, String(chn + 1)),
			cell(textControl({ label: '', maxLength: () => D.MAX_CHANNELNAME - 1, get: () => app.text(settings().szName), set: v => app.doc.setChannelProperties(chn, { szName: app.encode(v) }) }), 'Name'),
			h('td', {}, this.colorControl(chn)),
			cell(checkControl({ label: '', get: () => app.doc.isChannelMuted(chn), set: v => app.doc.muteChannel(chn, v) }), 'Mute'),
			cell(numberControl({ label: '', min: 0, max: 64, enabled: isIT, get: () => settings().nVolume, set: v => app.doc.setChannelProperties(chn, { nVolume: v }) }), 'Volume'),
			cell(numberControl({ label: '', min: 0, max: 256, enabled: () => type() !== D.MOD_TYPE_XM, title: '0 = left, 128 = centre, 256 = right', get: () => settings().nPan, set: v => app.doc.setChannelProperties(chn, { nPan: v }) }), 'Panning'),
			cell(checkControl({ label: '', enabled: isIT, get: () => (settings().dwFlags & D.CHN_SURROUND) !== 0, set: v => app.doc.setChannelProperties(chn, { dwFlags: v ? settings().dwFlags | D.CHN_SURROUND : settings().dwFlags & ~D.CHN_SURROUND }) }), 'Surround'),
			cell(selectControl({ label: '', enabled: () => app.doc.specs.supportsPlugins, options: () => pluginOptions(app, 'None'), get: () => String(settings().nMixPlugin), set: v => app.doc.setChannelProperties(chn, { nMixPlugin: Number(v) }) }), 'Plugin'));
	}
}
