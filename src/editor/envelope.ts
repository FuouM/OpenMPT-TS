// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the envelope functions of mptrack/View_ins.cpp, mptrack/ScaleEnvPointsDlg.cpp and mptrack/Modedit.cpp.

import * as D from '../defs.ts';
import type { InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import type { ModSpecifications } from '../specifications.ts';
import { clamp } from '../util.ts';
import { type SongDocument, fail } from './document.ts';

/** The pitch envelope can also control the filter cutoff ({@link enableEnvelope}). */
export type EnvelopeType = 'volume' | 'panning' | 'pitch';

const ENVELOPE = { volume: D.ENV_VOLUME, panning: D.ENV_PANNING, pitch: D.ENV_PITCH } as const;

function instrumentAt({ snd }: SongDocument, index: number): ModInstrument {
	return snd.Instruments[index] ?? fail(`Instrument ${index} does not exist.`);
}
export const getEnvelope = (doc: SongDocument, index: number, type: EnvelopeType): InstrumentEnvelope => instrumentAt(doc, index).GetEnvelope(ENVELOPE[type]);

function edit<T>(doc: SongDocument, index: number, type: EnvelopeType, description: string, fn: (env: InstrumentEnvelope) => T, merge?: string): T {
	getEnvelope(doc, index, type);
	return doc.edit(description, `instrument:${index}`, () => fn(getEnvelope(doc, index, type)), merge ? { merge } : undefined);
}

function resetEnvelope(env: InstrumentEnvelope): void {
	Object.assign(env, { nodes: [], dwFlags: 0, nLoopStart: 0, nLoopEnd: 0, nSustainStart: 0, nSustainEnd: 0, nReleaseNode: D.ENV_RELEASE_NODE_UNSET });
}

/** Largest value of a point */
export const envelopeMaxValue = (doc: SongDocument, type: EnvelopeType): number => (doc.snd.m_nType === D.MOD_TYPE_XM && type === 'panning' ? 63 : D.ENVELOPE_MAX);
/** Value that has no effect */
export const envelopeDefaultValue = (env: InstrumentEnvelope, type: EnvelopeType): number =>
	(type === 'volume' || (type === 'pitch' && env.dwFlags & D.ENV_FILTER) ? D.ENVELOPE_MAX : D.ENVELOPE_MID);

// ---------------------------------------------------------------- Points

/**
 * Inserts a point and returns its index. The first point of an empty envelope also creates one at tick 0 and enables the envelope.
 * There can only be one point per tick.
 */
export function insertEnvelopePoint(doc: SongDocument, index: number, type: EnvelopeType, tick: number, value: number): number {
	const { envelopePointsMax } = doc.specs, { nodes: { length }, nodes } = getEnvelope(doc, index, type);
	tick = Math.max(0, Math.round(tick));
	if(length + (length ? 1 : 2) > envelopePointsMax) fail(`The ${doc.formatName} format only allows ${envelopePointsMax} envelope points.`);
	if(nodes.some(node => node.tick === tick)) fail('There is already a point at this position.');
	return edit(doc, index, type, 'Insert Envelope Point', env => {
		if(env.empty()) {
			env.nodes.push({ tick: 0, value: envelopeDefaultValue(env, type) });
			env.setFlag(D.ENV_ENABLED);
			setPlayingFlags(doc, index, type, D.ENV_ENABLED, true);
			tick ||= 16;
		}
		const next = env.nodes.findIndex(node => tick <= node.tick), i = next < 0 ? env.nodes.length : next;
		env.nodes.splice(i, 0, { tick: Math.min(tick, 0xFFFF), value: clamp(Math.round(value), 0, envelopeMaxValue(doc, type)) });
		for(const key of ['nLoopStart', 'nLoopEnd', 'nSustainStart', 'nSustainEnd'] as const) if(env[key] >= i) env[key]++;
		if(env.nReleaseNode !== D.ENV_RELEASE_NODE_UNSET && env.nReleaseNode >= i) env.nReleaseNode++;
		return i;
	});
}

/** Removes a point. An envelope with a single point is useless, so it is cleared completely. */
export function removeEnvelopePoint(doc: SongDocument, index: number, type: EnvelopeType, point: number): void {
	if(!getEnvelope(doc, index, type).nodes[point]) fail('This envelope point does not exist.');
	edit(doc, index, type, 'Remove Envelope Point', env => {
		env.nodes.splice(point, 1);
		if(env.nodes.length <= 1) {
			resetEnvelope(env);
			setPlayingFlags(doc, index, type, D.ENV_ENABLED, false);
			return;
		}
		point = Math.min(point, env.nodes.length - 1);
		for(const key of ['nLoopStart', 'nLoopEnd', 'nSustainStart', 'nSustainEnd'] as const) if(env[key] > point) env[key]--;
		if(env.nReleaseNode !== D.ENV_RELEASE_NODE_UNSET && env.nReleaseNode > point) env.nReleaseNode--;
		env.nodes[0].tick = 0;
	});
}

/**
 * Moves a point as far as its neighbours allow it. The first point always stays at tick 0. `moveTail` moves all following points, too.
 * Use the same `merge` key for all calls during a mouse movement to get only one undo step.
 */
export function moveEnvelopePoint(doc: SongDocument, index: number, type: EnvelopeType, point: number, to: { tick?: number; value?: number }, { moveTail = false, merge }: { moveTail?: boolean; merge?: string } = {}): void {
	if(!getEnvelope(doc, index, type).nodes[point]) fail('This envelope point does not exist.');
	edit(doc, index, type, 'Move Envelope Point', ({ nodes }) => {
		const node = nodes[point];
		if(to.value !== undefined) node.value = clamp(Math.round(to.value), 0, envelopeMaxValue(doc, type));
		if(to.tick === undefined || !point) return;
		const isLast = point === nodes.length - 1, oldTick = node.tick;
		let min = nodes[point - 1].tick, max = isLast ? 0xFFFF : moveTail ? 0xFFFF - (nodes.at(-1)!.tick - oldTick) : nodes[point + 1].tick;
		// Some formats allow several points at the same tick; keep them if there is no space.
		if(min < max - 1) {
			min++;
			if(!isLast && !moveTail) max--;
		}
		node.tick = clamp(Math.round(to.tick), min, Math.max(min, max));
		if(moveTail) for(const next of nodes.slice(point + 1)) next.tick += node.tick - oldTick;
	}, merge);
}

/** Scales the ticks and, around `center`, the values of all points and then adds `offset` to the values. A negative `values` turns the envelope upside down. */
export function scaleEnvelope(doc: SongDocument, index: number, type: EnvelopeType, { ticks = 1, values = 1, offset = 0, center }: { ticks?: number; values?: number; offset?: number; center?: number }): void {
	edit(doc, index, type, 'Scale Envelope Points', env => {
		const { nodes } = env, max = envelopeMaxValue(doc, type), middle = center ?? (envelopeDefaultValue(env, type) === D.ENVELOPE_MID ? D.ENVELOPE_MID : 0);
		if(ticks > 0 && ticks !== 1) {
			nodes.forEach((node, i) => {
				node.tick = Math.min(0xFFFF, Math.trunc(ticks * node.tick));
				if(i && node.tick <= nodes[i - 1].tick) node.tick = nodes[i - 1].tick + 1;
			});
		}
		if(values !== 1 || offset) {
			for(const node of nodes) {
				const value = values < 0 ? D.ENVELOPE_MAX - node.value : node.value;
				node.value = Math.round(clamp(Math.abs(values) * (value - middle) + middle + offset, 0, max));
			}
		}
	});
}

// ---------------------------------------------------------------- Properties

/** Changes the flags of playing notes. */
function setPlayingFlags({ snd }: SongDocument, index: number, type: EnvelopeType, flags: number, on: boolean): void {
	for(const chn of snd.m_PlayState.Chn) {
		if(chn.pModInstrument !== snd.Instruments[index]) continue;
		const env = chn.GetEnvelope(ENVELOPE[type]);
		env.flags = on ? env.flags | flags : env.flags & ~flags;
	}
}

/** Switches an envelope on or off. An empty envelope gets two points without any effect. The pitch envelope can control the filter instead. */
export function enableEnvelope(doc: SongDocument, index: number, type: EnvelopeType, enable: boolean, filter = false): void {
	if(enable && doc.snd.m_nType === D.MOD_TYPE_XM && type === 'pitch') fail(`The ${doc.formatName} format does not support this envelope.`);
	edit(doc, index, type, 'Toggle Envelope', env => {
		env.setFlag(D.ENV_ENABLED, enable);
		if(type === 'pitch') env.setFlag(D.ENV_FILTER, enable && filter);
		if(enable && env.empty()) {
			const value = envelopeDefaultValue(env, type);
			env.nodes.push({ tick: 0, value }, { tick: 10, value });
		}
		setPlayingFlags(doc, index, type, D.ENV_ENABLED, enable);
		if(type === 'pitch') setPlayingFlags(doc, index, type, D.ENV_FILTER, enable && filter);
	});
}

export interface EnvelopeSettings {
	loop?: boolean;
	sustain?: boolean;
	/** Continue the envelope of the previous note */
	carry?: boolean;
	/** Indices of points */
	loopStart?: number;
	loopEnd?: number;
	sustainStart?: number;
	sustainEnd?: number;
	/** Point at which the envelope continues after note-off (MPTM); null = none */
	releaseNode?: number | null;
}
/** Changes loops and flags. When a loop boundary is moved past the other one, both are set to the same point. */
export function setEnvelope(doc: SongDocument, index: number, type: EnvelopeType, settings: EnvelopeSettings): void {
	const { nodes } = getEnvelope(doc, index, type), isXM = doc.snd.m_nType === D.MOD_TYPE_XM;
	for(const key of ['loopStart', 'loopEnd', 'sustainStart', 'sustainEnd', 'releaseNode'] as const) {
		const point = settings[key];
		if(typeof point === 'number' && !nodes[point]) fail('This envelope point does not exist.');
	}
	if(typeof settings.releaseNode === 'number' && !doc.specs.hasReleaseNode) fail(`The ${doc.formatName} format does not support release nodes.`);
	if(settings.carry && isXM) fail(`The ${doc.formatName} format cannot carry envelopes.`);
	edit(doc, index, type, 'Change Envelope', env => {
		if(settings.loop !== undefined) env.setFlag(D.ENV_LOOP, settings.loop && !env.empty());
		if(settings.sustain !== undefined) env.setFlag(D.ENV_SUSTAIN, settings.sustain && !env.empty());
		if(settings.carry !== undefined) env.setFlag(D.ENV_CARRY, settings.carry && !env.empty());
		const { loopStart, loopEnd, sustainStart, sustainEnd } = settings;
		if(loopStart !== undefined) {
			env.nLoopStart = loopStart;
			env.nLoopEnd = Math.max(env.nLoopEnd, loopStart);
		}
		if(loopEnd !== undefined) {
			env.nLoopEnd = loopEnd;
			env.nLoopStart = Math.min(env.nLoopStart, loopEnd);
		}
		// There is only a sustain point in XM.
		if(sustainStart !== undefined) {
			env.nSustainStart = sustainStart;
			env.nSustainEnd = isXM ? sustainStart : Math.max(env.nSustainEnd, sustainStart);
		}
		if(sustainEnd !== undefined) {
			env.nSustainEnd = sustainEnd;
			env.nSustainStart = isXM ? sustainEnd : Math.min(env.nSustainStart, sustainEnd);
		}
		if(settings.releaseNode !== undefined) env.nReleaseNode = settings.releaseNode ?? D.ENV_RELEASE_NODE_UNSET;
	});
}

// ---------------------------------------------------------------- Clipboard

const HEADER = 'ModPlug Tracker Envelope';

/** Creates the text that OpenMPT uses for envelopes in the clipboard and in files. */
export function envelopeToText(env: InstrumentEnvelope): string {
	const flag = (bit: number): number => (env.dwFlags & bit ? 1 : 0);
	return [
		HEADER,
		[env.nodes.length, env.nSustainStart, env.nSustainEnd, env.nLoopStart, env.nLoopEnd, flag(D.ENV_SUSTAIN), flag(D.ENV_LOOP), flag(D.ENV_CARRY)].join(','),
		...env.nodes.map(({ tick, value }) => `${tick},${value}`),
		env.nReleaseNode, '',
	].join('\r\n');
}

/** Replaces the content of an envelope by the one in the text. Returns false if the text does not contain an envelope. */
export function textToEnvelope(text: string, env: InstrumentEnvelope, specs: ModSpecifications): boolean {
	const lines = text.split(/\r\n|\r|\n/).map(line => line.trim());
	if(lines[0]?.toLowerCase() !== HEADER.toLowerCase()) return false;
	const numbers = (line = ''): number[] => line.split(',').map(s => Number.parseInt(s, 10) || 0);
	const [numPoints, susStart = 0, susEnd = 0, loopStart = 0, loopEnd = 0, sustain, loop, carry] = numbers(lines[1]);
	const count = Math.min(numPoints, specs.envelopePointsMax);
	if(count < 1) return false;
	const nodes: InstrumentEnvelope['nodes'] = [];
	for(const line of lines.slice(2, 2 + count)) {
		if(!line.includes(',')) break;
		const [tick, value] = numbers(line), last = nodes.at(-1);
		nodes.push({ tick: clamp(last ? (tick < last.tick ? last.tick + 1 : tick) : 0, 0, 0xFFFF), value: clamp(value, 0, D.ENVELOPE_MAX) });
	}
	if(!nodes.length) return false;
	const last = nodes.length - 1, releaseLine = lines[2 + numPoints], release = releaseLine ? Number.parseInt(releaseLine, 10) || 0 : 0;
	const point = (n: number): number => clamp(n, 0, last);
	env.nodes = nodes;
	env.nSustainStart = point(susStart);
	env.nSustainEnd = Math.max(env.nSustainStart, point(susEnd));
	env.nLoopStart = point(loopStart);
	env.nLoopEnd = Math.max(env.nLoopStart, point(loopEnd));
	env.setFlag(D.ENV_SUSTAIN, !!sustain);
	env.setFlag(D.ENV_LOOP, !!loop);
	env.setFlag(D.ENV_CARRY, !!carry && !specs.fileExtension.includes('xm'));
	env.setFlag(D.ENV_ENABLED);
	env.nReleaseNode = specs.hasReleaseNode && release > 0 && release <= last ? release : D.ENV_RELEASE_NODE_UNSET;
	return true;
}
export function pasteEnvelope(doc: SongDocument, index: number, type: EnvelopeType, text: string): void {
	edit(doc, index, type, 'Paste Envelope', env => {
		if(!textToEnvelope(text, env, doc.specs)) fail('The clipboard does not contain an envelope.');
		env.sanitize(envelopeMaxValue(doc, type));
		setPlayingFlags(doc, index, type, D.ENV_ENABLED, true);
	});
}
