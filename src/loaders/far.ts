// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_far.cpp (Farandole Composer).

import * as D from '../defs.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, idiv, nullTerminated } from '../util.ts';
import { readFixedLineMessage } from './extensions.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SMP_16BIT = 0x01, SMP_LOOP = 0x08;

const EFFECTS: readonly number[] = [
	D.CMD_NONE,
	D.CMD_PORTAMENTOUP,
	D.CMD_PORTAMENTODOWN,
	D.CMD_TONEPORTAMENTO,
	D.CMD_RETRIG,
	D.CMD_VIBRATO,     // depth
	D.CMD_VIBRATO,     // speed
	D.CMD_VOLUMESLIDE, // up
	D.CMD_VOLUMESLIDE, // down
	D.CMD_VIBRATO,     // sustained (?)
	D.CMD_NONE,        // actually slide-to-volume
	D.CMD_S3MCMDEX,    // panning
	D.CMD_S3MCMDEX,    // note offset => note delay?
	D.CMD_NONE,        // fine tempo down
	D.CMD_NONE,        // fine tempo up
	D.CMD_SPEED,
];

export function loadFAR(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(98) || !file.magic('FAR\xFE')) return null;
	const songName = file.str(40);
	if(!file.magic('\x0D\x0A\x1A')) return null;
	const headerLength = file.u16();
	file.skip(1); // Version
	const onOff = file.bytes(16);
	file.skip(9); // Editing state
	const defaultSpeed = file.u8(), panning = file.bytes(16);
	file.skip(4); // Pattern state
	const messageLength = file.u16();
	if(headerLength < 98 || !file.canRead(headerLength - 98)) return null;

	const snd = create(D.MOD_TYPE_FAR, 16);
	snd.m_nSamplePreAmp = 32;
	snd.Order.setDefaultSpeed(defaultSpeed);
	snd.Order.setDefaultTempoInt(80);
	snd.m_SongFlags = D.SONG_LINEARSLIDES | D.SONG_AUTO_TONEPORTA | D.SONG_AUTO_TONEPORTA_CONT;
	snd.m_playBehaviour[D.kPeriodsAreHertz] = 1;

	snd.formatName = 'Farandole Composer';
	snd.formatType = 'far';
	snd.charset = 'cp437';
	snd.m_songName = nullTerminated(songName);

	snd.ChnSettings.forEach((chn, i) => {
		chn.dwFlags = onOff[i] ? 0 : D.CHN_MUTE;
		chn.nPan = ((panning[i] & 0x0F) << 4) + 8;
	});

	if(messageLength) snd.m_songMessage = readFixedLineMessage(file, messageLength, 132); // 132 characters per line... wow. :)

	if(!file.canRead(771)) return null;
	const orders = file.bytes(256);
	file.skip(1); // Supposed to be "number of patterns stored in the file"; apparently that's wrong
	const numOrders = file.u8(), restartPos = file.u8();
	const patternSize = file.array(256, 'u16');
	snd.Order.assignBytes(orders.subarray(0, numOrders), 0xFF, 0xFE);
	snd.Order.restartPos = restartPos;

	file.seek(headerLength);
	for(let pat = 0; pat < 256; pat++) {
		if(!patternSize[pat]) continue;
		const chunk = file.chunk(patternSize[pat]);
		// Calculate pattern length in rows (every event is 4 bytes, and we have 16 channels)
		const numRows = idiv(patternSize[pat] - 2, 16 * 4);
		if(!numRows) continue;
		const pattern = snd.insertPattern(pat, numRows);

		// Read break row and unused value (used to be pattern tempo)
		const breakRow = chunk.u8();
		chunk.skip(1);

		pattern.forEach(m => {
			const [note, instr, volume, effect] = chunk.exact(4);
			if(note > 0 && note <= 72) {
				m.note = note + 35 + D.NOTE_MIN;
				m.instr = instr + 1;
			}
			if(volume > 0 && volume <= 16) m.setVolume(D.VOLCMD_VOLUME, idiv((volume - 1) * 64, 15));

			let param = effect & 0x0F;
			switch(effect >> 4) {
			case 0x01:
			case 0x02:
				param |= 0xF0;
				break;
			case 0x03: // Porta to note (TODO: Parameter is number of rows the portamento should take)
				if(param) param = idiv(60, param);
				break;
			case 0x04: // Retrig
				param = idiv(6, 1 + param) + 1;
				break;
			case 0x06: // Vibrato speed
			case 0x07: // Volume slide up
				param *= 8;
				break;
			case 0x0A: // Volume-portamento (what!)
				m.setVolume(D.VOLCMD_VOLUME, (param << 2) + 4);
				break;
			case 0x0B: // Panning
				param |= 0x80;
				break;
			case 0x0C: // Note offset
				param = (idiv(6, 1 + param) + 1) | 0x0D;
				break;
			}
			m.setEffect(EFFECTS[effect >> 4], param);
		});

		// For patterns with a single row, the upper limit overflows upstream, but the resulting row does not exist anyway.
		if(breakRow > 0 && breakRow < numRows - 2) pattern.writeEffect(breakRow + 1, D.CMD_PATTERNBREAK, 0, { retryRow: 'next', module: snd });
	}

	const sampleMap = file.exact(8); // Sample usage bitset
	for(let i = 0; i < 64; i++) {
		if(!(sampleMap[i >> 3] & (1 << (i & 7)))) continue;
		if(!file.canRead(48)) break;
		snd.setNumSamples(i + 1);
		const smp = snd.Samples[i + 1];
		smp.name = nullTerminated(file.str(31));
		file.skip(1);
		smp.nLength = file.u32();
		file.skip(1); // Finetune
		smp.nVolume = file.u8() * 16;
		smp.nLoopStart = file.u32();
		smp.nLoopEnd = file.u32();
		smp.nC5Speed = 8363 * 2;
		const is16Bit = (file.u8() & SMP_16BIT) !== 0, loop = file.u8();
		if(is16Bit) {
			smp.nLength >>>= 1;
			smp.nLoopStart >>>= 1;
			smp.nLoopEnd >>>= 1;
		}
		if((loop & SMP_LOOP) && smp.nLoopEnd > smp.nLoopStart) smp.uFlags |= D.CHN_LOOP;
		readSample(smp, file, { bits: is16Bit ? 16 : 8, stereo: false, encoding: 'signed' });
	}
	return snd;
}
