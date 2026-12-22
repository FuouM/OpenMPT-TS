// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the format table in soundlib/Sndfile.cpp.

import type { SoundFile } from '../module.ts';
import type { ModuleFactory } from './types.ts';
import { load667 } from './667.ts';
import { load669 } from './669.ts';
import { loadAMFAsylum, loadAMFDSMI } from './amf.ts';
import { loadAMS, loadAMS2 } from './ams.ts';
import { loadC67 } from './c67.ts';
import { loadCBA } from './cba.ts';
import { loadDBM } from './dbm.ts';
import { loadDIGI } from './digi.ts';
import { loadDMF } from './dmf.ts';
import { loadDSM } from './dsm.ts';
import { loadDSmDynamic } from './dsm_dynamic.ts';
import { loadDSym } from './dsym.ts';
import { loadDTM } from './dtm.ts';
import { loadETX } from './etx.ts';
import { loadFAR } from './far.ts';
import { loadFC } from './fc.ts';
import { loadFMT } from './fmt.ts';
import { loadFTM } from './ftm.ts';
import { loadGDM } from './gdm.ts';
import { loadGMC } from './gmc.ts';
import { loadGT2, loadGTK } from './gt2.ts';
import { loadICE } from './ice.ts';
import { loadIMF } from './imf.ts';
import { loadIMS } from './ims.ts';
import { loadIT } from './it.ts';
import { loadITP } from './itp.ts';
import { loadAM, loadJ2B } from './j2b.ts';
import { loadKRIS } from './kris.ts';
import { loadMDL } from './mdl.ts';
import { loadMED } from './med.ts';
import { loadMID } from './mid.ts';
import { loadMO3 } from './mo3.ts';
import { loadMOD } from './mod.ts';
import { loadMT2 } from './mt2.ts';
import { loadMTM } from './mtm.ts';
import { loadMUS_KM } from './mus_km.ts';
import { loadOKT } from './okt.ts';
import { loadPLM } from './plm.ts';
import { loadPSM, loadPSM16 } from './psm.ts';
import { loadPT36 } from './pt36.ts';
import { loadPTM } from './ptm.ts';
import { loadPuma } from './puma.ts';
import { loadRTM } from './rtm.ts';
import { loadS3M } from './s3m.ts';
import { loadSFX } from './sfx.ts';
import { loadSTK } from './stk.ts';
import { loadSTM, loadSTX } from './stm.ts';
import { loadSTP } from './stp.ts';
import { loadSymMOD } from './symmod.ts';
import { loadTCB } from './tcb.ts';
import { loadUAX } from './uax.ts';
import { loadULT } from './ult.ts';
import { loadUNIC } from './unic.ts';
import { loadWAV } from './wav.ts';
import { loadXM } from './xm.ts';
import { loadXMF } from './xmf.ts';

export type Loader = (data: Uint8Array, create: ModuleFactory) => SoundFile | null;

/** All format loaders in the order in which they are tried. The formats without reliable magic bytes come last. */
export const LOADERS: readonly Loader[] = [
	loadXM, loadIT, loadS3M, loadSTM, loadMED, loadMTM,
	loadMDL, loadDBM, loadFAR, loadAMS, loadAMS2, loadOKT,
	loadPTM, loadULT, loadDMF, loadDSM, loadAMFAsylum, loadAMFDSMI,
	loadPSM, loadPSM16, loadMT2, loadITP, loadUAX, loadWAV,
	loadMID, loadGDM, loadIMF, loadDIGI, loadDTM, loadPLM,
	loadAM, loadJ2B, loadGT2, loadGTK, loadPT36, loadSymMOD,
	loadMUS_KM, loadFMT, loadSFX, loadSTP, loadDSym, loadSTX,
	loadUNIC, loadMOD, loadICE, loadKRIS, load669, load667,
	loadC67, loadMO3, loadFC, loadFTM, loadRTM, loadTCB,
	loadCBA, loadETX, loadDSmDynamic, loadSTK, loadXMF, loadPuma,
	loadGMC, loadIMS,
];
