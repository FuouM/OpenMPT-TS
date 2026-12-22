// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_gdm.cpp.
// Files are played like their original formats would be played, so there is no emulation of quirks of the BWSB sound system.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { isNote, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { readMessage } from './extensions.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SMP_LOOP = 0x01, SMP_16BIT = 0x02, SMP_VOLUME = 0x04, SMP_PANNING = 0x08;

/** Formats that a GDM file can be converted from, starting with 1. */
const ORIGINS: readonly (readonly [type: number, extension: string, name: string])[] = [
	[D.MOD_TYPE_MOD, 'mod', 'Generic MOD'],
	[D.MOD_TYPE_MTM, 'mtm', 'MultiTracker'],
	[D.MOD_TYPE_S3M, 's3m', 'Scream Tracker 3'],
	[D.MOD_TYPE_669, '669', 'Composer 669 / UNIS 669'],
	[D.MOD_TYPE_FAR, 'far', 'Farandole Composer'],
	[D.MOD_TYPE_ULT, 'ult', 'UltraTracker'],
	[D.MOD_TYPE_STM, 'stm', 'Scream Tracker 2'],
	[D.MOD_TYPE_MED, 'med', 'OctaMED'],
	[D.MOD_TYPE_PSM, 'psm', 'Epic Megagames MASI'],
];

// 0x11 would set an internal flag.
const EFFECTS: readonly number[] = [
	D.CMD_NONE, D.CMD_PORTAMENTOUP, D.CMD_PORTAMENTODOWN, D.CMD_TONEPORTAMENTO,
	D.CMD_VIBRATO, D.CMD_TONEPORTAVOL, D.CMD_VIBRATOVOL, D.CMD_TREMOLO,
	D.CMD_TREMOR, D.CMD_OFFSET, D.CMD_VOLUMESLIDE, D.CMD_POSITIONJUMP,
	D.CMD_VOLUME, D.CMD_PATTERNBREAK, D.CMD_MODCMDEX, D.CMD_SPEED,
	D.CMD_ARPEGGIO, D.CMD_NONE, D.CMD_RETRIG, D.CMD_GLOBALVOLUME,
	D.CMD_FINEVIBRATO, D.CMD_NONE, D.CMD_NONE, D.CMD_NONE,
	D.CMD_NONE, D.CMD_NONE, D.CMD_NONE, D.CMD_NONE,
	D.CMD_NONE, D.CMD_NONE, D.CMD_S3MCMDEX, D.CMD_TEMPO,
];

/** Same inaccurate table as in 2GDM, as our own routines give slightly different results that may lead to a transposition. */
const RATE_TO_FINETUNE = [8363, 8424, 8485, 8547, 8608, 8671, 8734, 8797, 7894, 7951, 8009, 8067, 8125, 8184, 8244, 8303];

/** Adds an effect to a cell, which may already contain another one. `isMOD`: The effects are limited to those that exist in MOD files. */
function addEffect(m: ModCommand, command: number, param: number, isMOD: boolean, type: number): void {
	const oldCommand = m.command, oldParam = m.param;
	m.setEffect(EFFECTS[command], param);
	switch(m.command) {
	case D.CMD_PORTAMENTOUP:
	case D.CMD_PORTAMENTODOWN:
		if(param >= 0xE0 && type !== D.MOD_TYPE_MOD) m.param = 0xDF; // Don't spill into fine slide territory
		break;
	case D.CMD_TONEPORTAVOL:
	case D.CMD_VIBRATOVOL:
		if(param & 0xF0) m.param &= 0xF0;
		break;
	case D.CMD_VOLUME:
		m.param = Math.min(param, 64);
		if(!isMOD) {
			m.setVolume(D.VOLCMD_VOLUME, m.param);
			m.setEffect(oldCommand, oldParam); // Don't destroy old command, if there was one.
		}
		break;
	case D.CMD_MODCMDEX:
		if((param & 0xF0) === 0x80) m.setEffect(D.CMD_PORTAMENTOUP, 0xE0 | (param & 0x0F));
		else if((param & 0xF0) === 0x90) m.setEffect(D.CMD_PORTAMENTODOWN, 0xE0 | (param & 0x0F));
		else if(!isMOD) m.extendedMODtoS3MEffect();
		break;
	case D.CMD_RETRIG:
		if(isMOD) m.setEffect(D.CMD_MODCMDEX, 0x90 | (param & 0x0F));
		break;
	case D.CMD_S3MCMDEX:
		if(param === 0x01) m.param = 0x91; // Surround (implemented in 2GDM but not in BWSB itself)
		else if((param & 0xF0) !== 0x80) m.command = D.CMD_NONE; // All other effects are implemented neither in 2GDM nor in BWSB.
		else if(isMOD) m.command = D.CMD_MODCMDEX; // 4-Bit Panning
		break;
	}
	// Move pannings to volume column - should never happen
	if(m.command === D.CMD_S3MCMDEX && (m.param & 0xF0) === 0x80 && m.volcmd === D.VOLCMD_NONE) {
		m.setVolume(D.VOLCMD_PANNING, Math.trunc(((m.param & 0x0F) * 64 + 8) / 15));
		m.setEffect(oldCommand, oldParam);
	}
}

export function loadGDM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(157) || !file.magic('GDM\xFE')) return null;
	const songTitle = file.str(32), songMusician = file.str(32);
	if(!file.magic('\r\n\x1AGMFS')) return null;
	const formatMajorVer = file.u8(), formatMinorVer = file.u8();
	file.skip(2); // Tracker ID (0 = 2GDM)
	const trackerMajorVer = file.u8();
	file.skip(1);
	const panMap = file.bytes(32), masterVol = file.u8(), tempo = file.u8(), bpm = file.u8(), originalFormat = file.u16();
	const orderOffset = file.u32(), lastOrder = file.u8(), patternOffset = file.u32(), lastPattern = file.u8();
	const sampleHeaderOffset = file.u32(), sampleDataOffset = file.u32(), lastSample = file.u8();
	const messageTextOffset = file.u32(), messageTextLength = file.u32();
	const unused = panMap.indexOf(0xFF), numChannels = unused < 0 ? 32 : unused;
	const origin = ORIGINS[originalFormat - 1];
	if(formatMajorVer !== 1 || formatMinorVer !== 0 || !origin || !numChannels) return null;

	const snd = create(origin[0], numChannels);
	snd.m_SongFlags |= D.SONG_IMPORTED;
	snd.formatName = 'General Digital Music';
	snd.formatType = 'gdm';
	snd.trackerName = `BWSB 2GDM ${trackerMajorVer}.${formatMinorVer}`;
	[, snd.originalFormatType, snd.originalFormatName] = origin;
	snd.charset = 'cp437';
	snd.m_songName = nullTerminated(songTitle);
	const artist = nullTerminated(songMusician);
	if(artist !== 'Unknown') snd.m_songArtist = decodeText(artist, 'cp437');

	// 0...15 = channel panning, 16 = surround channel, 255 = channel does not exist
	snd.ChnSettings.forEach((chn, i) => {
		if(panMap[i] < 16) {
			chn.nPan = panMap[i] * 16 + 8;
		} else if(panMap[i] === 16) {
			chn.nPan = 128;
			chn.dwFlags = D.CHN_SURROUND;
		}
	});
	snd.m_nDefaultGlobalVolume = Math.min(masterVol * 4, 256);
	snd.Order.setDefaultSpeed(tempo);
	snd.Order.setDefaultTempoInt(bpm);
	if(file.seek(orderOffset) && file.canRead(lastOrder + 1)) snd.Order.assignBytes(file.bytes(lastOrder + 1), 0xFF, 0xFE);

	if(!file.seek(sampleHeaderOffset)) return null;
	snd.setNumSamples(lastSample + 1);
	for(let i = 1; i <= snd.m_nSamples && file.canRead(62); i++) {
		const smp = snd.Samples[i] = new ModSample();
		smp.name = nullTerminated(file.str(32)).slice(0, D.MAX_SAMPLENAME - 1);
		smp.filename = nullTerminated(file.str(12));
		file.skip(1);
		smp.nLength = file.u32(); // In bytes
		smp.nLoopStart = file.u32();
		smp.nLoopEnd = (file.u32() - 1) >>> 0;
		const flags = file.u8();
		smp.nC5Speed = file.u16();
		const volume = file.u8(), panning = file.u8();
		const finetune = RATE_TO_FINETUNE.indexOf(smp.nC5Speed);
		if(snd.UseFinetuneAndTranspose() && finetune >= 0) smp.nFineTune = MOD2XMFineTune(finetune);
		if(flags & SMP_16BIT) {
			smp.setFlag(D.CHN_16BIT);
			smp.nLength >>>= 1;
		}
		if(flags & SMP_LOOP) smp.setFlag(D.CHN_LOOP);
		if((flags & SMP_VOLUME) && volume !== 0xFF) smp.nVolume = Math.min(volume, 64) * 4;
		else smp.setFlag(D.SMP_NODEFAULTVOLUME);
		if(flags & SMP_PANNING) {
			// 0...15, 16 = surround (not supported), 255 = no default panning
			smp.setFlag(D.CHN_PANNING);
			smp.nPan = panning > 15 ? 128 : panning * 16 + 8;
			smp.setFlag(D.CHN_SURROUND, panning === 16);
		}
	}
	if(file.seek(sampleDataOffset)) {
		for(let i = 1; i <= snd.m_nSamples; i++) {
			const smp = snd.Samples[i];
			readSample(smp, file, { bits: smp.is16Bit ? 16 : 8, stereo: false, encoding: 'unsigned' });
		}
	}

	const isMOD = snd.GetBestSaveFormat() === D.MOD_TYPE_MOD;
	let onlyAmigaNotes = true;
	file.seek(patternOffset);
	const m = new ModCommand();
	for(let pat = 0; pat <= lastPattern; pat++) {
		const patternLength = file.u16(); // Includes the two length bytes
		if(patternLength <= 2) continue;
		const chunk = file.chunk(patternLength - 2);
		if(!chunk.length) continue;
		const pattern = snd.insertPattern(pat, 64);
		for(let row = 0; row < 64; row++) {
			let b: number;
			while((b = chunk.u8()) !== 0) {
				const channel = b & 0x1F;
				if(channel >= numChannels) break; // Better safe than sorry!
				pattern.get(row, channel, m);
				if(b & 0x20) {
					const [note, instr] = chunk.exact(2);
					if(note) {
						const n = ((note & 0x7F) - 1) & 0xFF; // High bit = no-retrig flag (notes with portamento have this set)
						m.note = ((n & 0x0F) + 12 * (n >> 4) + 12 + D.NOTE_MIN) & 0xFF;
						if(isNote(m.note) && (m.note < D.NOTE_MIDDLEC - 12 || m.note >= D.NOTE_MIDDLEC + 24)) onlyAmigaNotes = false;
					}
					m.instr = instr;
				}
				if(b & 0x40) {
					m.command = D.CMD_NONE;
					m.volcmd = D.VOLCMD_NONE;
					while(chunk.canRead(2)) {
						const effect = chunk.u8(), param = chunk.u8();
						addEffect(m, effect & 0x1F, param, isMOD, snd.m_nType);
						if(!(effect & 0x20)) break; // Another effect follows
					}
				}
				pattern.set(row, channel, m);
			}
		}
	}

	const amiga = D.SONG_AMIGALIMITS | D.SONG_ISAMIGA;
	if(snd.m_nType === D.MOD_TYPE_MOD && numChannels === 4 && onlyAmigaNotes) snd.m_SongFlags |= amiga;
	else snd.m_SongFlags &= ~amiga;
	if(messageTextLength > 0 && file.seek(messageTextOffset)) snd.m_songMessage = readMessage(file, messageTextLength);
	return snd;
}
