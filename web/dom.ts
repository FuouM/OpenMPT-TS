// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Building blocks of the user interface, made of SoulWindow components.

import { readTokens } from 'soulwindow/runtime';
import * as sw from 'soulwindow/vanilla';

type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

/** Functions are added as event listeners (`onclick`), booleans and `value` are set as properties, and everything else as attributes. */
function setProps(el: HTMLElement, props: Props): void {
	for(const [key, value] of Object.entries(props)) {
		if(value === undefined || value === null) continue;
		if(typeof value === 'function') el.addEventListener(key.slice(2), value as EventListener);
		else if((typeof value === 'boolean' && !key.startsWith('aria')) || key === 'value') (el as unknown as Props)[key] = value;
		else el.setAttribute(key, String(value));
	}
}
/** Creates an element. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	setProps(el, props);
	el.append(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
	return el;
}

let lastId = 0;
export const newId = (): string => `u${++lastId}`;

// ---------------------------------------------------------------- Buttons and fields

/** Names in Bootstrap Icons */
const ICONS = {
	play: 'play-fill', playPattern: 'skip-start-fill', stop: 'stop-fill', record: 'record-fill', repeat: 'repeat', follow: 'text-indent-left', menu: 'layout-sidebar', theme: 'palette',
	add: 'plus-lg', remove: 'dash-lg', close: 'x-lg', copy: 'copy', open: 'folder2-open', save: 'download', undo: 'arrow-counterclockwise',
} as const;
export type IconName = keyof typeof ICONS;

type ButtonProps = Props & { kind?: 'primary' | 'danger' };
export function button(label: string, onClick: (e: MouseEvent) => void, { kind, ...props }: ButtonProps = {}): HTMLButtonElement {
	const el = sw.button({ text: label, onClick, variant: kind });
	setProps(el, props);
	return el;
}
export function iconButton(name: IconName, title: string, onClick: (e: MouseEvent) => void, props: Props = {}): HTMLButtonElement {
	const el = sw.button({ icon: ICONS[name], title, onClick });
	setProps(el, props);
	return el;
}
/** Button that opens a menu */
export function menuButton(label: string, items: () => readonly MenuItem[]): HTMLButtonElement {
	const el = button(label, () => showMenu(items(), el), { 'aria-haspopup': 'menu' });
	el.append(sw.icon('chevron-down'));
	return el;
}

export const textInput = (props: Props = {}): HTMLInputElement => h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', ...props, class: `input-field ${props.class ?? ''}` });
export const textArea = (props: Props = {}): HTMLTextAreaElement => h('textarea', { spellcheck: 'false', ...props, class: `input-field ${props.class ?? ''}` });
export const slider = (props: Props = {}): HTMLInputElement => h('input', { type: 'range', ...props, class: 'daw-range' });
export type Options = readonly (readonly [value: string, label: string])[];
export const selectBox = (options: Options = [], props: Props = {}): HTMLSelectElement =>
	h('select', { ...props, class: `input-field ds-select ${props.class ?? ''}` }, ...options.map(([value, label]) => h('option', { value }, label)));
/** Label in front of a control, for toolbars and lines with several fields */
export function field(label: string, control: HTMLElement, value?: string): ReturnType<typeof sw.fieldRow> {
	const input = control.matches('input, select') ? control : control.querySelector<HTMLElement>('input, select')!;
	input.id ||= newId();
	return sw.fieldRow({ label, for: input.id, control, value, inline: true });
}
/** Label and control on a line of a form */
export function formRow(label: string, control: HTMLElement, hint?: string): HTMLElement {
	const input = control.matches('input, select, textarea') ? control : control.querySelector<HTMLElement>('input, select')!;
	input.id ||= newId();
	return sw.fieldRow({ label, for: input.id, control, hint });
}
export function toolbar(...children: HTMLElement[]): HTMLElement {
	for(const el of children) if(el.matches('.sw-field')) el.classList.add('sw-field--inline');
	return h('div', { class: 'toolbar', role: 'toolbar' }, ...children);
}
/** Part of a page or dialog with a heading */
export function box(title: string, children: readonly Child[], props: Props = {}): HTMLElement {
	const { root, body } = sw.groupBox({ title });
	root.setAttribute('role', 'group');
	root.setAttribute('aria-label', title);
	root.classList.add(...String(props.class ?? '').split(' ').filter(Boolean));
	body.append(...children.filter((c): c is Node | string => Boolean(c)));
	return root;
}

// ---------------------------------------------------------------- Messages

export function toast(message: string, tone: 'info' | 'error' = 'info'): void { sw.toast({ text: message, tone }); }

/** Runs an operation and shows its error message. */
export function attempt<T>(fn: () => T): T | undefined {
	try {
		return fn();
	} catch(e) {
		toast((e as Error).message, 'error');
		return undefined;
	}
}

// ---------------------------------------------------------------- Menus

export type MenuItem = '-' | {
	label: string;
	/** Key combination or other information on the right side */
	hint?: string;
	checked?: boolean;
	disabled?: boolean;
	run: () => void;
};

/** Converts menu items for SoulWindow, without separators that have nothing to separate. */
export const menuItems = (items: readonly MenuItem[]): (sw.MenuItem | 'separator')[] => items
	.filter((item, i) => item !== '-' || (i > 0 && items[i - 1] !== '-' && items.slice(i).some(next => next !== '-')))
	.map(item => (item === '-' ? 'separator' : { label: item.label, shortcut: item.hint, checked: item.checked, disabled: item.disabled, action: item.run }));

/** Shows a menu at a position or below an element. */
export function showMenu(items: readonly MenuItem[], at: HTMLElement | { x: number; y: number }): void {
	sw.contextMenu({ items: menuItems(items), ...(at instanceof HTMLElement ? { anchor: at } : { x: at.x, y: at.y }) });
}

// ---------------------------------------------------------------- Dialogs

/** Elements that are in front of the page and handle the keyboard themselves */
export const OVERLAYS = '.ds-modal-backdrop, .sw-menu, .daw-menu-pop';

export interface DialogButton<T> { label: string; value: T; kind?: 'primary' | 'danger' }
interface DialogOptions<T> {
	wide?: boolean;
	class?: string;
	/** Returns a message if the dialog cannot be closed with this button. */
	check?: (value: T) => string | null;
	/** Whether Enter in a field chooses the primary button */
	enter?: boolean;
	/** Closes the dialog. */
	signal?: AbortSignal;
}

/** Shows a modal dialog and returns the value of the chosen button, or null if it was closed. */
export function dialog<T>(title: string, content: readonly Child[], buttons: readonly DialogButton<T>[], { wide = false, class: className, check, enter = true, signal }: DialogOptions<T> = {}): Promise<T | null> {
	return new Promise(resolve => {
		let result: T | null = null;
		const error = h('p', { class: 'dialog-error', role: 'alert' }), primary = buttons.find(b => b.kind === 'primary');
		const choose = (value: T): void => {
			const message = check?.(value);
			if(message) {
				error.textContent = message;
				return;
			}
			result = value;
			modal.close();
		};
		const modal = sw.modal({
			title, class: className, body: content.filter((c): c is Node | string => Boolean(c)), footer: buttons.map(b => button(b.label, () => choose(b.value), { kind: b.kind })),
			width: wide ? 800 : 460, sheet: true, onClose: () => resolve(result),
		});
		modal.footer.before(error);
		signal?.addEventListener('abort', () => modal.close());
		if(!enter || !primary) return;
		modal.body.addEventListener('keydown', e => {
			// Leaving a number field stores its value; otherwise the first Enter would only do that.
			const el = e.target as HTMLElement;
			if(e.key !== 'Enter' || !el.matches('.sw-spin-input')) return;
			el.blur();
			el.focus();
		}, true);
		modal.body.addEventListener('keydown', e => {
			if(e.key !== 'Enter' || e.isComposing || e.defaultPrevented || !(e.target as HTMLElement).matches('input')) return;
			e.preventDefault();
			choose(primary.value);
		});
	});
}

export const alertDialog = (title: string, message: string | readonly Child[]): Promise<unknown> =>
	dialog(title, typeof message === 'string' ? [h('p', {}, message)] : message, [{ label: 'Close', value: true, kind: 'primary' }]);

export interface FormField {
	label: string;
	type: 'number' | 'text' | 'textarea' | 'select' | 'checkbox';
	value: string | number | boolean;
	options?: Options;
	min?: number;
	max?: number;
	/** Decimal places */
	digits?: number;
	hint?: string;
	/** Not available in the current situation; the result contains the given value. */
	hidden?: boolean;
}
type FormValue<F extends FormField> = F['type'] extends 'number' ? number : F['type'] extends 'checkbox' ? boolean : string;
export type FormValues<F extends Record<string, FormField>> = { [K in keyof F]: FormValue<F[K]> };

/** Asks for a set of values. Returns null if the dialog was cancelled. */
export async function formDialog<const F extends Record<string, FormField>>(title: string, fields: F, okLabel: string,
	{ intro, check, onInput }: { intro?: string; check?: (values: FormValues<F>) => string | null; onInput?: (values: FormValues<F>, output: HTMLElement) => void } = {}): Promise<FormValues<F> | null> {
	interface FormControl { el: HTMLElement; read: () => string | number | boolean }
	const output = h('p', { class: 'form-output', 'aria-live': 'polite' });
	const changed = (): void => onInput?.(read(), output);
	const controls = new Map(Object.entries<FormField>(fields).map(([key, f]): [string, FormControl] => {
		if(f.type === 'checkbox') {
			const control = sw.checkbox({ text: f.label, checked: Boolean(f.value) });
			return [key, { el: control, read: () => control.input.checked }];
		}
		if(f.type === 'number') {
			const control = sw.numericUpDown({ value: Number(f.value), min: f.min, max: f.max, snap: false, decimals: f.digits, onChange: changed });
			// Not the value that was committed last, so that the output follows the typing.
			return [key, { el: formRow(f.label, control, f.hint), read: () => (control.input.value.trim() === '' ? NaN : Number(control.input.value.replace(',', '.'))) }];
		}
		const control = f.type === 'select' ? selectBox(f.options) : f.type === 'textarea' ? textArea({ rows: 6 }) : textInput();
		control.value = String(f.value);
		return [key, { el: formRow(f.label, control, f.hint), read: () => control.value }];
	}));
	for(const [key, { el }] of controls) {
		el.hidden = fields[key].hidden ?? false;
		el.addEventListener('input', changed);
	}
	const read = (): FormValues<F> => Object.fromEntries([...controls].map(([key, c]) => [key, c.read()])) as FormValues<F>;
	const validate = (): string | null => {
		for(const [key, f] of Object.entries<FormField>(fields)) {
			const v = (read() as Record<string, unknown>)[key];
			if(f.type !== 'number' || f.hidden) continue;
			if(typeof v !== 'number' || !Number.isFinite(v)) return `${f.label}: Enter a number.`;
			if((f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) return `${f.label}: Enter a number from ${f.min ?? '−∞'} to ${f.max ?? '∞'}.`;
		}
		return check?.(read()) ?? null;
	};
	changed();
	const ok = await dialog(title, [intro ? h('p', {}, intro) : null, ...[...controls.values()].map(c => c.el), onInput ? output : null],
		[{ label: 'Cancel', value: false }, { label: okLabel, value: true, kind: 'primary' }], { check: v => (v ? validate() : null) });
	return ok ? read() : null;
}

// ---------------------------------------------------------------- Property controls

/** A control that shows a value of the document. {@link update} reads it again after a change. */
export interface Control { el: HTMLElement; update: () => void }

interface ControlOptions<T> {
	label: string;
	get: () => T;
	/** `merge` is the same for all calls during the movement of a slider. */
	set: (value: T, merge?: string) => void;
	enabled?: () => boolean;
	title?: string;
}

let lastMerge = 0;
export const newMergeKey = (): string => `ui${++lastMerge}`;

/** Without a label, the control is returned alone. */
const row = (label: string, id: string, control: HTMLElement, title?: string, value?: string): HTMLElement & { setValue?: (text: string) => void } =>
	(label ? sw.fieldRow({ label, for: id, control, title, value }) : control);

export function numberControl({ label, get, set, enabled, title, min, max, step = 1, digits = 0 }: ControlOptions<number> & { min?: number; max?: number; step?: number; digits?: number }): Control {
	const id = newId();
	const input = sw.numericUpDown({ id, value: min ?? 0, min, max, step, snap: false, decimals: digits, onChange: v => {
		attempt(() => set(v));
		update();
	} });
	const update = (): void => {
		input.set(Number(get().toFixed(digits)));
		input.setDisabled(enabled ? !enabled() : false);
	};
	return { el: row(label, id, input, title), update };
}

/** Slider with a description of its value */
export function sliderControl({ label, get, set, enabled, title, min, max, step = 1, format = String }: ControlOptions<number> & { min: number; max: number; step?: number; format?: (v: number) => string }): Control {
	const id = newId();
	let merge = newMergeKey();
	const input = slider({
		id, min, max, step,
		oninput: () => {
			attempt(() => set(Number(input.value), merge));
			el.setValue?.(format(get()));
		},
		onchange: () => { merge = newMergeKey(); },
	});
	const el = row(label, id, input, title, '');
	return { el, update: () => {
		const v = get();
		input.value = String(v);
		input.setAttribute('aria-valuetext', format(v));
		el.setValue?.(format(v));
		input.disabled = enabled ? !enabled() : false;
	} };
}

export function textControl({ label, get, set, enabled, title, maxLength }: ControlOptions<string> & { maxLength?: () => number }): Control {
	const id = newId();
	const input = textInput({ id, onchange: () => {
		if(input.value !== get()) attempt(() => set(input.value));
		input.value = get();
	} });
	return { el: row(label, id, input, title), update: () => {
		input.value = get();
		if(maxLength) input.maxLength = maxLength();
		input.disabled = enabled ? !enabled() : false;
	} };
}

export function selectControl({ label, get, set, enabled, title, options }: ControlOptions<string> & { options: () => Options }): Control {
	const id = newId();
	let shown = '';
	const input = selectBox([], { id, onchange: () => {
		attempt(() => set(input.value));
		update();
	} });
	const update = (): void => {
		const list = options(), key = JSON.stringify(list);
		if(key !== shown) input.replaceChildren(...list.map(([value, text]) => h('option', { value }, text)));
		shown = key;
		input.value = get();
		input.disabled = enabled ? !enabled() : false;
	};
	return { el: row(label, id, input, title), update };
}

export function checkControl({ label, get, set, enabled, title }: ControlOptions<boolean>): Control {
	const el = sw.checkbox({ text: label || undefined, title, onChange: v => {
		attempt(() => set(v));
		el.set(get());
	} });
	return { el, update: () => {
		el.set(get());
		el.setDisabled(enabled ? !enabled() : false);
	} };
}

/** Controls with a common heading */
export function group(title: string, controls: readonly (Control | HTMLElement)[]): Control {
	const isControl = (c: Control | HTMLElement): c is Control => 'update' in c && 'el' in c;
	return { el: box(title, controls.map(c => (isControl(c) ? c.el : c))), update: () => { for(const c of controls) if(isControl(c)) c.update(); } };
}

/** Colours of the theme for drawings of samples and envelopes */
export function canvasColors() {
	const tl = readTokens('--tl-'), trk = readTokens('--trk-');
	return {
		background: tl.bg, beat: trk.beat, measure: trk.line, centre: tl.waveCentre, wave: tl.waveMix, selection: tl.selection, loop: tl.loop, sustain: tl.sustain, playing: tl.playhead,
		cursor: trk.cursor, cue: tl.rulerText, font: `11px ${readTokens('--sw-font-').ui}`,
	};
}

/** Adapts a canvas to its size in CSS pixels and the resolution of the screen. */
export function fitCanvas(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D {
	const ratio = window.devicePixelRatio || 1, w = Math.max(1, Math.round(width * ratio)), hh = Math.max(1, Math.round(height * ratio));
	if(canvas.width !== w || canvas.height !== hh) {
		canvas.width = w;
		canvas.height = hh;
		canvas.style.width = `${width}px`;
		canvas.style.height = `${height}px`;
	}
	const g = canvas.getContext('2d')!;
	g.setTransform(ratio, 0, 0, ratio, 0, 0);
	return g;
}

/** Colours in files are stored as 0xBBGGRR. */
export const colorToCss = (color: number): string => `#${[color, color >> 8, color >> 16].map(v => (v & 0xFF).toString(16).padStart(2, '0')).join('')}`;
export const cssToColor = (css: string): number => [1, 3, 5].reduce((color, pos, i) => color | (parseInt(css.slice(pos, pos + 2), 16) << (i * 8)), 0);
