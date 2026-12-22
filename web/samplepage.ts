// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Sample editor, based on mptrack/Ctrl_smp.cpp and mptrack/View_smp.cpp.

import * as D from '../src/defs.ts';
import {
	autotuneSample, createOPLSample, decodeOPLPatch, DEFAULT_EXPRESSION, exportSample, EXPRESSION_HELP, type FadeLaw, generateSample, noteName, OPL_FEEDBACK_NAMES,
	OPL_KEY_SCALE_NAMES, OPL_WAVEFORMS, type OPLOperator, isOPLSample, oplMultiplierText, oplSustainText, oplVolumeText, readRawSample, sample as ops, SAMPLE_PRESETS,
	type SampleFileFormat, setOPLPatch, stretchSample, checkExpression,
} from '../src/editor/index.ts';
import type { ModSample } from '../src/sample.ts';
import { affects, type App } from './app.ts';
import type { Command, Commands } from './commands.ts';
import {
	attempt, button, checkControl, type Control, dialog, formDialog, group, h, iconButton, type MenuItem, numberControl, selectControl, showMenu, sliderControl, textControl, toast,
} from './dom.ts';
import { download, pickFiles } from './files.ts';
import type { Page, PageContext } from './pages.ts';
import { FADE_LAW_OPTIONS } from './patterndialogs.ts';
import { WaveView } from './waveview.ts';

const VIBRATO_TYPES = [['0', 'Sine'], ['1', 'Square'], ['2', 'Ramp Up'], ['3', 'Ramp Down'], ['4', 'Random']] as const;

export class SamplePage implements Page {
	readonly el: HTMLElement;
	private readonly app: App;
	private readonly commands: Commands;
	private readonly wave: WaveView;
	private readonly controls: Control[];
	private readonly oplControls: Control;
	private readonly info = h('div', { class: 'wave-info', id: 'wave-info' });
	private readonly empty: HTMLElement;
	private readonly properties: HTMLElement;
	/** Internal clipboard with the text that stands for it in the clipboard of the system */
	private copied: { text: string; sample: ModSample } | null = null;

	constructor({ app, commands, files }: PageContext) {
		this.app = app;
		this.commands = commands;
		const wave = this.wave = new WaveView(app, at => showMenu(this.menu(), at));
		wave.onSelect = () => this.updateInfo();
		commands.add(this.createCommands());

		const isAny = (): boolean => app.snd.m_nSamples > 0, isPcm = (): boolean => wave.sample !== null && !this.isOPL;
		const setter = (key: keyof ops.SampleProperties, scale = 1) => (v: number, merge?: string): void => ops.setSampleProperties(app.doc, app.sample, { [key]: Math.round(v * scale) }, { merge });
		const isFinetuned = (): boolean => app.snd.UseFinetuneAndTranspose(), canSustain = (): boolean => hasSustain(app);
		const loopControls = (sustain: boolean): Control => {
			const get = (): Required<ops.LoopSettings> => ops.getLoop(this.smp, sustain), enabled = (): boolean => isPcm() && (!sustain || canSustain());
			const set = (loop: Partial<ops.LoopSettings>): void => ops.setLoop(app.doc, app.sample, loop, sustain);
			const search = (find: typeof ops.findLoopStart, key: 'start' | 'end', direction: 1 | -1) => (): void => {
				if(!enabled() || !get().end) return toast('Set a loop first, for example with “Loop from Selection”.');
				const point = find(this.smp, { direction, sustain });
				if(point === null) toast('No smooth loop point has been found in this direction.');
				else attempt(() => set({ [key]: point }));
			};
			return group(sustain ? 'Sustain Loop' : 'Loop', [
				selectControl({
					label: 'Type', enabled, options: () => [['off', 'Off'], ['loop', 'Forward'], ['pingpong', 'Ping-Pong']], get: () => (!get().enabled ? 'off' : get().pingpong ? 'pingpong' : 'loop'),
					set: v => {
						const { start, end } = get();
						set({ enabled: v !== 'off', pingpong: v === 'pingpong', ...(end > start ? {} : { start: 0, end: this.smp.nLength }) });
					},
				}),
				numberControl({ label: 'Start', enabled, min: 0, get: () => get().start, set: v => set({ start: v }) }),
				numberControl({ label: 'End', enabled, min: 0, get: () => get().end, set: v => set({ end: v }) }),
				h('div', { class: 'row' }, h('span', {}, 'Find smooth points:'), ...(['start', 'end'] as const).map(key => h('span', { class: 'button-group' },
					...([-1, 1] as const).map(direction => button(`${direction < 0 ? '◂' : ''} ${key === 'start' ? 'Start' : 'End'} ${direction > 0 ? '▸' : ''}`, search(key === 'start' ? ops.findLoopStart : ops.findLoopEnd, key, direction), { title: `Search for the ${direction < 0 ? 'previous' : 'next'} smooth loop ${key}` }))))),
			]);
		};
		this.controls = [
			selectControl({
				label: 'Sample', get: () => String(app.sample), set: v => app.selectSample(Number(v)),
				options: () => Array.from({ length: app.snd.m_nSamples }, (_, i) => [String(i + 1), `${String(i + 1).padStart(2, '0')}: ${app.text(app.snd.Samples[i + 1].name)}`] as const),
			}),
			group('Sample', [
				textControl({ label: 'Name', enabled: isAny, maxLength: () => app.doc.specs.sampleNameLengthMax, get: () => app.text(this.smp.name), set: v => ops.setSampleProperties(app.doc, app.sample, { name: app.encode(v) }) }),
				textControl({ label: 'File name', enabled: () => isAny() && app.doc.specs.sampleFilenameLengthMax > 0, maxLength: () => app.doc.specs.sampleFilenameLengthMax, get: () => app.text(this.smp.filename), set: v => ops.setSampleProperties(app.doc, app.sample, { filename: app.encode(v) }) }),
				numberControl({ label: 'Frequency (Hz)', min: 1, max: 9999999, title: 'Sample rate for the middle C', enabled: () => isAny() && !isFinetuned(), get: () => (isFinetuned() ? ops.sampleRate(app.snd, this.smp) : this.smp.nC5Speed), set: setter('nC5Speed') }),
				numberControl({ label: 'Transpose', min: -128, max: 127, enabled: () => isAny() && app.snd.m_nType === D.MOD_TYPE_XM, get: () => this.smp.RelativeTone, set: setter('RelativeTone') }),
				numberControl({ label: 'Finetune', min: -128, max: 127, enabled: () => isAny() && isFinetuned(), title: 'In 1/128 semitones; MOD files use steps of 16', get: () => this.smp.nFineTune, set: setter('nFineTune') }),
			]),
			group('Volume and Panning', [
				sliderControl({ label: 'Default volume', min: 0, max: 64, enabled: isAny, get: () => this.smp.nVolume / 4, set: setter('nVolume', 4) }),
				sliderControl({ label: 'Global volume', min: 0, max: 64, enabled: () => isAny() && canSustain(), get: () => this.smp.nGlobalVol, set: setter('nGlobalVol') }),
				checkControl({ label: 'Set the panning of the channel', enabled: () => isAny() && !(app.snd.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_S3M)), get: () => (this.smp.uFlags & D.CHN_PANNING) !== 0, set: v => ops.setSampleProperties(app.doc, app.sample, { usePanning: v }) }),
				sliderControl({ label: 'Panning', min: 0, max: 256, step: 4, enabled: () => isAny() && (this.smp.uFlags & D.CHN_PANNING) !== 0, format: v => panText(v), get: () => this.smp.nPan, set: setter('nPan') }),
				checkControl({ label: 'Keep the volume of the channel', enabled: () => isAny() && app.snd.m_nType === D.MOD_TYPE_MPT, get: () => (this.smp.uFlags & D.SMP_NODEFAULTVOLUME) !== 0, set: v => ops.setSampleProperties(app.doc, app.sample, { noDefaultVolume: v }) }),
			]),
			loopControls(false), loopControls(true),
			group('Auto Vibrato', (() => {
				const enabled = (): boolean => isAny() && !(app.snd.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_S3M));
				return [
					selectControl({ label: 'Type', enabled, options: () => VIBRATO_TYPES, get: () => String(this.smp.nVibType), set: v => ops.setSampleProperties(app.doc, app.sample, { nVibType: Number(v) }) }),
					sliderControl({ label: 'Sweep', min: 0, max: 255, enabled, get: () => this.smp.nVibSweep, set: setter('nVibSweep') }),
					sliderControl({ label: 'Depth', min: 0, max: 32, enabled, get: () => this.smp.nVibDepth, set: (v, merge) => setter('nVibDepth')(app.snd.m_nType === D.MOD_TYPE_XM ? Math.min(v, 15) : v, merge) }),
					sliderControl({ label: 'Rate', min: 0, max: 64, enabled, get: () => this.smp.nVibRate, set: setter('nVibRate') }),
				];
			})()),
			group('Cue Points', [
				...Array.from({ length: 9 }, (_, i) => numberControl({
					label: `Cue ${i + 1}`, min: -1, enabled: () => isPcm() && app.snd.m_nType === D.MOD_TYPE_MPT, title: 'Position for the volume command “o”; −1 = not used',
					get: () => (this.smp.cues[i] >= this.smp.nLength ? -1 : this.smp.cues[i]), set: v => ops.setCuePoint(app.doc, app.sample, i, v < 0 ? null : v),
				})),
			]),
		];
		this.oplControls = this.createOPLControls();
		this.controls.push(this.oplControls);

		const tool = (id: string, label = commands.all.get(id)!.label): HTMLButtonElement => {
			const [key] = commands.all.get(id)!.keys ?? [];
			return button(label, () => commands.run(id), { title: key ? `${commands.all.get(id)!.label} (${key})` : undefined });
		};
		this.empty = h('div', { class: 'empty' }, h('p', {}, 'This sample is empty. Load a file, drop one here, or create a waveform.'),
			h('div', { class: 'row' }, button('Load Sample…', () => { void files.importSamples({ sample: app.sample }); }, { class: 'primary' }), button('Generate…', () => commands.run('smp.generate')),
				button('Draw…', () => commands.run('smp.create')), button('OPL Synth', () => attempt(() => createOPLSample(app.doc, app.sample)))));
		this.properties = h('div', { class: 'columns sample-properties' }, ...this.controls.slice(1).map(c => c.el));
		this.el = h('section', { class: 'page', 'aria-label': 'Samples' },
			h('div', { class: 'toolbar' }, this.controls[0].el,
				h('span', { class: 'button-group' }, iconButton('add', 'New sample', () => attempt(() => app.selectSample(app.doc.insertSample()))),
					iconButton('open', 'Load a file into this sample', () => { void files.importSamples({ sample: app.sample }); }),
					iconButton('save', 'Export this sample', () => { void this.export(); })),
				button('Process', e => showMenu(this.menu(), e.currentTarget as HTMLElement), { class: 'dropdown', 'aria-haspopup': 'menu' }), tool('smp.play', 'Play'),
				h('span', { class: 'button-group' }, tool('smp.zoomOut', 'Zoom −'), tool('smp.zoomIn', 'Zoom +'), tool('smp.fit', 'Fit')),
				tool('smp.trim'), tool('smp.normalize'), tool('smp.amplify'), tool('smp.loop'), this.drawButton),
			wave.el, this.empty, this.info, this.properties);

		app.on('document', () => { wave.reset(); this.update(); });
		app.on('select', () => {
			if(this.shown !== app.sample) wave.reset();
			this.shown = app.sample;
			this.update();
		});
		app.on('change', parts => { if(affects(parts, 'sample', 'song')) this.update(); });
		app.on('page', () => this.update());
	}
	private shown = 1;
	private readonly drawButton = button('Draw', () => {
		this.wave.drawing = !this.wave.drawing;
		this.drawButton.setAttribute('aria-pressed', String(this.wave.drawing));
	}, { title: 'Draw the waveform with the mouse', 'aria-pressed': 'false' });

	/** The current sample. Sample 0 is an empty one, so that there is always something to show. */
	private get smp(): ModSample { return this.app.snd.Samples[this.app.sample] ?? this.app.snd.Samples[0]; }
	private get isOPL(): boolean { return isOPLSample(this.smp); }
	private get selection(): ops.SampleSelection | undefined {
		const { selection } = this.wave;
		return selection && selection.end > selection.start ? selection : undefined;
	}

	private update(): void {
		const { app } = this;
		if(app.page !== 'samples') return;
		for(const control of this.controls) control.update();
		const hasWave = this.wave.sample !== null && !this.isOPL;
		this.wave.el.hidden = !hasWave;
		this.empty.hidden = hasWave || this.isOPL;
		this.oplControls.el.hidden = !this.isOPL;
		this.properties.style.maxHeight = hasWave ? '' : 'none';
		this.wave.layout();
		this.updateInfo();
	}
	private updateInfo(): void {
		const { app, smp, wave, selection } = this;
		if(app.page !== 'samples') return;
		const parts: string[] = [];
		if(this.isOPL) {
			parts.push('OPL synthesizer instrument');
		} else if(wave.sample) {
			const seconds = (frames: number): string => `${(frames / ops.sampleRate(app.snd, smp)).toFixed(3)} s`;
			parts.push(`${smp.is16Bit ? 16 : 8} bit ${smp.numChannels > 1 ? 'stereo' : 'mono'}`, `Length ${smp.nLength} (${seconds(smp.nLength)})`);
			if(selection) parts.push(`Selection ${selection.start} – ${selection.end} (${selection.end - selection.start}, ${seconds(selection.end - selection.start)})${selection.channel === undefined ? '' : selection.channel ? ', right' : ', left'}`);
			else if(wave.selection) parts.push(`Cursor ${wave.selection.start}`);
			if(wave.hover !== null) parts.push(`Mouse ${wave.hover}`);
		}
		this.info.textContent = parts.join('   ·   ') || 'No waveform';
		this.info.style.whiteSpace = 'pre-wrap';
	}
	animate(): void { this.wave.animate(); }
	restyle(): void { this.wave.invalidate(); }

	private createOPLControls(): Control {
		const { app } = this, patch = () => decodeOPLPatch(this.smp.adlib);
		const operator = (key: 'modulator' | 'carrier', title: string): Control => {
			const change = (props: Partial<OPLOperator>, merge?: string): void => setOPLPatch(app.doc, app.sample, { [key]: props }, merge);
			const slider = (label: string, prop: 'attack' | 'decay' | 'sustain' | 'release' | 'volume' | 'multiplier', max: number, format?: (v: number) => string): Control =>
				sliderControl({ label, min: 0, max, format, get: () => patch()[key][prop], set: (v, merge) => change({ [prop]: v }, merge) });
			const check = (label: string, prop: 'sustainNote' | 'keyScaleRate' | 'vibrato' | 'tremolo'): Control => checkControl({ label, get: () => patch()[key][prop], set: v => change({ [prop]: v }) });
			return group(title, [
				selectControl({ label: 'Waveform', get: () => String(patch()[key].waveform), set: v => change({ waveform: Number(v) }), options: () => OPL_WAVEFORMS.slice(0, app.snd.m_nType === D.MOD_TYPE_S3M ? 4 : 8).map((name, i) => [String(i), name] as const) }),
				slider('Attack', 'attack', 15), slider('Decay', 'decay', 15), slider('Sustain', 'sustain', 15, oplSustainText), slider('Release', 'release', 15),
				slider('Volume', 'volume', 63, oplVolumeText), slider('Multiplier', 'multiplier', 15, oplMultiplierText),
				selectControl({ label: 'Key scaling', get: () => String(patch()[key].keyScaleLevel), set: v => change({ keyScaleLevel: Number(v) }), options: () => OPL_KEY_SCALE_NAMES.map((name, i) => [String(i), name] as const) }),
				check('Hold until the note ends', 'sustainNote'), check('Faster envelopes for high notes', 'keyScaleRate'), check('Vibrato', 'vibrato'), check('Tremolo', 'tremolo'),
			]);
		};
		return group('OPL Synthesizer', [
			checkControl({ label: 'Additive synthesis', get: () => patch().additive, set: v => setOPLPatch(app.doc, app.sample, { additive: v }) }),
			sliderControl({ label: 'Feedback', min: 0, max: 7, format: v => OPL_FEEDBACK_NAMES[v], get: () => patch().feedback, set: (v, merge) => setOPLPatch(app.doc, app.sample, { feedback: v }, merge) }),
			operator('modulator', 'Modulator'), operator('carrier', 'Carrier'),
		], { style: 'grid-row: span 3' });
	}

	// ---------------------------------------------------------------- Commands

	private createCommands(): Record<string, Command> {
		const { app, wave } = this, out: Record<string, Command> = {}, hasWave = (): boolean => wave.sample !== null && !this.isOPL, hasSelection = (): boolean => hasWave() && this.selection !== undefined;
		const add = (id: string, label: string, key: string | readonly string[], run: () => unknown, enabled: () => boolean = hasWave): void => {
			out[`smp.${id}`] = { group: 'Samples', label, keys: typeof key === 'string' ? (key ? [key] : []) : key, run, enabled, page: 'samples' };
		};
		const doc = () => app.doc, index = (): number => app.sample;
		add('play', 'Play Sample', '', () => {
			const id = 'sample';
			if(app.release(id)) return;
			app.press(id, D.NOTE_MIDDLEC, { sample: app.sample, offset: this.selection?.start ?? 0 });
		}, () => app.snd.m_nSamples > 0);
		add('cut', 'Cut', '', () => { this.copySample(); this.clear(); }, hasSelection);
		add('copy', 'Copy', '', () => this.copySample());
		add('paste', 'Paste (Replace Sample)', '', () => this.paste('replace'), () => this.copied !== null);
		add('pasteInsert', 'Insert Paste', '', () => this.paste('insert'), () => this.copied !== null);
		add('pasteMix', 'Mix Paste', 'Ctrl+Shift+V', () => this.paste('mix'), () => this.copied !== null);
		add('selectAll', 'Select All', ['Ctrl+A', 'Ctrl+5'], () => wave.select({ start: 0, end: this.smp.nLength }));
		add('loop', 'Loop from Selection', 'Ctrl+Shift+L', () => {
			if(!this.selection) return toast('Select the part of the waveform that should be repeated.');
			ops.setLoop(doc(), index(), { ...this.selection, enabled: true });
		});
		add('sustain', 'Sustain Loop from Selection', '', () => ops.setLoop(doc(), index(), { ...this.selection!, enabled: true }, true), () => hasSelection() && hasSustain(app));
		add('swapLoops', 'Swap Loop and Sustain Loop', '', () => ops.swapLoops(doc(), index()), () => hasWave() && hasSustain(app));
		add('cue', 'Insert Cue Point at Cursor', '', () => { ops.insertCuePoint(doc(), index(), wave.selection!.start); }, () => hasWave() && wave.selection !== null && app.snd.m_nType === D.MOD_TYPE_MPT);
		add('delete', 'Delete Selection', 'Delete', () => this.clear(), hasSelection);
		add('silence', 'Silence', 'Backspace', () => ops.silenceSample(doc(), index(), this.selection!), hasSelection);
		add('trim', 'Trim', ['Ctrl+Alt+T', 'Ctrl+T'], () => { ops.trimSample(doc(), index(), this.selection); wave.reset(); });
		add('trimLoop', 'Trim to Loop End', 'Ctrl+Shift+T', () => { ops.trimToLoopEnd(doc(), index()); wave.reset(); });
		add('insertSilence', 'Insert Silence…', '', async () => {
			const v = await formDialog('Insert Silence', {
				length: { label: 'Length (frames)', type: 'number', value: 1000, min: 1, max: D.MAX_SAMPLE_LENGTH },
				where: { label: 'Position', type: 'select', value: wave.selection ? 'cursor' : 'end', options: [['start', 'At the beginning'], ['cursor', 'At the cursor'], ['end', 'At the end']] },
			}, 'Insert');
			if(v) attempt(() => ops.insertSilence(doc(), index(), v.length, v.where === 'start' ? 0 : v.where === 'end' ? this.smp.nLength : wave.selection?.start ?? 0));
		});
		add('resize', 'Change Length…', '', async () => {
			const v = await formDialog('Change Length', { length: { label: 'Length (frames)', type: 'number', value: this.smp.nLength, min: 1, max: D.MAX_SAMPLE_LENGTH } }, 'Change');
			if(v) attempt(() => ops.resizeSample(doc(), index(), v.length));
		});
		add('extract', 'Copy Selection to New Sample', '', () => app.selectSample(ops.extractSample(doc(), index(), this.selection!)), hasSelection);
		add('slice', 'Slice…', '', async () => {
			const cues = this.smp.cues.filter(cue => cue < this.smp.nLength).length;
			const v = await formDialog('Slice Sample', {
				mode: { label: 'Slice at', type: 'select', value: cues ? 'cues' : 'grid', options: [['cues', `Cue points (${cues})`], ['grid', 'Regular intervals']] },
				count: { label: 'Number of slices', type: 'number', value: 8, min: 2, max: 256 },
			}, 'Slice', { check: x => (x.mode === 'cues' && !cues ? 'The sample has no cue points.' : null) });
			if(v) attempt(() => ops.sliceSample(doc(), index(), v.mode === 'cues' ? undefined : ops.gridPoints(this.smp.nLength, this.smp.nLength / v.count)));
		});

		add('normalize', 'Normalize', 'Shift+N', () => ops.normalizeSample(doc(), index(), this.selection));
		add('amplify', 'Amplify…', 'Ctrl+M', async () => {
			const v = await formDialog('Amplify', {
				factor: { label: 'Volume (%)', type: 'number', value: 100, min: 0, max: 10000 },
				fadeIn: { label: 'Fade in', type: 'checkbox', value: false }, from: { label: 'Fade in from (%)', type: 'number', value: 0, min: 0, max: 10000 },
				fadeOut: { label: 'Fade out', type: 'checkbox', value: false }, to: { label: 'Fade out to (%)', type: 'number', value: 0, min: 0, max: 10000 },
				law: { label: 'Curve', type: 'select', value: 'linear', options: FADE_LAW_OPTIONS },
			}, 'Amplify');
			if(v) attempt(() => ops.amplifySample(doc(), index(), { factor: v.factor / 100, fadeIn: v.fadeIn ? v.from / 100 : undefined, fadeOut: v.fadeOut ? v.to / 100 : undefined, fadeLaw: v.law as FadeLaw }, this.selection));
		});
		add('fade', 'Quick Fade', 'Ctrl+D', () => {
			if(!ops.quickFade(doc(), index(), this.selection ?? { start: 0, end: this.smp.nLength })) toast('Select a part at the beginning or end of the sample for a fade.');
		});
		add('reverse', 'Reverse', 'Ctrl+Shift+R', () => ops.reverseSample(doc(), index(), this.selection));
		add('invert', 'Invert', 'Ctrl+I', () => ops.invertSample(doc(), index(), this.selection));
		add('unsign', 'Signed / Unsigned Conversion', 'Ctrl+U', () => ops.unsignSample(doc(), index(), this.selection));
		add('dc', 'Remove DC Offset', 'Ctrl+E', () => {
			const offset = ops.removeDCOffset(doc(), index(), this.selection);
			toast(offset ? `A DC offset of ${(offset * 100).toFixed(1)}% has been removed.` : 'There is no DC offset.');
		});
		add('separation', 'Stereo Separation…', 'Ctrl+P', async () => {
			const v = await formDialog('Stereo Separation', { percent: { label: 'Separation (%)', type: 'number', value: 100, min: 0, max: 200, hint: '0 = mono, 100 = no change' } }, 'Apply');
			if(v) attempt(() => ops.changeStereoSeparation(doc(), index(), v.percent, this.selection));
		}, () => hasWave() && this.smp.numChannels > 1);
		add('crossfade', 'Crossfade Loop…', 'Ctrl+L', async () => {
			const sustain = !this.smp.nLoopEnd && this.smp.nSustainEnd > 0, max = ops.maxCrossfade(this.smp, sustain);
			if(max < 2) return toast('A loop that does not start at the beginning of the sample is needed for a crossfade.');
			const v = await formDialog('Crossfade Loop', {
				length: { label: 'Length (frames)', type: 'number', value: Math.min(max, 1000), min: 2, max }, law: { label: 'Constant power (%)', type: 'number', value: 50, min: 0, max: 100, hint: '0 for similar waveforms, 100 for different ones' },
				after: { label: 'Also fade to the part after the loop', type: 'checkbox', value: true },
			}, 'Crossfade');
			if(v) attempt(() => ops.crossfadeLoop(doc(), index(), { length: v.length, law: v.law, afterLoop: v.after, sustain }));
		});
		add('unroll', 'Unroll Ping-Pong Loop', '', () => ops.unrollPingPongLoop(doc(), index()), () => hasWave() && ops.getLoop(this.smp).pingpong);

		// The selection still covers the same sound after its length has changed.
		const withSelection = (fn: (sel: ops.SampleSelection | undefined) => number): void => {
			const { selection } = this, end = fn(selection);
			if(selection) wave.select({ ...selection, end });
		};
		const resample = (factor: number) => (): void => withSelection(sel => ops.resampleSample(doc(), index(), ops.sampleRate(app.snd, this.smp) * factor, {}, sel));
		add('resample', 'Resample…', 'Ctrl+R', async () => {
			const v = await formDialog('Resample', {
				rate: { label: 'New rate (Hz)', type: 'number', value: ops.sampleRate(app.snd, this.smp), min: 1, max: 9999999 },
				mode: { label: 'Method', type: 'select', value: 'best', options: [['best', 'Best quality'], ['sincLowpass', 'Sinc with low-pass'], ['sinc', 'Sinc'], ['cubic', 'Cubic'], ['linear', 'Linear'], ['nearest', 'None']] },
				offsets: { label: 'Adjust sample offsets in patterns', type: 'checkbox', value: false },
			}, 'Resample');
			if(v) attempt(() => withSelection(sel => ops.resampleSample(doc(), index(), v.rate, { mode: v.mode as ops.ResampleMode, updateOffsets: v.offsets }, sel)));
		});
		add('upsample', 'Double Sample Rate', 'Ctrl+F', resample(2));
		add('downsample', 'Halve Sample Rate', 'Ctrl+G', resample(0.5));
		add('stretch', 'Time Stretch / Pitch Shift…', '', async () => {
			const v = await formDialog('Time Stretch / Pitch Shift', {
				stretch: { label: 'Length (%)', type: 'number', value: 100, min: 1, max: 1000, step: 'any' }, pitch: { label: 'Pitch (semitones)', type: 'number', value: 0, min: -24, max: 24, step: 'any' },
				grain: { label: 'Grain size (frames)', type: 'number', value: Math.max(16, Math.min(1024, this.smp.nLength)), min: 16, max: 65536 },
			}, 'Apply');
			if(v) attempt(() => withSelection(sel => stretchSample(doc(), index(), { stretch: v.stretch / 100, pitch: 2 ** (v.pitch / 12), grainSize: v.grain }, sel)));
		});
		add('autotune', 'Tune Sample…', '', async () => {
			const v = await formDialog('Tune Sample', {
				reference: { label: 'Frequency of A-4 (Hz)', type: 'number', value: 440, min: 1, max: 2000, step: 'any' },
				note: { label: 'Note of a C in patterns', type: 'select', value: '0', options: Array.from({ length: 12 }, (_, i) => [String(i), noteName(D.NOTE_MIDDLEC + i).slice(0, 2).replace('-', '')] as const) },
			}, 'Tune', { intro: 'The pitch of the sample is detected, and its frequency is changed to match the note.' });
			if(!v) return;
			attempt(() => {
				const found = autotuneSample(doc(), index(), { reference: v.reference, note: Number(v.note), selection: this.selection });
				toast(found === null ? 'The sample is already in tune.' : `The sample had a pitch of ${found.toFixed(1)} Hz and has been tuned.`);
			});
		});
		add('bits8', 'Convert to 8 Bit', 'Ctrl+8', () => ops.setBitDepth(doc(), index(), 8), () => hasWave() && this.smp.is16Bit);
		add('bits16', 'Convert to 16 Bit', '', () => ops.setBitDepth(doc(), index(), 16), () => hasWave() && !this.smp.is16Bit);
		const isStereo = (): boolean => hasWave() && this.smp.numChannels > 1;
		add('mono', 'Convert to Mono (Mix)', 'Shift+M', () => ops.convertToMono(doc(), index()), isStereo);
		add('monoLeft', 'Convert to Mono (Left)', 'Shift+L', () => ops.convertToMono(doc(), index(), 'left'), isStereo);
		add('monoRight', 'Convert to Mono (Right)', 'Shift+R', () => ops.convertToMono(doc(), index(), 'right'), isStereo);
		add('split', 'Split Stereo into Two Samples', 'Shift+S', () => { ops.splitStereo(doc(), index()); }, isStereo);
		add('stereo', 'Convert to Stereo', '', () => ops.convertToStereo(doc(), index()), () => hasWave() && this.smp.numChannels === 1);

		const always = (): boolean => app.snd.m_nSamples > 0;
		add('generate', 'Generate Waveform…', '', () => this.generate(), always);
		add('create', 'New Waveform for Drawing…', '', async () => {
			const v = await formDialog('New Waveform', { length: { label: 'Length (frames)', type: 'number', value: 64, min: 2, max: 1000000 } }, 'Create');
			if(!v) return;
			attempt(() => app.doc.edit('New Waveform', `sample:${index()}`, () => { generateSample(doc(), index(), { expression: '0', length: v.length, rate: 8363 * Math.max(1, Math.round(v.length / 32)) }); ops.setLoop(doc(), index(), { start: 0, end: v.length, enabled: true }); }));
			if(!wave.drawing) this.drawButton.click();
			wave.reset();
		}, always);
		add('raw', 'Import Raw Data…', '', () => this.importRaw(), always);
		add('export', 'Export Sample…', '', () => this.export());
		add('fit', 'Show Whole Sample', '', () => wave.fit());
		add('zoomIn', 'Zoom In', ['Num+', 'Ctrl+='], () => wave.zoomBy(0.5));
		add('zoomOut', 'Zoom Out', ['Num-', 'Ctrl+-'], () => wave.zoomBy(2));
		add('zoomSelection', 'Zoom to Selection', 'Space', () => wave.zoomToSelection());
		return out;
	}
	menu(): MenuItem[] {
		const [cut, copy, paste] = this.commands.menu('smp.cut', 'smp.copy', 'smp.paste') as Exclude<MenuItem, '-'>[];
		[cut.hint, copy.hint, paste.hint] = ['Ctrl+X', 'Ctrl+C', 'Ctrl+V'];
		const ids = (...names: string[]): MenuItem[] => this.commands.menu(...names.map(n => (n === '-' ? n : `smp.${n}`)));
		return [cut, copy, paste, ...ids('pasteInsert', 'pasteMix', 'delete', 'silence', '-', 'loop', 'sustain', 'swapLoops', 'crossfade', 'unroll', 'cue', 'slice', 'extract', '-',
			'trim', 'trimLoop', 'insertSilence', 'resize', '-', 'normalize', 'amplify', 'fade', 'reverse', 'invert', 'unsign', 'dc', 'separation', '-',
			'resample', 'upsample', 'downsample', 'stretch', 'autotune', '-', 'bits8', 'bits16', 'mono', 'monoLeft', 'monoRight', 'stereo', 'split', '-', 'generate', 'create', 'raw', 'export')];
	}

	// ---------------------------------------------------------------- Clipboard

	/** Other programs get a description, because browsers do not support audio in the clipboard. */
	private copySample(): string {
		const { app } = this, sample = ops.copySelection(app.doc, app.sample, this.selection);
		const text = `OpenMPT-TS sample: ${app.text(sample.name) || 'untitled'}, ${sample.nLength} frames`;
		this.copied = { text, sample };
		void app.copyText(text);
		return text;
	}
	copyText(): string | null { return this.wave.sample ? this.copySample() : null; }
	pasteText(): void { this.paste(this.wave.sample && this.wave.selection ? 'insert' : 'replace'); }
	clear(): void {
		if(!this.selection) return;
		const { start } = this.selection;
		ops.removeRange(this.app.doc, this.app.sample, this.selection);
		this.wave.select({ start, end: start });
	}
	private paste(mode: ops.SamplePasteOptions['mode']): void {
		if(!this.copied) return toast('Copy a sample first. Files can be dropped into the window.');
		const { app, wave } = this, sel = ops.pasteSample(app.doc, app.sample, this.copied.sample, wave.selection ?? { start: 0, end: 0 }, { mode });
		if(mode === 'replace') wave.reset();
		else wave.select(sel);
	}

	// ---------------------------------------------------------------- Dialogs

	private async generate(): Promise<void> {
		const { app } = this, preset = h('select', { 'aria-label': 'Preset' }, h('option', { value: '' }, 'Choose an example…'), ...SAMPLE_PRESETS.map(p => h('option', { value: p.expression }, p.name)));
		const expression = h('textarea', { rows: 3, 'aria-label': 'Expression', style: 'width: 100%; font-family: var(--mono)', value: DEFAULT_EXPRESSION, spellcheck: 'false' });
		const length = h('input', { type: 'number', min: 1, value: '44100' }), rate = h('input', { type: 'number', min: 1, value: '44100' });
		const clipping = h('select', {}, h('option', { value: 'normalize' }, 'Normalize'), h('option', { value: 'clip' }, 'Clip'), h('option', { value: 'none' }, 'Overflow'));
		preset.addEventListener('change', () => { if(preset.value) expression.value = preset.value; });
		const result = await dialog('Generate Waveform', [
			h('div', { class: 'form-row' }, h('span', {}, 'Examples'), preset), expression,
			h('div', { class: 'form-line' }, h('label', { class: 'field' }, h('span', {}, 'Length (frames)'), length), h('label', { class: 'field' }, h('span', {}, 'Rate (Hz)'), rate), h('label', { class: 'field' }, h('span', {}, 'Too loud values'), clipping)),
			h('details', { style: 'margin-top: 10px' }, h('summary', {}, 'Functions'), h('ul', {}, ...EXPRESSION_HELP.map(e => h('li', {}, h('code', {}, e.name), ` – ${e.description}`)))),
		], [{ label: 'Cancel', value: false }, { label: 'Generate', value: true, kind: 'primary' }], { check: ok => {
			if(!ok) return null;
			if(!(Number(length.value) >= 1) || !(Number(rate.value) >= 1)) return 'Enter the length and rate.';
			return checkExpression(expression.value);
		} });
		if(!result) return;
		attempt(() => generateSample(app.doc, app.sample, { expression: expression.value, length: Number(length.value), rate: Number(rate.value), clipping: clipping.value as 'normalize' | 'clip' | 'none' }));
		this.wave.reset();
	}

	private async importRaw(): Promise<void> {
		const { app } = this, [file] = await pickFiles();
		if(!file) return;
		const data = new Uint8Array(await file.arrayBuffer());
		const v = await formDialog('Import Raw Data', {
			encoding: { label: 'Encoding', type: 'select', value: 'signed', options: [['signed', 'Signed'], ['unsigned', 'Unsigned'], ['delta', 'Delta'], ['float', 'Floating point (32 bit)'], ['ulaw', 'µ-Law'], ['alaw', 'A-Law']] },
			bits: { label: 'Bits', type: 'select', value: '8', options: [['8', '8'], ['16', '16'], ['24', '24'], ['32', '32']] },
			stereo: { label: 'Stereo', type: 'checkbox', value: false }, bigEndian: { label: 'Big endian', type: 'checkbox', value: false },
			offset: { label: 'Skip bytes', type: 'number', value: 0, min: 0, max: data.length }, rate: { label: 'Rate (Hz)', type: 'number', value: 8363, min: 1, max: 9999999 },
		}, 'Import', { intro: `“${file.name}”, ${data.length} bytes` });
		if(!v) return;
		attempt(() => {
			const bits = v.encoding === 'float' ? 32 : v.encoding === 'ulaw' || v.encoding === 'alaw' ? 16 : Number(v.bits) as 8 | 16 | 24 | 32;
			const source = readRawSample(data, { bits, stereo: v.stereo, interleaved: true, encoding: v.encoding as 'signed' | 'unsigned' | 'delta' | 'float' | 'ulaw' | 'alaw', bigEndian: v.bigEndian }, { offset: v.offset, rate: v.rate });
			if(!source.Samples[1]?.nLength) return toast('This data cannot be read with these settings.', 'error');
			ops.pasteSample(app.doc, app.sample, source.Samples[1]);
			this.wave.reset();
		});
	}
	private async export(): Promise<void> {
		const { app } = this;
		const v = await formDialog('Export Sample', { format: { label: 'Format', type: 'select', value: 'wav', options: [['wav', 'Wave (WAV)'], ['iff', 'Amiga IFF / 8SVX'], ['its', 'Impulse Tracker (ITS)'], ['s3i', 'Scream Tracker (S3I)'], ['raw', 'Raw data']] } }, 'Export');
		if(!v) return;
		attempt(() => {
			const name = (app.text(this.smp.name).trim() || `${app.fileName} ${String(app.sample).padStart(2, '0')}`).replace(/[\\/:*?"<>|]/g, '_');
			download(exportSample(app.doc, app.sample, v.format as SampleFileFormat), `${name}.${v.format}`);
			toast(`“${name}.${v.format}” has been exported.`);
		});
	}
	handleKey(e: KeyboardEvent): boolean {
		// The arrow keys move the cursor in the waveform.
		const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key], { wave } = this;
		if(!step || !wave.sample || document.activeElement !== wave.box) return false;
		e.preventDefault();
		const distance = step * (e.ctrlKey ? 100 : 1), sel = wave.selection ?? { start: 0, end: 0 }, move = (v: number): number => Math.max(0, Math.min(wave.sample!.nLength, v + distance));
		wave.select(e.shiftKey ? { ...sel, end: Math.max(sel.start, move(sel.end)) } : { start: move(sel.start), end: move(sel.start) });
		return true;
	}
}

const hasSustain = (app: App): boolean => (app.snd.m_nType & (D.MOD_TYPE_IT | D.MOD_TYPE_MPT)) !== 0;
export const panText = (v: number): string => (v === 128 ? 'Centre' : v < 128 ? `${Math.round(((128 - v) * 100) / 128)}% left` : `${Math.round(((v - 128) * 100) / 128)}% right`);
