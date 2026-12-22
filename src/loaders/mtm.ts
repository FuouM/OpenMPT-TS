// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_mtm.cpp (MultiTracker).

import * as D from '../defs.ts';
import { ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { transposeToFrequency } from '../sample.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { readFixedLineMessage } from './extensions.ts';
import { convertModCommand } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

export function loadMTM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(66) || !file.magic('MTM')) return null;
	const version = file.u8(), songName = file.str(20), numTracks = file.u16(), lastPattern = file.u8(), lastOrder = file.u8();
	const commentSize = file.u16(), numSamples = file.u8();
	file.skip(1); // Attribute byte (unused)
	const beatsPerTrack = file.u8(); // Numbers of rows in every pattern (MultiTracker itself does not seem to support values != 64)
	const numChannels = file.u8(), panPos = file.bytes(32);
	if(version >= 0x20 || lastOrder > 127 || beatsPerTrack > 64 || numChannels > 32 || numChannels === 0) return null;
	if(!file.canRead(37 * numSamples + 128 + 192 * numTracks + 64 * (lastPattern + 1) + commentSize)) return null;

	const snd = create(D.MOD_TYPE_MTM, numChannels);
	snd.m_songName = nullTerminated(songName);
	snd.formatName = 'MultiTracker';
	snd.formatType = 'mtm';
	snd.trackerName = `MultiTracker ${version >> 4}.${version & 0x0F}`;
	snd.charset = 'cp437';

	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		smp.name = nullTerminated(file.str(22));
		const length = file.u32(), loopStart = file.u32(), loopEnd = file.u32(), finetune = file.i8(), volume = file.u8(), attribute = file.u8();
		smp.nVolume = Math.min(volume * 4, 256);
		if(length <= 2) continue;
		smp.nLength = length;
		smp.nLoopStart = loopStart;
		smp.nLoopEnd = Math.min(Math.max(loopEnd, 1) - 1, length);
		if(((loopStart + 4) >>> 0) >= smp.nLoopEnd) smp.nLoopStart = smp.nLoopEnd = 0;
		if(smp.nLoopEnd > 2) smp.uFlags |= D.CHN_LOOP;
		smp.nFineTune = finetune; // Uses MOD units but allows the full int8 range rather than just -8...+7 so we keep the value as-is and convert it during playback
		smp.nC5Speed = transposeToFrequency(0, finetune * 16);
		if(attribute & 0x01) {
			smp.uFlags |= D.CHN_16BIT;
			smp.nLength >>>= 1;
			smp.nLoopStart >>>= 1;
			smp.nLoopEnd >>>= 1;
		}
	}

	snd.ChnSettings.forEach((chn, i) => (chn.nPan = ((panPos[i] & 0x0F) << 4) + 8));
	snd.Order.assignBytes(file.bytes(128).subarray(0, lastOrder + 1), 0xFF, 0xFE);

	const rowsPerPat = beatsPerTrack || 64;
	const tracks = file.chunk(192 * numTracks);
	const m = new ModCommand();
	let hasSpeed = false, hasTempo = false;
	for(let pat = 0; pat <= lastPattern; pat++) {
		const pattern = snd.insertPattern(pat, rowsPerPat);
		for(let chn = 0; chn < 32; chn++) {
			const track = file.u16();
			if(track === 0 || track > numTracks || chn >= numChannels) continue;
			tracks.seek(192 * (track - 1));
			for(let row = 0; row < rowsPerPat; row++) {
				const noteInstr = tracks.u8(), instrCmd = tracks.u8();
				let cmd = instrCmd & 0x0F, param = tracks.u8();
				m.clear();
				if(noteInstr & 0xFC) m.note = (noteInstr >> 2) + 36 + D.NOTE_MIN;
				m.instr = ((noteInstr & 0x03) << 4) | (instrCmd >> 4);
				if(cmd === 0x0A) {
					param &= param & 0xF0 ? 0xF0 : 0x0F;
				} else if(cmd === 0x08) {
					// No 8xx panning in MultiTracker, only E8x
					cmd = param = 0;
				} else if(cmd === 0x0E && [0x00, 0x30, 0x40, 0x60, 0x70, 0xF0].includes(param & 0xF0)) {
					// MultiTracker does not support these commands
					cmd = param = 0;
				}
				if(cmd || param) {
					convertModCommand(m, cmd, param);
					if(m.command === D.CMD_SPEED) hasSpeed = true;
					else if(m.command === D.CMD_TEMPO) hasTempo = true;
				}
				pattern.set(row, chn, m);
			}
		}
	}

	// Curiously, speed commands reset the tempo to 125 in MultiTracker, and tempo commands reset the speed to 6.
	// External players of the time (e.g. DMP) did not implement this quirk and assumed a more ProTracker-like interpretation of speed and tempo.
	// Quite a few musicians created MTMs that make use DMP's speed and tempo interpretation, which in return means that they will play too
	// fast or too slow in MultiTracker. On the other hand there are also a few MTMs that break when using ProTracker-like speed and tempo.
	// As a way to support as many modules of both types as possible, we will assume a ProTracker-like interpretation if both speed and tempo
	// commands are found on the same line, and a MultiTracker-like interpretation when they are never found on the same line.
	if(hasSpeed && hasTempo && !snd.Patterns.some(pattern => pattern && hasSpeedAndTempoOnSameRow(pattern))) {
		for(const pattern of snd.Patterns) {
			for(let row = 0; pattern && row < pattern.numRows; row++) {
				for(let chn = 0; chn < numChannels; chn++) {
					const { command } = pattern.get(row, chn, m);
					if(command !== D.CMD_SPEED && command !== D.CMD_TEMPO) continue;
					if(command === D.CMD_SPEED) pattern.writeEffect(row, D.CMD_TEMPO, 125, { module: snd });
					else pattern.writeEffect(row, D.CMD_SPEED, 6, { module: snd });
					break;
				}
			}
		}
	}

	// Read message with a fixed line length of 40 characters (actually the last character is always null, so make that 39 + 1 padding byte)
	if(commentSize) snd.m_songMessage = readFixedLineMessage(file, commentSize, 39, 1);

	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		readSample(smp, file, { bits: smp.is16Bit ? 16 : 8, stereo: false, encoding: 'unsigned' });
	}
	snd.m_nMinPeriod = 64;
	snd.m_nMaxPeriod = 32767;
	return snd;
}

function hasSpeedAndTempoOnSameRow(pattern: Pattern): boolean {
	const speedRows = new Set<number>(), tempoRows = new Set<number>();
	pattern.forEach((m, row) => {
		if(m.command === D.CMD_SPEED) speedRows.add(row);
		else if(m.command === D.CMD_TEMPO) tempoRows.add(row);
	});
	return [...speedRows].some(row => tempoRows.has(row));
}
