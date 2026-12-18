import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeChirp, matchedFilter, findDirectPath, alignProfile, ProfileAverager,
  subtractBackground, averageMagnitudes, pickPeak, lagToMetres, metresToLag, simulateFrame,
} from '../dsp.js';

// Small seeded random generator so the tests give the same numbers each run.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FS = 48000;
const PERIOD = 2400;
const BAND = { f0: 15000, f1: 19000, seconds: 0.008 };

test('chirp has the right length, starts and ends at zero, peaks near 1', () => {
  const c = makeChirp(FS, BAND.f0, BAND.f1, BAND.seconds);
  assert.equal(c.i.length, 384);
  assert.ok(Math.abs(c.i[0]) < 1e-6 && Math.abs(c.i[383]) < 1e-6);
  let peak = 0;
  for (const v of c.i) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 0.9 && peak <= 1.0001);
});

test('chirp energy sits inside the 15 to 19 kHz band', () => {
  const c = makeChirp(FS, BAND.f0, BAND.f1, BAND.seconds);
  const power = (f) => {
    let re = 0, im = 0;
    for (let s = 0; s < c.i.length; s++) {
      re += c.i[s] * Math.cos((2 * Math.PI * f * s) / FS);
      im += c.i[s] * Math.sin((2 * Math.PI * f * s) / FS);
    }
    return re * re + im * im;
  };
  let inBand = 0, outBand = 0;
  for (let f = 500; f < 24000; f += 250) {
    if (f >= 14500 && f <= 19500) inBand += power(f); else outBand += power(f);
  }
  assert.ok(inBand / (inBand + outBand) > 0.98, `in-band fraction ${inBand / (inBand + outBand)}`);
});

test('matched filter peaks at the known delay', () => {
  const chirp = makeChirp(FS, BAND.f0, BAND.f1, BAND.seconds);
  for (const delay of [0, 100, 1234, 2300]) {
    const frame = simulateFrame({ sampleRate: FS, period: PERIOD, ...BAND, directDelay: delay });
    const d = findDirectPath(matchedFilter(frame, chirp));
    assert.equal(d.index, delay);
  }
});

test('lag and distance convert both ways (343 m/s, out and back)', () => {
  assert.ok(Math.abs(lagToMetres(48000, FS) - 171.5) < 1e-9);
  assert.ok(Math.abs(metresToLag(lagToMetres(123.4, FS), FS) - 123.4) < 1e-9);
});

// Full pipeline, the same steps the page runs.
// speed (m/s) moves the target between pings, like a hand or a person.
function estimate({ metres, echoGain, noise, seed, pings = 8, bgPings = 24, speed = 0 }) {
  const random = rng(seed);
  const chirp = makeChirp(FS, BAND.f0, BAND.f1, BAND.seconds);
  const len = Math.ceil(metresToLag(3.5, FS));
  // Static clutter: desk bounce and a wall. Present in every frame.
  const clutter = [
    { delay: metresToLag(0.22, FS), gain: 0.3 },
    { delay: metresToLag(2.1, FS), gain: 0.05 },
  ];
  const ping = (echoes) => {
    const frame = simulateFrame({
      sampleRate: FS, period: PERIOD, ...BAND, directDelay: 311.37,
      echoes, noise, random,
    });
    const corr = matchedFilter(frame, chirp);
    return alignProfile(corr, findDirectPath(corr).index, len);
  };
  // Calibrate: average the empty room.
  const bg = new ProfileAverager(len);
  for (let p = 0; p < bgPings; p++) bg.add(ping(clutter));
  const background = bg.mean();
  // Measure: subtract the background from each ping, average the strengths.
  const mags = [];
  let last = metres;
  for (let p = 0; p < pings; p++) {
    last = metres + speed * (PERIOD / FS) * p;
    const echoes = echoGain > 0 ? [...clutter, { delay: metresToLag(last, FS), gain: echoGain }] : clutter;
    mags.push(subtractBackground(ping(echoes), background));
  }
  const mag = averageMagnitudes(mags);
  const peak = pickPeak(mag, metresToLag(0.3, FS), metresToLag(3, FS), 6);
  return { est: peak ? lagToMetres(peak.index, FS) : null, first: metres, last };
}

test('simulated echo at a known distance is found within 3 cm, with noise', () => {
  const rows = [];
  let seed = 1;
  for (const metres of [0.35, 0.6, 1.0, 1.5, 2.2, 2.9]) {
    // Echo 26 dB below the direct path. Noise rms 0.03, which is louder
    // than the echo's own rms (about 0.02), so the echo is buried in the
    // raw recording and only shows up after the matched filter.
    const { est } = estimate({ metres, echoGain: 0.05, noise: 0.03, seed: seed++ });
    assert.ok(est !== null, `no detection at ${metres} m`);
    const errCm = Math.abs(est - metres) * 100;
    rows.push(`${metres.toFixed(2)} m -> ${est.toFixed(3)} m (error ${errCm.toFixed(2)} cm)`);
    assert.ok(errCm < 3, `at ${metres} m got ${est} m`);
  }
  console.log(rows.join('\n'));
});

test('an echo on top of static clutter is still found (clutter subtracts out)', () => {
  const { est } = estimate({ metres: 2.1, echoGain: 0.05, noise: 0.03, seed: 42 });
  assert.ok(est !== null && Math.abs(est - 2.1) < 0.03, `got ${est}`);
});

test('a moving target is still found (0.5 m/s, 3 pings averaged)', () => {
  const r = estimate({ metres: 1.0, echoGain: 0.05, noise: 0.03, seed: 7, speed: 0.5, pings: 3 });
  console.log(`moving ${r.first.toFixed(2)} -> ${r.last.toFixed(2)} m, estimate ${r.est && r.est.toFixed(3)} m`);
  assert.ok(r.est !== null);
  assert.ok(r.est > r.first - 0.03 && r.est < r.last + 0.03, `got ${r.est}`);
});

test('no echo means no detection (noise only)', () => {
  let falseAlarms = 0;
  for (let seed = 100; seed < 120; seed++) {
    const { est } = estimate({ metres: 1, echoGain: 0, noise: 0.03, seed });
    if (est !== null) falseAlarms++;
  }
  console.log(`false alarms: ${falseAlarms} of 20 noise-only runs`);
  assert.equal(falseAlarms, 0);
});

test('pickPeak ignores peaks outside the search window', () => {
  const mag = new Float32Array(200).fill(1);
  mag[10] = 50; // too close, like the direct path leftovers
  mag[120] = 20;
  const p = pickPeak(mag, 40, 180, 6);
  assert.ok(p && Math.round(p.index) === 120);
});
