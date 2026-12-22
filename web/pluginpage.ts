// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Plugin slots, based on mptrack/View_gen.cpp and mptrack/AbstractVstEditor.cpp.

import * as D from '../src/defs.ts';
import { MixPluginSlot, PluginMixMode } from '../src/mixplugin.ts';
import type { MixPlugin } from '../src/plugins/plugin.ts';
import { clamp } from '../src/util.ts';
import { affects, type App } from './app.ts';
import { attempt, button, checkControl, type Control, group, h, type MenuItem, selectControl, sliderControl, textControl } from './dom.ts';
import type { Files } from './files.ts';
import type { Page, PageContext } from './pages.ts';
import { describePlugin, pluginName, pluginOptions, PLUGINS } from './plugins.ts';

/** Position of the target parameter in the data of an LFO */
const LFO_TARGET = 24, LFO_SIZE = 33;

export class PluginPage implements Page {
	readonly el: HTMLElement;
	private readonly app: App;
	private readonly files: Files;
	private readonly list = h('div', { class: 'plugin-slots', role: 'listbox', tabindex: '0', 'aria-label': 'Plugin slots' });
	private readonly editor = h('div', { class: 'scroll' });
	private slot = 0;
	/** Slot and type that the controls have been created for */
	private shown = '';
	private controls: Control[] = [];

	constructor({ app, files }: PageContext) {
		this.app = app;
		this.files = files;
		this.el = h('section', { class: 'page', 'aria-label': 'Plugins' }, h('div', { class: 'plugin-layout' }, this.list, this.editor));
		this.list.addEventListener('click', e => {
			const row = (e.target as HTMLElement).closest('[role=option]');
			if(row) this.select([...this.list.children].indexOf(row));
		});
		this.list.addEventListener('keydown', e => {
			const move = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10, Home: -D.MAX_MIXPLUGINS, End: D.MAX_MIXPLUGINS }[e.key];
			if(!move || e.ctrlKey || e.altKey) return;
			e.preventDefault();
			e.stopPropagation();
			this.select(clamp(this.slot + move, 0, D.MAX_MIXPLUGINS - 1));
			this.list.children[this.slot].scrollIntoView({ block: 'nearest' });
		});
		for(const event of ['document', 'page'] as const) app.on(event, () => this.update());
		app.on('change', parts => { if(affects(parts, 'song', 'channels', 'instrument')) this.update(); });
	}
	private get current(): MixPluginSlot | null { return this.app.snd.m_MixPlugins[this.slot] ?? null; }
	private get plugin(): MixPlugin | null { return this.app.snd.m_plugins[this.slot] ?? null; }

	private select(slot: number): void {
		this.slot = slot;
		this.update();
	}
	private update(): void {
		const { app, list, editor, current } = this;
		if(app.page !== 'plugins') return;
		if(!app.doc.specs.supportsPlugins) {
			list.hidden = true;
			this.shown = '';
			editor.replaceChildren(h('div', { class: 'empty' }, h('p', {}, `The ${app.doc.formatName} format does not support plugins.`), h('div', { class: 'row' }, button('Convert the Song…', () => { void this.files.convert(); }))));
			return;
		}
		list.hidden = false;
		if(!list.childElementCount) for(let i = 0; i < D.MAX_MIXPLUGINS; i++) list.append(h('div', { role: 'option', id: `plugin-${i}` }, h('b', {}, String(i + 1).padStart(3, ' ')), h('span')));
		for(let i = 0; i < D.MAX_MIXPLUGINS; i++) {
			const row = list.children[i], name = pluginName(app, app.snd.m_MixPlugins[i]) || '–';
			if(row.lastElementChild!.textContent !== name) row.lastElementChild!.textContent = name;
			row.classList.toggle('dim', name === '–');
			row.setAttribute('aria-selected', String(i === this.slot));
		}
		list.setAttribute('aria-activedescendant', `plugin-${this.slot}`);
		const key = `${this.slot} ${current?.pluginId1} ${current?.pluginId2}`;
		if(key !== this.shown) this.build();
		this.shown = key;
		for(const control of this.controls) control.update();
	}

	// ---------------------------------------------------------------- Changes

	private setPlugin(index: number): void {
		const { app, slot } = this, { snd, doc } = app, type = PLUGINS[index];
		if(!type) return doc.removePlugins([slot]);
		doc.edit(`Insert ${type.label}`, 'song', () => {
			while(snd.m_MixPlugins.length <= slot) snd.m_MixPlugins.push(null);
			const old = snd.m_MixPlugins[slot], plug = new MixPluginSlot();
			// The routing remains the same.
			Object.assign(plug, old ? { routingFlags: old.routingFlags, outputRouting: old.outputRouting, mixMode: old.mixMode, dryRatio: old.dryRatio } : {});
			Object.assign(plug, { pluginId1: type.id1, pluginId2: type.id2, name: type.name, libraryName: type.name, gain: old?.gain || 10 });
			snd.m_MixPlugins[slot] = plug;
			snd['createPlugins']();
			plug.pluginData = snd.m_plugins[slot]!.saveParameters();
		});
	}
	private change(fn: (slot: MixPluginSlot, plugin: MixPlugin | null) => void, merge?: string): void {
		this.app.doc.edit('Plugin Properties', 'song', () => {
			fn(this.current!, this.plugin);
			this.plugin?.recalculateGain();
		}, { merge });
	}

	private build(): void {
		const { app, current, slot } = this, description = describePlugin(current), isUsed = (): boolean => this.current?.isValid() ?? false;
		const flag = (label: string, key: 'isMasterEffect' | 'isBypassed' | 'isDryMix' | 'isExpandedMix', title = ''): Control =>
			checkControl({ label, title, enabled: isUsed, get: () => this.current?.[key] ?? false, set: v => this.change(s => { s[key] = v; }) });
		const type = group(`Slot ${slot + 1}`, [
			selectControl({
				label: 'Plugin', get: () => String(PLUGINS.indexOf(describePlugin(this.current)!)), set: v => this.setPlugin(Number(v)),
				options: () => [['-1', isUsed() && !describePlugin(this.current) ? `${pluginName(app, this.current)} (not available)` : 'None'], ...PLUGINS.map((p, i) => [String(i), p.label] as const)],
			}),
			textControl({ label: 'Name', enabled: isUsed, maxLength: () => 31, get: () => app.text(this.current?.name ?? ''), set: v => this.change(s => { s.name = app.encode(v); }) }),
			h('div', { class: 'row' }, button('Remove', () => attempt(() => app.doc.removePlugins([slot])), { disabled: !isUsed() })),
		]);
		const users = { el: h('p', { style: 'color: var(--muted); margin: 8px 0 0' }), update: () => {
			const channels = app.snd.ChnSettings.flatMap((chn, i) => (chn.nMixPlugin === slot + 1 ? [i + 1] : [])), instruments = app.snd.Instruments.flatMap((ins, i) => (ins?.nMixPlug === slot + 1 ? [i] : []));
			const parts = [...(channels.length ? [`channel ${channels.join(', ')}`] : []), ...(instruments.length ? [`instrument ${instruments.join(', ')}`] : []), ...(this.current?.isMasterEffect ? ['the whole mix'] : [])];
			users.el.textContent = !isUsed() ? '' : parts.length ? `Used by ${parts.join(' and ')}.` : 'Not used yet. Assign it to a channel (General page) or an instrument, or use it as a master effect.';
		} };
		this.controls = [type, group('Mixing', [
			flag('Master effect', 'isMasterEffect', 'The plugin processes the whole song'), flag('Bypass', 'isBypassed'), flag('Dry mix', 'isDryMix', 'The unprocessed signal is added'), flag('Expanded mix', 'isExpandedMix', 'The ratio is from −100% to 100%'),
			sliderControl({ label: 'Dry / wet', min: 0, max: 100, enabled: isUsed, format: v => `${v}% wet`, get: () => Math.round((1 - (this.current?.dryRatio ?? 0)) * 100), set: (v, merge) => this.change((s, plugin) => { s.dryRatio = 1 - v / 100; plugin?.setDryRatio(s.dryRatio); }, merge) }),
			sliderControl({ label: 'Gain', min: 1, max: 80, enabled: isUsed, format: v => `x ${(v / 10).toFixed(1)}`, get: () => this.current?.gain || 10, set: (v, merge) => this.change(s => { s.gain = v; }, merge) }),
			selectControl({ label: 'Mix mode', enabled: isUsed, options: () => ['Default', 'Wet subtract', 'Dry subtract', 'Mix subtract', 'Middle subtract', 'Left / right balance', 'Instrument'].slice(0, PluginMixMode.NumMixModes).map((name, i) => [String(i), name] as const), get: () => String(this.current?.mixMode ?? 0), set: v => this.change(s => { s.mixMode = Number(v); }) }),
			selectControl({ label: 'Output', enabled: isUsed, options: () => pluginOptions(app, 'Master output', slot + 1), get: () => String((this.current?.outputPlugin ?? -1) + 1), set: v => this.change(s => { s.outputPlugin = Number(v) ? Number(v) - 1 : null; }) }),
			users,
		])];
		if(description && this.plugin) {
			this.controls.push(group(`${description.label.replace(/ \(.*/, '')} Parameters`, [
				...description.parameters.map((p, i) => {
					// Whole numbers, or thousandths
					const max = p.steps ?? 1000, scale = p.steps === undefined ? 1000 : p.scale ?? p.steps, value = (): number => this.plugin?.getParameter(i) ?? 0;
					return sliderControl({
						label: p.name, min: 0, max, format: () => p.format(value()), get: () => Math.round(value() * scale),
						set: (v, merge) => this.change((s, plugin) => {
							plugin?.setParameter(i, v / scale);
							if(plugin) s.pluginData = plugin.saveParameters();
						}, merge),
					});
				}),
				...(description.name === 'LFO' ? [this.lfoTarget()] : []),
			]));
		} else if(isUsed()) {
			this.controls.push(group('Parameters', [h('p', {}, 'This plugin is not available in this version. Its settings are kept in the file, and its input is passed on unchanged.')]));
		}
		this.editor.replaceChildren(h('div', { class: 'columns' }, ...this.controls.map(c => c.el)));
	}
	/** Parameter of the output plugin that is controlled by an LFO */
	private lfoTarget(): Control {
		const { app } = this, read = (): number => {
			const data = this.current!.pluginData;
			return data.length >= LFO_SIZE ? new DataView(data.buffer, data.byteOffset).getInt32(LFO_TARGET, true) : -1;
		};
		const output = (): number => this.current?.outputPlugin ?? -1;
		return selectControl({
			label: 'Controls', title: 'Choose another plugin as output first', enabled: () => output() >= 0, get: () => String(read()),
			options: () => [['-1', output() < 0 ? 'No output plugin' : 'Nothing'], ...(describePlugin(app.snd.m_MixPlugins[output()])?.parameters ?? []).map((p, i) => [String(i), p.name] as const)],
			set: v => this.change(s => {
				const data = this.plugin!.saveParameters();
				new DataView(data.buffer).setInt32(LFO_TARGET, Number(v), true);
				s.pluginData = data;
				app.snd['createPlugins']();
			}),
		});
	}
	menu(): MenuItem[] { return [{ label: 'Remove Plugin', disabled: !this.current?.isValid(), run: () => { attempt(() => this.app.doc.removePlugins([this.slot])); } }]; }
}
