// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the writing parts of soundlib/Load_mod.cpp and soundlib/MODTools.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { ProTrackerPeriodTable } from '../tables.ts';
import { clamp } from '../util.ts';
import { modSaveCommand } from './commands.ts';
import { writeSample } from './sample.ts';
import { Writer } from './writer.ts';

const NUM_SAMPLES = 31, NUM_ROWS = 64, MAX_ORDERS = 128;
const MAX_SAMPLE_BYTES = 0x1FFFE;

/** Writes a 30 byte sample header and returns the length of the sample data. */
function writeSampleHeader(f: Writer, smp: ModSample, name: string): number {
	// All sample sizes in MODs are even.
	const length = Math.min(smp.HasSampleData() ? smp.nLength + (smp.nLength & 1) : 0, MAX_SAMPLE_BYTES);
	let loopStart = 0, loopLength = 1;
	if(smp.uFlags & D.CHN_LOOP && smp.nLoopStart + 2 < length) {
		loopStart = smp.nLoopStart >> 1;
		const loopEnd = clamp(smp.nLoopEnd, loopStart * 2 + 2, length) >> 1;
		loopLength = loopEnd - loopStart;
	}
	f.field(name, 22);
	f.u16be(length >> 1);
	f.u8(smp.RelativeTone < 0 ? 8 : smp.RelativeTone > 0 ? 7 : (smp.nFineTune & 0xFF) >> 4);
	f.u8((smp.nVolume >> 2) & 0xFF);
	f.u16be(loopStart);
	f.u16be(loopLength);
	return length;
}

/** Saves a module in the ProTracker format (or its variants for other channel counts). Only MOD features are kept. */
export function saveMOD(snd: SoundFile): Uint8Array {
	const f = new Writer();
	const order = snd.Order;
	f.field(snd.m_songName, 20);

	const sampleSource: number[] = [];
	for(let i = 1; i <= NUM_SAMPLES; i++) {
		if(!snd.m_nInstruments) {
			sampleSource[i] = i;
		} else {
			// Find some valid sample associated with this instrument.
			const ins = i <= snd.m_nInstruments ? snd.Instruments[i] : null;
			sampleSource[i] = ins ? ins.Keyboard.find(smp => smp > 0 && smp <= snd.m_nSamples) ?? 0 : 0;
		}
	}
	const sampleLength: number[] = [];
	for(let i = 1; i <= NUM_SAMPLES; i++) {
		const smp = sampleSource[i] <= snd.m_nSamples ? snd.Samples[sampleSource[i]] : new ModSample();
		sampleLength[i] = writeSampleHeader(f, smp, smp.name);
	}

	// Separator and skip markers cannot be stored, and there are at most 128 patterns.
	const orders: number[] = [];
	let restartPos = 0;
	for(let ord = 0; ord < order.length && orders.length < MAX_ORDERS; ord++) {
		if(ord === order.restartPos) restartPos = orders.length;
		if(order.at(ord) < 128) orders.push(order.at(ord));
	}
	const numPatterns = orders.reduce((max, pat) => Math.max(max, pat + 1), 0);
	f.u8(orders.length);
	f.u8(restartPos);
	f.write(orders);
	f.zeros(MAX_ORDERS - orders.length);

	const numChannels = Math.min(snd.GetNumChannels(), 99);
	if(numChannels === 4) f.str(numPatterns <= 64 ? 'M.K.' : 'M!K!'); // ProTracker needs the latter for more than 64 patterns
	else if(numChannels < 10) f.str(`${numChannels}CHN`);
	else f.str(`${numChannels}CH`);

	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const pattern = snd.Patterns[pat];
		const events = new Uint8Array(NUM_ROWS * numChannels * 4);
		for(let row = 0, o = 0; pattern && row < Math.min(NUM_ROWS, pattern.numRows); row++) {
			let writePatternBreak = pattern.numRows < NUM_ROWS && row + 1 === pattern.numRows && !pattern.rowHasJump(row);
			for(let chn = 0; chn < numChannels; chn++) {
				pattern.get(row, chn, m);
				let [command, param] = modSaveCommand(snd, m, false, true);
				if(m.volcmd === D.VOLCMD_VOLUME && !command && !param) {
					command = 0x0C;
					param = Math.min(m.vol, 64);
				}
				if(writePatternBreak && !command && !param) {
					command = 0x0D;
					writePatternBreak = false;
				}
				const period = m.note >= 24 + D.NOTE_MIN ? ProTrackerPeriodTable[m.note - 24 - D.NOTE_MIN] ?? 0 : 0;
				const instr = m.instr > NUM_SAMPLES ? 0 : m.instr;
				events[o++] = ((period >> 8) & 0x0F) | (instr & 0x10);
				events[o++] = period;
				events[o++] = (instr << 4) | (command & 0x0F);
				events[o++] = param;
			}
		}
		f.write(events);
	}

	for(let i = 1; i <= NUM_SAMPLES; i++) {
		if(!sampleLength[i]) continue;
		const smp = snd.Samples[sampleSource[i]];
		const start = f.tell();
		const written = writeSample(f, smp, { bits: 8, stereo: false, encoding: 'signed' }, sampleLength[i]);
		if(written % 2) f.u8(0);
		if(!(smp.uFlags & D.CHN_LOOP) && written >= 2) {
			// ProTracker loops the first two bytes of one-shot samples.
			const end = f.tell();
			f.seek(start);
			f.u16(0);
			f.seek(end);
		}
	}
	return f.bytes();
}
