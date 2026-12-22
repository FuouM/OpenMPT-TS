// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_cba.cpp. This format appears to have been used only for the Expoze musicdisk by Heretics.

import * as D from '../defs.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { readMessage } from './extensions.ts';
import { convertModCommand } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

export function loadCBA(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(332) || !file.magic('CBA\xF9')) return null;
	const title = file.str(32), eof = file.u8(), messageLength = file.u16(), numChannels = file.u8(), lastPattern = file.u8();
	const numOrders = file.u8(), numSamples = file.u8(), speed = file.u8(), tempo = file.u8(), panPos = file.bytes(32), orders = file.bytes(255);
	if(eof !== 0x1A || !numChannels || numChannels > 32 || !speed || tempo < 32 || !file.canRead(numSamples * 48 + messageLength)) return null;

	const snd = create(D.MOD_TYPE_S3M, numChannels);
	snd.m_SongFlags |= D.SONG_IMPORTED;
	snd.m_playBehaviour[D.kST3SampleSwap] = 1; // AFTERMIX.CBA, pattern 53
	snd.SetMixLevels(D.MixLevels.CompatibleFT2);
	snd.m_songName = nullTerminated(title);
	snd.Order.setDefaultTempoInt(tempo);
	snd.Order.setDefaultSpeed(speed);
	snd.Order.assignBytes(orders.subarray(0, numOrders), 0xFF, 0xFE);
	snd.ChnSettings.forEach((chn, i) => (chn.nPan = panPos[i] * 2));

	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		smp.name = nullTerminated(file.str(32)).slice(0, D.MAX_SAMPLENAME - 1);
		smp.setFlag(D.CHN_LOOP, (file.u8() & 0x08) !== 0);
		smp.nVolume = file.u8() * 4;
		smp.nC5Speed = file.u16();
		smp.nLength = file.u32();
		smp.nLoopStart = file.u32();
		smp.nLoopEnd = file.u32();
	}

	for(let pat = 0; pat <= lastPattern; pat++) {
		if(!file.canRead(64 * 5 * numChannels)) {
			file.skip(64 * 5 * numChannels);
			continue;
		}
		snd.insertPattern(pat, 64).forEach(m => {
			const [instr, note, vol, command, param] = file.bytes(5);
			m.instr = instr;
			if(note === 255) m.note = D.NOTE_NOTECUT;
			else if(note > 0 && note <= 96) m.note = D.NOTE_MIDDLEC - 49 + note;
			if(vol) m.setVolume(D.VOLCMD_VOLUME, Math.min(vol, 65) - 1);

			if(command > 0 && command < 0x0F) convertModCommand(m, command - 1, param);
			else if(command === 0x0F) m.setEffect(D.CMD_DUMMY, param); // "Funky sync"
			else if(command === 0x18) m.setEffect(D.CMD_RETRIG, param);
			else if(command >= 0x10 && command <= 0x1E) m.setEffect(D.CMD_MODCMDEX, (((command << 4) + 0x10) & 0xF0) | Math.min(param, 0x0F));
			else if(command === 0x1F) m.setEffect(D.CMD_SPEED, param);
			else if(command === 0x20) m.setEffect(D.CMD_TEMPO, param);
			m.extendedMODtoS3MEffect();
		});
	}

	for(let i = 1; i <= numSamples; i++) readSample(snd.Samples[i], file, { bits: 8, stereo: false, encoding: 'delta' });
	snd.m_songMessage = readMessage(file, messageLength, 'crlf');

	snd.formatName = 'Chuck Biscuits / Black Artist';
	snd.formatType = 'cba';
	snd.charset = 'cp437';
	return snd;
}
