// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_fmt.cpp.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated } from '../util.ts';
import type { ModuleFactory } from './types.ts';

export function loadFMT(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(218) || !file.magic('FMTracker\x01\x01')) return null;
	const trackerName = file.str(20), songName = file.str(32);
	const channels = Array.from({ length: 8 }, () => ({ name: file.str(8), settings: file.bytes(11) }));
	const numRows = file.u8() + 1, numOrders = file.u8() + 1, numPatterns = file.u8() + 1;
	// Reject anything that resembles OPL3
	if(channels.some(({ settings: s }) => (s[8] & 0xFC) || (s[9] & 0xFC) || (s[10] & 0xF0))) return null;
	// Order list + pattern delays, pattern mapping + at least one byte per channel
	if(!file.canRead(numOrders * 2 + numPatterns * 9)) return null;
	const orders = file.bytes(numOrders), delays = file.bytes(numOrders);
	if(delays.some(d => d < 1 || d > 8)) return null;

	const snd = create(D.MOD_TYPE_S3M, 8);
	snd.Order.setDefaultTempo(45.5 * D.TEMPO_FRACT); // 18.2 Hz timer
	snd.Order.setDefaultSpeed(delays[0]);
	snd.Order.assignBytes(orders);
	snd.m_playBehaviour[D.kOPLNoteStopWith0Hz] = 1;
	snd.m_SongFlags |= D.SONG_IMPORTED | D.SONG_FORMAT_NO_VOLCOL;
	snd.m_songName = nullTerminated(songName);
	snd.setNumSamples(8);
	channels.forEach(({ name, settings }, i) => {
		const smp = snd.Samples[i + 1], patch = new Uint8Array(12);
		patch.set(settings);
		smp.SetAdlib(true, patch);
		smp.nC5Speed = 8215;
		smp.name = snd.ChnSettings[i].szName = nullTerminated(name);
	});

	const m = new ModCommand();
	for(const pat of file.bytes(numPatterns)) {
		if(snd.Patterns[pat]) break;
		const pattern = snd.insertPattern(pat, numRows);
		for(let chn = 0; chn < 8; chn++) {
			for(let row = 0; row < numRows; row++) {
				const b = file.u8();
				if(b & 0x80) {
					row += b & 0x7F;
				} else if(b >= 1 && b <= 97) {
					m.note = b === 1 ? D.NOTE_NOTECUT : b + D.NOTE_MIN + 11;
					m.instr = b === 1 ? 0 : chn + 1;
					pattern.set(row, chn, m);
				}
			}
		}
	}

	// Write song speed to patterns... due to a quirk in the original playback routine
	// (delays is applied before notes are triggered, not afterwards), a pattern's delay
	// already applies to the last row of the previous pattern.
	const list = snd.Order.orders;
	for(let ord = 0; ord < numOrders; ord++) {
		if(!snd.Patterns[list[ord]]) list[ord] = snd.insertAnyPattern(numRows);
		let pattern = snd.Patterns[list[ord]]!;
		const last = pattern.get(numRows - 1, 7), delay = delays[(ord + 1) % numOrders];
		if(last.param === delay) continue;
		if(last.command === D.CMD_SPEED && list.some((pat, o) => pat === list[ord] && o !== ord)) {
			// Used by another order with a different delay
			const source = pattern;
			list[ord] = snd.insertAnyPattern(numRows);
			pattern = snd.Patterns[list[ord]]!;
			pattern.forEach((cell, row, chn) => { source.get(row, chn, cell); });
		}
		last.setEffect(D.CMD_SPEED, delay);
		pattern.set(numRows - 1, 7, last);
	}

	snd.formatName = 'FM Tracker';
	snd.formatType = 'fmt';
	snd.trackerName = decodeText(nullTerminated(trackerName), 'cp437');
	snd.charset = 'cp437';
	return snd;
}
