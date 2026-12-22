// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Functions for writing module files.

import * as D from '../defs.ts';
import type { SoundFile } from '../module.ts';
import { specificationsOf } from '../specifications.ts';
import { saveIT } from './it.ts';
import { saveMOD } from './mod.ts';
import { saveS3M } from './s3m.ts';
import type { SaveOptions } from './writer.ts';
import { saveXM } from './xm.ts';

export { convertInstrumentsToSamples, convertModule, convertSamplesToInstruments } from './convert.ts';
export { saveCompatIT, saveIT, saveMPTM } from './it.ts';
export { saveMOD } from './mod.ts';
export { saveS3M } from './s3m.ts';
export type { SaveOptions } from './writer.ts';
export { saveCompatXM, saveXM } from './xm.ts';

export type SaveFormat = 'mod' | 's3m' | 'xm' | 'it' | 'mptm';

/** The format that {@link saveModule} writes: the one of the module itself, or the closest one for modules that cannot be written in their own format. */
export const saveFormat = (snd: SoundFile): SaveFormat => specificationsOf(snd.GetBestSaveFormat()).fileExtension as SaveFormat;

/** Writes a module in the format returned by {@link saveFormat}. Use convertModule() before to get any other format. */
export function saveModule(snd: SoundFile, options: SaveOptions = {}): Uint8Array {
	const type = snd.m_nType;
	snd.m_nType = snd.GetBestSaveFormat();
	try {
		switch(snd.m_nType) {
		case D.MOD_TYPE_MOD: return saveMOD(snd);
		case D.MOD_TYPE_S3M: return saveS3M(snd);
		case D.MOD_TYPE_XM: return saveXM(snd, options);
		default: return saveIT(snd, options);
		}
	} finally {
		snd.m_nType = type;
	}
}
