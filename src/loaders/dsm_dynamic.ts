// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the second part of soundlib/Load_dsm.cpp: Dynamic Studio.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, muldivr, spacePadded } from '../util.ts';
import { convertModCommand } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

export function loadDSmDynamic(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(64) || !file.magic('DSm\x1A')) return null;
	const version = file.u8(), title = file.str(20), artist = file.str(20);
	const numChannels = file.u8(), numSamples = file.u8(), numOrders = file.u8();
	file.skip(1);
	const globalVol = file.u8();
	file.skip(14);
	if(version !== 0x20 || !numChannels || numChannels > 16 || !numSamples || !numOrders || globalVol > 100
		|| !file.canRead(numChannels + numOrders + numSamples * 32)) return null;
	const panning = file.bytes(numChannels), orders = file.bytes(numOrders);
	const numPatterns = Math.max(...orders) + 1;
	if(!file.canRead(numPatterns * numChannels * 8 + numSamples * 32 + numPatterns * numChannels * 64 * 4)) return null;

	const snd = create(D.MOD_TYPE_MOD, numChannels);
	snd.m_SongFlags = D.SONG_IMPORTED;
	snd.m_nDefaultGlobalVolume = muldivr(globalVol, D.MAX_GLOBAL_VOLUME, 100);
	snd.m_songName = spacePadded(title);
	snd.m_songArtist = decodeText(spacePadded(artist), 'cp437');
	snd.Order.assignBytes(orders);
	snd.ChnSettings.forEach((chn, i) => {
		chn.nPan = (panning[i] & 0x0F) * 0x11;
		// There are track names for each pattern, but only those of the first pattern are used.
		chn.szName = spacePadded(file.str(8));
	});
	file.skip((numPatterns - 1) * numChannels * 8);

	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		smp.name = spacePadded(file.str(22));
		smp.setFlag(D.CHN_16BIT, file.u8() === 16);
		smp.nLength = file.u16();
		smp.nFineTune = MOD2XMFineTune(file.u8());
		smp.nVolume = Math.min(file.u8(), 64) * 4;
		smp.nLoopStart = file.u16();
		const loopLength = file.u16();
		smp.nLoopEnd = smp.nLoopStart + loopLength;
		smp.setFlag(D.CHN_LOOP, loopLength > 2);
		file.skip(1);
	}

	for(let pat = 0; pat < numPatterns; pat++) {
		snd.insertPattern(pat, 64).forEach(m => {
			const [instr, note, command, param] = file.bytes(4);
			if(note > 0 && note <= 84 * 2) m.note = (note >> 1) + D.NOTE_MIN + 35;
			m.instr = instr;
			m.param = param;
			if(command === 0x08) {
				switch(param & 0xF0) {
				case 0x00: // 4-bit panning
					m.setEffect(D.CMD_MODCMDEX, param | 0x80);
					break;
				case 0x10: // Default volume slide Up (should stop at sample's default volume)
					m.setEffect(D.CMD_VOLUMESLIDE, (param << 4) & 0xFF);
					break;
				case 0x20: // Default fine volume slide Up (should stop at sample's default volume)
					m.setEffect(D.CMD_MODCMDEX, param | 0xA0);
					break;
				case 0x30: // Fine porta up (support all 5 octaves)
				case 0x40: // Fine porta down (support all 5 octaves)
					m.setEffect(D.CMD_MODCMDEX, param - 0x20);
					break;
				}
			} else if(command === 0x13) {
				// 3D Simulate
				const angle = (param & 0x7F) * 2;
				m.setEffect(D.CMD_PANNING8, Math.min(255,
					param <= 0x40 ? angle + 0x80 // 00 Front -> 40 Right
						: param < 0x80 ? 0x180 - angle // 40 Right -> 80 Back
							: param < 0xC0 ? 0x80 - angle // 80 Back -> C0 Left
								: angle - 0x80)); // C0 Left -> FF Front
			} else if((command & 0xF0) === 0x20) {
				// Offset + volume
				m.command = D.CMD_OFFSET;
				m.setVolume(D.VOLCMD_VOLUME, (command & 0x0F) * 4 + 4);
			} else if(command <= 0x0F || command === 0x11 || command === 0x12) {
				// 0x11 and 0x12 support the full 5-octave range, 0x01 and 0x02 presumably only the ProTracker 3-octave range
				convertModCommand(m, command & 0x0F, param);
			}
		});
	}
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		readSample(smp, file, { bits: smp.is16Bit ? 16 : 8, stereo: false, encoding: 'signed' });
	}

	snd.formatName = 'Dynamic Studio';
	snd.formatType = 'dsm';
	snd.charset = 'cp437';
	return snd;
}
