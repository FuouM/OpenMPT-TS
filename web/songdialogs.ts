// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Dialogs that change the song immediately: macros, tempo swing and compatibility settings, based on mptrack/MIDIMacroDialog.cpp,
// mptrack/TempoSwingDialog.cpp and mptrack/dlg_misc.cpp.

import * as D from '../src/defs.ts';
import {
	checkMacro, controllerName, defaultPlayBehaviours, FIXED_MACROS, type FixedMacro, fixedMacroType, getTempoSwing, MACRO_LETTERS, macroTargets, MAX_MACRO_LENGTH, MAX_MACRO_PARAMETER, MAX_SWING,
	normalizeSwing, PARAMETERED_MACROS, type ParameteredMacro, parameteredMacroType, playBehaviours, resetMacros, setFixedMacros, setMacros, setParameteredMacro, setTempoSwing,
} from '../src/editor/index.ts';
import { pluginParameters } from '../src/plugins/manager.ts';
import { hex } from '../src/util.ts';
import type { App } from './app.ts';
import { alertDialog, attempt, button, dialog, h, newId, newMergeKey } from './dom.ts';
import { pluginName, pluginType } from './plugins.ts';

/** Shows a dialog whose controls change the song. They are updated after every change, and undo and redo work as usual. */
export async function songDialog(app: App, title: string, content: readonly (Node | null)[], update: () => void, { wide = true } = {}): Promise<void> {
	const stop = app.on('change', update);
	const body = h('div', { class: 'song-dialog' }, ...content);
	body.addEventListener('keydown', e => {
		const target = e.target as HTMLElement;
		if(!e.ctrlKey && !e.metaKey || e.altKey || !/^[zy]$/i.test(e.key) || target.matches('input[type=text], input[type=number], input[type=search]')) return;
		e.preventDefault();
		if(e.key.toLowerCase() === 'y' || e.shiftKey) app.doc.redo();
		else app.doc.undo();
	});
	update();
	try {
		const closed = dialog(title, [body], [{ label: 'Close', value: true, kind: 'primary' }], { wide });
		// The controls check their values themselves, and the dialog can always be closed.
		body.closest('form')!.noValidate = true;
		await closed;
	} finally {
		stop();
	}
}
/** In a dialog, Enter should finish the input in a text field instead of closing the dialog. */
export const commitOnEnter = (e: KeyboardEvent): void => {
	if(e.key !== 'Enter') return;
	e.preventDefault();
	(e.target as HTMLElement).dispatchEvent(new Event('change', { bubbles: true }));
};
const setOptions = (el: HTMLSelectElement, options: readonly (readonly [string, string])[]): void => {
	const key = JSON.stringify(options);
	if(el.dataset.options === key) return;
	el.dataset.options = key;
	el.replaceChildren(...options.map(([value, text]) => h('option', { value }, text)));
};

// ---------------------------------------------------------------- Macros

export async function macroDialog(app: App): Promise<void> {
	const { snd, doc } = app, config = snd.m_MidiCfg;
	if(!(snd.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_IT | D.MOD_TYPE_MPT))) {
		await alertDialog('Macros', `The ${doc.formatName} format does not support macros.`);
		return;
	}
	const run = (fn: () => void): void => {
		attempt(fn);
		update();
	};
	const parameterNames = (): string[] => {
		const names = Array.from({ length: MAX_MACRO_PARAMETER + 1 }, () => [] as string[]);
		for(const slot of snd.m_MixPlugins) {
			const type = pluginType(slot);
			if(type) pluginParameters(type).forEach((p, i) => { if(!names[i].includes(p.name)) names[i].push(p.name); });
		}
		return names.map((list, i) => `${i}${list.length ? `: ${list.join(' / ')}` : ''}`);
	};
	const text = (label: string, write: (v: string) => void): HTMLInputElement => {
		const input = h('input', {
			type: 'text', 'aria-label': label, maxlength: MAX_MACRO_LENGTH, spellcheck: 'false', autocomplete: 'off', class: 'macro-text', onkeydown: commitOnEnter,
			oninput: () => input.setCustomValidity(checkMacro(input.value.trim()) ?? ''),
			onchange: () => run(() => write(input.value.trim())),
		});
		return input;
	};
	const show = (input: HTMLInputElement, value: string): void => {
		input.value = value;
		input.setCustomValidity('');
	};
	const rows = Array.from({ length: 16 }, (_, i) => {
		const name = `SF${hex(i, 1)}`;
		const kind = h('select', { 'aria-label': `Function of ${name}`, onchange: () => {
			if(kind.value === 'custom') input.focus();
			else run(() => setParameteredMacro(doc, i, kind.value as Exclude<ParameteredMacro, 'custom'>, parameteredMacroType(config, i).param));
		} }, ...Object.entries(PARAMETERED_MACROS).map(([value, label]) => h('option', { value }, label.replace(/\.\.\.$/, ''))));
		const param = h('select', { 'aria-label': `Parameter of ${name}`, onchange: () => run(() => setParameteredMacro(doc, i, kind.value as 'midiCC', Number(param.value))) });
		const input = text(`Text of ${name}`, v => setMacros(doc, { parametered: { [i]: v } })), targets = h('td', { class: 'macro-targets' });
		return {
			el: h('tr', {}, h('th', { scope: 'row' }, name), h('td', {}, kind), h('td', {}, param), h('td', {}, input), targets),
			update: (names: () => readonly string[]) => {
				const macro = parameteredMacroType(config, i);
				kind.value = macro.kind;
				param.hidden = macro.kind !== 'midiCC' && macro.kind !== 'pluginParameter';
				if(macro.kind === 'midiCC') setOptions(param, Array.from({ length: 128 }, (_v, cc) => [String(cc), `${cc}${controllerName(cc) ? `: ${controllerName(cc)}` : ''}`]));
				else if(macro.kind === 'pluginParameter') setOptions(param, names().map((label, p) => [String(p), label]));
				param.value = String(macro.param);
				show(input, config.SFx[i]);
				const used = macroTargets(snd, i).map(t => `${t.plugin + 1}: ${pluginName(app, snd.m_MixPlugins[t.plugin])}`).join(', ');
				targets.textContent = targets.title = used;
			},
		};
	});
	const presetId = newId(), fixedId = newId();
	const preset = h('select', { id: presetId, onchange: () => {
		if(preset.value === 'custom') fixedText.focus();
		else run(() => setFixedMacros(doc, preset.value as Exclude<FixedMacro, 'custom'>));
	} }, ...Object.entries(FIXED_MACROS).map(([value, label]) => h('option', { value }, label.replace(/ - /g, '–').replace(/ controls /, ': '))));
	const fixed = h('select', { id: fixedId, onchange: () => update() });
	const fixedText = text('Text of the fixed macro', v => setMacros(doc, { fixed: { [fixed.value]: v } }));
	const update = (): void => {
		let names: string[] | null = null;
		for(const row of rows) row.update(() => (names ??= parameterNames()));
		preset.value = fixedMacroType(config);
		const selected = fixed.value || '0';
		setOptions(fixed, config.Zxx.map((macro, i) => [String(i), `Z${hex(i + 0x80, 2)}: ${macro || 'unused'}`]));
		fixed.value = selected;
		show(fixedText, config.Zxx[Number(selected)]);
	};
	await songDialog(app, 'Macros', [
		h('fieldset', {}, h('legend', {}, 'Parametered macros'),
			h('p', { class: 'hint' }, 'SF0 to SFF select the macro of a channel. It is then used by the effects Z00 to Z7F, whose parameter is z.'),
			h('div', { class: 'table-scroll' }, h('table', { class: 'macro-table' }, h('thead', {}, h('tr', {}, ...['', 'Function', 'Parameter', 'Text', 'Plugins'].map(t => h('th', { scope: 'col' }, t)))), h('tbody', {}, ...rows.map(r => r.el))))),
		h('fieldset', {}, h('legend', {}, 'Fixed macros'),
			h('div', { class: 'form-row' }, h('label', { for: presetId }, 'Function'), preset),
			h('div', { class: 'form-row' }, h('label', { for: fixedId }, 'Macro'), h('span', { class: 'macro-fixed' }, fixed, fixedText))),
		h('details', {}, h('summary', {}, 'Characters in macros'),
			h('dl', { class: 'macro-help' }, ...MACRO_LETTERS.flatMap(([letters, meaning]) => [h('dt', {}, letters), h('dd', {}, meaning)])),
			h('p', { class: 'hint' }, 'Macros contain MIDI messages. F0F0 is followed by the number of an internal message: 00 = cutoff, 01 = resonance, 02 = filter mode, 03 = dry/wet ratio, 80 and above = plugin parameter.')),
		h('div', { class: 'row' }, button('Reset All Macros', () => run(() => resetMacros(doc)))),
	], update);
}

// ---------------------------------------------------------------- Tempo swing

/** `pattern` is null for the settings of the song. */
export async function swingDialog(app: App, pattern: number | null = null): Promise<void> {
	const { doc, snd } = app, index = pattern ?? undefined;
	if(snd.m_nType !== D.MOD_TYPE_MPT) {
		await alertDialog('Tempo Swing', `The ${doc.formatName} format does not support tempo swing.`);
		return;
	}
	const list = h('div', { class: 'swing-list' }), groupId = newId();
	const groupSize = h('select', { id: groupId });
	const hasOwn = (): boolean => (pattern === null ? snd.m_tempoSwing.length > 0 : doc.getPattern(pattern).tempoSwing.length > 0);
	const isModern = (): boolean => snd.m_nTempoMode === D.TempoMode.Modern;
	/** Positions of the sliders, which differ from the resulting lengths because the tempo stays the same */
	let positions: number[] = [], merge: string | null = null;
	const percent = (v: number): string => `${Math.round(v * 100)}%`;
	const show = (): void => {
		const result = normalizeSwing(positions.map(v => 1 + v));
		[...list.children].forEach((row, i) => {
			const slider = row.querySelector('input')!;
			slider.value = String(positions[i]);
			slider.setAttribute('aria-valuetext', percent(result[i]));
			row.querySelector('output')!.textContent = percent(result[i]);
		});
		own.textContent = pattern === null ? '' : hasOwn() ? 'This pattern has its own swing.' : 'This pattern uses the swing of the song.';
		useGlobal.disabled = !hasOwn();
		mode.hidden = isModern();
	};
	const apply = (rows: readonly number[] | null): void => {
		merge ??= newMergeKey();
		attempt(() => setTempoSwing(doc, rows, index, { merge: merge! }));
	};
	const update = (): void => {
		// The positions are kept while a slider is moved.
		if(merge && positions.length) return show();
		positions = getTempoSwing(doc, index).map(v => Math.max(-MAX_SWING, Math.min(MAX_SWING, v - 1)));
		if(list.childElementCount !== positions.length) {
			list.replaceChildren(...positions.map((_, i) => {
				const id = newId();
				return h('div', { class: 'swing-row' }, h('label', { for: id }, `Row ${i + 1}`), h('input', {
					id, type: 'range', min: -MAX_SWING, max: MAX_SWING, step: 0.01,
					oninput: (e: Event) => {
						const value = Number((e.target as HTMLInputElement).value), size = Number(groupSize.value), group = Math.floor(i / size);
						// Every second group gets the same value.
						positions = positions.map((v, row) => (Math.floor(row / size) % 2 === group % 2 && (size > 1 || row === i) ? value : v));
						apply(positions.map(v => 1 + v));
						show();
					},
					onchange: () => { merge = null; },
				}), h('output', { for: id }));
			}));
			const sizes = positions.map((_, i) => i + 1).filter(n => n === 1 || (n * 2 <= positions.length && positions.length % (n * 2) === 0));
			setOptions(groupSize, [['1', 'Each row'], ...sizes.filter(n => n > 1).map(n => [String(n), `Alternating groups of ${n} rows`] as const)]);
		}
		show();
	};
	const own = h('p', { class: 'hint' });
	const reset = (rows: readonly number[] | null): void => {
		merge = null;
		apply(rows);
		merge = null;
		positions = [];
		update();
	};
	const useGlobal = button('Use the Swing of the Song', () => reset(null), { hidden: pattern === null });
	const mode = h('div', { class: 'notice' }, h('span', {}, 'Tempo swing only works in the modern tempo mode.'), button('Use the Modern Tempo Mode', () => attempt(() => doc.setSongProperties({ tempoMode: D.TempoMode.Modern }))));
	await songDialog(app, pattern === null ? 'Tempo Swing' : `Tempo Swing of Pattern ${pattern}`, [
		h('p', {}, 'Changes the length of the rows in a beat. The length of the beat stays the same.'), mode,
		h('div', { class: 'form-row' }, h('label', { for: groupId }, 'A slider changes'), groupSize), list, own,
		h('div', { class: 'row' }, button('Reset', () => reset(getTempoSwing(doc, index).map(() => 1))), useGlobal),
	], update, { wide: false });
}

// ---------------------------------------------------------------- Compatibility

export async function behaviourDialog(app: App): Promise<void> {
	const { doc } = app, list = h('div', { class: 'behaviour-list' }), rows = new Map<number, { el: HTMLElement; input: HTMLInputElement }>();
	const filter = h('input', { type: 'search', placeholder: 'Find a setting', 'aria-label': 'Find a setting', oninput: () => applyFilter() });
	const onlyChanged = h('input', { type: 'checkbox', onchange: () => applyFilter() }), summary = h('p', { class: 'hint', 'aria-live': 'polite' });
	const applyFilter = (): void => {
		const text = filter.value.trim().toLowerCase();
		for(const { el } of rows.values()) el.hidden = !el.textContent!.toLowerCase().includes(text) || (onlyChanged.checked && !el.classList.contains('changed'));
	};
	const update = (): void => {
		const all = playBehaviours(doc);
		for(const { index, description, enabled, isDefault, isSupported } of all) {
			let row = rows.get(index);
			if(!row) {
				const id = newId(), input = h('input', { id, type: 'checkbox', onchange: () => attempt(() => doc.setSongProperties({ playBehaviour: { [index]: input.checked } })) });
				row = { input, el: h('div', { class: 'prop check' }, input, h('label', { for: id }, isSupported ? description : `${description} (not saved in this format)`)) };
				rows.set(index, row);
				list.append(row.el);
			}
			row.input.checked = enabled;
			row.input.disabled = !isSupported && !enabled;
			row.el.classList.toggle('changed', !isDefault);
		}
		for(const [index, { input }] of rows) if(!all.some(b => b.index === index)) input.checked = false;
		const count = all.filter(b => !b.isDefault).length;
		summary.textContent = count ? `${count} setting${count === 1 ? ' differs' : 's differ'} from a new song.` : 'All settings are the same as in a new song.';
		applyFilter();
	};
	await songDialog(app, 'Compatibility Settings', [
		h('p', {}, 'These settings imitate details of the original trackers and of older versions. Changing them can make songs sound wrong.'),
		h('div', { class: 'row' }, filter, h('label', { class: 'field' }, onlyChanged, 'Only changed'), h('span', { class: 'spacer' }),
			button('Reset to Defaults', () => attempt(() => doc.setSongProperties({ playBehaviour: defaultPlayBehaviours(doc) })))),
		summary, list,
	], update);
}
