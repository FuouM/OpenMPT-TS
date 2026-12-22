// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Ogg Vorbis decoder. TypeScript port of the push API of stb_vorbis by Sean Barrett, http://nothings.org/stb_vorbis/ (public domain).
// All calculations are done in single precision like in the original.

const f = Math.fround;

const FAST_HUFFMAN_LENGTH = 10;
const FAST_HUFFMAN_SIZE = 1 << FAST_HUFFMAN_LENGTH, FAST_HUFFMAN_MASK = FAST_HUFFMAN_SIZE - 1;
const MAX_CHANNELS = 16;
const MAX_CRC_SCANS = 4;
const CODEBOOK_LIMIT = 1 << 18;
/** Code length assigned to a value with no Huffman encoding */
const NO_CODE = 255;
const EOP = -1, INVALID_BITS = -1;
const PAGE_CONTINUED = 1, PAGE_FIRST = 2, PAGE_LAST = 4;
/** Pi with the precision that is used for calculating the lookup tables */
const PI = f(3.14159265358979323846264);

export const VorbisError = {
	None: 0,
	NeedMoreData: 1,
	InvalidStream: 21,
	MissingCapturePattern: 30,
	InvalidStreamStructureVersion: 31,
	ContinuedPacketFlagInvalid: 32,
	BadPacketType: 35,
	UnexpectedEOF: 10,
	InvalidGranulePos: 39,
} as const;

const INVERSE_DB = new Float32Array([
	1.0649863e-07, 1.1341951e-07, 1.2079015e-07, 1.2863978e-07, 1.3699951e-07, 1.4590251e-07, 1.5538408e-07, 1.6548181e-07,
	1.7623575e-07, 1.8768855e-07, 1.9988561e-07, 2.1287530e-07, 2.2670913e-07, 2.4144197e-07, 2.5713223e-07, 2.7384213e-07,
	2.9163793e-07, 3.1059021e-07, 3.3077411e-07, 3.5226968e-07, 3.7516214e-07, 3.9954229e-07, 4.2550680e-07, 4.5315863e-07,
	4.8260743e-07, 5.1396998e-07, 5.4737065e-07, 5.8294187e-07, 6.2082472e-07, 6.6116941e-07, 7.0413592e-07, 7.4989464e-07,
	7.9862701e-07, 8.5052630e-07, 9.0579828e-07, 9.6466216e-07, 1.0273513e-06, 1.0941144e-06, 1.1652161e-06, 1.2409384e-06,
	1.3215816e-06, 1.4074654e-06, 1.4989305e-06, 1.5963394e-06, 1.7000785e-06, 1.8105592e-06, 1.9282195e-06, 2.0535261e-06,
	2.1869758e-06, 2.3290978e-06, 2.4804557e-06, 2.6416497e-06, 2.8133190e-06, 2.9961443e-06, 3.1908506e-06, 3.3982101e-06,
	3.6190449e-06, 3.8542308e-06, 4.1047004e-06, 4.3714470e-06, 4.6555282e-06, 4.9580707e-06, 5.2802740e-06, 5.6234160e-06,
	5.9888572e-06, 6.3780469e-06, 6.7925283e-06, 7.2339451e-06, 7.7040476e-06, 8.2047000e-06, 8.7378876e-06, 9.3057248e-06,
	9.9104632e-06, 1.0554501e-05, 1.1240392e-05, 1.1970856e-05, 1.2748789e-05, 1.3577278e-05, 1.4459606e-05, 1.5399272e-05,
	1.6400004e-05, 1.7465768e-05, 1.8600792e-05, 1.9809576e-05, 2.1096914e-05, 2.2467911e-05, 2.3928002e-05, 2.5482978e-05,
	2.7139006e-05, 2.8902651e-05, 3.0780908e-05, 3.2781225e-05, 3.4911534e-05, 3.7180282e-05, 3.9596466e-05, 4.2169667e-05,
	4.4910090e-05, 4.7828601e-05, 5.0936773e-05, 5.4246931e-05, 5.7772202e-05, 6.1526565e-05, 6.5524908e-05, 6.9783085e-05,
	7.4317983e-05, 7.9147585e-05, 8.4291040e-05, 8.9768747e-05, 9.5602426e-05, 0.00010181521, 0.00010843174, 0.00011547824,
	0.00012298267, 0.00013097477, 0.00013948625, 0.00014855085, 0.00015820453, 0.00016848555, 0.00017943469, 0.00019109536,
	0.00020351382, 0.00021673929, 0.00023082423, 0.00024582449, 0.00026179955, 0.00027881276, 0.00029693158, 0.00031622787,
	0.00033677814, 0.00035866388, 0.00038197188, 0.00040679456, 0.00043323036, 0.00046138411, 0.00049136745, 0.00052329927,
	0.00055730621, 0.00059352311, 0.00063209358, 0.00067317058, 0.00071691700, 0.00076350630, 0.00081312324, 0.00086596457,
	0.00092223983, 0.00098217216, 0.0010459992, 0.0011139742, 0.0011863665, 0.0012634633, 0.0013455702, 0.0014330129,
	0.0015261382, 0.0016253153, 0.0017309374, 0.0018434235, 0.0019632195, 0.0020908006, 0.0022266726, 0.0023713743,
	0.0025254795, 0.0026895994, 0.0028643847, 0.0030505286, 0.0032487691, 0.0034598925, 0.0036847358, 0.0039241906,
	0.0041792066, 0.0044507950, 0.0047400328, 0.0050480668, 0.0053761186, 0.0057254891, 0.0060975636, 0.0064938176,
	0.0069158225, 0.0073652516, 0.0078438871, 0.0083536271, 0.0088964928, 0.009474637, 0.010090352, 0.010746080,
	0.011444421, 0.012188144, 0.012980198, 0.013823725, 0.014722068, 0.015678791, 0.016697687, 0.017782797,
	0.018938423, 0.020169149, 0.021479854, 0.022875735, 0.024362330, 0.025945531, 0.027631618, 0.029427276,
	0.031339626, 0.033376252, 0.035545228, 0.037855157, 0.040315199, 0.042935108, 0.045725273, 0.048696758,
	0.051861348, 0.055231591, 0.058820850, 0.062643361, 0.066714279, 0.071049749, 0.075666962, 0.080584227,
	0.085821044, 0.091398179, 0.097337747, 0.10366330, 0.11039993, 0.11757434, 0.12521498, 0.13335215,
	0.14201813, 0.15124727, 0.16107617, 0.17154380, 0.18269168, 0.19456402, 0.20720788, 0.22067342,
	0.23501402, 0.25028656, 0.26655159, 0.28387361, 0.30232132, 0.32196786, 0.34289114, 0.36517414,
	0.38890521, 0.41417847, 0.44109412, 0.46975890, 0.50028648, 0.53279791, 0.56742212, 0.60429640,
	0.64356699, 0.68538959, 0.72993007, 0.77736504, 0.82788260, 0.88168307, 0.9389798, 1.0
]);

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
	let s = i << 24;
	for(let j = 0; j < 8; j++) s = (s << 1) ^ (s < 0 ? 0x04C11DB7 : 0);
	return s;
});
const crcUpdate = (crc: number, byte: number): number => (crc << 8) ^ CRC_TABLE[byte ^ (crc >>> 24)];

function bitReverse(n: number): number {
	n = ((n & 0xAAAAAAAA) >>> 1) | ((n & 0x55555555) << 1);
	n = ((n & 0xCCCCCCCC) >>> 2) | ((n & 0x33333333) << 2);
	n = ((n & 0xF0F0F0F0) >>> 4) | ((n & 0x0F0F0F0F) << 4);
	n = ((n & 0xFF00FF00) >>> 8) | ((n & 0x00FF00FF) << 8);
	return ((n >>> 16) | (n << 16)) >>> 0;
}
/** log2 + 1; 0 for negative values */
const ilog = (n: number): number => n < 0 ? 0 : 32 - Math.clz32(n);

/** Exits the setup if there is an error in the headers. */
class SetupError extends Error {}
function check(condition: boolean): void {
	if(!condition) throw new SetupError('Invalid Vorbis stream');
}

interface Codebook {
	dimensions: number;
	entries: number;
	lengths: Uint8Array;
	minimum: number;
	lookupType: number;
	sequence: boolean;
	sparse: boolean;
	multiplicands: Float32Array;
	/** Not present in sparse codebooks */
	codewords: Uint32Array | null;
	fast: Int16Array;
	sortedCodewords: Uint32Array | null;
	sortedValues: Int32Array;
	sortedEntries: number;
}

interface Floor {
	partitionClasses: number[];
	classDimensions: number[];
	classSubclasses: number[];
	classMasterbooks: number[];
	subclassBooks: number[][];
	x: number[];
	sortedOrder: number[];
	neighbors: [number, number][];
	multiplier: number;
}

interface Residue {
	type: number;
	begin: number;
	end: number;
	partSize: number;
	classbook: number;
	/** Classifications for each value of the class book */
	classdata: Uint8Array;
	/** 8 books for each classification */
	books: Int16Array;
}

interface Mapping {
	coupling: [magnitude: number, angle: number][];
	mux: number[];
	submaps: { floor: number; residue: number }[];
}

interface Block {
	size: number;
	a: Float32Array;
	b: Float32Array;
	c: Float32Array;
	window: Float32Array;
	bitReverse: Uint16Array;
}

interface CRCScan {
	/** Expected CRC if match */
	goal: number;
	bytesLeft: number;
	crc: number;
	bytesDone: number;
	sampleLoc: number;
}

function createBlock(n: number): Block {
	const n2 = n >> 1, n4 = n >> 2, n8 = n >> 3;
	const block = { size: n, a: new Float32Array(n2), b: new Float32Array(n2), c: new Float32Array(n4), window: new Float32Array(n2), bitReverse: new Uint16Array(n8) };
	for(let k = 0; k < n4; k++) {
		const angle = f(4 * k * PI) / n, angle2 = f((2 * k + 1) * PI) / n / 2;
		block.a[2 * k] = Math.cos(angle);
		block.a[2 * k + 1] = -Math.sin(angle);
		block.b[2 * k] = f(Math.cos(angle2)) * 0.5;
		block.b[2 * k + 1] = f(Math.sin(angle2)) * 0.5;
	}
	for(let k = 0; k < n8; k++) {
		const angle = f(2 * (2 * k + 1) * PI) / n;
		block.c[2 * k] = Math.cos(angle);
		block.c[2 * k + 1] = -Math.sin(angle);
	}
	for(let i = 0; i < n2; i++) {
		const s = f(Math.sin((i + 0.5) / n2 * 0.5 * PI));
		block.window[i] = Math.sin(0.5 * PI * f(s * s));
	}
	const ld = ilog(n) - 1;
	for(let i = 0; i < n8; i++) block.bitReverse[i] = (bitReverse(i) >>> (32 - ld + 3)) << 2;
	return block;
}

/** Assigns the Huffman codes. The values are only stored for sparse codebooks. */
function computeCodewords(c: Codebook, lengths: Uint8Array, values: Uint32Array): boolean {
	const codewords = c.codewords!, available = new Uint32Array(33);
	let count = 0;
	const addEntry = (code: number, symbol: number): void => {
		if(!c.sparse) {
			codewords[symbol] = code;
		} else {
			codewords[count] = code;
			c.lengths[count] = lengths[symbol];
			values[count++] = symbol;
		}
	};
	const first = lengths.findIndex(len => len < NO_CODE);
	if(first < 0) return true;
	addEntry(0, first);
	for(let i = 1; i <= lengths[first]; i++) available[i] = 2 ** (32 - i);
	for(let i = first + 1; i < c.entries; i++) {
		const len = lengths[i];
		if(len === NO_CODE) continue;
		// Find the lowest available leaf
		let z = len;
		while(z > 0 && !available[z]) z--;
		if(z === 0) return false;
		const res = available[z];
		available[z] = 0;
		addEntry(bitReverse(res), i);
		// Propagate availability up the tree
		for(let y = len; y > z; y--) available[y] = res + 2 ** (32 - y);
	}
	return true;
}

/** Returns the index of the last code that is not greater than the given one. */
function searchCode(c: Codebook, code: number): number {
	const sorted = c.sortedCodewords!;
	let x = 0;
	for(let n = c.sortedEntries; n > 1;) {
		const half = n >> 1;
		if(sorted[x + half] <= code) {
			x += half;
			n -= half;
		} else {
			n = half;
		}
	}
	return x;
}

function computeSortedHuffman(c: Codebook, lengths: Uint8Array, values: Uint32Array): void {
	// Short codes are found in the fast table
	const include = (len: number): boolean => c.sparse || (len !== NO_CODE && len > FAST_HUFFMAN_LENGTH);
	const codewords = c.codewords!, count = c.sparse ? c.sortedEntries : c.entries;
	const sorted = c.sortedCodewords = new Uint32Array(c.sortedEntries);
	for(let i = 0, k = 0; i < count; i++) {
		if(include(lengths[i])) sorted[k++] = bitReverse(codewords[i]);
	}
	sorted.sort();
	c.sortedValues = new Int32Array(c.sortedEntries);
	for(let i = 0; i < count; i++) {
		const len = c.sparse ? lengths[values[i]] : lengths[i];
		if(!include(len)) continue;
		const x = searchCode(c, bitReverse(codewords[i]));
		if(c.sparse) {
			c.sortedValues[x] = values[i];
			c.lengths[x] = len;
		} else {
			c.sortedValues[x] = i;
		}
	}
}

/** This table finds all symbols whose length is <= FAST_HUFFMAN_LENGTH. */
function computeFastHuffman(c: Codebook): void {
	c.fast.fill(-1);
	const count = Math.min(c.sparse ? c.sortedEntries : c.entries, 32767);
	for(let i = 0; i < count; i++) {
		const len = c.lengths[i];
		if(len > FAST_HUFFMAN_LENGTH) continue;
		for(let z = c.sparse ? bitReverse(c.sortedCodewords![i]) : c.codewords![i]; z < FAST_HUFFMAN_SIZE; z += 1 << len) c.fast[z] = i;
	}
}

function unpackFloat(x: number): number {
	const mantissa = x & 0x1FFFFF, exp = (x >>> 21) & 0x3FF;
	return f((x < 0 ? -mantissa : mantissa) * 2 ** (exp - 788));
}

function lookup1Values(entries: number, dim: number): number {
	let r = Math.floor(Math.exp(Math.log(entries) / dim));
	if(Math.floor((r + 1) ** dim) <= entries) r++;
	return (r + 1) ** dim <= entries || Math.floor(r ** dim) > entries ? -1 : r;
}

/** Butterflies of the third step of the inverse MDCT; every group of four processes eight values. */
function mdctStep3(count: number, e: Float32Array, pos: number, offset: number, a: Float32Array, aStep: number): void {
	for(let i = count, p = pos, q = pos + offset, k = 0; i > 0; i--, p -= 2, q -= 2, k += aStep) {
		const a0 = a[k], a1 = a[k + 1];
		const p0 = e[p], p1 = e[p - 1], q0 = e[q], q1 = e[q - 1];
		const d0 = f(p0 - q0), d1 = f(p1 - q1);
		e[p] = p0 + q0;
		e[p - 1] = p1 + q1;
		e[q] = f(d0 * a0) - f(d1 * a1);
		e[q - 1] = f(d1 * a0) + f(d0 * a1);
	}
}

function mdctIter54(e: Float32Array, z: number): void {
	const z0 = e[z], z1 = e[z - 1], z2 = e[z - 2], z3 = e[z - 3], z4 = e[z - 4], z5 = e[z - 5], z6 = e[z - 6], z7 = e[z - 7];
	const k00 = f(z0 - z4), y0 = f(z0 + z4), y2 = f(z2 + z6), k22 = f(z2 - z6);
	e[z] = y0 + y2;
	e[z - 2] = y0 - y2;
	const k33 = f(z3 - z7);
	e[z - 4] = k00 + k33;
	e[z - 6] = k00 - k33;
	const k11 = f(z1 - z5), y1 = f(z1 + z5), y3 = f(z3 + z7);
	e[z - 1] = y1 + y3;
	e[z - 3] = y1 - y3;
	e[z - 5] = k11 - k22;
	e[z - 7] = k11 + k22;
}

/** The last three iterations of the third step are done together. */
function mdctLd654(count: number, e: Float32Array, pos: number, a: Float32Array, n: number): void {
	const a2 = a[n >> 3];
	for(let z = pos; z > pos - 16 * count; z -= 16) {
		for(let i = 0; i < 8; i++) {
			const x = e[z - i], y = e[z - 8 - i];
			e[z - i] = x + y;
			tmp[i] = x - y;
		}
		e[z - 8] = tmp[0];
		e[z - 9] = tmp[1];
		e[z - 10] = f(tmp[2] + tmp[3]) * a2;
		e[z - 11] = f(tmp[3] - tmp[2]) * a2;
		e[z - 12] = tmp[5];
		e[z - 13] = -tmp[4];
		e[z - 14] = f(tmp[7] - tmp[6]) * a2;
		e[z - 15] = f(tmp[6] + tmp[7]) * -a2;
		mdctIter54(e, z);
		mdctIter54(e, z - 8);
	}
}
const tmp = new Float32Array(8);

/** IMDCT algorithm from "The use of multirate filter banks for coding of high quality digital audio" */
function inverseMDCT(u: Float32Array, v: Float32Array, block: Block): void {
	const { size: n, a, b, c, bitReverse: bitrev } = block;
	const n2 = n >> 1, n4 = n >> 2, n8 = n >> 3;

	// Copy and reflect spectral data, step 0
	let d = n2 - 2, aa = 0;
	for(let e = 0; e !== n2; d -= 2, aa += 2, e += 4) {
		v[d + 1] = f(u[e] * a[aa]) - f(u[e + 2] * a[aa + 1]);
		v[d] = f(u[e] * a[aa + 1]) + f(u[e + 2] * a[aa]);
	}
	for(let e = n2 - 3; d >= 0; d -= 2, aa += 2, e -= 4) {
		v[d + 1] = f(-u[e + 2] * a[aa]) - f(-u[e] * a[aa + 1]);
		v[d] = f(-u[e + 2] * a[aa + 1]) + f(-u[e] * a[aa]);
	}

	// Step 2
	for(let i = 0, k = n2 - 4; i < n4; i += 2, k -= 4) {
		const x0 = v[n4 + i], x1 = v[n4 + i + 1], y0 = v[i], y1 = v[i + 1];
		const d1 = f(x1 - y1), d0 = f(x0 - y0);
		u[n4 + i + 1] = x1 + y1;
		u[n4 + i] = x0 + y0;
		u[i + 1] = f(d1 * a[k]) - f(d0 * a[k + 1]);
		u[i] = f(d0 * a[k]) + f(d1 * a[k + 1]);
	}

	// Step 3
	const ld = ilog(n) - 1;
	for(let i = 0; i < 2; i++) mdctStep3(n >> 4, u, n2 - 1 - n4 * i, -(n >> 3), a, 8);
	for(let i = 0; i < 4; i++) mdctStep3(n >> 5, u, n2 - 1 - n8 * i, -(n >> 4), a, 16);
	let l = 2;
	for(; l < (ld - 3) >> 1; l++) {
		const k0 = n >> (l + 2);
		for(let i = 0; i < 1 << (l + 1); i++) mdctStep3(n >> (l + 4), u, n2 - 1 - k0 * i, -(k0 >> 1), a, 1 << (l + 3));
	}
	for(; l < ld - 6; l++) {
		const k0 = n >> (l + 2), k1 = 1 << (l + 3);
		for(let r = n >> (l + 6), pos = n2 - 1, start = 0; r > 0; r--, pos -= 8, start += k1 * 4) {
			for(let i = 0; i < 4; i++) {
				const a0 = a[start + k1 * i], a1 = a[start + k1 * i + 1];
				for(let j = 1 << (l + 1), p = pos - 2 * i, q = p - (k0 >> 1); j > 0; j--, p -= k0, q -= k0) {
					const p0 = u[p], p1 = u[p - 1], q0 = u[q], q1 = u[q - 1];
					const d0 = f(p0 - q0), d1 = f(p1 - q1);
					u[p] = p0 + q0;
					u[p - 1] = p1 + q1;
					u[q] = f(d0 * a0) - f(d1 * a1);
					u[q - 1] = f(d1 * a0) + f(d0 * a1);
				}
			}
		}
	}
	mdctLd654(n >> 5, u, n2 - 1, a, n);

	// Steps 4, 5 and 6
	for(let i = 0, d0 = n4 - 2, d1 = n2 - 2; d0 >= 0; i++, d0 -= 2, d1 -= 2) {
		const k4 = bitrev[i];
		v[d1 + 1] = u[k4];
		v[d1] = u[k4 + 1];
		v[d0 + 1] = u[k4 + 2];
		v[d0] = u[k4 + 3];
	}

	// Step 7
	for(let p = 0, e = n2 - 2; p < e; p += 2, e -= 2) {
		const c0 = c[p], c1 = c[p + 1], x0 = v[p], x1 = v[p + 1], y0 = v[e], y1 = v[e + 1];
		const a02 = f(x0 - y0), a11 = f(x1 + y1);
		const b0 = f(f(c1 * a02) + f(c0 * a11)), b1 = f(f(c1 * a11) - f(c0 * a02));
		const b2 = f(x0 + y0), b3 = f(x1 - y1);
		v[p] = b2 + b0;
		v[p + 1] = b3 + b1;
		v[e] = b2 - b0;
		v[e + 1] = b1 - b3;
	}

	// Step 8
	for(let i = 0, e = n2 - 2; e >= 0; i++, e -= 2) {
		const x0 = v[e], x1 = v[e + 1], b0 = b[e], b1 = b[e + 1];
		const p1 = f(f(x0 * b1) - f(x1 * b0)), p0 = f(f(-x0 * b0) - f(x1 * b1));
		u[i] = p1;
		u[n2 - 1 - i] = -p1;
		u[n2 + i] = p0;
		u[n - 1 - i] = p0;
	}
}

function drawLine(out: Float32Array, x0: number, y0: number, x1: number, y1: number, n: number): void {
	const dy = y1 - y0, adx = x1 - x0, base = Math.trunc(dy / adx), sy = base + (dy < 0 ? -1 : 1);
	const ady = Math.abs(dy) - Math.abs(base) * adx;
	x1 = Math.min(x1, n);
	for(let x = x0, y = y0, err = 0; x < x1; x++) {
		out[x] *= INVERSE_DB[y & 255];
		err += ady;
		if(err >= adx) {
			err -= adx;
			y += sy;
		} else {
			y += base;
		}
	}
}

/** Decodes an Ogg Vorbis stream packet by packet. */
export class VorbisDecoder {
	channels = 0;
	sampleRate = 0;
	/** Error of the last decoded frame, one of {@link VorbisError}. The decoder may continue after an error. */
	error: number = VorbisError.None;
	/** Output of the last decoded frame for each channel, starting at {@link outputStart}. */
	readonly outputs: Float32Array[] = [];
	outputStart = 0;

	private data: Uint8Array;
	private pos = 0;
	private eof = false;

	private readonly codebooks: Codebook[] = [];
	private readonly floors: Floor[] = [];
	private readonly residues: Residue[] = [];
	private readonly mappings: Mapping[] = [];
	private readonly modes: { block: number; mapping: number }[] = [];
	private blocks: Block[] = [];
	private readonly previousWindow: Float32Array[] = [];
	private readonly finalY: Int16Array[] = [];
	private mdctBuffer = new Float32Array(0);
	private previousLength = 0;

	private currentLoc = 0;
	private currentLocValid = false;
	private firstDecode = true;
	private discardSamples = 0;

	private segments: Uint8Array = new Uint8Array(0);
	private pageFlag = 0;
	private bytesInSeg = 0;
	private nextSeg = 0;
	/** Set on the last segment of a packet */
	private lastSeg = false;
	private lastSegWhich = 0;
	private endSegWithKnownLoc = -2;
	private knownLoc = 0;
	private acc = 0;
	private validBits = 0;

	/** Active CRC tests, or null if not searching for the next page */
	private scans: CRCScan[] | null = null;

	private constructor(data: Uint8Array) {
		this.data = data;
	}

	/** Reads the headers. Returns null if they are not valid or not complete. */
	static open(data: Uint8Array): VorbisDecoder | null {
		const decoder = new VorbisDecoder(data);
		try {
			decoder.readHeaders();
		} catch(e) {
			if(e instanceof SetupError) return null;
			throw e;
		}
		return decoder;
	}

	/** Number of bytes that have been read */
	get position(): number { return this.pos; }
	get atEnd(): boolean { return this.pos >= this.data.length; }
	/** Continues to read from the start of other data. */
	setData(data: Uint8Array): void {
		this.data = data;
		this.pos = 0;
	}

	private fail(error: number): false {
		this.error = error;
		return false;
	}

	private get8(): number {
		if(this.pos >= this.data.length) {
			this.eof = true;
			return 0;
		}
		return this.data[this.pos++];
	}
	private get32(): number {
		const x = this.get8() | (this.get8() << 8) | (this.get8() << 16);
		return (x | (this.get8() << 24)) >>> 0;
	}
	private skip(n: number): void {
		this.pos += n;
		if(this.pos >= this.data.length) this.eof = true;
	}

	private startPageNoCapturePattern(): boolean {
		if(this.get8() !== 0) return this.fail(VorbisError.InvalidStreamStructureVersion);
		this.pageFlag = this.get8();
		const loc = this.get32() + this.get32() * 0x100000000;
		if(loc >= 2 ** 50) return this.fail(VorbisError.InvalidGranulePos);
		this.get32(); // Stream serial number
		this.get32(); // Page sequence number
		this.get32(); // CRC32
		const count = this.get8();
		if(this.pos + count > this.data.length) {
			this.eof = true;
			this.segments = new Uint8Array(count);
			return this.fail(VorbisError.UnexpectedEOF);
		}
		this.segments = this.data.slice(this.pos, this.pos += count);
		// Determine which packet is the last one that will complete
		this.endSegWithKnownLoc = -2;
		for(let i = count - 1; i >= 0; i--) {
			if(this.segments[i] < 255) {
				this.endSegWithKnownLoc = i;
				this.knownLoc = loc;
				break;
			}
		}
		this.nextSeg = 0;
		return true;
	}
	private startPage(): boolean {
		if(this.get8() !== 0x4F || this.get8() !== 0x67 || this.get8() !== 0x67 || this.get8() !== 0x53) return this.fail(VorbisError.MissingCapturePattern);
		return this.startPageNoCapturePattern();
	}
	private startPacket(): boolean {
		while(this.nextSeg === -1) {
			if(!this.startPage()) return false;
			if(this.pageFlag & PAGE_CONTINUED) return this.fail(VorbisError.ContinuedPacketFlagInvalid);
		}
		this.lastSeg = false;
		this.validBits = this.bytesInSeg = 0;
		return true;
	}
	private maybeStartPacket(): boolean {
		if(this.nextSeg === -1) {
			const x = this.get8();
			if(this.eof) return false; // EOF at page boundary is not an error!
			if(x !== 0x4F || this.get8() !== 0x67 || this.get8() !== 0x67 || this.get8() !== 0x53) return this.fail(VorbisError.MissingCapturePattern);
			if(!this.startPageNoCapturePattern()) return false;
			if(this.pageFlag & PAGE_CONTINUED) {
				// Set up enough state that this packet can be read during recovery
				this.lastSeg = false;
				this.bytesInSeg = 0;
				return this.fail(VorbisError.ContinuedPacketFlagInvalid);
			}
		}
		return this.startPacket();
	}
	private nextSegment(): number {
		if(this.lastSeg) return 0;
		if(this.nextSeg === -1) {
			this.lastSegWhich = this.segments.length - 1; // In case startPage fails
			if(!this.startPage()) {
				this.lastSeg = true;
				return 0;
			}
			if(!(this.pageFlag & PAGE_CONTINUED)) {
				this.fail(VorbisError.ContinuedPacketFlagInvalid);
				return 0;
			}
		}
		const len = this.segments[this.nextSeg++] ?? 0;
		if(len < 255) {
			this.lastSeg = true;
			this.lastSegWhich = this.nextSeg - 1;
		}
		if(this.nextSeg >= this.segments.length) this.nextSeg = -1;
		this.bytesInSeg = len;
		return len;
	}

	private get8PacketRaw(): number {
		if(!this.bytesInSeg && (this.lastSeg || !this.nextSegment())) return EOP;
		this.bytesInSeg--;
		return this.get8();
	}
	private get8Packet(): number {
		const x = this.get8PacketRaw();
		this.validBits = 0;
		return x;
	}
	private get32Packet(): number {
		let x = 0;
		for(let sh = 0; sh < 32; sh += 8) x |= this.get8Packet() << sh;
		return x;
	}
	private get packetEnded(): boolean { return this.lastSeg && !this.bytesInSeg; }

	private getBits(n: number): number {
		if(this.validBits < 0) return 0;
		if(this.validBits < n) {
			if(n > 24) {
				const z = this.getBits(24);
				return (z + (this.getBits(n - 24) << 24)) | 0;
			}
			if(this.validBits === 0) this.acc = 0;
			while(this.validBits < n) {
				const p = this.get8PacketRaw();
				if(p === EOP) {
					this.validBits = INVALID_BITS;
					return 0;
				}
				this.acc += p << this.validBits;
				this.validBits += 8;
			}
		}
		const z = this.acc & ((1 << n) - 1);
		this.acc >>>= n;
		this.validBits -= n;
		return z;
	}

	/** Reads as many bits as possible without going past the end of the packet. */
	private prepHuffman(): void {
		if(this.validBits > 24) return;
		if(this.validBits === 0) this.acc = 0;
		do {
			if(this.packetEnded) return;
			const z = this.get8PacketRaw();
			if(z === EOP) return;
			this.acc = (this.acc + (z << this.validBits)) | 0;
			this.validBits += 8;
		} while(this.validBits <= 24);
	}

	/** Returns a symbol or -1. The symbols of sparse codebooks are indices in the sorted values. */
	private decodeRaw(c: Codebook): number {
		if(this.validBits < FAST_HUFFMAN_LENGTH) this.prepHuffman();
		const symbol = c.fast[this.acc & FAST_HUFFMAN_MASK];
		if(symbol >= 0) {
			const len = c.lengths[symbol];
			this.acc >>>= len;
			this.validBits -= len;
			if(this.validBits < 0) {
				this.validBits = 0;
				return -1;
			}
			return symbol;
		}
		return this.decodeSlow(c);
	}
	private decodeSlow(c: Codebook): number {
		this.prepHuffman();
		if(c.codewords === null && c.sortedCodewords === null) return -1;
		let symbol = -1;
		if(c.entries > 8 ? c.sortedCodewords !== null : c.codewords === null) {
			symbol = searchCode(c, bitReverse(this.acc));
			if(!c.sparse) symbol = c.sortedValues[symbol];
		} else {
			for(let i = 0; i < c.entries; i++) {
				if(c.lengths[i] !== NO_CODE && ((c.codewords![i] ^ this.acc) & (2 ** c.lengths[i] - 1)) === 0) {
					symbol = i;
					break;
				}
			}
			if(symbol < 0) this.fail(VorbisError.InvalidStream);
		}
		if(symbol >= 0 && this.validBits >= c.lengths[symbol]) {
			this.acc >>>= c.lengths[symbol];
			this.validBits -= c.lengths[symbol];
			return symbol;
		}
		this.validBits = 0;
		return -1;
	}
	private decodeScalar(c: Codebook): number {
		const symbol = this.decodeRaw(c);
		return c.sparse && symbol >= 0 ? c.sortedValues[symbol] : symbol;
	}
	/** Returns the position of the vector in the multiplicands or -1. */
	private decodeVector(c: Codebook): number {
		// Type 0 is only legal in a scalar context
		if(c.lookupType === 0) {
			this.fail(VorbisError.InvalidStream);
			return -1;
		}
		const symbol = this.decodeRaw(c);
		if(symbol >= 0) return symbol * c.dimensions;
		if(!this.packetEnded) this.fail(VorbisError.InvalidStream);
		return -1;
	}

	private expectPacket(type: number): void {
		check(this.get8Packet() === type);
		for(const c of 'vorbis') check((this.get8Packet() & 0xFF) === c.charCodeAt(0));
	}

	private readHeaders(): void {
		// First page, first packet
		check(this.startPage() && (this.pageFlag & (PAGE_FIRST | PAGE_LAST | PAGE_CONTINUED)) === PAGE_FIRST);
		check(this.segments.length === 1 && this.segments[0] === 30);
		check(this.get8() === 1);
		for(const c of 'vorbis') check(this.get8() === c.charCodeAt(0));
		check(this.get32() === 0);
		this.channels = this.get8();
		check(this.channels >= 1 && this.channels <= MAX_CHANNELS);
		this.sampleRate = this.get32();
		check(this.sampleRate !== 0);
		for(let i = 0; i < 3; i++) this.get32(); // Bit rates
		const blockSizes = this.get8(), log0 = blockSizes & 15, log1 = blockSizes >> 4;
		check(log0 >= 8 && log1 <= 13 && log0 <= log1);
		check((this.get8() & 1) !== 0);

		// Second packet: comments
		check(this.startPage() && this.startPacket() && this.nextSegment() !== 0);
		this.expectPacket(3);
		const skipString = (): void => {
			const len = this.get32Packet();
			check(len >= 0 && len !== 0x7FFFFFFF);
			for(let i = 0; i < len && !(this.get8Packet() === EOP && this.packetEnded); i++);
		};
		skipString();
		for(let i = this.get32Packet(); i > 0; i--) skipString();
		check((this.get8Packet() & 1) !== 0);
		this.skip(this.bytesInSeg);
		this.bytesInSeg = 0;
		for(let len = 1; len;) {
			len = this.nextSegment();
			this.skip(len);
			this.bytesInSeg = 0;
		}

		// Third packet: setup
		check(this.startPacket() && this.isWholePacketPresent());
		this.expectPacket(5);
		const numCodebooks = this.getBits(8) + 1;
		check(this.validBits >= 0);
		for(let i = 0; i < numCodebooks; i++) this.codebooks.push(this.readCodebook());
		// Time domain transfers (not used)
		for(let i = this.getBits(6); i >= 0; i--) check(this.getBits(16) === 0);
		const numFloors = this.getBits(6) + 1;
		check(this.validBits >= 0);
		for(let i = 0; i < numFloors; i++) this.floors.push(this.readFloor());
		const numResidues = this.getBits(6) + 1;
		check(this.validBits >= 0);
		for(let i = 0; i < numResidues; i++) this.residues.push(this.readResidue((1 << log1) * this.channels));
		const numMappings = this.getBits(6) + 1;
		check(this.validBits >= 0);
		for(let i = 0; i < numMappings; i++) this.mappings.push(this.readMapping());
		const numModes = this.getBits(6) + 1;
		for(let i = 0; i < numModes; i++) {
			const block = this.getBits(1), windowType = this.getBits(16), transformType = this.getBits(16), mapping = this.getBits(8);
			check(this.validBits >= 0 && windowType === 0 && transformType === 0 && mapping < numMappings);
			this.modes.push({ block, mapping });
		}
		while(this.get8PacketRaw() !== EOP);

		const maxValues = Math.max(...this.floors.map(floor => floor.x.length));
		for(let i = 0; i < this.channels; i++) {
			this.outputs.push(new Float32Array(1 << log1));
			this.previousWindow.push(new Float32Array(1 << (log1 - 1)));
			this.finalY.push(new Int16Array(maxValues));
		}
		this.mdctBuffer = new Float32Array(1 << (log1 - 1));
		this.blocks = [createBlock(1 << log0), createBlock(1 << log1)];
		this.error = VorbisError.None;
	}

	private readCodebook(): Codebook {
		check(this.getBits(8) === 0x42 && this.getBits(8) === 0x43 && this.getBits(8) === 0x56);
		const dimensions = this.getBits(16), entries = this.getBits(24);
		const ordered = this.getBits(1) !== 0;
		let sparse = !ordered && this.getBits(1) !== 0;
		check(entries !== 0 && dimensions !== 0 && Math.trunc(CODEBOOK_LIMIT / entries) >= dimensions && this.validBits >= 0);

		const lengths = new Uint8Array(entries);
		let total = 0;
		if(ordered) {
			for(let entry = 0, length = this.getBits(5) + 1; entry < entries; length++) {
				const n = this.getBits(ilog(entries - entry));
				check(this.validBits >= 0 && length < 32 && entry + n <= entries);
				lengths.fill(length, entry, entry += n);
			}
		} else {
			for(let i = 0; i < entries; i++) {
				const present = !sparse || this.getBits(1);
				check(this.validBits >= 0);
				if(present) {
					lengths[i] = this.getBits(5) + 1;
					check(lengths[i] !== 32);
					total++;
				} else {
					lengths[i] = NO_CODE;
				}
			}
		}
		if(sparse && total >= entries >> 2) sparse = false;

		const sortedEntries = sparse ? total : lengths.reduce((n, len) => n + (len > FAST_HUFFMAN_LENGTH && len !== NO_CODE ? 1 : 0), 0);
		const c: Codebook = {
			dimensions, entries, sparse, sortedEntries, minimum: 0, lookupType: 0, sequence: false, multiplicands: new Float32Array(0),
			lengths: sparse ? new Uint8Array(sortedEntries) : lengths,
			codewords: new Uint32Array(sparse ? sortedEntries : entries), sortedCodewords: null, sortedValues: new Int32Array(0),
			fast: new Int16Array(FAST_HUFFMAN_SIZE),
		};
		const values = new Uint32Array(sparse ? sortedEntries : 0);
		check(computeCodewords(c, lengths, values));
		if(sortedEntries) computeSortedHuffman(c, lengths, values);
		if(sparse) c.codewords = null;
		computeFastHuffman(c);

		c.lookupType = this.getBits(4);
		check(c.lookupType <= 2);
		if(c.lookupType === 0) return c;
		c.minimum = unpackFloat(this.getBits(32));
		const delta = unpackFloat(this.getBits(32)), valueBits = this.getBits(4) + 1;
		c.sequence = this.getBits(1) !== 0;
		const lookupValues = c.lookupType === 1 ? lookup1Values(entries, dimensions) : entries * dimensions;
		check(lookupValues > 0);
		const mults = new Uint16Array(lookupValues);
		for(let i = 0; i < lookupValues; i++) {
			mults[i] = this.getBits(valueBits);
			check(this.validBits >= 0);
		}
		let last = 0;
		const getValue = (mult: number): number => {
			const value = f(f(f(mult * delta) + c.minimum) + last);
			if(c.sequence) last = value;
			return value;
		};
		if(c.lookupType === 2) {
			c.multiplicands = Float32Array.from(mults, getValue);
			return c;
		}
		// Expand the values to avoid divisions while decoding
		const count = sparse ? sortedEntries : entries;
		c.multiplicands = new Float32Array(count * dimensions);
		for(let i = 0; i < count; i++) {
			const z = sparse ? c.sortedValues[i] : i;
			for(let k = 0, div = 1; k < dimensions; k++) {
				c.multiplicands[i * dimensions + k] = getValue(mults[Math.trunc(z / div) % lookupValues]);
				if(k + 1 < dimensions) {
					check(div <= Math.trunc(0xFFFFFFFF / lookupValues));
					div *= lookupValues;
				}
			}
		}
		if(count) c.lookupType = 2;
		return c;
	}

	private readFloor(): Floor {
		check(this.getBits(16) === 1); // Floor type 0 is not supported
		const partitionClasses = Array.from({ length: this.getBits(5) }, () => this.getBits(4));
		const floor: Floor = { partitionClasses, classDimensions: [], classSubclasses: [], classMasterbooks: [], subclassBooks: [], x: [], sortedOrder: [], neighbors: [], multiplier: 0 };
		for(let i = Math.max(-1, ...partitionClasses); i >= 0; i--) {
			floor.classDimensions.push(this.getBits(3) + 1);
			const subclasses = this.getBits(2);
			floor.classSubclasses.push(subclasses);
			check(this.validBits >= 0);
			const masterbook = subclasses ? this.getBits(8) : 0;
			check(masterbook < this.codebooks.length);
			floor.classMasterbooks.push(masterbook);
			floor.subclassBooks.push(Array.from({ length: 1 << subclasses }, () => {
				const book = this.getBits(8) - 1;
				check(book < this.codebooks.length);
				return book;
			}));
		}
		floor.multiplier = this.getBits(2) + 1;
		const rangeBits = this.getBits(4), x = floor.x;
		x.push(0, 1 << rangeBits);
		for(const c of partitionClasses) {
			for(let k = 0; k < floor.classDimensions[c]; k++) x.push(this.getBits(rangeBits));
		}
		check(new Set(x).size === x.length);
		floor.sortedOrder = x.map((_, i) => i).sort((a, b) => x[a] - x[b]);
		floor.neighbors = x.map((value, i) => {
			let low = 0, high = 0;
			for(let k = 0, lowX = -1, highX = 65536; k < i; k++) {
				if(x[k] > lowX && x[k] < value) lowX = x[low = k];
				if(x[k] < highX && x[k] > value) highX = x[high = k];
			}
			return [low, high];
		});
		return floor;
	}

	private readResidue(maxVector: number): Residue {
		const type = this.getBits(16);
		check(type <= 2);
		const begin = this.getBits(24), end = this.getBits(24);
		check(end >= begin && end <= maxVector);
		const partSize = this.getBits(24) + 1;
		check(partSize <= maxVector);
		const classifications = this.getBits(6) + 1, classbook = this.getBits(8);
		check(this.validBits >= 0 && classbook < this.codebooks.length);
		const cascade = Array.from({ length: classifications }, () => {
			const low = this.getBits(3);
			return low + (this.getBits(1) ? this.getBits(5) * 8 : 0);
		});
		check(this.validBits >= 0);
		const books = Int16Array.from({ length: classifications * 8 }, (_, i) => {
			if(!(cascade[i >> 3] & (1 << (i & 7)))) return -1;
			const book = this.getBits(8);
			check(this.validBits >= 0 && book < this.codebooks.length);
			return book;
		});
		const { entries, dimensions } = this.codebooks[classbook];
		const classdata = new Uint8Array(entries * dimensions);
		for(let i = 0; i < entries; i++) {
			for(let k = dimensions - 1, value = i; k >= 0; k--, value = Math.trunc(value / classifications)) classdata[i * dimensions + k] = value % classifications;
		}
		return { type, begin, end, partSize, classbook, classdata, books };
	}

	private readMapping(): Mapping {
		check(this.getBits(16) === 0);
		const channels = this.channels, numSubmaps = this.getBits(1) ? this.getBits(4) + 1 : 1;
		const mapping: Mapping = { coupling: [], mux: new Array<number>(channels).fill(0), submaps: [] };
		if(this.getBits(1)) {
			const steps = this.getBits(8) + 1, bits = ilog(channels - 1);
			check(steps <= channels);
			for(let i = 0; i < steps; i++) {
				const magnitude = this.getBits(bits), angle = this.getBits(bits);
				check(this.validBits >= 0 && magnitude < channels && angle < channels && magnitude !== angle);
				mapping.coupling.push([magnitude, angle]);
			}
		}
		check(this.getBits(2) === 0);
		if(numSubmaps > 1) {
			mapping.mux = mapping.mux.map(() => this.getBits(4));
			check(mapping.mux.every(mux => mux < numSubmaps));
		}
		for(let i = 0; i < numSubmaps; i++) {
			this.getBits(8); // Discard
			const floor = this.getBits(8), residue = this.getBits(8);
			check(floor < this.floors.length && residue < this.residues.length);
			mapping.submaps.push({ floor, residue });
		}
		return mapping;
	}

	private isWholePacketPresent(): boolean {
		const { data, segments } = this, end = data.length;
		let p = this.pos, s = this.nextSeg, first = true;
		if(s !== -1) {
			for(; s < segments.length; s++) {
				p += segments[s];
				if(segments[s] < 255) break;
			}
			// Either this continues, or it ends it...
			if(s >= segments.length) s = -1;
			if(p > end) return this.fail(VorbisError.NeedMoreData);
			first = false;
		}
		while(s === -1) {
			if(p + 26 >= end) return this.fail(VorbisError.NeedMoreData);
			if(data[p] !== 0x4F || data[p + 1] !== 0x67 || data[p + 2] !== 0x67 || data[p + 3] !== 0x53 || data[p + 4] !== 0) return this.fail(VorbisError.InvalidStream);
			// The first segment must NOT have the continued flag, later ones MUST.
			// If there is no previous length, this is a resync, so it can start in a continued packet, which will be dropped.
			const continued = (data[p + 5] & PAGE_CONTINUED) !== 0;
			if(first ? this.previousLength && continued : !continued) return this.fail(VorbisError.InvalidStream);
			const n = data[p + 26], q = p + 27;
			p = q + n;
			if(p > end) return this.fail(VorbisError.NeedMoreData);
			for(s = 0; s < n; s++) {
				p += data[q + s];
				if(data[q + s] < 255) break;
			}
			if(s === n) s = -1;
			if(p > end) return this.fail(VorbisError.NeedMoreData);
			first = false;
		}
		return true;
	}

	/** Returns false if the residue vectors cannot be decoded any further. */
	private decodePartition(residue: Residue, book: Codebook, buffers: readonly (Float32Array | null)[], ch: number, offset: number): boolean {
		const { partSize, type } = residue, { dimensions, multiplicands, minimum, sequence } = book;
		const target = buffers[ch]!;
		if(type === 0) {
			const step = Math.trunc(partSize / dimensions);
			for(let k = 0; k < step; k++) {
				const z = this.decodeVector(book), len = Math.min(partSize - offset - k, dimensions);
				if(z < 0) return false;
				for(let i = 0, last = 0; i < len; i++) {
					const value = f(multiplicands[z + i] + last);
					target[offset + k + i * step] += value;
					if(sequence) last = value;
				}
			}
			return true;
		}
		for(let k = 0; k < partSize; k += dimensions) {
			const z = this.decodeVector(book), len = Math.min(partSize - k, dimensions);
			if(z < 0) return false;
			for(let i = 0, last = 0; i < len; i++) {
				const value = f(multiplicands[z + i] + last);
				target[offset + k + i] += value;
				if(sequence) last = f(value + minimum);
			}
		}
		return true;
	}

	private decodeResidue(buffers: readonly (Float32Array | null)[], n: number, residue: Residue): void {
		const { codebooks } = this, { type, begin, end, partSize, classdata, books } = residue, ch = buffers.length;
		const classbook = codebooks[residue.classbook], classwords = classbook.dimensions;
		const size = type === 2 ? n * ch : n;
		const numParts = Math.trunc((Math.min(end, size) - Math.min(begin, size)) / partSize);
		const classes: number[][] = buffers.map(() => []);
		for(const buffer of buffers) buffer?.fill(0, 0, n);

		if(type === 2 && ch !== 1) {
			if(buffers.every(buffer => buffer === null)) return;
			for(let pass = 0; pass < 8; pass++) {
				for(let part = 0, set = 0; part < numParts; set++) {
					// Position in the virtual interleaved buffer
					let pos = begin + part * partSize;
					if(pass === 0) {
						const q = this.decodeScalar(classbook);
						if(q === EOP) return;
						classes[0].push(q * classwords);
					}
					for(let i = 0; i < classwords && part < numParts; i++, part++) {
						const b = books[classdata[classes[0][set] + i] * 8 + pass];
						if(b < 0) {
							pos = begin + (part + 1) * partSize;
							continue;
						}
						const { dimensions, multiplicands, sequence } = codebooks[b];
						// If this goes past the end of the buffers, stop short!
						for(let left = partSize, count = dimensions; left > 0; left -= count) {
							const z = this.decodeVector(codebooks[b]);
							if(z < 0) return;
							count = Math.min(count, n * ch - pos);
							let c = pos % ch, p = Math.trunc(pos / ch);
							for(let k = 0, last = 0; k < count; k++) {
								const value = f(multiplicands[z + k] + last);
								const buffer = buffers[c];
								if(buffer !== null) buffer[p] += value;
								if(++c === ch) {
									c = 0;
									p++;
								}
								if(sequence) last = value;
							}
							pos += count;
						}
					}
				}
			}
			return;
		}

		for(let pass = 0; pass < 8; pass++) {
			for(let part = 0, set = 0; part < numParts; set++) {
				if(pass === 0) {
					for(let j = 0; j < ch; j++) {
						if(buffers[j] === null) continue;
						const q = this.decodeScalar(classbook);
						if(q === EOP) return;
						classes[j].push(q * classwords);
					}
				}
				for(let i = 0; i < classwords && part < numParts; i++, part++) {
					for(let j = 0; j < ch; j++) {
						if(buffers[j] === null) continue;
						const b = books[classdata[classes[j][set] + i] * 8 + pass];
						if(b >= 0 && !this.decodePartition(residue, codebooks[b], buffers, j, begin + part * partSize)) return;
					}
				}
			}
		}
	}

	/** Returns false if the channel is silent. */
	private decodeFloor(floor: Floor, finalY: Int16Array): boolean {
		if(!this.getBits(1)) return false;
		const { codebooks } = this, { x } = floor;
		const range = [256, 128, 86, 64][floor.multiplier - 1];
		finalY[0] = this.getBits(ilog(range) - 1);
		finalY[1] = this.getBits(ilog(range) - 1);
		let offset = 2;
		for(const c of floor.partitionClasses) {
			const bits = floor.classSubclasses[c], books = floor.subclassBooks[c];
			let value = bits ? this.decodeScalar(codebooks[floor.classMasterbooks[c]]) : 0;
			for(let k = 0; k < floor.classDimensions[c]; k++) {
				const book = books[value & ((1 << bits) - 1)];
				value >>= bits;
				finalY[offset++] = book >= 0 ? this.decodeScalar(codebooks[book]) : 0;
			}
		}
		if(this.validBits === INVALID_BITS) return false;

		const used = new Uint8Array(x.length);
		used[0] = used[1] = 1;
		for(let i = 2; i < x.length; i++) {
			const [low, high] = floor.neighbors[i], dy = finalY[high] - finalY[low];
			const off = Math.trunc(Math.abs(dy) * (x[i] - x[low]) / (x[high] - x[low]));
			const pred = dy < 0 ? finalY[low] - off : finalY[low] + off;
			const value = finalY[i], highRoom = range - pred, lowRoom = pred;
			if(value) {
				used[low] = used[high] = used[i] = 1;
				if(value >= Math.min(highRoom, lowRoom) * 2) finalY[i] = highRoom > lowRoom ? value - lowRoom + pred : pred - value + highRoom - 1;
				else finalY[i] = value & 1 ? pred - ((value + 1) >> 1) : pred + (value >> 1);
			} else {
				finalY[i] = pred;
			}
		}
		for(let i = 0; i < x.length; i++) {
			if(!used[i]) finalY[i] = -1;
		}
		return true;
	}

	private applyFloor(floor: Floor, n2: number, target: Float32Array, finalY: Int16Array): void {
		let lx = 0, ly = finalY[0] * floor.multiplier;
		for(let q = 1; q < floor.x.length; q++) {
			const j = floor.sortedOrder[q];
			if(finalY[j] < 0) continue;
			const hx = floor.x[j], hy = finalY[j] * floor.multiplier;
			if(lx !== hx) drawLine(target, lx, ly, hx, hy, n2);
			lx = hx;
			ly = hy;
		}
		for(let i = lx; i < n2; i++) target[i] *= INVERSE_DB[ly & 255];
	}

	/** Returns the start of the output and the number of samples, or null if there was an error. */
	private decodePacket(): { left: number; count: number } | null {
		if(this.eof || !this.maybeStartPacket()) return null;
		if(this.getBits(1) !== 0) {
			this.fail(VorbisError.BadPacketType);
			return null;
		}
		const modeIndex = this.getBits(ilog(this.modes.length - 1));
		if(modeIndex >= this.modes.length) return null;
		const mode = this.modes[modeIndex], block = this.blocks[mode.block], n = block.size, n2 = n >> 1;
		const previous = mode.block ? this.getBits(1) : 0, next = mode.block ? this.getBits(1) : 0;

		// Windowing
		const size0 = this.blocks[0].size;
		let left = 0, right = n2, rightEnd = n;
		if(mode.block && !previous) left = (n - size0) >> 2;
		if(mode.block && !next) {
			right = (n * 3 - size0) >> 2;
			rightEnd = (n * 3 + size0) >> 2;
		}

		const { channels, outputs } = this, mapping = this.mappings[mode.mapping];
		const floors = mapping.mux.map(mux => this.floors[mapping.submaps[mux].floor]);
		const silent = floors.map((floor, i) => !this.decodeFloor(floor, this.finalY[i]));
		// Re-enable coupled channels if necessary
		const noResidue = silent.slice();
		for(const [magnitude, angle] of mapping.coupling) {
			if(!noResidue[magnitude] || !noResidue[angle]) noResidue[magnitude] = noResidue[angle] = false;
		}
		mapping.submaps.forEach((submap, i) => {
			const buffers: (Float32Array | null)[] = [];
			for(let j = 0; j < channels; j++) {
				if(mapping.mux[j] === i) buffers.push(noResidue[j] ? null : outputs[j]);
			}
			this.decodeResidue(buffers, n2, this.residues[submap.residue]);
		});

		// Inverse coupling
		for(let i = mapping.coupling.length - 1; i >= 0; i--) {
			const m = outputs[mapping.coupling[i][0]], a = outputs[mapping.coupling[i][1]];
			for(let j = 0; j < n2; j++) {
				const mag = m[j], ang = a[j];
				if(ang > 0) {
					a[j] = mag > 0 ? mag - ang : mag + ang;
				} else {
					m[j] = mag > 0 ? mag + ang : mag - ang;
					a[j] = mag;
				}
			}
		}

		for(let i = 0; i < channels; i++) {
			if(silent[i]) outputs[i].fill(0, 0, n2);
			else this.applyFloor(floors[i], n2, outputs[i], this.finalY[i]);
			inverseMDCT(outputs[i], this.mdctBuffer, block);
		}
		// This shouldn't be necessary, unless there was an error
		while(this.get8PacketRaw() !== EOP);

		if(this.firstDecode) {
			// Assume that the first non-discarded sample is sample 0
			this.currentLoc = -n2;
			this.discardSamples = n - rightEnd;
			this.currentLocValid = true;
			this.firstDecode = false;
		} else if(this.discardSamples) {
			const discard = Math.min(this.discardSamples, right - left);
			this.discardSamples -= discard;
			left += discard;
		}

		// Check if there is information about the sample position of this packet
		if(this.lastSegWhich === this.endSegWithKnownLoc) {
			// If this is the last page, the length of the (probably) short final frame can be derived.
			if(this.currentLocValid && this.pageFlag & PAGE_LAST && this.knownLoc < this.currentLoc + (rightEnd - left)) {
				let len = 0;
				if(this.previousLength >= 0) {
					if(this.knownLoc >= this.currentLoc) len = this.knownLoc - this.currentLoc;
					len = Math.min(len + left, rightEnd);
					this.currentLoc += len;
				}
				return { left, count: this.finishFrame(len, left, right) };
			}
			// Guess that the granule position refers to the _middle_ of the last frame
			this.currentLoc = this.knownLoc - (n2 - left);
			this.currentLocValid = true;
		}
		if(this.currentLocValid) this.currentLoc += right - left;
		return { left, count: this.finishFrame(rightEnd, left, right) };
	}

	/** Mixes with the previous window. Returns the number of samples that are ready. */
	private finishFrame(len: number, left: number, right: number): number {
		const previous = this.previousLength;
		if(previous < 0) return 0;
		if(previous) {
			const block = this.blocks.find(b => b.size === previous * 2);
			if(!block) return 0;
			const w = block.window;
			this.outputs.forEach((out, i) => {
				const prevWindow = this.previousWindow[i];
				for(let j = 0; j < previous; j++) out[left + j] = f(out[left + j] * w[j]) + f(prevWindow[j] * w[previous - 1 - j]);
			});
		}
		// The last half of this data becomes the previous window. The length is negative if the file is truncated before the last packet.
		this.previousLength = len > right ? len - right : -1;
		if(len > right) this.outputs.forEach((out, i) => this.previousWindow[i].set(out.subarray(right, len)));
		// Without a previous packet, this data isn't valid
		return previous ? Math.min(len, right) - left : 0;
	}

	/** Looks for the next page with a valid checksum after an error. Returns the number of bytes that were used. */
	private searchForPage(scans: CRCScan[]): number {
		const data = this.data.subarray(this.pos);
		let len = data.length;
		for(const scan of scans) scan.bytesDone = 0;
		if(scans.length < MAX_CRC_SCANS) {
			if(len < 4) return 0;
			len -= 3;
			for(let i = 0; i < len; i++) {
				if(data[i] !== 0x4F || data[i + 1] !== 0x67 || data[i + 2] !== 0x67 || data[i + 3] !== 0x53) continue;
				if(i + 26 >= len || i + 27 + data[i + 26] >= len) {
					len = i;
					break;
				}
				const segments = data[i + 26];
				let size = 27 + segments, crc = 0;
				for(let j = 0; j < segments; j++) size += data[i + 27 + j];
				// Scan everything up to the embedded CRC, which has to be treated as 0
				for(let j = 0; j < 26; j++) crc = crcUpdate(crc, j < 22 ? data[i + j] : 0);
				const view = new DataView(data.buffer, data.byteOffset + i);
				// If the last frame is continued on the next page, the position cannot be recovered immediately.
				const loc = data[i + 26 + segments] === 255 ? -1 : view.getInt32(10, true) * 0x100000000 + view.getUint32(6, true);
				scans.push({ goal: view.getInt32(22, true), bytesLeft: size - 26, crc, bytesDone: i + 26, sampleLoc: loc });
				if(scans.length === MAX_CRC_SCANS) break;
			}
		}
		for(let i = 0; i < scans.length;) {
			const scan = scans[i], start = scan.bytesDone, count = Math.min(scan.bytesLeft, len - start);
			for(let j = 0; j < count; j++) scan.crc = crcUpdate(scan.crc, data[start + j]);
			scan.bytesLeft -= count;
			if(scan.bytesLeft !== 0) {
				i++;
				continue;
			}
			if(scan.crc === scan.goal) {
				this.scans = null;
				this.previousLength = 0; // Decode but don't output one frame
				this.nextSeg = -1;
				this.currentLoc = scan.sampleLoc;
				this.currentLocValid = this.currentLoc !== -1;
				return start + count;
			}
			const last = scans.pop()!;
			if(last !== scan) scans[i] = last;
		}
		return len;
	}

	/** Decodes the next packet. Returns the number of samples in {@link outputs}, which is 0 if the packet has no output or if there was an error. */
	decodeFrame(): number {
		if(this.scans !== null) {
			this.error = VorbisError.None;
			this.pos += this.searchForPage(this.scans);
			return 0;
		}
		const start = this.pos;
		this.error = VorbisError.None;
		if(!this.isWholePacketPresent()) return 0;
		const frame = this.decodePacket();
		if(frame !== null) {
			this.outputStart = frame.left;
			return frame.count;
		}
		// If this is a resync, it's okay to find a packet that continues; just discard it.
		if(this.error === VorbisError.BadPacketType || (this.error === VorbisError.ContinuedPacketFlagInvalid && this.previousLength === 0)) {
			this.error = VorbisError.None;
			while(this.get8Packet() !== EOP && !this.eof);
			return 0;
		}
		// Search for the next valid page
		this.previousLength = this.discardSamples = 0;
		this.scans = [];
		this.currentLocValid = this.firstDecode = false;
		this.pos = start + 1;
		return 0;
	}
}

/** Decodes all remaining frames and passes them to a function that returns false to stop. */
export function decodeVorbis(decoder: VorbisDecoder, output: (count: number) => boolean): void {
	for(;;) {
		const pos = decoder.position, count = decoder.decodeFrame();
		if(!output(count)) break;
		// A truncated packet cannot be completed
		if((decoder.error !== VorbisError.None && decoder.error !== VorbisError.NeedMoreData) || (decoder.position === pos && count === 0)) break;
	}
}

/** Writes decoded samples to interleaved 8-bit or 16-bit samples. */
export function writeVorbisSamples(decoder: VorbisDecoder, count: number, out: Int8Array | Int16Array, pos: number): void {
	const scale = out instanceof Int16Array ? 32768 : 128, step = decoder.outputs.length;
	decoder.outputs.forEach((data, ch) => {
		for(let i = decoder.outputStart, o = pos + ch, end = i + count; i < end; i++, o += step) {
			const value = Math.max(-1, Math.min(1, data[i])) * scale;
			out[o] = Math.min(scale - 1, Math.trunc(value < 0 ? value - 0.5 : value + 0.5));
		}
	});
}
