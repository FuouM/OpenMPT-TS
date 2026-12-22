# OpenMPT-TS

A TypeScript port of the playback engine of [OpenMPT](https://openmpt.org/) / libopenmpt (version 0.8.11).
It loads tracker modules and renders them to PCM, without native code or runtime dependencies.

Supported formats: **MOD**, **S3M**, **XM** and **IT**.

## Usage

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

`mod.soundFile` gives access to the engine itself, including patterns, samples and instruments.
The library only needs standard JavaScript, so it also runs in browsers; Web Audio output is up to the application.

On the command line, after `npm run build`:

```sh
node dist/cli.js song.xm song.wav
```

## Accuracy

The port follows the integer mixer of upstream step by step, and the output is meant to be bit-identical to that of
libopenmpt with its default settings and the same block size. `npm test` checks this with hashes of the original's output.

There is one known deviation: filter coefficients are calculated with `Math.pow`, which can round differently than
`powf` of the C library in use. In rare cases, filtered IT notes then differ by about 10<sup>-6</sup> of full scale.

Seeking works like in libopenmpt, too: it calculates the effects and sample positions up to the target instead of
playing everything, so notes that are already sounding there can differ from continuous playback.

## Not ported

- The tracker application itself (editing, user interface, audio and MIDI devices), and saving files
- All other module formats, including MPTM and its custom tunings, and compressed containers (such as MO3 or zipped modules)
- Plugins, AdLib/OPL instruments, MIDI output
- Compressed samples other than IT and ADPCM compression (such as Ogg Vorbis)
- The Amiga resampler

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
