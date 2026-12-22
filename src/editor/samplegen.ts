// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/SampleGenerator.cpp, with a parser for the expressions of the muParser library.

import * as D from '../defs.ts';
import { type SongDocument, fail } from './document.ts';
import { existingSample, waveform } from './sampleedit.ts';

export const SAMPLE_PRESETS: readonly { name: string; expression: string }[] = [
	{ name: 'A440', expression: 'sin(xp * _pi / 50 * 440 * len / freq)' },
	{ name: 'Brown Noise', expression: 'rnd(1) * 0.1 + smp(x - 1) * 0.9' },
	{ name: 'Noisy Saw', expression: '(x mod 800) / 800 - 0.5 + rnd(0.1)' },
	{ name: 'PWM Filter', expression: 'pwm(x, 50 + sin(xp * _pi / 100) * 40, 100) + tri(x, 50)' },
	{ name: 'Fat PWM Pad', expression: 'pwm(x, xp, 500) + pwm(x, abs(50 - xp), 1000)' },
	{ name: 'Dual Square', expression: 'if((x mod 100) < 50, (x mod 200), -x mod 200)' },
	{ name: 'Noise Hit', expression: 'exp(-xp) * (rnd(x) - x / 2)' },
	{ name: 'Laser', expression: 'sin(xp * _pi * 100 /(xp ^ 2)) * 100 / sqrt(xp)' },
	{ name: 'Noisy Laser Hit', expression: '(sin(sqrt(xp) * 100) + rnd(1) - 0.5) * exp(-xp / 10)' },
	{ name: 'Twinkle, Twinkle...', expression: 'sin(xp * _pi * 100 / xp) * 100 / sqrt(xp)' },
	{ name: 'FM Tom', expression: 'sin(xp * _pi * 2 + (xp / 5 - 50) ^ 2) * exp(-xp / 10)' },
	{ name: 'FM Warp', expression: 'sin(_pi * xp / 2 * (1 + (1 + sin(_pi * xp / 4 * 50)) / 4)) * exp(-(xp / 8) * .6)' },
	{ name: 'Weird Noise', expression: 'rnd(1) * 0.1 + smp(x - rnd(xp)) * 0.9' },
];
export const DEFAULT_EXPRESSION = 'sin(xp * _pi)';

/** Names that can be used in expressions, for a help text. */
export const EXPRESSION_HELP: readonly { name: string; description: string }[] = [
	{ name: 'x', description: 'Current sampling point' },
	{ name: 'xp', description: 'Current position in percent (0 to 100)' },
	{ name: 'len', description: 'Sample length in sampling points' },
	{ name: 'lens', description: 'Sample length in seconds' },
	{ name: 'freq', description: 'Sampling frequency' },
	{ name: 'smp(x)', description: 'Already generated value at a position' },
	{ name: 'rnd(v)', description: 'Random number between 0 and v' },
	{ name: 'clip(v, min, max)', description: 'Limits a value' },
	{ name: 'pwm(x, duty, width)', description: 'Pulse wave with the duty cycle in percent' },
	{ name: 'tri(x, width)', description: 'Triangle wave' },
	{ name: 'if(condition, a, b)', description: 'a if the condition is not 0, otherwise b' },
	{ name: 'sin, cos, tan, asin, acos, atan, sinh, cosh, tanh, asinh, acosh, atanh', description: 'Trigonometric functions' },
	{ name: 'log2, log, ln, exp, sqrt, sign, abs, rint, min, max, sum, avg', description: 'Other functions' },
];

interface Context {
	x: number;
	readonly length: number;
	readonly rate: number;
	readonly values: Float64Array;
	readonly random: () => number;
}
type Node = (context: Context) => number;

const VARIABLES: Readonly<Record<string, Node>> = {
	x: c => c.x, xp: c => c.x * 100 / c.length, len: c => c.length, lens: c => c.length / c.rate, freq: c => c.rate, _pi: () => Math.PI, _e: () => Math.E,
};
/** Rounds half to even */
function rint(v: number): number {
	const floor = Math.floor(v), diff = v - floor;
	return diff < 0.5 || (diff === 0.5 && floor % 2 === 0) ? floor : floor + 1;
}
const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
/** Functions with the number of their parameters; null = any number */
const FUNCTIONS: Readonly<Record<string, readonly [params: number | null, fn: (args: number[], context: Context) => number]>> = {
	...Object.fromEntries((['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh', 'log2', 'exp', 'sqrt', 'sign', 'abs'] as const)
		.map(name => [name, [1, ([v]: number[]) => Math[name](v)] as const])),
	log: [1, ([v]) => Math.log10(v)],
	log10: [1, ([v]) => Math.log10(v)],
	ln: [1, ([v]) => Math.log(v)],
	rint: [1, ([v]) => rint(v)],
	min: [null, args => Math.min(...args)],
	max: [null, args => Math.max(...args)],
	sum: [null, sum],
	avg: [null, args => sum(args) / args.length],
	if: [3, ([condition, a, b]) => (condition ? a : b)],
	clip: [3, ([v, min, max]) => Math.max(Math.min(v, max), min)],
	pwm: [3, ([pos, duty, width]) => (!width ? 0 : pos % width < duty / 100 * width ? 1 : -1)],
	tri: [2, ([pos, width]) => (!Math.trunc(width) ? 0 : Math.abs(Math.trunc(pos) % Math.trunc(width) - width / 2) / (width / 4) - 1)],
	rnd: [1, ([v], { random }) => v * random()],
	smp: [1, ([pos], { x, values }) => {
		// Only values that have already been calculated
		pos = pos >= 0 ? Math.trunc(pos) : 0;
		return x ? values[Math.min(pos, x - 1)] : 0;
	}],
};

/** Binary operators by precedence, lowest first; all are left-associative except the power. */
const OPERATORS: readonly Readonly<Record<string, (a: number, b: number) => number>>[] = [
	{ mod: (a, b) => (b ? a % b : 0) },
	{ or: (a, b) => Math.trunc(a) | Math.trunc(b), '||': (a, b) => (a || b ? 1 : 0) },
	{ xor: (a, b) => Math.trunc(a) ^ Math.trunc(b) },
	{ and: (a, b) => Math.trunc(a) & Math.trunc(b), '&&': (a, b) => (a && b ? 1 : 0) },
	{ '<=': (a, b) => +(a <= b), '>=': (a, b) => +(a >= b), '!=': (a, b) => +(a !== b), '==': (a, b) => +(a === b), '<': (a, b) => +(a < b), '>': (a, b) => +(a > b) },
	{ '+': (a, b) => a + b, '-': (a, b) => a - b },
	{ '*': (a, b) => a * b, '/': (a, b) => a / b },
];

/** Compiles an expression. Throws an EditError with the position if it is wrong. */
function compile(expression: string): Node {
	const tokens: { text: string; pos: number }[] = [];
	for(const match of expression.matchAll(/\s+|((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[a-z_]\w*|<=|>=|!=|==|&&|\|\||[-+*/^<>(),?:])|./giu)) {
		if(match[1]) tokens.push({ text: match[1], pos: match.index });
		else if(match[0].trim()) fail(`Unexpected character “${match[0]}” at position ${match.index + 1}.`);
	}
	let next = 0;
	const peek = (): string => tokens[next]?.text ?? '';
	const unexpected = (): never => (next < tokens.length ? fail(`Unexpected “${peek()}” at position ${tokens[next].pos + 1}.`) : fail('The expression is incomplete.'));
	const expect = (text: string): void => { if(tokens[next++]?.text !== text) { next--; unexpected(); } };
	const has = (object: object, key: string): boolean => Object.hasOwn(object, key);

	const parseExpression = (): Node => {
		const condition = parseBinary(0);
		if(peek() !== '?') return condition;
		next++;
		const a = parseExpression();
		expect(':');
		const b = parseExpression();
		return c => (condition(c) ? a(c) : b(c));
	};
	const parseBinary = (level: number): Node => {
		if(level === OPERATORS.length) return parseSign();
		let left = parseBinary(level + 1);
		while(has(OPERATORS[level], peek())) {
			const operator = OPERATORS[level][tokens[next++].text], a = left, b = parseBinary(level + 1);
			left = c => operator(a(c), b(c));
		}
		return left;
	};
	// The sign has a lower precedence than the power: -2 ^ 2 = -4
	const parseSign = (): Node => {
		if(peek() === '+') next++;
		else if(peek() === '-') {
			next++;
			const value = parseSign();
			return c => -value(c);
		}
		return parsePower();
	};
	const parsePower = (): Node => {
		const base = parseValue();
		if(peek() !== '^') return base;
		next++;
		const exponent = parseSign();
		return c => Math.pow(base(c), exponent(c));
	};
	const parseValue = (): Node => {
		const text = peek();
		if(text === '(') {
			next++;
			const value = parseExpression();
			expect(')');
			return value;
		}
		if(/^[\d.]/.test(text)) {
			next++;
			const value = Number(text);
			return () => value;
		}
		if(has(FUNCTIONS, text)) {
			next++;
			expect('(');
			const args = [parseExpression()], [count, fn] = FUNCTIONS[text];
			while(peek() === ',') {
				next++;
				args.push(parseExpression());
			}
			expect(')');
			if(count !== null && count !== args.length) fail(`The function “${text}” needs ${count} parameter${count > 1 ? 's' : ''}.`);
			return c => fn(args.map(arg => arg(c)), c);
		}
		if(has(VARIABLES, text)) {
			next++;
			return VARIABLES[text];
		}
		if(/^\w/.test(text) && !OPERATORS.some(level => has(level, text))) fail(`Unknown name “${text}” at position ${tokens[next].pos + 1}.`);
		return unexpected();
	};

	const root = parseExpression();
	if(next < tokens.length) unexpected();
	return root;
}

/** Returns a description of the error in an expression, or null if it is valid. */
export function checkExpression(expression: string): string | null {
	try {
		compile(expression);
		return null;
	} catch(e) {
		return (e as Error).message;
	}
}

export interface GeneratorOptions {
	expression: string;
	/** Number of frames */
	length: number;
	/** Frequency in Hz */
	rate: number;
	/** What happens with values outside the range from -1 to 1: `none` lets them overflow. */
	clipping?: 'clip' | 'normalize' | 'none';
	/** Default: Math.random */
	random?: () => number;
}

/** Replaces a sample by a mono 16-bit one that is calculated with an expression. */
export function generateSample(doc: SongDocument, index: number, { expression, length, rate, clipping = 'normalize', random = Math.random }: GeneratorOptions): void {
	const smp = existingSample(doc, index), compiled = compile(expression);
	length = Math.trunc(length);
	rate = Math.round(rate);
	if(!(length >= 1 && length <= D.MAX_SAMPLE_LENGTH)) fail('Invalid sample length.');
	if(!(rate >= 1 && rate <= 9999999)) fail('Invalid sample rate.');

	const values = new Float64Array(length), context: Context = { x: 0, length, rate, values, random };
	let peak = 0;
	for(let i = 0; i < length; i++) {
		context.x = i;
		const value = compiled(context);
		// Division by zero and the like
		values[i] = Number.isFinite(value) ? clipping === 'clip' ? Math.min(Math.max(value, -1), 1) : value : 0;
		peak = Math.max(peak, Math.abs(values[i]));
	}
	const gain = clipping === 'normalize' ? (peak ? 32767 / peak : 0) : 32767;

	doc.edit('Generate Sample', `sample:${index}`, () => {
		smp.uFlags = (smp.uFlags & ~(D.CHN_STEREO | D.CHN_ADLIB | D.CHN_SUSTAINLOOP | D.CHN_PINGPONGSUSTAIN | D.CHN_LOOP | D.CHN_PINGPONGLOOP)) | D.CHN_16BIT;
		smp.nLength = length;
		if(!smp.allocate()) fail('The sample would be too long.');
		waveform(smp).forEach((_, i, data) => { data[i] = Math.trunc(values[i] * gain); });
		smp.nC5Speed = rate;
		smp.frequencyToTranspose();
		// Short samples are probably waveforms.
		smp.nLoopStart = smp.nLoopEnd = smp.nSustainStart = smp.nSustainEnd = 0;
		if(Math.trunc(length / rate) < 5) {
			smp.nLoopEnd = length;
			smp.uFlags |= D.CHN_LOOP;
		}
	});
}
