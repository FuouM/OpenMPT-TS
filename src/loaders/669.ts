// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_669.cpp.

import * as D from '../defs.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, idiv, nullTerminated, spacePadded } from '../util.ts';
import { readFixedLineMessage } from './extensions.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const EFFECTS: readonly number[] = [
	D.CMD_AUTO_PORTAUP,   // Slide up (param * 80) Hz on every tick
	D.CMD_AUTO_PORTADOWN, // Slide down (param * 80) Hz on every tick
	D.CMD_TONEPORTAMENTO, // Slide to note by (param * 40) Hz on every tick
	D.CMD_S3MCMDEX,       // Add (param * 80) Hz to sample frequency
	D.CMD_VIBRATO,        // Add (param * 669) Hz on every other tick
	D.CMD_SPEED,          // Set ticks per row
	D.CMD_PANNINGSLIDE,   // Extended UNIS 669 effect
	D.CMD_RETRIG,         // Extended UNIS 669 effect
];

export function load669(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(497)) return null;
	const magic = file.str(2);
	const message = file.bytes(108);
	const numSamples = file.u8(), numPatterns = file.u8(), restartPos = file.u8();
	const orders = file.bytes(128), tempoList = file.bytes(128), breaks = file.bytes(128);
	if((magic !== 'if' && magic !== 'JN') || numSamples > 64 || restartPos >= 128 || numPatterns > 128) return null;
	if(message.filter(c => c > 0 && c <= 31).length > 40) return null;
	for(let i = 0; i < 128; i++) {
		if(orders[i] >= 128 && orders[i] < 0xFE) return null;
		if(orders[i] < 128 && tempoList[i] === 0) return null;
		if(tempoList[i] > 15 || breaks[i] >= 64) return null;
	}
	if(!file.canRead(numSamples * 25 + numPatterns * 1536)) return null;

	const snd = create(D.MOD_TYPE_669, 8);
	snd.m_nMinPeriod = 28 << 2;
	snd.m_nMaxPeriod = 1712 << 3;
	snd.Order.setDefaultTempoInt(78);
	snd.Order.setDefaultSpeed(4);
	snd.m_playBehaviour[D.kPeriodsAreHertz] = 1;
	snd.m_SongFlags |= D.SONG_FASTPORTAS | D.SONG_AUTO_TONEPORTA;

	const isExtended = magic === 'JN';
	snd.formatName = 'Composer 669';
	snd.formatType = '669';
	snd.trackerName = isExtended ? 'UNIS 669' : 'Composer 669';
	snd.charset = 'cp437';

	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		smp.name = nullTerminated(file.str(13));
		smp.nLength = file.u32();
		smp.nLoopStart = file.u32();
		smp.nLoopEnd = file.u32();
		// Since 669 files have very unfortunate magic bytes ("if") and can hardly be validated, reject any file with far too big samples.
		if(smp.nLength >= 0x4000000) return null;
		if(smp.nLoopEnd > smp.nLength && smp.nLoopStart === 0) {
			smp.nLoopEnd = 0;
		} else if(smp.nLoopEnd !== 0) {
			smp.uFlags = D.CHN_LOOP;
			smp.sanitizeLoops();
		}
	}

	// Copy first song message line into song title
	snd.m_songName = spacePadded(String.fromCharCode(...message.subarray(0, 36)));
	snd.m_songMessage = readFixedLineMessage(new FileReader(message), 108, 36);

	snd.Order.assignBytes(orders, 0xFF, 0xFE);
	if(snd.Order.at(restartPos) < numPatterns) snd.Order.restartPos = restartPos;

	snd.ChnSettings.forEach((chn, i) => (chn.nPan = i & 1 ? 0xD0 : 0x30));

	for(let pat = 0; pat < numPatterns; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		const effect = new Array<number>(8).fill(0xFF);
		pattern.forEach((m, _row, chn) => {
			const noteInstr = file.u8(), instrVol = file.u8(), effParam = file.u8();
			if(noteInstr < 0xFE) {
				m.note = (noteInstr >> 2) + 36 + D.NOTE_MIN;
				m.instr = (((noteInstr & 0x03) << 4) | (instrVol >> 4)) + 1;
				effect[chn] = 0xFF;
			}
			if(noteInstr <= 0xFE) m.setVolume(D.VOLCMD_VOLUME, idiv((instrVol & 0x0F) * 64 + 8, 15));

			if(effParam !== 0xFF) effect[chn] = effParam;
			if(effect[chn] === 0xFF) return;

			// Weird stuff happening in corehop.669 with effects > 8... they seem to do the same thing as if the high bit wasn't set, but the sample also behaves strangely.
			const command = effect[chn] >> 4;
			if(command >= EFFECTS.length) return;
			m.setEffect(EFFECTS[command], effect[chn] & 0x0F);

			// Currently not implemented as auto-slides
			if(m.command !== D.CMD_PANNINGSLIDE) effect[chn] = 0xFF;

			switch(command) {
			case 3: // D - frequency adjust
				m.param |= 0x20;
				break;
			case 4: // E - frequency vibrato - almost like an arpeggio, but does not arpeggiate by a given note but by a frequency amount.
				m.param |= m.param << 4;
				break;
			case 6: // G - subcommands (extended): balance fine slide left / right
				if(m.param === 0) m.param = 0x4F;
				else if(m.param === 1) m.param = 0xF4;
				else m.command = D.CMD_NONE;
				break;
			case 7:
				// H - slot retrig ("This command rapidly fires 4 slots. The command parameter specifies the speed at which to do it. The speed difference across the values is exponential.")
				if(!m.isNote() || !isExtended) m.command = D.CMD_NONE;
				break;
			}
		});
		if(breaks[pat] < 63) pattern.writeEffect(breaks[pat], D.CMD_PATTERNBREAK, 0, { retryRow: 'next', module: snd });
		// And of course the speed...
		pattern.writeEffect(0, D.CMD_SPEED, tempoList[pat], { retryRow: 'next', module: snd });
	}

	for(let i = 1; i <= numSamples; i++) readSample(snd.Samples[i], file, { bits: 8, stereo: false, encoding: 'unsigned' });
	return snd;
}
