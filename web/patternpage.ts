// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Pattern editor, based on mptrack/View_pat.cpp and mptrack/Ctrl_pat.cpp.

import * as D from '../src/defs.ts';
import {
	clipboard, describeEffect, describeVolumeCommand, effectName, effectParamToSlider, effectSliderRange, effectsOf, findEffect, findReplace, fitEffectParam, instrumentNoteName,
	isPcEvent, MAX_CHORD_NOTES, noteInOctave, pattern as ops, pcParam, pcValue, sliderToEffectParam, sliderToVolumeParam, splitNote, VOLUME_COMMANDS, volumeCommandName, volumeParamToSlider, volumeSliderMax,
} from '../src/editor/index.ts';
import { ModCommand } from '../src/modcommand.ts';
import { clamp } from '../src/util.ts';
import { affects, type App } from './app.ts';
import type { PlayPosition } from './audio.ts';
import type { Command, Commands } from './commands.ts';
import { attempt, button, colorToCss, type Control, cssToColor, dialog, formDialog, h, iconButton, type MenuItem, newId, newMergeKey, numberControl, selectControl, showMenu, toast } from './dom.ts';
import { OrderList } from './orderlist.ts';
import { amplifyDialog, findDialog, findNext, goToDialog, paramText, patternPropertiesDialog, type Search, transposeDialog } from './patterndialogs.ts';
import { PatternView } from './patternview.ts';
import { swingDialog } from './songdialogs.ts';

const { Column } = ops;
const SPECIAL_NOTES: Readonly<Record<string, number>> = { 'note.off': D.NOTE_KEYOFF, 'note.fade': D.NOTE_FADE, 'note.cut': D.NOTE_NOTECUT, 'note.pcs': D.NOTE_PCS, 'note.pc': D.NOTE_PC };

export class PatternPage {
	readonly el: HTMLElement;
	readonly view: PatternView;
	readonly orders: OrderList;
	private readonly app: App;
	private readonly commands: Commands;
	private readonly controls: Control[];
	private readonly effectBar = h('div', { class: 'effect-bar' });
	private search: Search | null = null;
	/** Cell that has been copied from the cursor with Enter */
	private copiedCell: ModCommand | null = null;
	/** Keys whose note has been recorded, with the channel */
	private readonly recorded = new Map<string, number>();

	constructor(app: App, commands: Commands) {
		this.app = app;
		this.commands = commands;
		this.orders = new OrderList(app);
		this.view = new PatternView(app, {
			onMenu: at => showMenu(this.menu(), at),
			onChannelMenu: (channel, at) => showMenu(this.channelMenu(channel), at),
			onDoubleClick: () => this.effectBar.querySelector<HTMLElement>('select:not(:disabled)')?.focus(),
		});
		commands.add(this.createCommands());

		this.controls = [
			selectControl({
				label: 'Pattern', get: () => String(app.pattern), set: v => app.setPattern(Number(v)),
				options: () => app.snd.Patterns.flatMap((pat, i) => (pat ? [[String(i), `${i}${pat.name ? `: ${app.text(pat.name)}` : ''}`] as const] : [])),
			}),
			selectControl({
				label: 'Instrument', get: () => String(app.instrument), set: v => app.selectInstrument(Number(v)),
				options: () => [['0', 'None'], ...Array.from({ length: app.instrumentCount }, (_, i) => [String(i + 1), `${String(i + 1).padStart(2, '0')}: ${app.instrumentName(i + 1)}`] as const)],
			}),
			numberControl({ label: 'Octave', min: 0, max: 9, get: () => app.settings.octave, set: v => app.set({ octave: Math.round(v) }), title: 'Octave of the lowest row of note keys' }),
			numberControl({ label: 'Step', min: 0, max: 64, get: () => app.settings.step, set: v => app.set({ step: Math.round(v) }), title: 'Rows that the cursor moves down after entering a note' }),
		];
		this.el = h('section', { class: 'page pattern-page', 'aria-label': 'Patterns' },
			h('div', { class: 'toolbar' }, ...this.controls.map(c => c.el),
				h('span', { class: 'button-group' },
					iconButton('add', 'Insert a new pattern after the current order', () => attempt(() => this.orders.insertNewPattern())),
					iconButton('copy', 'Duplicate the pattern', () => attempt(() => this.orders.duplicate()))),
				button('Properties…', () => { void patternPropertiesDialog(app); }, { title: 'Name, number of rows and time signature' }),
				button('Edit', e => showMenu(this.menu(), e.currentTarget as HTMLElement), { 'aria-haspopup': 'menu', class: 'dropdown' })),
			this.orders.el, this.view.el, this.effectBar);

		app.on('document', () => {
			this.search = null;
			this.update();
			this.view.layout();
			this.view.showCursor();
		});
		app.on('change', parts => {
			if(affects(parts, 'pattern', 'channels', 'song')) this.view.layout();
			if(affects(parts, 'pattern', 'orders')) this.orders.render();
			this.update();
		});
		let shown = -1;
		app.on('cursor', () => {
			if(shown !== app.pattern) this.view.layout();
			shown = app.pattern;
			this.orders.render();
			this.update();
			this.view.invalidate();
		});
		app.on('select', () => this.update());
		app.on('settings', () => {
			this.view.updateStyle();
			this.update();
		});
		app.on('page', () => {
			if(app.page !== 'pattern') return;
			this.view.layout();
			this.view.showCursor();
			this.focus();
		});
	}
	focus(): void { this.view.scroller.focus({ preventScroll: true }); }
	private update(): void {
		for(const control of this.controls) control.update();
		this.orders.render();
		this.updateEffectBar();
	}

	private lastFrame: PlayPosition | null = null;
	/** Called for every frame of the display */
	animate(pos: PlayPosition | null): void {
		const { app } = this, isPlaying = pos !== null && pos.mode !== 'stopped', follow = isPlaying && app.settings.follow;
		if(follow && (pos.pattern !== app.pattern || (pos.mode === 'song' && pos.order !== app.order))) {
			app.order = pos.order;
			app.pattern = pos.pattern;
			app.anchor = null;
			app.cursor = { ...app.cursor, row: Math.min(pos.row, app.numRows - 1) };
			app.emit('cursor');
		}
		if(follow && !app.hasSelection && pos.row !== app.cursor.row && pos.row < app.numRows) {
			app.cursor = { ...app.cursor, row: pos.row };
			app.anchor = null;
		}
		this.orders.setPlaying(isPlaying && pos.mode === 'song' ? pos.order : -1);
		// The controls below the pattern show the cell at the cursor again after the end.
		if(this.lastFrame && !isPlaying) this.updateEffectBar();
		else if(!this.lastFrame && isPlaying && follow) this.el.querySelector('#cell-info')!.textContent = '';
		this.lastFrame = isPlaying ? pos : null;
		this.view.setPlaying(isPlaying ? pos : null, follow);
	}

	// ---------------------------------------------------------------- Effect bar

	/** Text that describes the cell at the cursor */
	describeCell(): string {
		const { app } = this, { snd, cursor } = app, pattern = app.currentPattern;
		if(!pattern) return '';
		const m = pattern.get(cursor.row, cursor.channel), where = `Row ${cursor.row}, channel ${cursor.channel + 1}`;
		if(isPcEvent(m)) {
			const name = app.text(snd.m_MixPlugins[m.instr - 1]?.name ?? '');
			const param = snd.m_plugins[m.instr - 1]?.getParameterName(pcParam(m));
			return `${where}: Plugin ${m.instr}${name ? ` (${name})` : ''}, parameter ${pcParam(m)}${param ? ` (${param})` : ''} = ${pcValue(m)}`;
		}
		switch(cursor.column) {
		case Column.Note: return m.note ? `${where}: ${m.isNote() ? `Note ${instrumentNoteName(snd, m.note, m.instr, app.settings.noteNames)}` : { [D.NOTE_KEYOFF]: 'Note off', [D.NOTE_NOTECUT]: 'Note cut', [D.NOTE_FADE]: 'Note fade' }[m.note] ?? ''}` : where;
		case Column.Instrument: return m.instr ? `${where}: ${snd.m_nInstruments ? 'Instrument' : 'Sample'} ${m.instr} ${app.instrumentName(m.instr)}` : where;
		case Column.Volume: return `${where}${m.volcmd ? `: ${describeVolumeCommand(snd, m, app.settings.hexVolume)}` : ''}`;
		default: {
			const { value } = m.command ? snd.CalculateXParam(app.pattern, cursor.row, cursor.channel) : { value: m.param };
			return `${where}${m.command ? `: ${describeEffect(snd, m, value, cursor.channel) ?? 'Unknown effect'}` : ''}`;
		}
		}
	}

	private updateEffectBar(): void {
		const { app, effectBar } = this, { snd, doc, cursor } = app, pattern = app.currentPattern;
		if(!pattern || effectBar.contains(document.activeElement) && effectBar.querySelector('input:active')) return;
		const m = pattern.get(cursor.row, cursor.channel), type = snd.m_nType, isPc = isPcEvent(m);
		// Keeps the focus while the bar is created again
		const focused = [...effectBar.querySelectorAll('select, input')].indexOf(document.activeElement!);
		const merge = newMergeKey();
		const write = (name: string, change: (cell: ModCommand) => void, mergeKey?: string): void => {
			const { row, channel } = app.cursor, index = app.pattern;
			attempt(() => doc.edit(name, `pattern:${index}`, () => {
				const cell = doc.getPattern(index).get(row, channel);
				change(cell);
				doc.getPattern(index).set(row, channel, cell);
			}, { merge: mergeKey }));
		};
		const volumes = VOLUME_COMMANDS.filter(c => c.formats & type), effects = effectsOf(type);
		const effect = findEffect(type, m.command, m.param), effectIndex = effect ? effects.indexOf(effect) : -1;
		const [min, max] = effect ? effectSliderRange(snd, effect) : [0, 255];
		const output = h('output', { class: 'param' }, m.command ? paramText(m.param) : '');
		const volumeOutput = h('output', {}, m.volcmd && !isPc ? String(m.vol) : '');
		const select = (label: string, options: readonly (readonly [number, string])[], value: number, change: (v: number) => void): HTMLElement => {
			const el = h('select', { 'aria-label': label, disabled: isPc, onchange: () => change(Number(el.value)) }, ...options.map(([v, text]) => h('option', { value: String(v) }, text)));
			el.value = String(value);
			return el;
		};
		effectBar.replaceChildren(...[
			volumes.length ? h('span', { class: 'field' }, h('span', {}, 'Volume column'),
				select('Volume command', [[0, 'None'], ...volumes.map(c => [c.volcmd, volumeCommandName(type, c)] as const)], isPc ? 0 : m.volcmd, v => write('Volume Entry', cell => {
					cell.setVolume(v, v ? Math.min(v === D.VOLCMD_VOLUME && !cell.volcmd ? 64 : cell.vol, volumeSliderMax(type, v)) : 0);
				})),
				h('input', {
					type: 'range', 'aria-label': 'Volume parameter', min: 0, max: volumeSliderMax(type, m.volcmd), value: String(volumeParamToSlider(type, m.volcmd, m.vol)), disabled: isPc || !m.volcmd,
					oninput: (e: Event) => {
						const vol = sliderToVolumeParam(type, m.volcmd, Number((e.target as HTMLInputElement).value));
						write('Volume Entry', cell => cell.setVolume(m.volcmd, vol), merge);
						volumeOutput.textContent = String(vol);
					},
				}), volumeOutput) : null,
			h('span', { class: 'field' }, h('span', {}, 'Effect'),
				select('Effect', [[-1, 'None'], ...effects.map((e, i) => [i, effectName(type, e)] as const)], isPc ? -1 : effectIndex, v => write('Effect Entry', cell => {
					if(v < 0) cell.setEffect(0, 0);
					else cell.setEffect(effects[v].command, fitEffectParam(effects[v], cell.param));
				})),
				h('input', {
					type: 'range', 'aria-label': 'Effect parameter', min, max, value: String(effect ? effectParamToSlider(type, effect, m.param) : 0), disabled: isPc || !effect,
					oninput: (e: Event) => {
						const param = sliderToEffectParam(type, effect!, Number((e.target as HTMLInputElement).value));
						write('Effect Entry', cell => { cell.param = param; }, `${merge}e`);
						output.textContent = paramText(param);
						info.textContent = this.describeCell();
					},
					onchange: () => app.doc.history.endMerge(),
				}), output),
		].filter(el => el !== null));
		const info = h('span', { id: 'cell-info', class: 'cell-info', 'aria-live': 'polite' }, this.describeCell());
		effectBar.append(info);
		if(focused >= 0) ([...effectBar.querySelectorAll('select, input')][focused] as HTMLElement | undefined)?.focus();
	}

	// ---------------------------------------------------------------- Entry

	/** Whether notes are written at the row that is played */
	private get isLive(): boolean { return this.app.playback.isPlaying && this.app.settings.follow; }

	/** Moves the cursor by the edit step. */
	private step(): void {
		const { app } = this;
		if(!this.isLive && app.settings.step) this.moveRows(app.settings.step, false);
	}

	enterNote(id: string, key: number, velocity?: number): void {
		const { app } = this, { settings, cursor } = app, { note, instr, volume } = splitNote(app.doc, settings.split, key, app.instrument, velocity);
		const inRange = clamp(note, app.doc.specs.noteMin, app.doc.specs.noteMax);
		if(settings.previewNotes || !settings.record) {
			app.press(id, inRange, { instr: instr || app.entry.activeInstrument(app.cell), channel: cursor.channel, volume: volume === undefined ? undefined : volume * 4 });
		}
		if(!settings.record) return;
		const { cell, pos } = this.entryPosition();
		app.entry.note(cell, note, { instr, volume, tick: pos && settings.recordDelay ? pos.tick : 0, ticksPerRow: pos?.ticksPerRow });
		if(pos) this.recorded.set(id, cursor.channel);
		else this.step();
	}
	/** Position where notes are entered, and that of the playback while recording */
	private entryPosition(): { cell: App['cell']; pos: PlayPosition | null } {
		const { app } = this, pos = this.isLive ? app.playback.position() : null;
		return { pos, cell: pos ? { pattern: pos.pattern, row: Math.min(pos.row, app.snd.Patterns[pos.pattern]!.numRows - 1), channel: app.cursor.channel } : app.cell };
	}
	/** First note of the last chord, for chords that are relative to it */
	private lastChord = 0;
	/** Enters the chord of a note key in the channels to the right of the cursor. */
	enterChord(id: string, index: number): void {
		const { app } = this, { settings, entry, doc } = app, { cell, pos } = this.entryPosition(), key = noteInOctave(doc, index, settings.octave, app.instrument);
		const existing = doc.getPattern(cell.pattern).get(cell.row, cell.channel), { instr } = splitNote(doc, settings.split, key, app.instrument);
		const notes = entry.chordNotes(settings.chords[index], key, existing.isNote() ? existing.note : this.lastChord, noteInOctave(doc, 0, settings.octave, app.instrument));
		if(!notes.length) return;
		this.lastChord = notes[0];
		if(settings.previewNotes || !settings.record) {
			notes.forEach((note, i) => app.press(`${id}/${i}`, note, { instr: instr || entry.activeInstrument(cell), channel: cell.channel }));
		}
		if(!settings.record) return;
		entry.chord(cell, notes, instr);
		if(!pos) return this.step();
		notes.forEach((_, i) => { if(cell.channel + i < app.snd.GetNumChannels()) this.recorded.set(`${id}/${i}`, cell.channel + i); });
	}
	/** Ends a note or chord. */
	releaseNote(id: string): void {
		this.release(id);
		for(let i = 0; i <= MAX_CHORD_NOTES; i++) this.release(`${id}/${i}`);
	}
	private release(id: string): void {
		const { app } = this, channel = this.recorded.get(id);
		app.release(id);
		this.recorded.delete(id);
		const pos = channel !== undefined && app.settings.recordNoteOff && this.isLive ? app.playback.position() : null;
		if(pos && app.snd.isPattern(pos.pattern)) attempt(() => app.entry.noteOff({ pattern: pos.pattern, row: pos.row, channel: channel! }, app.settings.recordDelay ? pos.tick : 0));
	}
	private enterSpecial(note: number): void {
		if(!this.app.settings.record) return;
		if(this.app.entry.note(this.app.cell, note, {})) this.step();
	}

	/** Handles keys that enter something in the pattern. */
	handleKey(e: KeyboardEvent): boolean {
		const { app } = this, { cursor, settings } = app;
		if(e.ctrlKey || e.altKey || e.metaKey || !this.view.scroller.contains(document.activeElement)) return false;
		if(cursor.column === Column.Note) {
			const special = SPECIAL_NOTES[app.noteCommand(e) ?? ''], index = app.noteIndex(e.code, e.shiftKey), chord = e.shiftKey && index < 0 && !special ? app.noteIndex(e.code) : -1;
			if(index < 0 && chord < 0 && !special && !/^\d$/.test(e.key)) return false;
			e.preventDefault();
			if(e.repeat) return true;
			attempt(() => {
				if(index >= 0) this.enterNote(e.code, noteInOctave(app.doc, index, settings.octave, app.instrument));
				else if(chord >= 0) this.enterChord(e.code, chord);
				else if(special) this.enterSpecial(special);
				else if(settings.record && app.entry.type(app.cell, cursor.column, e.key)) this.step();
			});
			return true;
		}
		if(e.key.length !== 1 || e.key === ' ') return false;
		e.preventDefault();
		if(settings.record) attempt(() => app.entry.type(app.cell, cursor.column, e.key));
		return true;
	}
	handleKeyUp(e: KeyboardEvent): void { this.releaseNote(e.code); }

	// ---------------------------------------------------------------- Movement

	private moveRows(count: number, extend: boolean): void {
		const { app } = this, { cursor, numRows } = app, row = cursor.row + count;
		if(app.settings.continuousScroll && !extend) {
			if(row >= numRows && app.moveOrder(1, row - numRows)) return this.view.showCursor();
			if(row < 0 && app.moveOrder(-1, -1)) return this.view.showCursor();
		}
		app.setCursor({ row: clamp(row, 0, numRows - 1) }, extend);
		this.view.showCursor();
	}
	private moveColumns(direction: 1 | -1, extend: boolean): void {
		const { app } = this, hasVolume = /[a-z]/.test(app.doc.specs.volcommands), count = app.snd.GetNumChannels() * 5;
		const { channel, column } = app.cursor;
		let index = channel * 5 + column + direction;
		if(!hasVolume && ((index % 5) + 5) % 5 === Column.Volume) index += direction;
		index = extend ? clamp(index, 0, count - 1) : (index + count) % count;
		app.setCursor({ channel: Math.floor(index / 5), column: index % 5 as ops.Column }, extend);
		this.view.showCursor();
	}
	private moveTo(cursor: Partial<ops.PatternPosition>, extend: boolean): void {
		this.app.setCursor(cursor, extend);
		this.view.showCursor();
	}
	/** Next or previous cell that has something in the column of the cursor */
	private findEntry(direction: 1 | -1): void {
		const { app } = this, { cursor } = app, pattern = app.currentPattern!;
		for(let row = cursor.row + direction; row >= 0 && row < pattern.numRows; row += direction) {
			const m = pattern.get(row, cursor.channel);
			if([m.note, m.instr, m.volcmd, m.command, m.command][cursor.column]) return this.moveTo({ row }, false);
		}
	}

	// ---------------------------------------------------------------- Clipboard

	copyText(): string { return this.orders.hasFocus ? this.orders.copy() : clipboard.copySelection(this.app.snd, this.app.pattern, this.app.selection); }
	clear(): void {
		if(this.orders.hasFocus) this.orders.remove();
		else ops.clearSelection(this.app.doc, this.app.pattern, this.app.selection);
	}
	pasteText(text: string, mode: clipboard.PasteMode = 'overwrite'): void {
		if(!attempt(() => this.app.paste(text, mode))) toast('The clipboard does not contain any pattern data.');
		this.view.showCursor(false);
	}

	// ---------------------------------------------------------------- Commands

	private createCommands(): Record<string, Command> {
		const { app, view } = this, page = 'pattern', out: Record<string, Command> = {};
		const add = (group: string, id: string, label: string, keys: string | readonly string[], run: () => unknown, more: Partial<Command> = {}): void => {
			out[id] = { group, label, keys: typeof keys === 'string' ? (keys ? [keys] : []) : keys, run, page, ...more };
		};
		const range = (): ops.Selection => app.selection;
		const paste = (mode: clipboard.PasteMode) => async (): Promise<void> => this.pasteText(await app.readText(), mode);
		const edit = 'Pattern: Editing', select = 'Pattern: Selection', move = 'Pattern: Cursor', change = 'Pattern: Changing values', channel = 'Pattern: Channels';

		add(edit, 'pat.cut', 'Cut', '', () => { void app.copyText(this.copyText()); this.clear(); });
		add(edit, 'pat.copy', 'Copy', '', () => app.copyText(this.copyText()));
		add(edit, 'pat.paste', 'Paste', 'Shift+Insert', paste('overwrite'));
		add(edit, 'pat.pasteMix', 'Mix Paste', 'Ctrl+Shift+V', paste('mix'));
		add(edit, 'pat.pasteMixIT', 'Mix Paste (IT Style)', '', paste('mixIT'));
		add(edit, 'pat.pasteFlood', 'Paste Flood', '', paste('flood'));
		add(edit, 'pat.pastePush', 'Push Forward Paste', 'Ctrl+Alt+V', paste('pushForward'));
		add(edit, 'pat.clear', 'Clear Selection', 'Delete', () => this.clear());
		add(edit, 'pat.clearStep', 'Clear and Step', 'Ctrl+Delete', () => { this.clear(); this.step(); });
		add(edit, 'pat.clearIT', 'Clear Note and Instrument', ['Shift+Delete', 'Shift+.'], () => { ops.clearSelection(app.doc, app.pattern, range(), { instrumentWithNote: true }); this.step(); });
		add(edit, 'pat.copyCell', 'Pick Up Cell at Cursor', 'Enter', () => {
			this.copiedCell = app.currentPattern!.get(app.cursor.row, app.cursor.channel);
			if(this.copiedCell.instr && !isPcEvent(this.copiedCell)) app.selectInstrument(this.copiedCell.instr);
		});
		add(edit, 'pat.pasteCell', 'Enter Picked Up Cell', 'Space', () => {
			const m = this.copiedCell, { column } = app.cursor;
			if(!m || !app.settings.record) return;
			const part = column === Column.Note ? m : column === Column.Instrument ? { instr: m.instr } : column === Column.Volume ? { volcmd: m.volcmd, vol: m.vol } : { command: m.command, param: m.param };
			app.entry.setCell(app.cell, part);
			this.step();
		});
		add(edit, 'pat.insertRow', 'Insert Row', 'Insert', () => ops.insertRows(app.doc, app.pattern, range()));
		add(edit, 'pat.insertWholeRow', 'Insert Row in All Channels', 'Ctrl+Insert', () => ops.insertRows(app.doc, app.pattern, this.wholeRows()));
		add(edit, 'pat.insertRowGlobal', 'Insert Row in Following Patterns', 'Ctrl+Alt+Insert', () => ops.insertRows(app.doc, app.pattern, this.wholeRows(), { order: app.order }));
		add(edit, 'pat.deleteRow', 'Delete Row', 'Backspace', () => { ops.deleteRows(app.doc, app.pattern, range()); });
		add(edit, 'pat.deleteWholeRow', 'Delete Row in All Channels', 'Ctrl+Backspace', () => ops.deleteRows(app.doc, app.pattern, this.wholeRows()));
		add(edit, 'pat.deleteRowGlobal', 'Delete Row in Following Patterns', 'Ctrl+Alt+Backspace', () => ops.deleteRows(app.doc, app.pattern, this.wholeRows(), { order: app.order }));
		add(edit, 'pat.find', 'Find and Replace…', 'Ctrl+F', () => this.find());
		add(edit, 'pat.findNext', 'Find Next', 'F3', () => (this.search ? findNext(app, this.search) && view.showCursor() : this.find()));
		add(edit, 'pat.replaceNext', 'Replace and Find Next', 'Shift+F3', () => {
			const { search } = this;
			if(search?.last && search.replace) findReplace.replaceOne(app.doc, search.find, search.replace, search.last);
			if(search && findNext(app, search)) view.showCursor();
		}, { enabled: () => this.search?.replace !== undefined && this.search?.replace !== null });
		add(edit, 'pat.goto', 'Go To…', 'Ctrl+G', () => goToDialog(app).then(() => view.showCursor()));

		add(select, 'pat.selectAll', 'Select Pattern', 'Ctrl+5', () => app.select(ops.selectChannels(app.currentPattern!)));
		add(select, 'pat.selectChannel', 'Select Channel', 'Ctrl+L', () => app.select(ops.selectChannels(app.currentPattern!, range().firstChannel, range().lastChannel)));
		add(select, 'pat.selectColumn', 'Select Column', 'Ctrl+Shift+L', () => app.select({ ...range(), firstRow: 0, lastRow: app.numRows - 1 }));
		add(select, 'pat.selectBeat', 'Select Beat', 'Ctrl+B', () => app.select(ops.selectBeats(app.snd, app.currentPattern!, range(), 'beat')));
		add(select, 'pat.selectMeasure', 'Select Measure', 'Ctrl+Shift+B', () => app.select(ops.selectBeats(app.snd, app.currentPattern!, range(), 'measure')));

		const both = (id: string, label: string, key: string, run: (extend: boolean) => void): void => {
			add(move, `pat.${id}`, label, key, () => run(false));
			add(move, `pat.${id}Select`, `${label} (Select)`, key.replace(/([^+]+)$/, 'Shift+$1'), () => run(true));
		};
		both('up', 'Up', 'ArrowUp', x => this.moveRows(-1, x));
		both('down', 'Down', 'ArrowDown', x => this.moveRows(1, x));
		both('left', 'Left', 'ArrowLeft', x => this.moveColumns(-1, x));
		both('right', 'Right', 'ArrowRight', x => this.moveColumns(1, x));
		both('upStep', 'Up by Edit Step', 'Alt+ArrowUp', x => this.moveRows(-Math.max(1, app.settings.step), x));
		both('downStep', 'Down by Edit Step', 'Alt+ArrowDown', x => this.moveRows(Math.max(1, app.settings.step), x));
		const measure = (): number => app.currentPattern!.rowsPerMeasure || app.snd.m_nDefaultRowsPerMeasure, beat = (): number => app.currentPattern!.rowsPerBeat || app.snd.m_nDefaultRowsPerBeat;
		both('measureUp', 'Up by a Measure', 'PageUp', x => this.moveRows(-measure(), x));
		both('measureDown', 'Down by a Measure', 'PageDown', x => this.moveRows(measure(), x));
		both('beatUp', 'Up by a Beat', 'Alt+PageUp', x => this.moveRows(-beat(), x));
		both('beatDown', 'Down by a Beat', 'Alt+PageDown', x => this.moveRows(beat(), x));
		both('home', 'First Channel', 'Home', x => this.moveTo({ channel: 0, column: app.cursor.channel === 0 ? Column.Note : app.cursor.column }, x));
		both('end', 'Last Channel', 'End', x => this.moveTo({ channel: app.snd.GetNumChannels() - 1 }, x));
		both('top', 'First Row', 'Ctrl+Home', x => this.moveTo({ row: 0 }, x));
		both('bottom', 'Last Row', 'Ctrl+End', x => this.moveTo({ row: app.numRows - 1 }, x));
		add(move, 'pat.start', 'Start of Pattern', 'Ctrl+Alt+Home', () => this.moveTo({ row: 0, channel: 0, column: Column.Note }, false));
		add(move, 'pat.prevEntry', 'Previous Entry in Column', 'Ctrl+Alt+ArrowUp', () => this.findEntry(-1));
		add(move, 'pat.nextEntry', 'Next Entry in Column', 'Ctrl+Alt+ArrowDown', () => this.findEntry(1));
		add(move, 'pat.nextChannel', 'Next Channel', 'Tab', () => this.moveTo({ channel: (app.cursor.channel + 1) % app.snd.GetNumChannels(), column: Column.Note }, false), { enabled: () => view.scroller.contains(document.activeElement) });
		add(move, 'pat.prevChannel', 'Previous Channel', 'Shift+Tab', () => {
			const { channel: chn, column } = app.cursor, count = app.snd.GetNumChannels();
			this.moveTo({ channel: column !== Column.Note ? chn : (chn + count - 1) % count, column: Column.Note }, false);
		});
		add(move, 'pat.nextOrder', 'Next Order', 'Ctrl+ArrowRight', () => { app.moveOrder(1, app.cursor.row); });
		add(move, 'pat.prevOrder', 'Previous Order', 'Ctrl+ArrowLeft', () => { app.moveOrder(-1, app.cursor.row); });
		const nextPattern = (direction: number) => (): void => {
			let pat = app.pattern + direction;
			while(pat >= 0 && pat < app.snd.Patterns.length && !app.snd.isPattern(pat)) pat += direction;
			app.setPattern(pat);
		};
		add(move, 'pat.nextPattern', 'Next Pattern', 'Num+', nextPattern(1));
		add(move, 'pat.prevPattern', 'Previous Pattern', 'Num-', nextPattern(-1));
		add(move, 'pat.nextInstrument', 'Next Instrument', 'Ctrl+ArrowDown', () => app.selectInstrument(app.instrument + 1));
		add(move, 'pat.prevInstrument', 'Previous Instrument', 'Ctrl+ArrowUp', () => app.selectInstrument(app.instrument - 1));
		add(move, 'pat.orders', 'Go to Order List', 'Ctrl+Tab', () => this.orders.focus());

		const transpose = (n: number) => (): void => ops.transpose(app.doc, app.pattern, range(), n);
		add(change, 'pat.transposeUp', 'Transpose +1', 'Ctrl+Q', transpose(1));
		add(change, 'pat.transposeDown', 'Transpose −1', 'Ctrl+A', transpose(-1));
		add(change, 'pat.octaveUp', 'Transpose +1 Octave', 'Ctrl+Shift+Q', transpose(ops.OCTAVE));
		add(change, 'pat.octaveDown', 'Transpose −1 Octave', 'Ctrl+Shift+A', transpose(-ops.OCTAVE));
		add(change, 'pat.transpose', 'Transpose…', 'Ctrl+Alt+T', () => transposeDialog(app));
		add(change, 'pat.valueUp', 'Increase Values', ['Ctrl+Num+', 'Ctrl+='], () => ops.adjustValues(app.doc, app.pattern, range(), 1));
		add(change, 'pat.valueDown', 'Decrease Values', ['Ctrl+Num-', 'Ctrl+-'], () => ops.adjustValues(app.doc, app.pattern, range(), -1));
		add(change, 'pat.valueUpCoarse', 'Increase Values Coarsely', ['Ctrl+Shift+Num+', 'Ctrl+Shift+='], () => ops.adjustValues(app.doc, app.pattern, range(), 1, true));
		add(change, 'pat.valueDownCoarse', 'Decrease Values Coarsely', ['Ctrl+Shift+Num-', 'Ctrl+Shift+-'], () => ops.adjustValues(app.doc, app.pattern, range(), -1, true));
		add(change, 'pat.amplify', 'Amplify…', 'Ctrl+M', () => amplifyDialog(app));
		add(change, 'pat.setInstrument', 'Set Instrument', 'Ctrl+I', () => ops.setInstrument(app.doc, app.pattern, range(), app.instrument));
		const interpolate = (column: ops.Column) => (): void => {
			// The columns that are not part of the selection can be interpolated, too.
			const sel = { ...range(), firstColumn: Column.Note, lastColumn: Column.Param }, isCell = !app.hasSelection;
			const result = ops.interpolate(app.doc, app.pattern, isCell ? { ...sel, firstColumn: column, lastColumn: column } : sel, column);
			if(!result) toast('There is nothing to interpolate. Select rows whose first and last cell contain the same kind of command.');
		};
		add(change, 'pat.interpolateNote', 'Interpolate Notes', '', interpolate(Column.Note));
		add(change, 'pat.interpolateInstrument', 'Interpolate Instruments', '', interpolate(Column.Instrument));
		add(change, 'pat.interpolateVolume', 'Interpolate Volume Column', 'Ctrl+J', interpolate(Column.Volume));
		add(change, 'pat.interpolateEffect', 'Interpolate Effects', 'Ctrl+K', interpolate(Column.Effect));
		add(change, 'pat.growSelection', 'Grow Selection', 'Alt+E', () => app.select(ops.growSelection(app.doc, app.pattern, range())));
		add(change, 'pat.shrinkSelection', 'Shrink Selection', 'Alt+D', () => app.select(ops.shrinkSelection(app.doc, app.pattern, range())));
		add(change, 'pat.expand', 'Expand Pattern', 'Ctrl+Alt+E', () => ops.expandPattern(app.doc, app.pattern));
		add(change, 'pat.shrink', 'Shrink Pattern', 'Ctrl+Alt+D', () => ops.shrinkPattern(app.doc, app.pattern));
		add(change, 'pat.split', 'Split Pattern at Cursor', '', () => { ops.splitPattern(app.doc, app.pattern, app.cursor.row); });
		add(change, 'pat.properties', 'Pattern Properties…', 'Alt+Shift+P', () => patternPropertiesDialog(app));
		add(change, 'pat.swing', 'Tempo Swing of Pattern…', '', () => swingDialog(app, app.pattern), { enabled: () => app.snd.m_nType === D.MOD_TYPE_MPT });
		add(change, 'pat.duplicate', 'Duplicate Pattern', 'Ctrl+D', () => this.orders.duplicate());
		add(change, 'pat.new', 'New Pattern', '', () => this.orders.insertNewPattern());

		add(channel, 'pat.mute', 'Mute Channel', 'F10', () => app.doc.muteChannel(app.cursor.channel, !app.doc.isChannelMuted(app.cursor.channel)));
		add(channel, 'pat.solo', 'Solo Channel', 'Ctrl+F10', () => app.doc.soloChannel(app.cursor.channel));
		add(channel, 'pat.unmute', 'Unmute All Channels', 'Ctrl+Alt+F10', () => app.doc.muteChannels(() => false));
		add(channel, 'pat.menu', 'Context Menu', ['Shift+F10', 'ContextMenu'], () => {
			const rect = view.el.getBoundingClientRect();
			showMenu(this.menu(), { x: rect.left + 80, y: rect.top + 80 });
		});
		add('Playback', 'pat.playRow', 'Play Row', 'Ctrl+Enter', () => {
			app.play('row', 'cursor');
			this.moveRows(1, false);
		});
		return out;
	}
	/** The selected rows in all channels */
	private wholeRows(): ops.Selection {
		const { firstRow, lastRow } = this.app.selection;
		return { ...ops.selectChannels(this.app.currentPattern!), firstRow, lastRow };
	}
	private async find(): Promise<void> {
		const { app } = this, result = await findDialog(app);
		if(!result) return;
		this.search = result.search;
		if(result.action === 'find') {
			if(findNext(app, this.search)) this.view.showCursor();
			return;
		}
		const count = attempt(() => findReplace.replaceAll(app.doc, result.search.find, result.search.replace!));
		if(count !== undefined) toast(count === 1 ? '1 cell has been changed.' : `${count} cells have been changed.`);
	}

	menu(): MenuItem[] {
		const cut = this.commands.menu('pat.cut', 'pat.copy', 'pat.paste');
		// These are handled by the browser.
		['Ctrl+X', 'Ctrl+C', 'Ctrl+V'].forEach((hint, i) => { (cut[i] as { hint: string }).hint = hint; });
		return [...cut, ...this.commands.menu(
			'pat.pasteMix', 'pat.pasteFlood', 'pat.pastePush', 'pat.clear', '-', 'pat.transposeUp', 'pat.transposeDown', 'pat.octaveUp', 'pat.octaveDown', 'pat.transpose', '-',
			'pat.amplify', 'pat.setInstrument', 'pat.interpolateNote', 'pat.interpolateInstrument', 'pat.interpolateVolume', 'pat.interpolateEffect', 'pat.growSelection', 'pat.shrinkSelection', '-',
			'pat.insertRow', 'pat.deleteRow', 'pat.insertWholeRow', 'pat.deleteWholeRow', '-', 'pat.split', 'pat.expand', 'pat.shrink', 'pat.properties', 'pat.swing')];
	}

	private channelMenu(channel: number): MenuItem[] {
		const { app } = this, { doc, snd } = app, count = snd.GetNumChannels(), { channelsMin, channelsMax } = doc.specs;
		const run = (fn: () => void) => () => { attempt(fn); };
		return [
			{ label: 'Mute', checked: doc.isChannelMuted(channel), run: () => app.doc.muteChannel(channel, !doc.isChannelMuted(channel)) },
			{ label: 'Solo', hint: 'Ctrl+click', run: () => app.doc.soloChannel(channel) },
			{ label: 'Unmute All', run: () => this.commands.run('pat.unmute') },
			'-',
			{ label: 'Rename…', run: () => { void this.renameChannel(channel); } },
			{ label: 'Colour…', disabled: !doc.hasChannelColors, run: () => { void this.colorChannel(channel); } },
			{ label: 'Channel Settings', run: () => app.show('general') },
			{ label: 'Transpose Channel…', run: () => {
				void formDialog('Transpose Channel', { amount: { label: 'Semitones', type: 'number', value: 1, min: -120, max: 120 } }, 'Transpose', { intro: `All notes of channel ${channel + 1} in the whole song are transposed.` })
					.then(v => v && attempt(() => ops.transposeChannel(doc, channel, v.amount)));
			} },
			'-',
			{ label: 'Insert Channel Before', disabled: count >= channelsMax, run: run(() => doc.insertChannels(1, channel)) },
			{ label: 'Insert Channel After', disabled: count >= channelsMax, run: run(() => doc.insertChannels(1, channel + 1)) },
			{ label: 'Duplicate Channel', disabled: count >= channelsMax, run: run(() => doc.duplicateChannels([channel])) },
			{ label: 'Move Left', disabled: channel === 0, run: run(() => doc.moveChannel(channel, channel - 1)) },
			{ label: 'Move Right', disabled: channel === count - 1, run: run(() => doc.moveChannel(channel, channel + 1)) },
			{ label: 'Remove Channel', disabled: count <= channelsMin, run: run(() => doc.removeChannels([channel])) },
		];
	}
	private async colorChannel(channel: number): Promise<void> {
		const { app } = this, { color } = app.snd.ChnSettings[channel], id = newId();
		const input = h('input', { type: 'color', id, value: color === undefined ? '#4090c0' : colorToCss(color) });
		const result = await dialog(`Channel ${channel + 1}`, [h('div', { class: 'form-row' }, h('label', { for: id }, 'Colour'), input)],
			[...(color === undefined ? [] : [{ label: 'Remove', value: 'remove', kind: 'danger' as const }]), { label: 'Cancel', value: '' }, { label: 'Apply', value: 'apply', kind: 'primary' }]);
		if(result) attempt(() => app.doc.setChannelProperties(channel, { color: result === 'apply' ? cssToColor(input.value) : null }));
	}
	private async renameChannel(channel: number): Promise<void> {
		const { app } = this, v = await formDialog(`Channel ${channel + 1}`, { name: { label: 'Name', type: 'text', value: app.text(app.snd.ChnSettings[channel].szName) } }, 'Rename');
		if(v) attempt(() => app.doc.setChannelProperties(channel, { szName: app.encode(v.name) }));
	}
}
