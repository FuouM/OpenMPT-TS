// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_xm.cpp and soundlib/XMTools.cpp.

import { decodeText } from '../charset.ts';
import { VorbisDecoder } from '../codecs/vorbis.ts';
import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { clamp, FileReader, spacePadded, toInt8 } from '../util.ts';
import { loadExtendedInstrumentProperties, loadExtendedSongProperties, loadMixPlugins, readMessage, readName } from './extensions.ts';
import { readVorbisWaveform } from './lossy.ts';
import { convertModCommand } from './modtools.ts';
import { encodedSize, readSample, type SampleFormat } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';
import { formatVersion, openMPTVersion } from './versions.ts';

/** What is known about the program that wrote the file. */
type MadeWith = 'oldModPlug' | 'newModPlug' | 'bidiFlag' | 'openMPT' | 'confirmed' | 'ft2Generic' | 'ft2Clone' | 'playerPRO' | 'digiTrakker' | 'unmo3' | 'it2xm' | 'emptyOrders';

const VOLUME_EFFECTS = [
	D.VOLCMD_VOLSLIDEDOWN, D.VOLCMD_VOLSLIDEUP, D.VOLCMD_FINEVOLDOWN, D.VOLCMD_FINEVOLUP,
	D.VOLCMD_VIBRATOSPEED, D.VOLCMD_VIBRATODEPTH, D.VOLCMD_PANNING, D.VOLCMD_PANSLIDELEFT,
	D.VOLCMD_PANSLIDERIGHT, D.VOLCMD_TONEPORTAMENTO,
];

function readPatterns(file: FileReader, snd: SoundFile, numPatterns: number, version: number, isNitroTracker: boolean): Set<MadeWith> {
	let tracker = new Set<MadeWith>();
	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const start = file.position;
		const headerSize = file.u32();
		if(headerSize < 8 || !file.canRead(headerSize - 4)) break;
		file.skip(1); // Pack method (= 0)
		let numRows = version === 0x0102 ? file.u8() + 1 : file.u16();
		const packedSize = file.u16();
		if(numRows === 0) numRows = 64;
		else if(numRows > D.MAX_PATTERN_ROWS) numRows = D.MAX_PATTERN_ROWS;
		file.seek(start + headerSize);
		const chunk = file.chunk(packedSize);
		if(pat >= D.MAX_PATTERNS) continue;
		const pattern = snd.insertPattern(pat, numRows);
		if(packedSize === 0) continue;
		pattern.forEach(cell => {
			if(!chunk.canRead(1)) return;
			m.clear();
			let info = chunk.u8();
			if(info & 0x80) {
				if(info & 0x01) m.note = chunk.u8();
				// Old UNMO3 and Phoenix/Hornet's IT2XM use the pack byte even when all fields of a pattern cell are in use, effectively wasting a byte.
				// IT2XM also writes the parameter bytes for effects even if it's 0 (see below).
				if(info === 0x9F && !tracker.size) tracker = new Set(['unmo3', 'it2xm']);
			} else {
				m.note = info;
				info = 0xFF;
			}
			if(info & 0x02) m.instr = chunk.u8();
			const vol = info & 0x04 ? chunk.u8() : 0;
			const command = info & 0x08 ? chunk.u8() : 0;
			const param = info & 0x10 ? chunk.u8() : 0;
			if(m.note === 97) m.note = D.NOTE_KEYOFF;
			else if(m.note > 0 && m.note < 97) m.note += 12;
			else m.note = D.NOTE_NONE;
			if(command | param) {
				if(!param && info !== 0xFF) {
					if(info & 0x10) tracker = new Set(['it2xm']);
					else tracker.delete('it2xm');
				}
				convertModCommand(m, command, param);
			}
			if(m.instr === 0xFF || (isNitroTracker && !m.isNote())) m.instr = 0;
			if(vol >= 0x10 && vol <= 0x50) {
				m.setVolume(D.VOLCMD_VOLUME, vol - 0x10);
			} else if(vol >= 0x60) {
				m.setVolume(VOLUME_EFFECTS[(vol - 0x60) >> 4], vol & 0x0F);
				if(m.volcmd === D.VOLCMD_PANNING) m.vol *= 4; // FT2 does indeed not scale panning symmetrically.
			}
			cell.assign(m);
		});
	}
	return tracker;
}

function convertEnvelope(env: InstrumentEnvelope, points: number[], numPoints: number, flags: number, sustain: number, loopStart: number, loopEnd: number): void {
	const nodes = env.nodes;
	for(let i = 0; i < Math.min(numPoints, 12); i++) {
		let tick = points[i * 2];
		if(i > 0 && tick < nodes[i - 1].tick && !(tick & 0xFF00)) {
			// libmikmod code says: "Some broken XM editing program will only save the low byte of the position value. Try to compensate by adding the missing high byte."
			tick |= nodes[i - 1].tick & 0xFF00;
			if(tick < nodes[i - 1].tick) tick += 0x100;
		}
		nodes.push({ tick, value: points[i * 2 + 1] & 0xFF });
	}
	env.setFlag(D.ENV_ENABLED, (flags & 0x01) !== 0 && nodes.length > 0);
	if(sustain < 12) {
		env.setFlag(D.ENV_SUSTAIN, (flags & 0x02) !== 0);
		env.nSustainStart = env.nSustainEnd = sustain;
	}
	if(loopEnd < 12 && loopEnd >= loopStart) {
		env.setFlag(D.ENV_LOOP, (flags & 0x04) !== 0);
		env.nLoopStart = loopStart;
		env.nLoopEnd = loopEnd;
	}
}

/** Determines which samples are used by the patterns. Index 0 stands for notes without a sample. */
function findUsedSamples(snd: SoundFile): boolean[] {
	const used = new Array<boolean>(snd.m_nSamples + 1).fill(false);
	for(const pattern of snd.Patterns) {
		if(!pattern) continue;
		const lastInstr = new Uint8Array(pattern.numChannels), m = new ModCommand();
		for(let row = 0; row < pattern.numRows; row++) {
			for(let chn = 0; chn < pattern.numChannels; chn++) {
				if(!pattern.get(row, chn, m).isNote()) continue;
				const instr = m.instr || lastInstr[chn];
				lastInstr[chn] = instr;
				// If it is unknown which instrument this note belongs to, mark it used in any instruments.
				const known = instr > 0 && instr <= snd.m_nInstruments;
				for(let i = known ? instr : 1; i <= (known ? instr : snd.m_nInstruments); i++) {
					const smp = snd.Instruments[i]?.Keyboard[m.note - D.NOTE_MIN];
					if(smp !== undefined && smp <= snd.m_nSamples) used[smp] = true;
				}
			}
		}
	}
	return used;
}

/** Allocates samples for an instrument. If there are too many, empty and unused slots are recycled. */
function allocateSamples(snd: SoundFile, numSamples: number): number[] {
	const slots: number[] = [];
	const unassign = (unused: (smp: number) => boolean): void => {
		for(let i = 1; i <= snd.m_nInstruments; i++) {
			const map = snd.Instruments[i]?.Keyboard;
			map?.forEach((smp, note) => { if(unused(smp)) map[note] = 0; });
		}
	};
	for(let i = 0; i < Math.min(numSamples, 32); i++) {
		let slot = snd.m_nSamples + 1;
		if(slot >= D.MAX_SAMPLES) {
			// If too many sample slots are needed, try to fill some empty slots first.
			for(let j = 1; j <= snd.m_nSamples; j++) {
				if(snd.Samples[j].HasSampleData() || slots.includes(j)) continue;
				slot = j;
				unassign(smp => smp === j);
				break;
			}
		}
		if(slot >= D.MAX_SAMPLES) {
			// Still couldn't find any empty sample slots, so look out for existing but unused samples.
			const used = findUsedSamples(snd);
			const isUnused = (smp: number): boolean => smp >= 1 && smp < used.length && !used[smp];
			if(!snd.Samples.some((smp, j) => isUnused(j) && smp.HasSampleData())) break;
			for(let j = 1; j < used.length; j++) {
				const smp = snd.Samples[j];
				if(used[j]) continue;
				smp.name = '';
				if(!smp.HasSampleData()) continue;
				smp.data = null;
				smp.nLength = 0;
				smp.setFlag(D.CHN_16BIT | D.CHN_STEREO, false);
			}
			unassign(isUnused);
			slot = used.indexOf(false, 1);
		}
		slots.push(slot);
		if(slot > snd.m_nSamples) snd.setNumSamples(slot);
	}
	return slots;
}

let oggCRCTable: Uint32Array | null = null;
function oggCRC(data: Uint8Array): number {
	oggCRCTable ??= Uint32Array.from({ length: 256 }, (_, i) => {
		let v = i << 24;
		for(let bit = 0; bit < 8; bit++) v = v & 0x80000000 ? (v << 1) ^ 0x04C11DB7 : v << 1;
		return v;
	});
	let crc = 0;
	for(const b of data) crc = (crc << 8) ^ oggCRCTable[(crc >>> 24) ^ b];
	return crc >>> 0;
}

/**
 * Whether the data consists of nothing but valid Ogg pages. In order to avoid mistaking PCM data for Ogg Vorbis,
 * all checksums must be correct and there must not be a single other byte.
 */
function isOggStream(file: FileReader): boolean {
	if(!file.canRead(4)) return false;
	while(file.bytesLeft) {
		const start = file.position;
		if(!file.magic('OggS') || !file.canRead(23)) return false;
		file.skip(18);
		const checksum = file.u32(), numSegments = file.u8();
		if(!file.canRead(numSegments)) return false;
		if(!file.skip(file.bytes(numSegments).reduce((a, b) => a + b, 0))) return false;
		const page = new Uint8Array(file.data.subarray(start, file.position));
		page.fill(0, 22, 26);
		if(oggCRC(page) !== checksum) return false;
	}
	return true;
}

export function loadXM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(80) || !file.magic('Extended Module: ')) return null;
	const songName = file.str(20);
	file.skip(1);
	const trackerName = file.str(20);
	const version = file.u16(), size = file.u32(), numOrders = file.u16(), restartPos = file.u16(), numChannels = file.u16(),
		numPatterns = file.u16(), numInstruments = file.u16(), flags = file.u16(), speed = file.u16(), tempo = file.u16();
	if(numChannels === 0 || numChannels > D.MAX_BASECHANNELS) return null;
	if(!file.canRead(numOrders + 4 * (numPatterns + numInstruments))) return null;

	const snd = create(D.MOD_TYPE_XM, numChannels);
	const behaviour = snd.m_playBehaviour;
	snd.m_nMixLevels = D.MixLevels.Compatible;

	let tracker = '', isMadTracker = false;
	let made = new Set<MadeWith>();
	const madeWith = (...m: MadeWith[]): boolean => m.some(x => made.has(x));
	const notMadeWith = (...m: MadeWith[]): void => m.forEach(x => made.delete(x));
	if(trackerName === 'FastTracker v2.00   ' && size === 276) {
		const firstNull = songName.indexOf('\0');
		if(version < 0x0104) made = new Set(['ft2Generic', 'confirmed']);
		else if(firstNull >= 0) {
			// FT2 pads the song title with spaces, some other trackers use null chars
			if(restartPos) made = new Set(['ft2Clone', 'newModPlug', 'emptyOrders']);
			// PlayerPRO filename is 32 chars, so it is possible that the last character is null in ModPlug, too
			else if(firstNull === songName.length - 1) made = new Set(['ft2Clone', 'newModPlug', 'playerPRO', 'emptyOrders']);
			// PlayerPRO fills the remainder with spaces after the null terminator
			else if(/^ *$/.test(songName.slice(firstNull + 1))) made = new Set(['playerPRO', 'confirmed']);
			else made = new Set(['ft2Clone', 'newModPlug', 'emptyOrders']);
		} else {
			made = new Set(restartPos ? ['ft2Generic', 'newModPlug'] : ['ft2Generic', 'newModPlug', 'playerPRO']);
		}
	} else if(trackerName === 'FastTracker v 2.00  ') {
		// MPT 1.0 (exact version to be determined later)
		made.add('oldModPlug');
	} else {
		made.add('confirmed');
		tracker = decodeText(spacePadded(trackerName), 'cp437');
		if(trackerName.startsWith('OpenMPT ')) {
			made = new Set(['openMPT', 'confirmed', 'emptyOrders']);
		} else if(trackerName.startsWith('MilkyTracker')) {
			// MilkyTracker prior to version 0.90.87 doesn't set a version string.
			// Luckily, starting with v0.90.87, MilkyTracker also implements the FT2 panning scheme.
			if(trackerName.slice(12) !== '        ') snd.m_nMixLevels = D.MixLevels.CompatibleFT2;
		} else if(trackerName === 'Fasttracker II clone') {
			// 8bitbubsy's FT2 clone should be treated exactly like FT2
			made = new Set(['ft2Generic', 'confirmed']);
		} else if(trackerName.startsWith('MadTracker 2.0\0')) {
			// Fix channel 2 in m3_cha.xm
			behaviour[D.kFT2PortaNoNote] = 0;
			// Fix arpeggios in kragle_-_happy_day.xm
			behaviour[D.kFT2Arpeggio] = 0;
			isMadTracker = true;
			tracker = trackerName.slice(15, 19) !== '\0\0\0\0' ? 'MadTracker 2 (registered)' : 'MadTracker 2';
		} else if(trackerName.startsWith('Skale Tracker\0') || trackerName.startsWith('Sk@le Tracker\0')) {
			behaviour[D.kFT2ST3OffsetOutOfRange] = 0;
			// Fix arpeggios in KAPTENFL.XM
			behaviour[D.kFT2Arpeggio] = 0;
		} else if(/^\*Converted ...-File\*/s.test(trackerName)) {
			made = new Set(['digiTrakker', 'confirmed']);
			tracker = 'Digitrakker';
		}
	}

	snd.m_songName = spacePadded(songName);
	snd.m_nMinPeriod = 1;
	snd.m_nMaxPeriod = 31999;
	snd.Order.restartPos = restartPos;
	snd.m_nInstruments = Math.min(numInstruments, D.MAX_INSTRUMENTS - 1);
	if(speed) snd.Order.setDefaultSpeed(speed);
	if(tempo) snd.Order.setDefaultTempoInt(clamp(tempo, snd.specs.tempoMin, snd.specs.tempoMax));
	snd.m_SongFlags = (flags & 0x01 ? D.SONG_LINEARSLIDES : 0) | (flags & 0x1000 ? D.SONG_EXFILTERRANGE : 0);
	if((flags & 0x1000) && madeWith('newModPlug')) made = new Set(['ft2Clone', 'newModPlug', 'confirmed', 'emptyOrders']);

	snd.Order.assignBytes(file.bytes(numOrders));
	if(numOrders === 0 && !madeWith('emptyOrders')) {
		// Fix lamb_-_dark_lighthouse.xm, which only contains one pattern and an empty order list
		snd.Order.orders.push(0);
	}
	file.seek(size + 60);
	const isNitroTracker = trackerName.startsWith('NitroTracker\0');
	if(version >= 0x0104) {
		const patternTracker = readPatterns(file, snd, numPatterns, version, isNitroTracker);
		if(patternTracker.size && madeWith('newModPlug')) made = patternTracker.add('confirmed');
	}

	let sampleFormats: SampleFormat[] = [];
	let sampleReserved = 0, lastInstrType = -1, lastSampleReserved = -1, lastSampleHeaderSize = -1;
	let anyADPCM = false, instrumentWithSamples = false, isOXM = false;
	for(let index = 1; index <= snd.m_nInstruments; index++) {
		const ins = (snd.Instruments[index] = new ModInstrument());
		if(!file.canRead(4)) continue;
		// First, try to read instrument header length...
		const headerSize = file.u32() || 263;
		file.skipBack(4);
		// Now, read the complete struct; missing fields are zero.
		const h = new FileReader(file.chunk(headerSize).bytes(263));
		const insSize = h.u32(), name = h.str(22), type = h.u8(), numSamples = h.u16(), sampleHeaderSize = h.u32();
		const sampleMap = h.bytes(96);
		const volPoints = Array.from({ length: 24 }, () => h.u16()), panPoints = Array.from({ length: 24 }, () => h.u16());
		const [numVol, numPan, volSustain, volLoopStart, volLoopEnd, panSustain, panLoopStart, panLoopEnd, volFlags, panFlags, vibType, vibSweep, vibDepth, vibRate] = h.bytes(14);
		const volFade = h.u16(), midiEnabled = h.u8(), midiChannel = h.u8(), midiProgram = h.u16(), pitchWheelRange = h.u16(), muteComputer = h.u8();

		// Time for some version detection stuff.
		if(made.size === 1 && madeWith('oldModPlug')) {
			made.add('confirmed');
			if(insSize === 245) {
				// ModPlug Tracker Alpha
				snd.m_dwLastSavedWithVersion = 0x010000A5;
				tracker = 'ModPlug Tracker 1.0 alpha';
			} else if(insSize === 263) {
				// ModPlug Tracker Beta (Beta 1 still behaves like Alpha, but Beta 2 does it this way)
				snd.m_dwLastSavedWithVersion = 0x010000B2;
				tracker = 'ModPlug Tracker 1.0 beta';
			} else {
				// WTF?
				made = new Set(['confirmed']);
			}
		} else if(numSamples === 0) {
			// Empty instruments make tracker identification pretty easy!
			if(insSize === 263 && sampleHeaderSize === 0 && madeWith('newModPlug')) made.add('confirmed');
			else if(insSize !== 29 && madeWith('digiTrakker')) notMadeWith('digiTrakker');
			else if(madeWith('ft2Clone', 'ft2Generic') && insSize !== 33) made = new Set(); // Sure isn't FT2.
			if(insSize !== 33) {
				notMadeWith('playerPRO');
			} else if(sampleHeaderSize > 40 && madeWith('playerPRO')) {
				// Older PlayerPRO versions appear to write garbage in the sampleHeaderSize field, and it's different for each sample.
				if(instrumentWithSamples || (lastSampleHeaderSize !== -1 && sampleHeaderSize !== lastSampleHeaderSize)) made = new Set(['playerPRO', 'confirmed']);
				lastSampleHeaderSize = sampleHeaderSize;
			}
		}

		ins.name = spacePadded(name);
		ins.nFadeOut = volFade;
		convertEnvelope(ins.VolEnv, volPoints, numVol, volFlags, volSustain, volLoopStart, volLoopEnd);
		convertEnvelope(ins.PanEnv, panPoints, numPan, panFlags, panSustain, panLoopStart, panLoopEnd);
		sampleMap.forEach((s, i) => (ins.Keyboard[i + 12] = s < numSamples ? s : 0));
		if(midiEnabled) {
			ins.nMidiChannel = clamp((midiChannel + 1) & 0xFF, 1, 16);
			ins.nMidiProgram = Math.min(midiProgram, 127) + 1;
		} else {
			ins.nMidiProgram = type;
		}
		ins.midiPWD = toInt8(pitchWheelRange);

		if(lastInstrType === -1) {
			lastInstrType = type;
		} else if(lastInstrType !== type && madeWith('ft2Generic')) {
			// FT2 writes some random junk for the instrument type field, but it's always the SAME junk for every instrument saved.
			notMadeWith('ft2Generic');
			made.add('ft2Clone');
		}
		if(numSamples === 0) continue;

		instrumentWithSamples = true;
		// Yep, there are some samples associated with this instrument.
		if(midiEnabled | midiChannel | midiProgram | muteComputer) notMadeWith('oldModPlug', 'newModPlug', 'playerPRO'); // Definitely not an old MPT.
		if(insSize !== 263 || type !== 0) notMadeWith('playerPRO');
		if(!madeWith('confirmed') && madeWith('playerPRO')
			&& ((!(volFlags & 4) && volLoopStart === 0xFF && volLoopEnd === 0xFF) || (!(panFlags & 4) && panLoopStart === 0xFF && panLoopEnd === 0xFF))) {
			made.add('confirmed');
			notMadeWith('newModPlug');
		}

		// Read sample headers
		const slots = allocateSamples(snd, numSamples);
		// Update sample assignment map
		for(let k = 12; k < 108; k++) ins.Keyboard[k] = slots[ins.Keyboard[k]] ?? ins.Keyboard[k];

		if(version >= 0x0104) sampleFormats = [];
		const sampleSizes: number[] = [];
		for(let s = 0; s < numSamples; s++) {
			const sh = file.struct(40);
			const length = sh.u32(), loopStart = sh.u32(), loopLength = sh.u32(), vol = sh.u8(), finetune = sh.i8(),
				smpFlags = sh.u8(), pan = sh.u8(), relnote = sh.i8(), reserved = sh.u8(), smpName = sh.str(22);
			const is16 = (smpFlags & 0x10) !== 0, stereo = (smpFlags & 0x20) !== 0;
			const adpcm = reserved === 0xAD && !is16 && !stereo;
			sampleFormats.push(adpcm ? { bits: 8, stereo: false, encoding: 'adpcm' } : { bits: is16 ? 16 : 8, stereo, encoding: 'delta' });
			anyADPCM ||= adpcm;
			sampleSizes.push(length);
			sampleReserved |= reserved;
			if(reserved !== 0 && reserved !== 0xAD) notMadeWith('oldModPlug', 'newModPlug', 'openMPT');
			if(lastSampleReserved === -1) lastSampleReserved = reserved;
			else if(lastSampleReserved !== reserved) notMadeWith('playerPRO');
			if(pan !== 128 || ((finetune & 0x0F) && finetune !== 127)) notMadeWith('playerPRO');
			if(s >= slots.length) continue;

			const smp = (snd.Samples[slots[s]] = new ModSample(D.MOD_TYPE_XM));
			smp.nVolume = Math.min(vol * 4, 256);
			smp.nPan = pan;
			smp.uFlags = D.CHN_PANNING;
			smp.nFineTune = finetune;
			smp.RelativeTone = relnote;
			const shift = (is16 ? 1 : 0) + (stereo ? 1 : 0);
			smp.nLength = length >>> shift;
			smp.nLoopStart = loopStart >>> shift;
			smp.nLoopEnd = (loopStart + loopLength) >>> shift;
			if((smpFlags & 3) && smp.nLoopEnd > smp.nLoopStart) smp.setFlag(D.CHN_LOOP | (smpFlags & 2 ? D.CHN_PINGPONGLOOP : 0));
			smp.nVibType = vibType;
			smp.nVibSweep = vibSweep;
			smp.nVibDepth = vibDepth;
			smp.nVibRate = vibRate;
			smp.name = spacePadded(smpName);
			if(madeWith('ft2Generic', 'ft2Clone') && madeWith('newModPlug', 'playerPRO') && !madeWith('confirmed')
				&& (reserved > 22 || /[^ ]/.test(smpName.slice(reserved)))) {
				// FT2 incorrectly uses the reserved field to store the length of the sample name, padded with spaces
				notMadeWith('ft2Generic');
				made.add('ft2Clone').add('confirmed');
			}
			// MPT 1.09 and older incorrectly set both flags for bidi loops
			if((smpFlags & 3) === 3 && madeWith('newModPlug')) made.add('bidiFlag');
		}
		// Read samples
		if(version >= 0x0104) {
			for(let s = 0; s < numSamples; s++) {
				const chunk = file.chunk(sampleFormats[s].encoding === 'adpcm' ? encodedSize(sampleFormats[s], sampleSizes[s]) : sampleSizes[s]);
				if(s >= slots.length) continue;
				const smp = snd.Samples[slots[s]];
				if(isOggStream(chunk.sub(4))) {
					// OggMod: the size of the uncompressed sample is followed by a Vorbis stream.
					isOXM = true;
					const { bits, stereo } = sampleFormats[s], size = chunk.u32();
					smp.setFlag(D.CHN_16BIT, bits >= 16);
					smp.setFlag(D.CHN_STEREO, stereo);
					smp.nLength = size >>> ((smp.is16Bit ? 1 : 0) + (stereo ? 1 : 0));
					const decoder = VorbisDecoder.open(chunk.data.subarray(4));
					if(decoder) readVorbisWaveform(smp, decoder);
				} else {
					readSample(smp, chunk, sampleFormats[s]);
				}
			}
		}
	}

	if(sampleReserved === 0 && madeWith('newModPlug') && songName.includes('\0')) {
		// Null-terminated song name: Quite possibly MPT. (could really be an MPT-made file resaved in FT2, though)
		made.add('confirmed');
	}
	if(version < 0x0104) {
		// Load patterns and samples (version 1.02 and 1.03)
		readPatterns(file, snd, numPatterns, version, isNitroTracker);
		for(let i = 1; i <= snd.m_nSamples; i++) readSample(snd.Samples[i], file, sampleFormats[i - 1]);
	}

	const confirm = (): void => {
		made.add('confirmed');
		notMadeWith('playerPRO');
	};
	if(file.magic('text')) {
		snd.m_songMessage = readMessage(file, file.u32(), 'cr');
		confirm();
	}
	let hasMidiConfig = false;
	if(file.magic('MIDI')) {
		const configSize = file.u32();
		snd.m_MidiCfg.load(file.chunk(configSize).bytes(4896));
		hasMidiConfig = true;
		confirm();
	}
	if(file.magic('PNAM')) {
		const count = Math.min((file.u32() >>> 5) & 0xFFFF, numPatterns);
		for(let i = 0; i < count; i++) {
			const name = readName(file, D.MAX_PATTERNNAME), pattern = snd.Patterns[i];
			if(pattern) pattern.name = name;
		}
		confirm();
	}
	if(file.magic('CNAM')) {
		const count = Math.min(Math.floor(file.u32() / D.MAX_CHANNELNAME) & 0xFFFF, numChannels);
		for(let i = 0; i < count; i++) snd.ChnSettings[i].szName = readName(file, D.MAX_CHANNELNAME);
		confirm();
	}
	if(file.canRead(8)) {
		const pos = file.position;
		loadMixPlugins(snd, file);
		if(file.position !== pos) confirm();
	}

	if(madeWith('confirmed')) {
		if(madeWith('unmo3', 'it2xm')) {
			tracker = !madeWith('it2xm') ? 'UNMO3' : madeWith('unmo3') ? 'UNMO3 / IT2XM' : 'IT2XM';
		} else if(madeWith('bidiFlag')) {
			snd.m_dwLastSavedWithVersion = 0x01110000;
			tracker = 'ModPlug Tracker 1.0 - 1.11';
		} else if(madeWith('newModPlug')) {
			snd.m_dwLastSavedWithVersion = 0x01160000;
			tracker = madeWith('playerPRO') ? 'ModPlug Tracker 1.0 - 1.16 / PlayerPRO' : 'ModPlug Tracker 1.0 - 1.16';
		} else if(madeWith('playerPRO')) {
			tracker = 'PlayerPRO';
		}
	}
	if(trackerName.startsWith('OpenMPT ')) {
		// Hey, I know this tracker!
		const parts = trackerName.slice(8).split('.');
		snd.m_dwLastSavedWithVersion = [0, 1, 2, 3].reduce((v, i) => v * 256 + (parseInt(parts[i] ?? '', 16) & 0xFF), 0);
		made = new Set(['openMPT', 'confirmed']);
		snd.m_nMixLevels = snd.m_dwLastSavedWithVersion < 0x01220719 ? D.MixLevels.Compatible : D.MixLevels.CompatibleFT2;
	}
	if(snd.m_dwLastSavedWithVersion && !madeWith('openMPT')) {
		snd.m_nMixLevels = D.MixLevels.Original;
		behaviour.fill(0);
	}
	if(madeWith('ft2Generic')) {
		snd.m_nMixLevels = D.MixLevels.CompatibleFT2;
		// FT2 allows typing in arbitrary unsupported effect letters such as Zxx. Prevent these commands from being interpreted as filter commands by erasing the default MIDI Config.
		if(!hasMidiConfig) snd.m_MidiCfg.clearZxxMacros();
		// Old versions of FT2 didn't have (smooth) ramping. Disable it for those versions where we can be sure that there should be no ramping.
		if(version >= 0x0104) behaviour[D.kFT2VolumeRamping] = 1;
	}
	if(!tracker) {
		if(madeWith('digiTrakker') && sampleReserved === 0 && (lastInstrType || -1) === -1) tracker = 'DigiTrakker';
		else if(madeWith('ft2Generic')) tracker = 'FastTracker 2 or compatible';
		else tracker = 'Unknown';
	}

	let isOpenMPTMade = false;
	if(snd.m_nInstruments) isOpenMPTMade = loadExtendedInstrumentProperties(snd, file);
	if(loadExtendedSongProperties(snd, file, true)) isOpenMPTMade = true;
	if(isOpenMPTMade && snd.m_dwLastSavedWithVersion < 0x01170000) {
		// Up to OpenMPT 1.17.02.45 (r165), it was possible that the "last saved with" field was 0 when saving a file in OpenMPT for the first time.
		snd.m_dwLastSavedWithVersion = 0x01170000;
	}
	if(snd.m_dwLastSavedWithVersion >= 0x01170000) tracker = `OpenMPT ${openMPTVersion(snd.m_dwLastSavedWithVersion)}`;

	// We no longer allow any --- or +++ items in the order list now.
	if(snd.m_dwLastSavedWithVersion && snd.m_dwLastSavedWithVersion < 0x01220202) {
		if(!snd.isPattern(0xFE)) snd.removePatternFromOrder(0xFE);
		if(!snd.isPattern(0xFF)) snd.Order.replace(0xFF, D.PATTERNINDEX_INVALID);
	}
	const formatName = `FastTracker 2 v${formatVersion(version)}`;
	if(isOXM) {
		snd.formatType = 'oxm';
		snd.formatName = 'OggMod FastTracker 2';
		snd.originalFormatType = 'xm';
		snd.originalFormatName = formatName;
	} else {
		snd.formatType = 'xm';
		snd.formatName = formatName;
	}
	snd.trackerName = tracker + (anyADPCM ? ' (ADPCM packed)' : '');
	snd.charset = snd.m_dwLastSavedWithVersion || isMadTracker ? 'windows-1252' : 'cp437';
	return snd;
}
