// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Building blocks of the user interface.

type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

/** Creates an element. Functions are added as event listeners (`onclick`), booleans and `value` are set as properties, and everything else as attributes. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	for(const [key, value] of Object.entries(props)) {
		if(value === undefined || value === null) continue;
		if(typeof value === 'function') el.addEventListener(key.slice(2), value as EventListener);
		else if((typeof value === 'boolean' && !key.startsWith('aria')) || key === 'value') (el as unknown as Props)[key] = value;
		else el.setAttribute(key, String(value));
	}
	el.append(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
	return el;
}

let lastId = 0;
export const newId = (): string => `u${++lastId}`;

// ---------------------------------------------------------------- Icons

/** Paths on a grid of 16 x 16 */
const ICONS = {
	play: 'M4 2.5v11l9-5.5z',
	playPattern: 'M6 3.5v9l7.5-4.5zM2.5 3h1.5v10H2.5z',
	stop: 'M3.5 3.5h9v9h-9z',
	record: 'M8 3.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9z',
	repeat: 'M4 4h7V2l3.5 2.8L11 7.6V5.5H4.5v3H3V5a1 1 0 0 1 1-1zM12 12H5v2l-3.5-2.8L5 8.4v2.1h6.5v-3H13V11a1 1 0 0 1-1 1z',
	follow: 'M2 3h12v1.5H2zM2 7.2h7v1.6H2zM2 11.5h12V13H2zM11 5.5L14.5 8L11 10.5z',
	menu: 'M2 3.5h12V5H2zM2 7.3h12v1.5H2zM2 11h12v1.5H2z',
	theme: 'M8 2a6 6 0 1 0 0 12A6 6 0 1 0 8 2zm0 1.5v9a4.5 4.5 0 0 1 0-9z',
	add: 'M7.2 3h1.6v4.2H13v1.6H8.8V13H7.2V8.8H3V7.2h4.2z',
	remove: 'M3 7.2h10v1.6H3z',
	close: 'M4.4 3.3L8 6.9l3.6-3.6 1.1 1.1L9.1 8l3.6 3.6-1.1 1.1L8 9.1l-3.6 3.6-1.1-1.1L6.9 8 3.3 4.4z',
	copy: 'M2.5 2.5h8V5H13v8.5H5V11H2.5zM4 4v5.5h1V5h4V4z',
	up: 'M8 4l5 6.5H3z',
	down: 'M8 12L3 5.5h10z',
	open: 'M2 3.5h4.5L8 5h6v1.5H4.5L2.8 11 2 12zM5 7.5h10L13 13H3z',
	save: 'M2.5 2.5h9l2 2v9h-11zM5 4v3h5V4zM5 9.5V12h6V9.5z',
	undo: 'M6.5 3v2.5H10a3.8 3.8 0 0 1 0 7.5H5v-1.6h5a2.2 2.2 0 0 0 0-4.3H6.5V9.5L2 6.2z',
	redo: 'M9.5 3v2.5H6a3.8 3.8 0 0 0 0 7.5h5v-1.6H6a2.2 2.2 0 0 1 0-4.3h3.5V9.5L14 6.2z',
	mute: 'M2 6h2.5L8 3v10L4.5 10H2zM10 6l1-1 1.5 1.5L14 5l1 1-1.5 1.5L15 9l-1 1-1.5-1.5L11 10l-1-1 1.5-1.5z',
	more: 'M3 6.8a1.3 1.3 0 1 0 .1 0zM8 6.8a1.3 1.3 0 1 0 .1 0zM13 6.8a1.3 1.3 0 1 0 .1 0z',
} as const;
export type IconName = keyof typeof ICONS;

export function icon(name: IconName): SVGSVGElement {
	const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
	svg.setAttribute('viewBox', '0 0 16 16');
	svg.setAttribute('aria-hidden', 'true');
	path.setAttribute('d', ICONS[name]);
	path.setAttribute('fill-rule', 'evenodd');
	svg.append(path);
	return svg;
}

export const button = (label: string, onclick: (e: MouseEvent) => void, props: Props = {}): HTMLButtonElement => h('button', { type: 'button', onclick, ...props }, label);
export function iconButton(name: IconName, label: string, onclick: (e: MouseEvent) => void, props: Props = {}): HTMLButtonElement {
	return h('button', { type: 'button', class: 'icon', title: label, 'aria-label': label, onclick, ...props }, icon(name));
}

// ---------------------------------------------------------------- Messages

export type Severity = 'info' | 'error';

export function toast(message: string, severity: Severity = 'info'): void {
	let area = document.getElementById('toasts');
	if(!area) {
		area = h('div', { id: 'toasts', role: 'status', 'aria-live': 'polite' });
		document.body.append(area);
	}
	// Dialogs are in front of everything else, so the messages have to be there, too.
	(document.querySelector('dialog[open]:last-of-type') ?? document.body).append(area);
	const el = h('div', { class: `toast ${severity}` }, h('span', {}, message));
	const close = iconButton('remove', 'Close message', () => el.remove());
	el.append(close);
	area.append(el);
	while(area.children.length > 4) area.firstElementChild!.remove();
	setTimeout(() => el.remove(), severity === 'error' ? 9000 : 4000);
}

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

let closeMenu: (() => void) | null = null;

/** Shows a menu at a position or below an element. */
export function showMenu(items: readonly MenuItem[], at: HTMLElement | { x: number; y: number }, { onSide, onClose }: { onSide?: (direction: 1 | -1) => void; onClose?: () => void } = {}): void {
	closeMenu?.();
	const focused = document.activeElement as HTMLElement | null;
	const menu = h('div', { class: 'menu', role: 'menu', tabindex: '-1' });
	const close = (refocus: boolean): void => {
		if(closeMenu !== closeThis) return;
		closeMenu = null;
		menu.remove();
		document.removeEventListener('pointerdown', onOutside, true);
		window.removeEventListener('blur', closeThis);
		onClose?.();
		if(refocus) focused?.focus();
	};
	const closeThis = (): void => close(false);
	const onOutside = (e: Event): void => {
		if(!menu.contains(e.target as Node)) {
			close(false);
			// Clicking the button of an open menu only closes it.
			if(at instanceof HTMLElement && at.contains(e.target as Node)) at.addEventListener('click', stop => stop.stopImmediatePropagation(), { capture: true, once: true });
		}
	};
	for(const item of items) {
		if(item === '-') {
			if(menu.lastElementChild && menu.lastElementChild.tagName !== 'HR') menu.append(h('hr'));
			continue;
		}
		menu.append(h('button', {
			type: 'button', role: item.checked === undefined ? 'menuitem' : 'menuitemcheckbox', tabindex: '-1',
			'aria-checked': item.checked === undefined ? undefined : String(item.checked), disabled: item.disabled ?? false,
			onclick: () => {
				close(true);
				item.run();
			},
			onpointerenter: (e: Event) => (e.target as HTMLElement).focus({ preventScroll: true }),
		}, h('span', { class: 'check' }, item.checked ? '✓' : ''), h('span', { class: 'label' }, item.label), h('kbd', {}, item.hint ?? '')));
	}
	if(menu.lastElementChild?.tagName === 'HR') menu.lastElementChild.remove();
	menu.addEventListener('keydown', e => {
		const entries = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')], index = entries.indexOf(document.activeElement as HTMLButtonElement);
		const go = (i: number): void => entries[(i + entries.length) % entries.length]?.focus();
		if(e.key === 'ArrowDown') go(index + 1);
		else if(e.key === 'ArrowUp') go(index < 0 ? entries.length - 1 : index - 1);
		else if(e.key === 'Home') go(0);
		else if(e.key === 'End') go(entries.length - 1);
		else if(e.key === 'Escape' || e.key === 'Tab') close(true);
		else if(e.key === 'ArrowLeft') onSide?.(-1);
		else if(e.key === 'ArrowRight') onSide?.(1);
		else if(/^[a-z0-9]$/i.test(e.key) && !e.ctrlKey && !e.altKey) {
			const matches = (b: HTMLButtonElement): boolean => b.querySelector('.label')!.textContent!.toLowerCase().startsWith(e.key.toLowerCase());
			[...entries.slice(index + 1), ...entries].find(matches)?.focus();
		} else if(e.key !== 'Enter' && e.key !== ' ') return;
		e.stopPropagation();
		if(e.key !== 'Enter' && e.key !== ' ') e.preventDefault();
	});
	menu.addEventListener('contextmenu', e => e.preventDefault());
	(focused?.closest('dialog') ?? document.body).append(menu);
	const rect = at instanceof HTMLElement ? at.getBoundingClientRect() : null, { offsetWidth: w, offsetHeight: height } = menu;
	const x = rect ? rect.left : (at as { x: number }).x, y = rect ? rect.bottom : (at as { y: number }).y;
	menu.style.left = `${Math.max(4, Math.min(x, innerWidth - w - 4))}px`;
	menu.style.top = `${Math.max(4, y + height > innerHeight - 4 ? (rect ? innerHeight - height - 4 : y - height) : y)}px`;
	closeMenu = closeThis;
	document.addEventListener('pointerdown', onOutside, true);
	window.addEventListener('blur', closeThis);
	menu.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- Dialogs

export interface DialogButton<T> { label: string; value: T; kind?: 'primary' | 'danger' }

/** Shows a modal dialog and returns the value of the chosen button, or null if it was closed. */
export function dialog<T>(title: string, content: readonly Child[], buttons: readonly DialogButton<T>[], { wide = false, check }: { wide?: boolean; check?: (value: T) => string | null } = {}): Promise<T | null> {
	closeMenu?.();
	return new Promise(resolve => {
		const id = newId(), focused = document.activeElement as HTMLElement | null;
		let result: T | null = null;
		const error = h('p', { class: 'dialog-error', role: 'alert' });
		const choose = (value: T): void => {
			const message = check?.(value);
			if(message) {
				error.textContent = message;
				return;
			}
			result = value;
			el.close();
		};
		const primary = buttons.find(b => b.kind === 'primary');
		const el = h('dialog', { 'aria-labelledby': id, class: wide ? 'wide' : '' },
			h('form', {
				method: 'dialog', onsubmit: (e: Event) => {
					e.preventDefault();
					if(primary) choose(primary.value);
				},
			},
			h('h2', { id }, title), h('div', { class: 'dialog-body' }, ...content), error,
			h('div', { class: 'dialog-buttons' }, ...buttons.map(b =>
				h('button', { type: b === primary ? 'submit' : 'button', class: b.kind ?? '', onclick: b === primary ? undefined : () => choose(b.value) }, b.label)))));
		el.addEventListener('close', () => {
			// Keep the messages
			const toasts = el.querySelector('#toasts');
			if(toasts) document.body.append(toasts);
			el.remove();
			focused?.focus();
			resolve(result);
		});
		// Keys must not have an effect on the page behind the dialog.
		el.addEventListener('keydown', e => e.stopPropagation());
		document.body.append(el);
		el.showModal();
		(el.querySelector<HTMLElement>('[autofocus]') ?? el.querySelector<HTMLElement>('.dialog-body :is(input, select, textarea)') ?? el.querySelector<HTMLElement>('button.primary') ?? el.querySelector<HTMLElement>('.dialog-buttons button'))?.focus();
	});
}

export const alertDialog = (title: string, message: string | readonly Child[]): Promise<unknown> =>
	dialog(title, typeof message === 'string' ? [h('p', {}, message)] : message, [{ label: 'Close', value: true, kind: 'primary' }]);

export interface FormField {
	label: string;
	type: 'number' | 'text' | 'textarea' | 'select' | 'checkbox';
	value: string | number | boolean;
	options?: readonly (readonly [value: string, label: string])[];
	min?: number;
	max?: number;
	step?: number | 'any';
	hint?: string;
	/** Not available in the current situation; the result contains the given value. */
	hidden?: boolean;
}
type FormValue<F extends FormField> = F['type'] extends 'number' ? number : F['type'] extends 'checkbox' ? boolean : string;
export type FormValues<F extends Record<string, FormField>> = { [K in keyof F]: FormValue<F[K]> };

/** Asks for a set of values. Returns null if the dialog was cancelled. */
export async function formDialog<const F extends Record<string, FormField>>(title: string, fields: F, okLabel: string,
	{ intro, check, onInput }: { intro?: string; check?: (values: FormValues<F>) => string | null; onInput?: (values: FormValues<F>, output: HTMLElement) => void } = {}): Promise<FormValues<F> | null> {
	const controls = new Map<string, HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>();
	const rows = Object.entries<FormField>(fields).map(([key, f]) => {
		const id = newId();
		const control = f.type === 'select' ? h('select', { id }, ...f.options!.map(([value, label]) => h('option', { value }, label)))
			: f.type === 'textarea' ? h('textarea', { id, rows: 6 })
			: h('input', { id, type: f.type, min: f.min, max: f.max, step: f.step });
		if(f.type === 'checkbox') (control as HTMLInputElement).checked = Boolean(f.value);
		else control.value = String(f.value);
		controls.set(key, control);
		const label = h('label', { for: id }, f.label);
		return h('div', { class: f.type === 'checkbox' ? 'form-row check' : 'form-row', hidden: f.hidden ?? false }, ...(f.type === 'checkbox' ? [control, label] : [label, control]), f.hint ? h('small', {}, f.hint) : null);
	});
	const read = (): FormValues<F> => Object.fromEntries([...controls].map(([key, c]) =>
		[key, fields[key].type === 'checkbox' ? (c as HTMLInputElement).checked : fields[key].type === 'number' ? (c.value.trim() === '' ? NaN : Number(c.value)) : c.value])) as FormValues<F>;
	const output = h('p', { class: 'form-output', 'aria-live': 'polite' });
	const validate = (): string | null => {
		for(const [key, f] of Object.entries<FormField>(fields)) {
			const v = (read() as Record<string, unknown>)[key];
			if(f.type !== 'number' || f.hidden) continue;
			if(typeof v !== 'number' || !Number.isFinite(v)) return `${f.label}: Enter a number.`;
			if((f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) return `${f.label}: Enter a number from ${f.min ?? '−∞'} to ${f.max ?? '∞'}.`;
		}
		return check?.(read()) ?? null;
	};
	for(const c of controls.values()) c.addEventListener('input', () => onInput?.(read(), output));
	onInput?.(read(), output);
	const ok = await dialog(title, [intro ? h('p', {}, intro) : null, ...rows, onInput ? output : null],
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

function row(label: string, id: string, control: HTMLElement, title?: string, ...more: Child[]): HTMLElement {
	return h('div', { class: 'prop', title }, h('label', { for: id }, label), control, ...more);
}

export function numberControl({ label, get, set, enabled, title, min, max, step = 1, digits = 0 }: ControlOptions<number> & { min?: number; max?: number; step?: number | 'any'; digits?: number }): Control {
	const id = newId();
	const show = (): string => String(Number(get().toFixed(digits)));
	const commit = (): void => {
		const v = Number(input.value);
		if(input.value.trim() !== '' && Number.isFinite(v) && v !== Number(show())) attempt(() => set(Math.max(min ?? -Infinity, Math.min(max ?? Infinity, v))));
		input.value = show();
	};
	const input = h('input', { id, type: 'number', min, max, step, onchange: commit });
	return { el: row(label, id, input, title), update: () => {
		if(document.activeElement !== input || !input.matches(':user-invalid')) input.value = show();
		input.disabled = enabled ? !enabled() : false;
	} };
}

/** Slider with a description of its value */
export function sliderControl({ label, get, set, enabled, title, min, max, step = 1, format = String }: ControlOptions<number> & { min: number; max: number; step?: number; format?: (v: number) => string }): Control {
	const id = newId();
	let merge = newMergeKey();
	const output = h('output', { for: id });
	const input = h('input', {
		id, type: 'range', min, max, step,
		oninput: () => {
			attempt(() => set(Number(input.value), merge));
			output.textContent = format(get());
		},
		onchange: () => { merge = newMergeKey(); },
	});
	return { el: row(label, id, input, title, output), update: () => {
		const v = get();
		input.value = String(v);
		input.setAttribute('aria-valuetext', format(v));
		output.textContent = format(v);
		input.disabled = enabled ? !enabled() : false;
	} };
}

export function textControl({ label, get, set, enabled, title, maxLength }: ControlOptions<string> & { maxLength?: () => number }): Control {
	const id = newId();
	const input = h('input', {
		id, type: 'text', spellcheck: 'false', autocomplete: 'off', onchange: () => {
			if(input.value !== get()) attempt(() => set(input.value));
			input.value = get();
		},
	});
	return { el: row(label, id, input, title), update: () => {
		input.value = get();
		if(maxLength) input.maxLength = maxLength();
		input.disabled = enabled ? !enabled() : false;
	} };
}

export function selectControl({ label, get, set, enabled, title, options }: ControlOptions<string> & { options: () => readonly (readonly [value: string, label: string])[] }): Control {
	const id = newId();
	let shown = '';
	const input = h('select', { id, onchange: () => {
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
	const id = newId();
	const input = h('input', { id, type: 'checkbox', onchange: () => {
		attempt(() => set(input.checked));
		input.checked = get();
	} });
	return { el: h('div', { class: 'prop check', title }, input, h('label', { for: id }, label)), update: () => {
		input.checked = get();
		input.disabled = enabled ? !enabled() : false;
	} };
}

/** Controls with a common heading */
export function group(title: string, controls: readonly (Control | HTMLElement)[], props: Props = {}): Control {
	const isControl = (c: Control | HTMLElement): c is Control => 'update' in c && 'el' in c;
	return {
		el: h('fieldset', props, h('legend', {}, title), ...controls.map(c => (isControl(c) ? c.el : c))),
		update: () => { for(const c of controls) if(isControl(c)) c.update(); },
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
