import type { SoundFile } from '../module.ts';

/** Creates an empty module of the given type. */
export type ModuleFactory = (type: number, numChannels: number) => SoundFile;
