// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_okt.cpp.

import { defaultChannelSettings } from '../channel.ts';
import * as D from '../defs.ts';
import { convertToVolCommand, effectWeight, fillInTwoCommands, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { clamp, FileReader, nullTerminated } from '../util.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

/** Offset between a type "B" sample and its copy without a loop */
const COPY_OFFSET = 36;

function readSamples(chunk: FileReader, snd: SoundFile): void {
	snd.setNumSamples(Math.min(Math.floor(chunk.length / 32), COPY_OFFSET));
	for(let i = 1; i <= snd.m_nSamples; i++) {
		const smp = snd.Samples[i];
		smp.name = nullTerminated(chunk.str(20));
		smp.nC5Speed = 8287;
		smp.nLength = (chunk.u32be() & ~1) >>> 0;
		const loopStart = chunk.u16be() * 2, loopLength = chunk.u16be() * 2;
		smp.nVolume = Math.min(chunk.u16be(), 64) * 4;
		// 0: 7-bit, only usable on paired channels ["8" in GUI], 1: 8-bit, only usable on unpaired channels ["4" in GUI], 2: 7-bit, usable on all channels ["B" in GUI]
		// The cue points are used as a temporary storage for the pattern reader.
		smp.cues[0] = chunk.u16be();
		smp.cues[1] = 0;
		if(loopLength > 2 && loopStart + loopLength <= smp.nLength) {
			smp.setFlag(D.CHN_SUSTAINLOOP);
			smp.nSustainStart = loopStart;
			smp.nSustainEnd = loopStart + loopLength;
		}
	}
}

/** Turns a negative arpeggio offset into an equivalent positive arpeggio offset. */
function invertArpeggioParam(param: number): number {
	param &= 0x0F;
	return !param ? 0 : (param <= 0x0C ? 0x0C : 0x18) - param;
}

function readPattern(chunk: FileReader, pat: number, snd: SoundFile, pairedChn: readonly number[]): void {
	if(!chunk.canRead(2)) {
		// Invent empty pattern
		snd.insertPattern(pat, 64);
		return;
	}
	const rows = clamp(chunk.u16be(), 1, D.MAX_PATTERN_ROWS);
	const pattern = snd.insertPattern(pat, rows);
	const m = new ModCommand(), other = new ModCommand();
	for(let row = 0; row < rows; row++) {
		for(let chn = 0; chn < snd.GetNumChannels(); chn++) {
			// The cell may already contain a volume command from the other mixed channel.
			pattern.get(row, chn, m);
			const oldCmd = m.command, oldParam = m.param, paired = pairedChn[chn] !== 0;
			const [note, instr, effect, param] = chunk.exact(4);

			if(note > 0 && note <= 36) {
				m.note = note + (D.NOTE_MIDDLEC - 13);
				if(paired && m.note >= D.NOTE_MIDDLEC + 22) m.note = D.NOTE_MIDDLEC + 21;
				m.instr = (instr + 1) & 0xFF;
				if(m.instr > 0 && m.instr <= snd.m_nSamples) {
					const { cues, nVolume, uFlags } = snd.Samples[m.instr];
					// Default volume only works on raw Paula channels
					if(paired && nVolume < 256) m.setVolume(D.VOLCMD_VOLUME, 64);
					if((cues[0] === 1 && paired) || (cues[0] === 0 && !paired)) {
						// If channel and sample type don't match, stop this channel (add 100 to the instrument number to make it understandable what happened during import)
						m.instr += 100;
					} else if(cues[0] === 2 && paired && uFlags & D.CHN_SUSTAINLOOP) {
						// Type "B" sample: Loops only work on raw Paula channels
						cues[1] = 1;
						m.instr += COPY_OFFSET;
					}
				}
			}

			switch(effect) {
			case 1: // 1 Portamento Down (Period)
				if(param) m.setEffect(D.CMD_PORTAMENTOUP, param);
				break;
			case 2: // 2 Portamento Up (Period)
				if(param) m.setEffect(D.CMD_PORTAMENTODOWN, param);
				break;
			case 10: // A Arpeggio 1 (down, orig, up)
				if(param) m.setEffect(D.CMD_ARPEGGIO, (param & 0x0F) | (invertArpeggioParam(param >> 4) << 4));
				break;
			case 11: // B Arpeggio 2 (orig, up, orig, down)
				if(param) m.setEffect(D.CMD_ARPEGGIO, (param & 0xF0) | invertArpeggioParam(param));
				break;
			case 12: // C Arpeggio 3 (up, up, orig). This one is close enough to "standard" arpeggio -- I think!
				if(param) m.setEffect(D.CMD_ARPEGGIO, param);
				break;
			case 13: // D Slide Down (Notes)
				if(param) m.setEffect(D.CMD_NOTESLIDEDOWN, 0x10 | Math.min(0x0F, param));
				break;
			case 30: // U Slide Up (Notes)
				if(param) m.setEffect(D.CMD_NOTESLIDEUP, 0x10 | Math.min(0x0F, param));
				break;
			// Fine slides are approximated by sliding every 5 (non-note) ticks, which kind of works (at least at speed 6).
			case 21: // L Slide Down Once (Notes)
				if(param) m.setEffect(D.CMD_NOTESLIDEDOWN, 0x50 | Math.min(0x0F, param));
				break;
			case 17: // H Slide Up Once (Notes)
				if(param) m.setEffect(D.CMD_NOTESLIDEUP, 0x50 | Math.min(0x0F, param));
				break;
			case 15: // F Set Filter <>00:ON
				m.setEffect(D.CMD_MODCMDEX, param ? 1 : 0);
				break;
			case 25: // P Pos Jump
				m.setEffect(D.CMD_POSITIONJUMP, param);
				break;
			case 27: // R Release sample (apparently not listed in the help!)
				m.note = D.NOTE_KEYOFF;
				m.instr = 0;
				break;
			case 28: // S Speed
				if(param < 0x20) m.setEffect(D.CMD_SPEED, param);
				break;
			case 31: // V Volume
				// Volume on mixed channels is permanent, on hardware channels it behaves like in regular MODs
				if(param & 0x0F) m.setEffect(paired ? D.CMD_CHANNELVOLSLIDE : D.CMD_VOLUMESLIDE, param & 0x0F);
				if(param <= 0x40) {
					if(paired) {
						m.setEffect(D.CMD_CHANNELVOLUME, param);
					} else {
						m.setVolume(D.VOLCMD_VOLUME, param);
						m.setEffect(oldCmd, oldParam);
					}
				} else {
					switch(param >> 4) {
					case 4: break; // Normal slide down
					case 5: m.param = (m.param << 4) & 0xFF; break; // Normal slide up
					case 6: m.param = 0xF0 | Math.min(m.param, 0x0E); break; // Fine slide down
					case 7: m.param = (Math.min(m.param, 0x0E) << 4) | 0x0F; break; // Fine slide up
					default: m.setEffect(oldCmd, oldParam); // Junk.
					}
				}
				// Volume is shared between two mixed channels, second channel has priority
				if(m.command === D.CMD_CHANNELVOLUME || m.command === D.CMD_CHANNELVOLSLIDE) {
					const otherChn = chn + pairedChn[chn];
					pattern.get(row, otherChn, other);
					// Try to preserve effect if there already was one
					const [volcmd, vol] = convertToVolCommand(other.command, other.param, true);
					if(volcmd !== D.VOLCMD_NONE) other.setVolume(volcmd, vol);
					const replace = effectWeight(other.command) < effectWeight(m.command);
					if(replace) other.setEffect(m.command, m.param);
					pattern.set(row, otherChn, other);
					if(!replace && row < rows - 1) {
						// Retry on next row
						pattern.get(row + 1, otherChn, other).setEffect(m.command, m.param);
						pattern.set(row + 1, otherChn, other);
					}
				}
				break;
			}

			// In case we overwrote the volume command from a mixed channel
			if(oldCmd !== D.CMD_NONE && m.command !== oldCmd) fillInTwoCommands(m, m.command, m.param, oldCmd, oldParam);
			pattern.set(row, chn, m);
		}
	}
}

/** Oktalyzer: an IFF file with up to eight channels, of which up to four pairs are mixed in software. */
export function loadOKT(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.magic('OKTASONG')) return null;
	const snd = create(D.MOD_TYPE_OKT, 0);
	const order = snd.Order;
	const patternChunks: FileReader[] = [], sampleChunks: FileReader[] = [];
	/** Offset to the other channel of the pair, or 0 for hardware channels */
	const pairedChn = [0, 0, 0, 0, 0, 0, 0, 0];
	let numOrders = 0;
	while(file.canRead(8)) {
		const id = file.str(4), chunk = file.chunk(file.u32be());
		if(!chunk.length) continue;
		switch(id) {
		case 'CMOD': // Channel setup table
			if(snd.GetNumChannels() === 0 && chunk.canRead(8)) {
				for(let chn = 0; chn < 4; chn++) {
					const add = (): number => snd.ChnSettings.push({ ...defaultChannelSettings(), nPan: chn === 1 || chn === 2 ? 0xC0 : 0x40 });
					if(chunk.u16be()) {
						const first = add() - 1;
						pairedChn[first] = 1;
						pairedChn[first + 1] = -1;
					}
					add();
				}
			}
			break;
		case 'SAMP': // Sample headers
			if(!snd.m_nSamples) readSamples(chunk, snd);
			break;
		case 'SPEE': // Default speed
			if(chunk.length >= 2) order.setDefaultSpeed(clamp(chunk.u16be(), 1, 255));
			break;
		case 'PLEN': // Number of valid orders
			if(chunk.length >= 2) numOrders = chunk.u16be();
			break;
		case 'PATT': // Order list
			order.assignBytes(chunk.bytes(Math.min(chunk.length, D.MAX_ORDERS)), 0xFF, 0xFE);
			break;
		case 'PBOD':
			// Don't read patterns for now, as the number of channels might be unknown at this point.
			if(patternChunks.length < 256) patternChunks.push(chunk);
			break;
		case 'SBOD':
			// Sample data - same as with patterns, as we need to know the sample format / length
			if(sampleChunks.length < D.MAX_SAMPLES - 1) sampleChunks.push(chunk);
			break;
		}
	}
	// If there wasn't even a CMOD chunk, we can't really load this.
	if(snd.GetNumChannels() === 0) return null;

	snd.m_nSamplePreAmp = snd.m_nVSTiVolume = 48;
	snd.m_nMinPeriod = 113 * 4;
	snd.m_nMaxPeriod = 856 * 4;
	snd.m_SongFlags |= D.SONG_FASTPORTAS;
	while(order.length < numOrders) order.orders.push(D.PATTERNINDEX_INVALID);
	order.orders.length = numOrders;

	patternChunks.forEach((chunk, pat) => readPattern(chunk, pat, snd, pairedChn));

	const origSamples = snd.m_nSamples;
	for(let i = 1, fileSmp = 0; i <= origSamples && fileSmp < sampleChunks.length; i++) {
		const smp = snd.Samples[i];
		if(smp.nLength === 0) continue;
		const chunk = sampleChunks[fileSmp++];
		// Weird stuff?
		smp.nLength = Math.min(smp.nLength, chunk.length);
		readSample(smp, chunk, { bits: 8, stereo: false, encoding: 'signed' });
		if(smp.cues[1] !== 0) {
			// Type "B" samples (can play on both paired and unpaired channels) can have loop information,
			// which can only be used on unpaired channels. So we need a looped and unlooped copy of the sample.
			snd.setNumSamples(Math.max(snd.m_nSamples, i + COPY_OFFSET));
			const copy = snd.Samples[i + COPY_OFFSET];
			copy.nC5Speed = smp.nC5Speed;
			copy.nVolume = smp.nVolume;
			copy.nLength = smp.nLength;
			copy.copyWaveform(smp);
			copy.name = smp.name;
		}
	}

	snd.formatName = 'Oktalyzer';
	snd.formatType = 'okt';
	snd.charset = 'amiga_no_c1';
	return snd;
}
