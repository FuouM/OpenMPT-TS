// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_digi.cpp.

import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { convertModCommand, decodeMODPatternEntry } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

function readPatternEntry(file: FileReader, m: ModCommand): ModCommand {
	const data = file.exact(4);
	decodeMODPatternEntry(data, m);
	convertModCommand(m, data[2] & 0x0F, data[3]);
	if(m.command === D.CMD_MODCMDEX) {
		switch(m.param & 0xF0) {
		case 0x30:
			// E3x: Play sample backwards (E30 stops sample when it reaches the beginning, any other value plays it from the beginning including regular loop)
			// The play direction is also reset if a new note is played on the other channel linked to this channel.
			// The behaviour is rather broken when there is no note next to the command.
			m.setEffect(D.CMD_DIGIREVERSESAMPLE, m.param & 0x0F);
			break;
		case 0x40:
			// E40: Stop playing sample
			if(m.param === 0x40) {
				m.note = D.NOTE_NOTECUT;
				m.command = D.CMD_NONE;
			}
			break;
		case 0x80:
			// E8x: High sample offset
			m.setEffect(D.CMD_S3MCMDEX, 0xA0 | (m.param & 0x0F));
			break;
		}
	} else if(m.command === D.CMD_PANNING8) {
		// 8xx "Robot" effect (not supported)
		m.command = D.CMD_NONE;
	}
	return m;
}

/** Digi Booster: basically ProTracker MODs with more channels, longer samples and a few more effects. */
export function loadDIGI(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(610) || !file.magic('DIGI Booster module\0')) return null;
	file.skip(4); // Supposed to be "V1.6" or similar, but other values like "TAP!" have been found as well.
	const version = file.u8(), numChannels = file.u8(), isPacked = file.u8() !== 0;
	file.skip(19);
	const lastPattern = file.u8(), lastOrder = file.u8();
	if(!numChannels || numChannels > 8 || lastOrder > 127) return null;

	const snd = create(D.MOD_TYPE_DIGI, numChannels);
	snd.m_nSamplePreAmp = Math.trunc(256 / numChannels);
	snd.formatType = 'digi';
	snd.formatName = 'DigiBooster';
	snd.trackerName = `Digi Booster ${version >> 4}.${version & 0x0F}`;
	snd.charset = 'amiga_no_c1';
	snd.Order.assignBytes(file.bytes(128).subarray(0, lastOrder + 1));

	const lengths = file.array(31, 'u32be'), loopStarts = file.array(31, 'u32be'), loopLengths = file.array(31, 'u32be');
	const volumes = file.bytes(31), finetunes = file.bytes(31);
	snd.setNumSamples(31);
	for(let i = 0; i < 31; i++) {
		const smp = snd.Samples[i + 1];
		smp.nLength = lengths[i];
		smp.nLoopStart = loopStarts[i];
		smp.nLoopEnd = (loopStarts[i] + loopLengths[i]) >>> 0;
		if(loopLengths[i]) smp.setFlag(D.CHN_LOOP);
		smp.sanitizeLoops();
		smp.nVolume = Math.min(volumes[i], 64) * 4;
		smp.nFineTune = MOD2XMFineTune(finetunes[i]);
	}
	snd.m_songName = nullTerminated(file.str(32));
	for(let i = 1; i <= 31; i++) snd.Samples[i].name = nullTerminated(file.str(30));

	const m = new ModCommand();
	for(let pat = 0; pat <= lastPattern; pat++) {
		const chunk = file.chunk(isPacked ? file.u16be() : 4 * 64 * numChannels);
		const pattern = snd.insertPattern(pat, 64);
		if(isPacked) {
			// Compressed patterns are stored in row-major order...
			const eventMask = chunk.exact(64);
			for(let row = 0; row < 64; row++) {
				for(let chn = 0; chn < numChannels; chn++) {
					if(eventMask[row] & (0x80 >> chn)) pattern.set(row, chn, readPatternEntry(chunk, m));
				}
			}
		} else {
			// ...but uncompressed patterns are stored in column-major order. WTF!
			for(let chn = 0; chn < numChannels; chn++) {
				for(let row = 0; row < 64; row++) pattern.set(row, chn, readPatternEntry(chunk, m));
			}
		}
	}

	for(let i = 1; i <= 31; i++) readSample(snd.Samples[i], file, { bits: 8, stereo: false, encoding: 'signed' });
	return snd;
}
