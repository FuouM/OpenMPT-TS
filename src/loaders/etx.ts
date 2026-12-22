// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_etx.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { clamp, FileReader, nullTerminated } from '../util.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

export function loadETX(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(32) || !file.magic('EASYTRAX 1.0\x01\x00')) return null;
	const tempo = file.u8(), lastPattern = file.u8(), offsets = file.array(4, 'u32');
	if(!tempo || lastPattern > 127 || offsets.some(o => o < 32 || o >= 0x800000) || !file.canRead(1024)) return null;
	const [orderlistOffset, patternsOffset, sampleHeadersOffset, sampleDataOffset] = offsets;

	const snd = create(D.MOD_TYPE_S3M, 4);
	snd.m_SongFlags |= D.SONG_IMPORTED;
	snd.m_playBehaviour[D.kST3EffectMemory] = 0;
	snd.m_nMinPeriod = 218; // Highest possible sample playback rate appears to be 65535 Hz
	snd.Order.setDefaultTempoInt(tempo);

	if(!file.seek(orderlistOffset)) return null;
	if(file.canRead(1024)) {
		const orders = file.bytes(1024), end = orders.indexOf(0xFF);
		snd.Order.assignBytes(end < 0 ? orders : orders.subarray(0, end));
		if(snd.Order.orders.some(pat => pat > 127)) return null;
	}

	if(!file.seek(patternsOffset)) return null;
	const m = new ModCommand();
	for(let pat = 0; pat <= lastPattern && file.canRead(1024); pat++) {
		const pattern = snd.insertPattern(pat, 64);
		rows: for(let row = 0; row < 64; row++) {
			for(let chn = 0; chn < 4; chn++) {
				const note = file.u8(), vol = file.u8(), instr = file.u8();
				file.skip(1);
				if(note === 0xFF && !chn) {
					// The pattern ends before this row
					if(!pattern.writeEffect(Math.max(row, 1) - 1, D.CMD_PATTERNBREAK, 0, { module: snd })) {
						snd.resizePattern(pat, row);
						break rows;
					}
					continue;
				}
				pattern.get(row, chn, m);
				if(note === 0xFE) {
					m.setEffect(D.CMD_VOLUMEDOWN_ETX, vol);
				} else if(note > 0 && note <= 96) {
					m.note = D.NOTE_MIDDLEC - 24 + note;
					m.instr = (instr + 1) & 0xFF;
					m.setVolume(D.VOLCMD_VOLUME, (clamp(vol, 0, 127) + 1) >> 1);
				}
				pattern.set(row, chn, m);
			}
		}
	}

	if(!file.seek(sampleHeadersOffset)) return null;
	const headers = file.chunk(128 * 32);
	snd.setNumSamples(128);
	for(let i = 1; i <= 128; i++) {
		const h = headers.struct(32), smp = snd.Samples[i];
		smp.name = nullTerminated(h.str(13));
		const offset = h.u32();
		smp.nLength = h.u32();
		const loopStart = h.u32();
		if(loopStart !== 0xFFFFFFFF) {
			smp.nLoopStart = loopStart;
			smp.nLoopEnd = smp.nLength;
			smp.setFlag(D.CHN_LOOP);
		}
		smp.nC5Speed = h.u32();
		const transpose = h.i8(), finetune = h.i8();
		smp.Transpose((transpose * 100 + finetune) / 1200);
		if(!file.seek((sampleDataOffset + offset) >>> 0)) return null;
		readSample(smp, file, { bits: 8, stereo: false, encoding: 'unsigned' });
	}

	snd.formatName = 'EasyTrax';
	snd.formatType = 'etx';
	snd.charset = 'cp437';
	return snd;
}
