// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the first part of soundlib/Load_dsm.cpp: Digisound Interface Kit (DSIK), internal format (DSM v2 / RIFF).
//
// S3M-style retrigger does not seem to exist - it is translated to volume slides by CONV.EXE, and J00 in S3M files is not converted
// either. S3M pattern loops (SBx) are not converted properly by CONV.EXE and completely ignored by PLAY.EXE.
// Command 8 (set panning) uses 00-80 for regular panning and A4 for surround, probably making DSIK one of the first applications to
// use this convention established by DSMI's AMF format.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { convertModCommand } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SMP_LOOP = 0x01, SMP_SIGNED = 0x02, SMP_16BIT = 0x04, SMP_DELTA = 0x40;

export function loadDSM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(12)) return null;
	const magic = [file.str(4), file.str(4), file.str(4)];
	// "Normal" DSM files with RIFF header: <RIFF> <file size> <DSMF>
	// Alternative header: <DSMF> <4 bytes, usually 4x NUL or RIFF> <file size> <4 bytes, usually DSMF but not always>
	if(magic[0] === 'DSMF') file.skip(4);
	else if(magic[0] !== 'RIFF' || magic[2] !== 'DSMF') return null;
	// Technically, the song chunk could be anywhere in the file, but it's always right at the beginning.
	if(!file.canRead(8) || !file.magic('SONG')) return null;

	const header = new FileReader(file.chunk(file.u32()).bytes(192));
	const songName = header.str(28);
	header.skip(6);
	const restartPos = header.u16(), numOrders = header.u16();
	header.skip(2);
	const numPatterns = header.u16(), numChannels = header.u16(), globalVol = header.u8(), masterVol = header.u8();
	const speed = header.u8(), bpm = header.u8(), panPos = header.bytes(16), orders = header.bytes(128);
	if(numOrders > 128 || numChannels > 16 || numPatterns > 256 || restartPos > 128) return null;

	const snd = create(D.MOD_TYPE_DSM, Math.max(numChannels, 1));
	snd.formatName = 'DSIK Format';
	snd.formatType = 'dsm';
	snd.charset = 'cp437';
	snd.m_songName = nullTerminated(songName);
	snd.Order.setDefaultSpeed(speed);
	snd.Order.setDefaultTempoInt(bpm);
	snd.m_nDefaultGlobalVolume = Math.min(globalVol, 64) * 4 || D.MAX_GLOBAL_VOLUME;
	snd.m_nSamplePreAmp = masterVol === 0x80 ? Math.min(Math.trunc(256 / snd.GetNumChannels()), 128) : masterVol & 0x7F;
	snd.ChnSettings.forEach((chn, i) => { if(panPos[i] <= 0x80) chn.nPan = panPos[i] * 2; });
	snd.Order.assignBytes(orders.subarray(0, numOrders), 0xFF, 0xFE);
	if(restartPos < numOrders) snd.Order.restartPos = restartPos;

	let patNum = 0;
	const m = new ModCommand();
	while(file.canRead(8)) {
		const id = file.str(4), chunk = file.chunk(file.u32());
		if(id === 'PATT') {
			const pattern = snd.insertPattern(patNum++, 64);
			chunk.skip(2);
			for(let row = 0; chunk.canRead(1) && row < 64;) {
				const flag = chunk.u8(), chn = flag & 0x0F;
				if(!flag) {
					row++;
					continue;
				}
				if(chn < snd.GetNumChannels()) pattern.get(row, chn, m);
				if(flag & 0x80) {
					const note = chunk.u8();
					if(note) m.note = note <= 12 * 9 ? note + 11 + D.NOTE_MIN : note;
				}
				if(flag & 0x40) m.instr = chunk.u8();
				if(flag & 0x20) m.setVolume(D.VOLCMD_VOLUME, Math.min(chunk.u8(), 64));
				if(flag & 0x10) {
					const [command, param] = chunk.exact(2);
					convertModCommand(m, command, param);
				}
				if(chn < snd.GetNumChannels()) pattern.set(row, chn, m);
			}
		} else if(id === 'INST' && snd.m_nSamples < D.MAX_SAMPLES - 1) {
			snd.setNumSamples(snd.m_nSamples + 1);
			const smp = snd.Samples[snd.m_nSamples], h = chunk.struct(64);
			smp.filename = nullTerminated(h.str(13)).slice(0, 12);
			const flags = h.u16();
			smp.nVolume = Math.min(h.u8(), 64) * 4;
			smp.nLength = h.u32();
			smp.nLoopStart = h.u32();
			smp.nLoopEnd = h.u32();
			h.skip(4); // Internal sample pointer during playback in DSIK
			smp.nC5Speed = h.u32();
			smp.name = nullTerminated(h.str(28));
			smp.setFlag(D.CHN_LOOP, (flags & SMP_LOOP) !== 0);
			readSample(smp, chunk, {
				bits: flags & SMP_16BIT ? 16 : 8, stereo: false,
				encoding: flags & SMP_DELTA ? 'delta' : flags & SMP_SIGNED ? 'signed' : 'unsigned', // fairlight.dsm by Comrade J is delta-encoded
			});
		}
	}
	return snd;
}
