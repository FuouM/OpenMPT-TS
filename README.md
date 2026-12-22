# OpenMPT-TS

A TypeScript port of [OpenMPT](https://openmpt.org/) / libopenmpt (version 0.8.11).
It loads tracker modules, renders them to PCM, converts and saves them, without native code or runtime dependencies.

- **Loading**: all module formats of libopenmpt, including MOD and its many variants, S3M, XM, IT, MPTM, MO3, 669, AMF, AMS, DBM, DIGI,
  DMF, DSM, FAR, GDM, IMF, J2B, MDL, MED, MT2, MTM, OKT, PSM, PTM, STM, SymMOD, ULT and more. MIDI, WAV and UAX files are supported as in the
  tracker, but MIDI files are silent as there are no instrument sounds for them.
- **Compressed files**: MMCMP, XPK, PowerPacker and UMX
- **Saving**: MOD, S3M, XM, IT and MPTM, with conversion between them
- AdLib/OPL instruments, custom tunings, the built-in plugins, Ogg Vorbis and MP3 samples
- **Tracker**: an editor that runs in the browser, with patterns, samples, instruments and plugins
- **Command line**: shows, checks, measures, renders, converts, creates and edits modules, with JSON output for scripts and AI agents

## Tracker

```sh
npm install
npm run web        # builds it and serves it on http://localhost:8080/
npm run build:web  # only builds it: dist-web/ can be put on any static web server
```

It opens and saves files on your computer; nothing is uploaded. Most keys are the same as in OpenMPT; F1 shows them, and they can be changed there.
The user interface was written for the browser and is not a port of the original one. It was only tested in Chromium.
It is made with the [SoulWindow](https://github.com/FuouM/soulwindow) design system. View > Settings changes the theme, the accent colour and the layout (desktop or phone).

`src/editor` contains the editing functions without any user interface.

## Library

```ts
import { readFileSync, writeFileSync } from 'node:fs';
import { encodeWav, Module } from 'openmpt-ts';

const mod = new Module(readFileSync('song.it'), { sampleRate: 48000 });
console.log(mod.metadata.title, mod.duration);

mod.seek(30);
const samples = mod.read(48000 * 10); // Float32Array, interleaved stereo; empty after the end of the song
writeFileSync('excerpt.wav', encodeWav(samples, mod.sampleRate));
```

| `ModuleOptions` | Default | |
|---|---|---|
| `sampleRate` | 48000 | Output rate in Hz |
| `interpolation` | `'sinc'` | `'nearest'`, `'linear'`, `'cubic'` or `'sinc'` |
| `stereoSeparation` | 100 | Percent, 0 (mono) to 200 |
| `repeatCount` | 0 | Repetitions after the first pass, -1 for endless |
| `dsp` | none | Effects on the output: `surround`, `megaBass`, `equalizer`, `automaticGainControl`, `bitCrush`, `reverb` |

Some modules contain several songs. `mod.subsongs` lists them, and `mod.selectSubsong(index)` switches between them
(-1 plays all of them in a row). `duration` and `seek` refer to the selected one. `mod.seekTo(order, row)` jumps to a
position in the order list.

```ts
import { convertModule, saveModule } from 'openmpt-ts';

convertModule(mod.soundFile, 'it'); // 'mod', 's3m', 'xm', 'it' or 'mptm'
writeFileSync('song.it', saveModule(mod.soundFile)); // without a conversion, the format of the module or the closest one is used
```

`mod.soundFile` gives access to the engine itself, including patterns, samples and instruments.
The library only needs standard JavaScript, so it also runs in browsers; Web Audio output is up to the application.

## Command line

The program `openmpt-ts` is `node dist/cli.js` after `npm run build`, or `node src/cli.ts` without building.

```sh
openmpt-ts info song.xm                                # title, length, orders, message...
openmpt-ts show song.xm --order 3 --rows 0-15 --describe
openmpt-ts render song.xm song.wav --orders 4-7 --channel 2
openmpt-ts convert song.xm song.it
openmpt-ts help
```

It is also meant for scripts and AI agents, which cannot hear the result or use the graphical tracker:

- `--json` writes one JSON value. Errors are JSON, too, and say what is allowed. Exit codes: 0 = success, 1 = problem with a file or operation, 2 = wrong usage.
- It never asks questions, only replaces files with `--force`, and writes a file completely or not at all. `-` is the standard input or output.
- `new` and `edit` perform a list of operations from a JSON file. `openmpt-ts ops` explains them, `effects <format>` lists the effects and limits
  of a format, and `plugins` the effect plugins. Patterns are written in the same text form in which `show` prints them.
- `check` finds missing samples, silent notes, clipping and the like; `new` and `edit` do this, too.
- `analyze` measures loudness, balance, frequency bands and silence for every section and channel, and `picture` draws the waveform and spectrogram.

```sh
cat > song.json <<'END'
[
  {"op": "song", "title": "Demo", "tempo": 125, "speed": 6},
  {"op": "sample", "sample": 1, "wave": "saw", "name": "Lead", "volume": 40},
  {"op": "pattern", "pattern": 0, "rows": 32},
  {"op": "write", "pattern": 0, "row": 0, "step": 4, "cells": ["C-5 01|C-3 01 v32", "E-5 01", "G-5 01|G-3 01 v32", "=== |==="]},
  {"op": "orders", "orders": [0, 0]}
]
END
openmpt-ts new demo.it --channels 4 --ops song.json
openmpt-ts analyze demo.it --channels
```

## Accuracy

The port follows the integer mixer of upstream step by step, and the output is meant to be bit-identical to that of
libopenmpt with its default settings and the same block size. `npm test` checks this with hashes of the original's output.

Known deviations:
- Filter coefficients and some plugins are calculated with functions like `Math.pow`, which can round differently than those of the C library
  in use. In rare cases, the output then differs by about 10<sup>-6</sup> of full scale, or 5·10<sup>-5</sup> with plugins.
- Random vibrato, volume, panning and filter variations and plugin waveforms use different random numbers.
- Damaged files can behave differently, for example if the order list refers to missing patterns.

Besides the generated files listed in `test/fixtures/reference.json`, 80 songs from [The Mod Archive](https://modarchive.org/) were compared
over their whole length (MOD, S3M, XM, IT, MPTM, MO3, MED, MTM, GDM, DBM, DIGI and MT2; up to 7 minutes). All of them were identical except for the first two
deviations above. The songs are not part of this repository. The other formats were only tested with generated files.

Seeking works like in libopenmpt, too: it calculates the effects and sample positions up to the target instead of
playing everything, so notes that are already sounding there can differ from continuous playback.

## Not ported

- VST plugins, MIDI output and MIDI mapping
- Samples stored in separate files

## Development

Requires Node.js 22.18 or later.

```sh
npm install
npm run typecheck
npm test
npm run build
```

The files `test/fixtures/random*` and `old*` contain random patterns, instruments and samples to cover many effect combinations.
`tools/render-reference.cpp` renders a module with the original library for comparisons.
Function names mostly match those of upstream's `soundlib` directory to make it easy to compare the code.

## License

BSD 3-Clause, like OpenMPT. See [LICENSE](LICENSE).
