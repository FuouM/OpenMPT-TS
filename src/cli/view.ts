// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Commands that show the content of a module.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { describeEffect, type EffectDescription, EFFECTS, effectName, effectsOf, findEffect, isEmptyCell, noteName, sample, SongDocument, VOLUME_COMMANDS, volumeCommandName } from '../editor/index.ts';
import { AdjustMode } from '../length.ts';
import { ModCommand } from '../modcommand.ts';
import type { ModSample } from '../sample.ts';
import { effectLetter, hasCommand, hasVolCommand, type ModSpecifications, specificationsOf, volEffectLetter } from '../specifications.ts';
import { hex } from '../util.ts';
import { findPluginType, pluginParameters, PLUGINS } from '../plugins/manager.ts';
import { cellText, clean, cleanText, CommandError, EMPTY_CELL, parseSpan, percent, round, seconds, SONG_FORMATS, type SongFormat, table } from './common.ts';
import { parameterRange } from './edit.ts';

export interface Result {
	/** For --json */
	data: unknown;
	text: string;
}

const NNA = ['cut', 'continue', 'off', 'fade'];
const text = (doc: SongDocument, s: string): string => clean(decodeText(s, doc.snd.charset));
/** The limits and letters of the format that a module would be saved in */
export const specsOf = (doc: SongDocument): ModSpecifications => specificationsOf(doc.snd.GetBestSaveFormat());

export const orderItem = (pat: number): number | string => (pat === D.PATTERNINDEX_SKIP ? '+' : pat === D.PATTERNINDEX_INVALID ? '-' : pat);

const effectCode = (specs: ModSpecifications, e: EffectDescription): string => effectLetter(specs, e.command) + (e.paramMask ? `${hex(e.paramValue >> 4, 1)}x` : 'xx');

const loopOf = (smp: ModSample, sustain: boolean): { start: number; end: number; pingpong: boolean } | undefined => {
	const [on, pingpong, start, end] = sustain ? [D.CHN_SUSTAINLOOP, D.CHN_PINGPONGSUSTAIN, smp.nSustainStart, smp.nSustainEnd] : [D.CHN_LOOP, D.CHN_PINGPONGLOOP, smp.nLoopStart, smp.nLoopEnd];
	return smp.uFlags & on ? { start, end, pingpong: (smp.uFlags & pingpong) !== 0 } : undefined;
};

export function sampleInfo(doc: SongDocument, index: number) {
	const smp = doc.snd.Samples[index], rate = sample.sampleRate(doc.snd, smp);
	return {
		index, name: text(doc, smp.name), type: smp.uFlags & D.CHN_ADLIB ? 'opl' : smp.HasSampleData() ? 'pcm' : 'empty',
		length: smp.nLength, rate, seconds: round(rate ? smp.nLength / rate : 0, 3), bits: smp.is16Bit ? 16 : 8, channels: smp.numChannels,
		volume: round(smp.nVolume / 4, 2), globalVolume: smp.nGlobalVol, pan: smp.uFlags & D.CHN_PANNING ? smp.nPan : undefined, loop: loopOf(smp, false), sustainLoop: loopOf(smp, true),
	};
}
export function instrumentInfo(doc: SongDocument, index: number) {
	const ins = doc.snd.Instruments[index];
	if(!ins) return { index, name: '', samples: [] };
	const envelope = (type: number) => {
		const env = ins.GetEnvelope(type), on = (flag: number): boolean => (env.dwFlags & flag) !== 0;
		return on(D.ENV_ENABLED) ? {
			points: env.nodes.map(n => [n.tick, n.value]), loop: on(D.ENV_LOOP) ? [env.nLoopStart, env.nLoopEnd] : undefined, sustain: on(D.ENV_SUSTAIN) ? [env.nSustainStart, env.nSustainEnd] : undefined,
			filter: on(D.ENV_FILTER) || undefined,
		} : undefined;
	};
	return {
		index, name: text(doc, ins.name), samples: [...new Set(ins.Keyboard.subarray(0, 120))].filter(Boolean).sort((a, b) => a - b), globalVolume: ins.nGlobalVol, fadeOut: ins.nFadeOut,
		pan: ins.dwFlags & D.INS_SETPANNING ? ins.nPan : undefined, newNoteAction: NNA[ins.nNNA], cutoff: ins.IsCutoffEnabled() ? ins.GetCutoff() : undefined, resonance: ins.IsResonanceEnabled() ? ins.GetResonance() : undefined,
		plugin: ins.nMixPlug || undefined, volumeEnvelope: envelope(D.ENV_VOLUME), panningEnvelope: envelope(D.ENV_PANNING), pitchEnvelope: envelope(D.ENV_PITCH),
	};
}

export function info(doc: SongDocument): Result {
	const { snd } = doc, { Order } = snd, songs = snd.GetAllSubSongs(), count = (list: readonly unknown[]): number => list.filter(Boolean).length;
	const data = {
		title: text(doc, snd.m_songName), artist: clean(snd.m_songArtist), type: snd.formatType, format: clean(snd.formatName), tracker: clean(snd.trackerName), container: snd.containerType || undefined,
		savesAs: specsOf(doc).fileExtension, duration: round(songs[0]?.duration ?? 0, 3), channels: snd.GetNumChannels(), tempo: Order.defaultTempo / D.TEMPO_FRACT, speed: Order.defaultSpeed,
		rowsPerBeat: snd.m_nDefaultRowsPerBeat, rowsPerMeasure: snd.m_nDefaultRowsPerMeasure, globalVolume: snd.m_nDefaultGlobalVolume,
		patterns: count(snd.Patterns), samples: snd.Samples.slice(1, snd.m_nSamples + 1).filter(s => s.HasSampleData() || s.uFlags & D.CHN_ADLIB).length, instruments: count(snd.Instruments.slice(1, snd.m_nInstruments + 1)),
		plugins: snd.m_MixPlugins.flatMap((p, i) => (p?.isValid() ? [{ slot: i + 1, name: clean(p.name || p.libraryName), available: !!snd.m_plugins[i] }] : [])),
		channelNames: snd.ChnSettings.map(c => text(doc, c.szName)), sequences: snd.Sequences.map(s => ({ name: clean(s.name), restart: s.restartPos, orders: s.orders.map(orderItem) })),
		subsongs: songs.map((s, index) => ({ index, sequence: s.sequence, startOrder: s.startOrder, startRow: s.startRow, duration: round(s.duration, 3) })), message: cleanText(decodeText(snd.m_songMessage, snd.charset)),
	};
	const lines: (readonly [string, unknown])[] = [
		['Title', data.title], ['Artist', data.artist], ['Format', `${data.format}${data.container ? ` in ${data.container}` : ''}${data.savesAs === data.type ? '' : ` (saved as ${data.savesAs})`}`], ['Tracker', data.tracker], ['Duration', seconds(data.duration)],
		['Channels', data.channels], ['Tempo', `${data.tempo} at speed ${data.speed}, ${data.rowsPerBeat} rows per beat`], ['Content', `${data.patterns} patterns, ${data.samples} samples, ${data.instruments} instruments`],
		['Plugins', data.plugins.map(p => `${p.slot}: ${p.name}${p.available ? '' : ' (not available)'}`).join(', ')],
		...data.sequences.map((s, i) => [data.sequences.length > 1 ? `Orders ${i}` : 'Orders', s.orders.join(' ')] as const),
		['Subsongs', data.subsongs.length > 1 ? data.subsongs.map(s => `${s.index}: ${seconds(s.duration)} from order ${s.startOrder}`).join(', ') : ''],
	];
	return { data, text: [...lines.filter(([, v]) => v !== '').map(([k, v]) => `${`${k}:`.padEnd(10)} ${v}`), ...(data.message ? ['Message:', data.message] : [])].join('\n') };
}

export function listSamples(doc: SongDocument): Result {
	const data = doc.snd.Samples.slice(1, doc.snd.m_nSamples + 1).map((_, i) => sampleInfo(doc, i + 1));
	const loop = (l: ReturnType<typeof loopOf>): string => (l ? `${l.start}-${l.end}${l.pingpong ? ' ping-pong' : ''}` : '');
	return { data, text: table(['#', 'type', 'length', 'rate', 'format', 'vol', 'loop', 'name'], data.map(s =>
		[s.index, s.type, s.length, s.rate, s.type === 'pcm' ? `${s.bits} bit ${s.channels > 1 ? 'stereo' : 'mono'}` : '', s.volume, loop(s.loop) + (s.sustainLoop ? ` sustain ${loop(s.sustainLoop)}` : ''), s.name])) };
}
export function listInstruments(doc: SongDocument): Result {
	const data = doc.snd.Instruments.slice(1, doc.snd.m_nInstruments + 1).map((_, i) => instrumentInfo(doc, i + 1));
	type Info = (typeof data)[number];
	const envelope = (name: string, env: Info['volumeEnvelope']): string[] => (env ? [`    ${name}: ${env.points.map(p => p.join(':')).join(' ')}${env.loop ? `, loop ${env.loop.join('-')}` : ''}${env.sustain ? `, sustain ${env.sustain.join('-')}` : ''}`] : []);
	return { data, text: data.length ? data.map(i => [
		`${i.index}: ${i.name}`, `    samples ${i.samples.join(' ') || 'none'}, global volume ${i.globalVolume ?? '-'}, fade out ${i.fadeOut ?? '-'}, new notes: ${i.newNoteAction ?? '-'}${i.plugin ? `, plugin ${i.plugin}` : ''}`,
		...envelope('volume (tick:value)', i.volumeEnvelope), ...envelope('panning', i.panningEnvelope), ...envelope(i.pitchEnvelope?.filter ? 'filter' : 'pitch', i.pitchEnvelope),
	].join('\n')).join('\n') : 'The module has no instruments; the numbers in the patterns are those of samples.' };
}
export function listPatterns(doc: SongDocument): Result {
	const { snd } = doc, data = snd.Patterns.flatMap((p, index) => {
		if(!p) return [];
		let notes = 0, cells = 0;
		const effects = new Map<string, number>(), specs = specsOf(doc);
		p.forEach(m => { if(!isEmptyCell(m)) cells++;
			if(m.command) {
				const effect = findEffect(doc.snd.m_nType, m.command, m.param), code = effect ? effectCode(specs, effect) : `${effectLetter(specs, m.command)}xx`;
				effects.set(code, (effects.get(code) ?? 0) + 1);
			}
		 if(m.note >= D.NOTE_MIN && m.note <= D.NOTE_MAX) notes++; });
		return [{ index, name: text(doc, p.name), rows: p.numRows, cells, notes, effects: Object.fromEntries([...effects].sort((a, b) => b[1] - a[1])), orders: snd.Order.orders.flatMap((o, i) => (o === index ? [i] : [])) }];
	});
	return { data, text: table(['#', 'rows', 'notes', 'cells', 'orders', 'effects', 'name'], data.map(p => [p.index, p.rows, p.notes, p.cells, p.orders.join(' ') || 'unused', Object.entries(p.effects).map(([k, n]) => `${k}:${n}`).join(' '), p.name])) };
}

export interface ShowOptions { pattern?: number; order?: number; rows?: string; channels?: string; describe?: boolean; skipEmpty?: boolean; time?: number }

/** The row that is played at a time in seconds. */
export function positionAt(doc: SongDocument, seconds: number): { order: number; row: number; time: number } | null {
	const { snd } = doc, at = (time: number) => snd.GetLength(AdjustMode.None, { mode: 'seconds', seconds: Math.max(0, time), startOrder: 0, startRow: 0 }).at(-1)!;
	// The search returns the first row that does not start before the time.
	let found = at(seconds), step = 0.05;
	for(; found.targetReached && found.duration > seconds; step *= 2) found = at(seconds - step);
	if(!found.targetReached && step === 0.05) {
		const { duration } = snd.GetAllSubSongs()[0] ?? { duration: 0 };
		if(seconds >= duration) return null;
		for(; !found.targetReached && step < duration * 4 + 1; step *= 2) found = at(seconds - step);
	}
	for(let next = at(found.duration + 1e-6); next.targetReached && next.duration <= seconds && next.duration > found.duration; next = at(found.duration + 1e-6)) found = next;
	return { order: found.restartOrder, row: found.restartRow, time: round(found.duration, 3) };
}

export function showPattern(doc: SongDocument, options: ShowOptions): Result {
	if(options.time !== undefined) {
		const position = positionAt(doc, options.time);
		if(!position) throw new CommandError(`The song ends before ${options.time} s`);
		const { order, row, time } = position, numRows = doc.snd.Patterns[doc.snd.Order.orders[order]]?.numRows ?? 1;
		const { data, text: shown } = showPattern(doc, { ...options, time: undefined, pattern: undefined, order, rows: options.rows ?? `${row}-${Math.min(row + 15, numRows - 1)}` });
		return { data: { order, row, time, ...(data as object) }, text: `At ${seconds(options.time)}: order ${order}, row ${row} (started at ${seconds(time)})\n${shown}` };
	}
	const { snd } = doc, specs = specsOf(doc), index = options.pattern ?? (options.order === undefined ? snd.Order.orders.find(p => snd.Patterns[p]) ?? 0 : snd.Order.orders[options.order]);
	const pattern = snd.Patterns[index];
	if(!pattern) {
		const { order: orderPos } = options, { length } = snd.Order;
		throw new CommandError(orderPos === undefined ? `Pattern ${index} does not exist` : orderPos >= length ? `Order ${orderPos} does not exist; the last one is ${length - 1}` : `Order ${orderPos} is "${orderItem(index)}", not an existing pattern`);
	}
	const [firstRow, lastRow] = parseSpan(options.rows, '--rows', 0, pattern.numRows - 1), [firstChn, lastChn] = parseSpan(options.channels, '--channels', 1, pattern.numChannels);
	const rows: { row: number; cells: string[]; effects?: string[] }[] = [];
	for(let row = firstRow; row <= lastRow; row++) {
		const cells: string[] = [], effects: string[] = [];
		for(let chn = firstChn - 1; chn < lastChn; chn++) {
			const m = pattern.get(row, chn);
			cells.push(cellText(specs, m));
			if(options.describe && m.command) effects.push(`${chn + 1}: ${describeEffect(snd, m) ?? 'unknown effect'}`);
		}
		if(!options.skipEmpty || cells.some(c => c !== EMPTY_CELL)) rows.push({ row, cells, ...(options.describe ? { effects } : {}) });
	}
	const head = `Pattern ${index}${pattern.name ? ` (${text(doc, pattern.name)})` : ''}, ${pattern.numRows} rows, ${specs.fileExtension} effects`;
	const channels = Array.from({ length: lastChn - firstChn + 1 }, (_, i) => `Channel ${firstChn + i}`.padEnd(14)).join('|');
	return {
		data: { pattern: index, name: text(doc, pattern.name), numRows: pattern.numRows, format: specs.fileExtension, firstChannel: firstChn, rows },
		text: [head, `    |${channels}|`, ...rows.map(r => `${String(r.row).padStart(3, '0')} |${r.cells.join('|')}|${r.effects?.length ? `  ${r.effects.join('; ')}` : ''}`)].join('\n'),
	};
}

/** Lists the plugins of a module, or all types that can be used. */
export function listPlugins(doc: SongDocument | null): Result {
	if(!doc) {
		const data = PLUGINS.map(type => ({ type: type.name, parameters: pluginParameters(type).map(p => ({ name: p.name, range: parameterRange(p) })) }));
		return { data, text: data.map(p => `${p.type}\n${p.parameters.map(q => `    ${q.name}: ${q.range}`).join('\n')}`).join('\n') };
	}
	const data = doc.snd.m_MixPlugins.flatMap((plug, i) => {
		if(!plug?.isValid()) return [];
		const type = findPluginType(plug), plugin = doc.snd.m_plugins[i], other = (p: number): number => plugin?.getParameter(p) ?? 0;
		return [{
			slot: i + 1, type: type?.name ?? clean(plug.libraryName), name: text(doc, plug.name), available: !!plugin, master: plug.isMasterEffect, bypass: plug.isBypassed, dry: percent(plug.dryRatio), gain: (plug.gain || 10) / 10,
			output: plug.outputPlugin === null ? undefined : plug.outputPlugin + 1,
			channels: doc.snd.ChnSettings.flatMap((c, n) => (c.nMixPlugin === i + 1 ? [n + 1] : [])), instruments: doc.snd.Instruments.flatMap((ins, n) => (ins?.nMixPlug === i + 1 ? [n] : [])),
			parameters: type && plugin ? Object.fromEntries(pluginParameters(type).map((p, n) => [p.name, `${p.display(other(n), other)} ${p.currentLabel?.(other) ?? p.label}`.trim()])) : {},
		}];
	});
	return { data, text: data.map(p => `${p.slot}: ${p.type}${p.available ? '' : ' (not available)'}${p.master ? ', master effect' : ''}${p.bypass ? ', bypassed' : ''}, ${p.dry}% dry, gain ${p.gain}${p.output ? `, output to ${p.output}` : ''}`
		+ `${p.channels.length ? `, channels ${p.channels.join(' ')}` : ''}${p.instruments.length ? `, instruments ${p.instruments.join(' ')}` : ''}${Object.entries(p.parameters).map(([k, v]) => `\n    ${k}: ${v}`).join('')}`).join('\n') || 'The module has no plugins' };
}

const SLIDES = new Set<number>([D.CMD_VOLUMESLIDE, D.CMD_PORTAMENTOUP, D.CMD_PORTAMENTODOWN, D.CMD_GLOBALVOLSLIDE, D.CMD_CHANNELVOLSLIDE, D.CMD_PANNINGSLIDE, D.CMD_TONEPORTAVOL, D.CMD_VIBRATOVOL, D.CMD_TEMPO]);

/** Lists the letters that can be used in the patterns of a format. */
export function listEffects(format: SongFormat): Result {
	if(!SONG_FORMATS.includes(format)) throw new CommandError(`Unknown format: ${format}. Choose one of ${SONG_FORMATS.join(', ')}.`);
	const type = { mod: D.MOD_TYPE_MOD, s3m: D.MOD_TYPE_S3M, xm: D.MOD_TYPE_XM, it: D.MOD_TYPE_IT, mptm: D.MOD_TYPE_MPT }[format], specs = specificationsOf(type);
	const { snd } = SongDocument.create(format), examples = (e: EffectDescription): string[] => {
		const found = new Map<string, string>();
		// Slides have different forms, depending on the parameter.
		for(const param of e.paramMask ? [e.paramValue | 2] : [0x26, 0x06, 0x60, 0xF6, 0x6F]) {
			const m = Object.assign(new ModCommand(), { command: e.command, param }), description = describeEffect(snd, m)?.replace(/^[^:]*: /, '');
			if(findEffect(type, m.command, m.param) === e && description && !description.includes('undefined') && ![...found.values()].includes(description)) found.set(effectLetter(specs, e.command) + hex(param, 2), description);
			// Other parameters only have other numbers.
			if(!SLIDES.has(e.command)) break;
		}
		return [...found].map(([code, description]) => `${code} = ${description}`);
	};
	const effects = effectsOf(type).filter(e => EFFECTS.includes(e) && hasCommand(specs, e.command)).map(e => ({
		code: effectCode(specs, e), name: effectName(type, e).replace(/^\S+: /, ''), examples: examples(e),
	}));
	const volume = VOLUME_COMMANDS.filter(c => c.formats & type && hasVolCommand(specs, c.volcmd)).map(c => ({ code: `${volEffectLetter(specs, c.volcmd)}00`, name: volumeCommandName(type, c).replace(/^\S+: /, '') }));
	const data = {
		format, notes: `${noteName(specs.noteMin)} to ${noteName(specs.noteMax)}`, channels: [specs.channelsMin, specs.channelsMax], rows: [specs.patternRowsMin, specs.patternRowsMax],
		samples: specs.samplesMax, instruments: specs.instrumentsMax, volume, effects,
	};
	return { data, text: [
		`${format}: notes ${data.notes}, ${specs.channelsMin}-${specs.channelsMax} channels, ${specs.patternRowsMin}-${specs.patternRowsMax} rows, ${specs.samplesMax} samples, ${specs.instrumentsMax} instruments`,
		'', 'Volume column (decimal):', ...(volume.length ? volume.map(v => `  ${v.code}  ${v.name}`) : ['  not available']), '', 'Effect column (hexadecimal):', ...effects.map(e => `  ${e.code}  ${e.name}${e.examples.length ? ` (${e.examples.join('; ')})` : ''}`),
	].join('\n') };
}
