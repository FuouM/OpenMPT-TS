// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_s3m.cpp and soundlib/S3MTools.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import type { ModSample } from '../sample.ts';
import { clamp, FileReader, muldivr, nullTerminated } from '../util.ts';
import { readSample, type SampleFormat } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';
import { decodeITEditTimer, impulseTrackerVersion, majorMinor, openMPTVersion, SCHISM_EPOCH, schismDate, schismTrackerVersion } from './versions.ts';

const TRACKER_MASK = 0xF000;
const TRK = {
	ScreamTracker: 0x1000, ImagoOrpheus: 0x2000, ImpulseTracker: 0x3000, SchismTracker: 0x4000, OpenMPT: 0x5000,
	BeRoTracker: 0x6000, CreamTracker: 0x7000,
	Akord: 0x0208, ST3_00: 0x1300, ST3_01: 0x1301, ST3_20: 0x1320, IT1_old: 0x3320, IT2_07: 0x3207, IT2_14: 0x3214,
	BeRoTrackerOld: 0x4100, GraoumfTracker: 0x5447, NESMusa: 0x5700, Camoto: 0xCA00, PlayerPRO: 0x2013,
} as const;
const FLAG_ST2_VIBRATO = 0x01, FLAG_AMIGA_LIMITS = 0x10, FLAG_FAST_VOLUME_SLIDES = 0x40;
const SMP_LOOP = 0x01, SMP_STEREO = 0x02, SMP_16BIT = 0x04;

/** Effects @, A to Z */
const EFFECTS: readonly number[] = [
	D.CMD_DUMMY, D.CMD_SPEED, D.CMD_POSITIONJUMP, D.CMD_PATTERNBREAK, D.CMD_VOLUMESLIDE, D.CMD_PORTAMENTODOWN, D.CMD_PORTAMENTOUP,
	D.CMD_TONEPORTAMENTO, D.CMD_VIBRATO, D.CMD_TREMOR, D.CMD_ARPEGGIO, D.CMD_VIBRATOVOL, D.CMD_TONEPORTAVOL, D.CMD_CHANNELVOLUME,
	D.CMD_CHANNELVOLSLIDE, D.CMD_OFFSET, D.CMD_PANNINGSLIDE, D.CMD_RETRIG, D.CMD_TREMOLO, D.CMD_S3MCMDEX, D.CMD_TEMPO,
	D.CMD_FINEVIBRATO, D.CMD_GLOBALVOLUME, D.CMD_GLOBALVOLSLIDE, D.CMD_PANNING8, D.CMD_PANBRELLO, D.CMD_MIDI,
];
/** OpenMPT extensions in IT files, by command letter */
const IT_EFFECTS: Readonly<Record<string, number>> = {
	'\\': D.CMD_SMOOTHMIDI, ']': D.CMD_DELAYCUT, '[': D.CMD_XPARAM, '^': D.CMD_FINETUNE, '_': D.CMD_FINETUNE_SMOOTH,
	'r': D.CMD_KEYOFF, 's': D.CMD_SETENVPOSITION,
};

/** Converts an S3M or IT effect. */
export function convertS3MCommand(m: ModCommand, command: number, param: number, fromIT: boolean): void {
	const c = command | 0x40;
	m.param = param;
	if(c < 0x40 + EFFECTS.length) {
		m.command = c === 0x40 && !param ? D.CMD_NONE : EFFECTS[c - 0x40];
		if(m.command === D.CMD_PATTERNBREAK && !fromIT) m.param = ((param >> 4) * 10 + (param & 0x0F)) & 0xFF;
	} else {
		const letter = String.fromCharCode(c);
		m.command = fromIT ? IT_EFFECTS[letter] ?? D.CMD_NONE : letter === '\\' ? D.CMD_MIDI : D.CMD_NONE;
	}
}

export interface S3MSampleHeader {
	type: number;
	filename: string;
	/** Position of the sample data */
	offset: number;
	length: number;
	loopStart: number;
	loopEnd: number;
	volume: number;
	pack: number;
	flags: number;
	c5speed: number;
	/** Shares its bytes with length and loop points. */
	patch: Uint8Array;
	gusAddress: number;
	name: string;
	magic: string;
}

/** Reads a sample header, of which 80 bytes must be available. */
export function readS3MSampleHeader(file: FileReader): S3MSampleHeader {
	const type = file.u8(), filename = nullTerminated(file.str(12)), ptr = file.bytes(3);
	const patch = file.sub(file.position, 12).bytes(12);
	const length = file.u32(), loopStart = file.u32(), loopEnd = file.u32(), volume = file.u8();
	file.skip(1);
	const pack = file.u8(), flags = file.u8(), c5speed = file.u32();
	file.skip(4);
	const gusAddress = file.u16();
	file.skip(6);
	return {
		type, filename, offset: (ptr[1] << 4) | (ptr[2] << 12) | (ptr[0] << 20), length, loopStart, loopEnd,
		volume, pack, flags, c5speed, patch, gusAddress, name: file.str(28), magic: file.str(4),
	};
}

export function convertS3MSample(h: S3MSampleHeader, smp: ModSample, isST3: boolean): void {
	smp.filename = h.filename;
	if(h.type === 1) {
		smp.nLength = h.length;
		smp.nLoopStart = Math.min(h.loopStart, h.length ? h.length - 1 : 0);
		smp.nLoopEnd = Math.min(h.loopEnd, h.length);
		smp.setFlag(D.CHN_LOOP, (h.flags & SMP_LOOP) !== 0);
	}
	if(smp.nLoopEnd < 2 || smp.nLoopStart >= smp.nLoopEnd) {
		smp.nLoopStart = smp.nLoopEnd = 0;
		smp.uFlags = 0;
	}
	if(h.type === 2) smp.SetAdlib(true, h.patch);
	smp.nVolume = Math.min(h.volume, 64) * 4;
	smp.nC5Speed = h.c5speed;
	// ST3 ignores or clamps the high 16 bits depending on the instrument type
	if(isST3) smp.nC5Speed = h.type === 2 ? h.c5speed & 0xFFFF : Math.min(h.c5speed, 0xFFFF);
	if(smp.nC5Speed === 0) smp.nC5Speed = 8363;
	else if(smp.nC5Speed < 1024) smp.nC5Speed = 1024;
}

export function s3mSampleFormat({ pack, flags }: S3MSampleHeader, signed: boolean): SampleFormat {
	if(pack === 4 && !(flags & (SMP_16BIT | SMP_STEREO))) return { bits: 8, stereo: false, encoding: 'adpcm' };
	return { bits: flags & SMP_16BIT ? 16 : 8, stereo: (flags & SMP_STEREO) !== 0, encoding: signed ? 'signed' : 'unsigned' };
}

export function loadS3M(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(96)) return null;
	const name = file.str(27); // The last character of the 28-byte field is ignored.
	file.skip(2);
	const fileType = file.u8();
	file.skip(2);
	const ordNum = file.u16(), smpNum = file.u16(), patNum = file.u16(), flags = file.u16(), cwtv = file.u16(), formatVersion = file.u16();
	const magic = file.str(4);
	const globalVol = file.u8(), speed = file.u8(), tempo = file.u8(), masterVolume = file.u8(), ultraClicks = file.u8();
	const usePanningTable = file.u8() === 0xFC;
	const reservedText = String.fromCharCode(...data.subarray(file.position, file.position + 8));
	const reserved2 = file.u16(), reserved3 = file.u32();
	file.skip(2);
	const special = file.u16();
	const channels = file.bytes(32);
	const oldVersion = formatVersion === 1;
	if(magic !== 'SCRM' || fileType !== 0x10 || (formatVersion !== 1 && formatVersion !== 2)) return null;
	if(!file.canRead(ordNum + (smpNum + patNum) * 2)) return null;

	let numChannels = 4;
	channels.forEach((c, i) => { if(c !== 0xFF) numChannels = i + 1; });
	const snd = create(D.MOD_TYPE_S3M, numChannels);
	const behaviour = snd.m_playBehaviour;
	snd.m_nMinPeriod = 64;
	snd.m_nMaxPeriod = 32767;

	// ST3 ignores Zxx commands, so if we find that a file was made with ST3, we should erase all MIDI macros.
	let keepMidiMacros = false, tracker = '', trackerWithVersion = false, nonCompatTracker = false, isST3 = false, editTimer = 0;

	snd.Order.assignBytes(file.bytes(ordNum), 0xFF, 0xFE);
	const sampleOffsets = Array.from({ length: smpNum }, () => file.u16());
	const patternOffsets = Array.from({ length: patNum }, () => file.u16());
	const offsetsAreCanonical = patNum > 0 && smpNum > 0 && patternOffsets[0] > sampleOffsets[0];
	const schismVersion = SCHISM_EPOCH + (cwtv === 0x4FFF ? reserved2 : cwtv - 0x4050);

	switch(cwtv & TRACKER_MASK) {
	case 0:
		if(cwtv === TRK.Akord) tracker = 'Akord';
		break;
	case TRK.ScreamTracker: {
		const plain = cwtv === TRK.ST3_20 && special === 0 && ultraClicks === 0;
		if(reservedText === 'SCLUB2.0') {
			tracker = 'Sound Club 2';
		} else if(plain && (ordNum & 1) === 0 && (flags & ~0x50) === 0 && usePanningTable && offsetsAreCanonical) {
			// MPT and OpenMPT before 1.17.03.02 - Simply keep default (filter) MIDI macros
			if((ordNum & 0x0F) === 0) {
				if(masterVolume & 0x80) {
					snd.m_dwLastSavedWithVersion = 0x01160000;
					tracker = 'ModPlug Tracker / OpenMPT 1.17';
				} else {
					// MPT 1.0 alpha5 doesn't set the stereo flag, but MPT 1.0 alpha6 does.
					snd.m_dwLastSavedWithVersion = 0x010000A0;
					tracker = 'ModPlug Tracker 1.0 alpha';
				}
			} else if(masterVolume & 0x80) {
				tracker = 'Schism Tracker';
			}
			keepMidiMacros = nonCompatTracker = true;
			behaviour[D.kST3LimitPeriod] = 1;
		} else if(plain && flags === 0 && !usePanningTable) {
			tracker = globalVol === 64 && masterVolume === 48 ? 'PlayerPRO' : 'Velvet Studio';
		} else if(plain && flags === 8 && !usePanningTable) {
			tracker = 'Impulse Tracker < 1.03';
		} else {
			// ST3.20 should only ever write ultra-click values 16, 24 and 32 (corresponding to 8, 12 and 16 in the GUI)
			isST3 = true;
			if(cwtv === TRK.ST3_20) {
				tracker = 'Scream Tracker 3.20 - 3.21';
			} else {
				tracker = 'Scream Tracker';
				trackerWithVersion = true;
			}
		}
		break;
	}
	case TRK.ImagoOrpheus:
		trackerWithVersion = cwtv !== TRK.PlayerPRO;
		tracker = trackerWithVersion ? 'Imago Orpheus' : 'PlayerPRO';
		nonCompatTracker = true;
		break;
	case TRK.ImpulseTracker:
		tracker = cwtv === TRK.IT1_old ? 'Impulse Tracker 1.03' : impulseTrackerVersion(cwtv, 0);
		// Starting from version 2.07, IT stores the total edit time of a module in the "reserved" field
		if(cwtv >= TRK.IT2_07 && reserved3) editTimer = decodeITEditTimer(cwtv, reserved3);
		nonCompatTracker = true;
		for(const b of [D.kPeriodsAreHertz, D.kITRetrigger, D.kITShortSampleRetrig, D.kST3SampleSwap, D.kITPortaNoNote, D.kITPortamentoSwapResetsPos]) behaviour[b] = 1;
		snd.m_nMinPeriod = 1;
		break;
	case TRK.SchismTracker:
		if(cwtv === TRK.BeRoTrackerOld) {
			tracker = 'BeRoTracker';
			behaviour[D.kST3LimitPeriod] = 1;
		} else {
			tracker = schismTrackerVersion(cwtv, reserved2);
			snd.m_nMinPeriod = 1;
			if(schismVersion >= schismDate(2021, 5, 2)) behaviour[D.kPeriodsAreHertz] = 1;
			if(schismVersion >= schismDate(2016, 5, 13)) behaviour[D.kITShortSampleRetrig] = 1;
			behaviour[D.kST3TonePortaWithAdlibNote] = 0;
			if(cwtv === 0x4FFF) editTimer = reserved3;
		}
		nonCompatTracker = true;
		break;
	case TRK.OpenMPT:
		if((cwtv & 0xFF00) === TRK.NESMusa) {
			tracker = 'NESMusa';
			trackerWithVersion = true;
		} else if(reserved2 === 0 && ultraClicks === 16 && channels[1] !== 1) {
			// Liquid Tracker's ID clashes with OpenMPT's.
			tracker = 'Liquid Tracker';
			trackerWithVersion = true;
		} else if(cwtv !== TRK.GraoumfTracker) {
			let version = (cwtv & 0x0FFF) * 0x10000;
			if(version >= 0x01290000) {
				version += reserved2;
				editTimer = reserved3; // Since OpenMPT 1.32.00.31
			}
			snd.m_dwLastSavedWithVersion = version;
			tracker = `OpenMPT ${openMPTVersion(version)}`;
		} else {
			tracker = 'Graoumf Tracker';
		}
		break;
	case TRK.BeRoTracker:
		tracker = 'BeRoTracker';
		behaviour[D.kST3LimitPeriod] = 1;
		break;
	case TRK.CreamTracker:
		tracker = 'CreamTracker';
		break;
	default:
		if(cwtv === TRK.Camoto) tracker = 'Camoto';
	}
	if(editTimer) snd.m_fileHistory.push({ fatDate: 0, fatTime: 0, openTime: editTimer });
	if(trackerWithVersion) tracker += ` ${majorMinor(cwtv)}`;

	if(nonCompatTracker) {
		for(const b of [D.kST3NoMutedChannels, D.kST3EffectMemory, D.kST3PortaSampleChange, D.kST3VibratoMemory, D.KST3PortaAfterArpeggio,
			D.kST3OffsetWithoutInstrument, D.kApplyUpperPeriodLimit]) behaviour[b] = 0;
	}
	if(cwtv <= TRK.ST3_01) behaviour[D.kST3TonePortaWithAdlibNote] = 0;
	if((cwtv & TRACKER_MASK) > TRK.ScreamTracker && ((cwtv & TRACKER_MASK) !== TRK.ImpulseTracker || cwtv >= TRK.IT2_14)) {
		// Keep MIDI macros if this is not an old IT version (BABYLON.S3M by Necros has Zxx commands and was saved with IT 2.05)
		keepMidiMacros = true;
	}
	snd.m_MidiCfg.reset();
	if(!keepMidiMacros) snd.m_MidiCfg.clearZxxMacros();

	snd.m_songName = nullTerminated(name);
	if(flags & FLAG_AMIGA_LIMITS) snd.m_SongFlags |= D.SONG_AMIGALIMITS;
	if(flags & FLAG_ST2_VIBRATO) snd.m_SongFlags |= D.SONG_S3MOLDVIBRATO;
	if(cwtv === TRK.ST3_00 || (flags & FLAG_FAST_VOLUME_SLIDES)) snd.m_SongFlags |= D.SONG_FASTVOLSLIDES;
	snd.Order.defaultSpeed = speed === 0 || (speed === 255 && isST3) ? 6 : speed;
	// ST3 also ignores tempo 32 and lower, but many other players and trackers just clamp it.
	snd.Order.setDefaultTempoInt(tempo < 33 ? (isST3 ? 125 : 32) : tempo);

	snd.m_nDefaultGlobalVolume = Math.min(globalVol, 64) * 4;
	// The following check is probably not very reliable, but it fixes a few tunes, e.g. DARKNESS.S3M by Purple Motion (ST 3.00) and "Image of Variance" by C.C.Catch (ST 3.01)
	if(snd.m_nDefaultGlobalVolume === 0 && cwtv < TRK.ST3_20) snd.m_nDefaultGlobalVolume = D.MAX_GLOBAL_VOLUME;

	if(oldVersion && masterVolume < 8) snd.m_nSamplePreAmp = Math.min((masterVolume + 1) * 0x10, 0x7F);
	else if(masterVolume === 2 || masterVolume === (2 | 0x10)) snd.m_nSamplePreAmp = 0x20;
	else if(!(masterVolume & 0x7F)) snd.m_nSamplePreAmp = 48;
	else snd.m_nSamplePreAmp = Math.max(masterVolume & 0x7F, 0x10);
	const isStereo = (masterVolume & 0x80) !== 0 || snd.m_dwLastSavedWithVersion !== 0;
	// Approximately as loud as in DOSBox and a real SoundBlaster 16
	snd.m_nVSTiVolume = (cwtv & TRACKER_MASK) === TRK.SchismTracker && cwtv !== TRK.BeRoTrackerOld && schismVersion < schismDate(2018, 11, 12) ? 64 : 36;
	if(!isStereo) {
		snd.m_nSamplePreAmp = muldivr(snd.m_nSamplePreAmp, 8, 11);
		snd.m_nVSTiVolume = muldivr(snd.m_nVSTiVolume, 8, 11);
	}

	const isAdlibChannel: boolean[] = [];
	snd.ChnSettings.forEach((chn, i) => {
		const ctype = channels[i] & 0x7F;
		if(channels[i] !== 0xFF && isStereo) chn.nPan = ctype & 8 ? 0xCC : 0x33; // 200 : 56
		if(channels[i] & 0x80) chn.dwFlags = D.CHN_MUTE;
		isAdlibChannel[i] = ctype >= 16 && ctype <= 29;
		if(isAdlibChannel[i]) chn.nPan = 128;
	});
	if(usePanningTable) {
		let withoutPanning = false;
		const pan = file.bytes(32);
		snd.ChnSettings.forEach((chn, i) => {
			if((pan[i] & 0x20) && (!isST3 || !isAdlibChannel[i])) chn.nPan = Math.trunc(((pan[i] & 0x0F) * 256 + 8) / 15);
			else if(pan[i] < 0x10) withoutPanning = true;
		});
		if(numChannels < 32 && snd.m_dwLastSavedWithVersion === 0x01160000) {
			// MPT 1.0 alpha 6 up to 1.16.203 set this for all channels
			tracker = withoutPanning ? 'ModPlug Tracker 1.16 / OpenMPT 1.17' : 'ModPlug Tracker';
		}
	}

	snd.setNumSamples(Math.min(smpNum, D.MAX_SAMPLES - 1));
	let anySamples = false, anyADPCM = false, gusAddresses = 0;
	for(let i = 0; i < snd.m_nSamples; i++) {
		if(!file.seek(sampleOffsets[i] * 16) || !file.canRead(80)) continue;
		const smp = snd.Samples[i + 1];
		const header = readS3MSampleHeader(file);
		convertS3MSample(header, smp, isST3);
		smp.name = nullTerminated(header.name);

		if(header.type >= 2) continue;
		if(header.length !== 0) {
			const format = s3mSampleFormat(header, oldVersion);
			if(file.seek(header.offset)) readSample(smp, file, format);
			anySamples = true;
			anyADPCM ||= format.encoding === 'adpcm';
		}
		gusAddresses |= header.gusAddress;
	}

	const useGUS = gusAddresses > 1;
	if(isST3 && anySamples && !gusAddresses && cwtv !== TRK.ST3_00) {
		// All Scream Tracker versions except for some probably early revisions of Scream Tracker 3.00 write GUS addresses.
		// GUS support might not have existed at that point (1992). Hence if a file claims to be written with ST3 (but not ST3.00), but has no GUS addresses, we deduce that it must be written by some other software (e.g. some PSM -> S3M conversions)
		isST3 = false;
		tracker = 'Unknown';
		if(cwtv === TRK.ST3_01 && ultraClicks === 0) {
			if(!(flags & ~(FLAG_FAST_VOLUME_SLIDES | FLAG_AMIGA_LIMITS)) && (masterVolume & 0x80) && usePanningTable) tracker = 'UNMO3';
			else if(!flags && globalVol === 48 && masterVolume === 176 && tempo === 150 && !usePanningTable) tracker = 'deMODifier';
			else if(!flags && globalVol === 64 && (masterVolume & 0x7F) === 48 && speed === 6 && tempo === 125 && !usePanningTable) tracker = 'Kosmic To-S3M';
		}
	} else if(isST3) {
		// Saved with an ST3 version that writes GUS addresses: the values are only non-trivial if a GUS was actually used.
		behaviour[D.kST3PortaSampleChange] = useGUS ? 1 : 0;
		behaviour[D.kST3SampleSwap] = useGUS ? 0 : 1;
		behaviour[D.kITShortSampleRetrig] = useGUS ? 0 : 1;
		tracker += useGUS ? ' (GUS)' : ' (SB)';
		// ST3's GUS driver doesn't use this value. Ignoring it fixes the balance between FM and PCM samples (e.g. in Rotagilla by Manwe)
		if(useGUS) snd.m_nSamplePreAmp = 48;
	}
	if(isST3) behaviour[D.kS3MIgnoreCombinedFineSlides] = 1;
	if(anyADPCM) tracker += ' (ADPCM packed)';

	// Try to find out if Zxx commands are supposed to be panning commands (PixPlay).
	let pixPlayPanning = cwtv < TRK.ST3_20;
	let zxxRight = 0, zxxLeft = 0;
	const readPatterns = Math.min(patNum, 255);
	for(let pat = 0; pat < readPatterns; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		if(patternOffsets[pat] === 0 || !file.seek(patternOffsets[pat] * 16)) continue;
		// Skip pattern length indication. Some modules, for example http://aminet.net/mods/8voic/s3m_hunt.lha seem to have a wrong pattern length.
		file.skip(2);
		const m = new ModCommand();
		for(let row = 0; row < 64;) {
			const b = file.u8();
			if(b === 0) {
				row++;
				continue;
			}
			const channel = b & 0x1F;
			if(channel < numChannels) pattern.get(row, channel, m);
			else m.clear();
			if(b & 0x20) {
				const [note, instr] = file.exact(2);
				m.instr = instr;
				if(note < 0xF0) m.note = clamp((note & 0x0F) + 12 * (note >> 4) + 12 + D.NOTE_MIN, D.NOTE_MIN, D.NOTE_MAX);
				else if(note === 0xFE) m.note = D.NOTE_NOTECUT;
				else if(note === 0xFF) m.note = D.NOTE_NONE;
			}
			if(b & 0x40) {
				const volume = file.u8();
				if(volume >= 128 && volume <= 192) m.setVolume(D.VOLCMD_PANNING, volume - 128);
				else m.setVolume(D.VOLCMD_VOLUME, Math.min(volume, 64));
			}
			if(b & 0x80) {
				const [command, param] = file.exact(2);
				convertS3MCommand(m, command, param, false);
				if(m.command === D.CMD_S3MCMDEX && (m.param & 0xF0) === 0xA0 && cwtv < TRK.ST3_20) {
					// Convert the old stereo control effect of ST3 < 3.20 to panning
					const ctype = channels[channel] & 0x7F;
					if(useGUS || ctype >= 0x10) m.command = D.CMD_DUMMY;
					else if(m.param === 0xA0 || m.param === 0xA2) m.param = ctype & 8 ? 0x8C : 0x83; // Normal panning
					else if(m.param === 0xA1 || m.param === 0xA3) m.param = ctype & 8 ? 0x83 : 0x8C; // Swap left / right channel
					else if(m.param <= 0xA7) m.param = 0x88; // Center
					else m.command = D.CMD_DUMMY;
				} else if(m.command === D.CMD_MIDI) {
					// PixPlay panning test
					if(m.param > 0x0F) pixPlayPanning = false;
					else if(m.param < 0x08) zxxLeft++;
					else if(m.param > 0x08) zxxRight++;
				} else if(m.command === D.CMD_OFFSET && m.param === 0 && isST3 && cwtv <= TRK.ST3_01) {
					// Offset command didn't have effect memory in ST3.01; fixed in ST3.03
					m.command = D.CMD_DUMMY;
				}
			}
			if(channel < numChannels) pattern.set(row, channel, m);
		}
	}
	if(pixPlayPanning && zxxLeft + zxxRight >= numChannels && zxxRight - zxxLeft < numChannels) {
		// There are enough Zxx commands, so let's assume this was made to be played with PixPlay
		for(const pattern of snd.Patterns) {
			pattern?.forEach(m => {
				if(m.command === D.CMD_MIDI) m.setEffect(D.CMD_S3MCMDEX, m.param | 0x80);
			});
		}
	}

	snd.formatType = 's3m';
	snd.formatName = 'Scream Tracker 3';
	snd.trackerName = tracker;
	snd.charset = snd.m_dwLastSavedWithVersion ? 'windows-1252' : 'cp437';
	return snd;
}
