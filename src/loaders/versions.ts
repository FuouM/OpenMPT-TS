// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Names and release dates of the trackers that write version numbers into S3M and IT files.

import { hex } from '../util.ts';

/** Day number as used by Schism Tracker. */
export function schismDate(year: number, month: number, day: number): number {
	const mm = (month + 9) % 12;
	const yy = year - Math.trunc(mm / 10);
	return yy * 365 + (yy >> 2) - Math.trunc(yy / 100) + Math.trunc(yy / 400) + Math.trunc((mm * 306 + 5) / 10) + (day - 1);
}
export const SCHISM_EPOCH = schismDate(2009, 10, 31);

/** Version number followed by a hexadecimal minor version, e.g. 0x214 => 2.14 */
export const majorMinor = (cwtv: number): string => `${(cwtv & 0xF00) >> 8}.${hex(cwtv & 0xFF, 2).toLowerCase()}`;

export function impulseTrackerVersion(cwtv: number, cmwt: number): string {
	cwtv &= 0xFFF;
	if(cmwt > 0x0214) return 'Impulse Tracker 2.15';
	if(cwtv >= 0x0215 && cwtv <= 0x0217) return `Impulse Tracker 2.14p${['1-2', '3', '4-5'][cwtv - 0x0215]}`;
	return `Impulse Tracker ${majorMinor(cwtv)}`;
}

export function schismTrackerVersion(cwtv: number, reserved: number): string {
	cwtv &= 0xFFF;
	if(cwtv <= 0x050) return `Schism Tracker 0.${hex(cwtv, 2).toLowerCase()}`;
	const date = SCHISM_EPOCH + (cwtv < 0xFFF ? cwtv - 0x050 : reserved);
	// Day 0 is March 1st of year 0
	const d = new Date(Date.UTC(2009, 9, 31) + (date - SCHISM_EPOCH) * 86400000);
	return Number.isNaN(d.getTime()) ? 'Schism Tracker' : `Schism Tracker ${d.toISOString().slice(0, 10)}`;
}

/** Version of a file format, e.g. 0x0104 => 1.04. */
export const formatVersion = (version: number): string => `${version >> 8}.${hex(version & 0xFF, 2).toLowerCase()}`;

/** Only parts of the version number may be known (e.g. when reading the version from the IT or S3M file header). */
export function openMPTVersion(version: number): string {
	if(!version) return 'Unknown';
	return (version & 0xFFFF ? [24, 16, 8, 0] : [24, 16]).map(shift => hex((version >>> shift) & 0xFF, shift === 24 ? 1 : 2)).join('.');
}
/** Test builds have a non-zero last part of the version number, but this was not always the case. */
export const isTestVersion = (version: number): boolean =>
	(version > 0x01170254 && version < 0x01180200 && version !== 0x01180000) || (version > 0x01180200 && (version & 0xFF) !== 0);

/** Total edit time of a module (in 1/18.2 seconds) from the header of files saved with Impulse Tracker. It is encrypted since version 2.08. */
export function decodeITEditTimer(cwtv: number, editTime: number): number {
	if((cwtv & 0xFFF) < 0x0208) return editTime;
	editTime ^= 0x4954524B; // 'ITRK'
	editTime = -((editTime >>> 7) | (editTime << 25));
	editTime = (editTime << 4) | (editTime >>> 28);
	return (editTime ^ 0x4A54484C) >>> 0; // 'JTHL'
}
