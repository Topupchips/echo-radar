// Core sonar DSP. Pure functions, no browser APIs, so it runs in Node too.

export const SPEED_OF_SOUND = 343; // metres per second in air at about 20 C

// Linear frequency sweep from f0 to f1 (Hz), shaped with a Hann window so it
// starts and ends at zero (no clicks, lower correlation sidelobes).
// Returns { i, q }: the chirp and a copy shifted 90 degrees. Correlating with
// both gives the echo envelope instead of a wiggly carrier.
export function makeChirp(sampleRate, f0, f1, seconds) {
  const n = Math.max(8, Math.round(sampleRate * seconds));
  const i = new Float32Array(n);
  const q = new Float32Array(n);
  const T = n / sampleRate;
  const k = (f1 - f0) / T;
  for (let s = 0; s < n; s++) {
    const t = s / sampleRate;
    const phase = 2 * Math.PI * (f0 * t + 0.5 * k * t * t);
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * s) / (n - 1));
    i[s] = w * Math.cos(phase);
    q[s] = w * Math.sin(phase);
  }
  return { i, q };
}

// Matched filter. Cross-correlates one recorded frame with the chirp.
// The frame is one full ping period, and pings repeat forever, so the
// correlation wraps around (circular).
// Returns { re, im } of length frame.length. Magnitude = echo strength at
// each lag, in samples.
export function matchedFilter(frame, chirp, out) {
  const P = frame.length;
  const L = chirp.i.length;
  const re = out && out.re.length === P ? out.re : new Float32Array(P);
  const im = out && out.im.length === P ? out.im : new Float32Array(P);
  // Unwrapped copy so the inner loop has no modulo.
  const ext = new Float32Array(P + L);
  ext.set(frame, 0);
  for (let s = 0; s < L; s++) ext[P + s] = frame[s % P];
  const ci = chirp.i;
  const cq = chirp.q;
  for (let lag = 0; lag < P; lag++) {
    let a = 0;
    let b = 0;
    for (let s = 0; s < L; s++) {
      const x = ext[lag + s];
      a += x * ci[s];
      b += x * cq[s];
    }
    re[lag] = a;
    im[lag] = b;
  }
  return { re, im };
}

// Index of the largest magnitude. In a laptop this is the direct
// speaker-to-mic path, which we use as time zero.
export function findDirectPath(corr) {
  const { re, im } = corr;
  let best = 0;
  let bestMag = -1;
  for (let k = 0; k < re.length; k++) {
    const m = re[k] * re[k] + im[k] * im[k];
    if (m > bestMag) {
      bestMag = m;
      best = k;
    }
  }
  return { index: best, magnitude: Math.sqrt(bestMag) };
}

// Cut out the part of the correlation that starts at the direct path and
// runs for `length` samples. Also rotates the phase so the direct path is
// real and positive. That keeps frames comparable even if the audio latency
// shifts by a fraction of a sample, so they can be averaged and subtracted.
export function alignProfile(corr, directIndex, length, out) {
  const P = corr.re.length;
  const re = out && out.re.length === length ? out.re : new Float32Array(length);
  const im = out && out.im.length === length ? out.im : new Float32Array(length);
  const dr = corr.re[directIndex];
  const di = corr.im[directIndex];
  const mag = Math.hypot(dr, di) || 1;
  const cr = dr / mag;
  const cs = -di / mag;
  for (let k = 0; k < length; k++) {
    const idx = (directIndex + k) % P;
    const a = corr.re[idx];
    const b = corr.im[idx];
    re[k] = a * cr - b * cs;
    im[k] = a * cs + b * cr;
  }
  return { re, im };
}

// Running average of complex profiles.
export class ProfileAverager {
  constructor(length) {
    this.re = new Float32Array(length);
    this.im = new Float32Array(length);
    this.count = 0;
  }
  add(profile) {
    for (let k = 0; k < this.re.length; k++) {
      this.re[k] += profile.re[k];
      this.im[k] += profile.im[k];
    }
    this.count++;
  }
  mean() {
    const n = this.count || 1;
    const re = new Float32Array(this.re.length);
    const im = new Float32Array(this.im.length);
    for (let k = 0; k < re.length; k++) {
      re[k] = this.re[k] / n;
      im[k] = this.im[k] / n;
    }
    return { re, im };
  }
  reset() {
    this.re.fill(0);
    this.im.fill(0);
    this.count = 0;
  }
}

// |profile - background| per lag. Anything that was already there when the
// background was recorded (direct path, walls, desk) cancels out.
export function subtractBackground(profile, background, out) {
  const n = profile.re.length;
  const mag = out && out.length === n ? out : new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const a = profile.re[k] - (background ? background.re[k] : 0);
    const b = profile.im[k] - (background ? background.im[k] : 0);
    mag[k] = Math.sqrt(a * a + b * b);
  }
  return mag;
}

// Average several magnitude profiles (echo strength per lag). This is done
// on magnitudes, not on the complex values: a moving object shifts phase by
// a full turn every centimetre at these frequencies, so complex averaging
// would cancel it out.
export function averageMagnitudes(list, out) {
  const n = list[0].length;
  const mean = out && out.length === n ? out : new Float32Array(n);
  mean.fill(0);
  for (const m of list) for (let k = 0; k < n; k++) mean[k] += m[k];
  const inv = 1 / list.length;
  for (let k = 0; k < n; k++) mean[k] *= inv;
  return mean;
}

export function median(arr, from = 0, to = arr.length) {
  const copy = Array.prototype.slice.call(arr, from, to).sort((a, b) => a - b);
  if (!copy.length) return 0;
  const mid = copy.length >> 1;
  return copy.length % 2 ? copy[mid] : 0.5 * (copy[mid - 1] + copy[mid]);
}

// Strongest local maximum between minIndex and maxIndex that stands above
// `factor` times the median level. Returns null if nothing clears the bar.
// The position is refined between samples with a parabola fit.
export function pickPeak(mag, minIndex, maxIndex, factor = 6) {
  const lo = Math.max(1, minIndex | 0);
  const hi = Math.min(mag.length - 2, maxIndex | 0);
  if (hi <= lo) return null;
  const floor = median(mag, lo, hi + 1);
  let best = -1;
  let bestVal = 0;
  for (let k = lo; k <= hi; k++) {
    const v = mag[k];
    if (v > bestVal && v >= mag[k - 1] && v >= mag[k + 1]) {
      bestVal = v;
      best = k;
    }
  }
  if (best < 0 || bestVal < factor * floor || bestVal <= 0) return null;
  const y0 = mag[best - 1];
  const y1 = mag[best];
  const y2 = mag[best + 1];
  const denom = y0 - 2 * y1 + y2;
  const shift = denom !== 0 ? (0.5 * (y0 - y2)) / denom : 0;
  return {
    index: best + Math.max(-0.5, Math.min(0.5, shift)),
    value: bestVal,
    floor,
    snr: floor > 0 ? bestVal / floor : Infinity,
  };
}

// Echo delay in samples (after the direct path) to one-way distance.
// The sound goes out and back, so divide by two.
export function lagToMetres(lag, sampleRate) {
  return (lag / sampleRate) * SPEED_OF_SOUND * 0.5;
}

export function metresToLag(metres, sampleRate) {
  return (metres * 2 * sampleRate) / SPEED_OF_SOUND;
}

// Fake microphone frame for tests and the demo mode: the chirp arriving
// straight from the speaker, plus static clutter, plus optional echoes, plus
// noise. Delays are in samples and may be fractional.
export function simulateFrame(opts) {
  const {
    sampleRate, period, f0, f1, seconds,
    directDelay = 37.3, directGain = 1,
    echoes = [], noise = 0, random = Math.random,
  } = opts;
  const frame = new Float32Array(period);
  const n = Math.max(8, Math.round(sampleRate * seconds));
  const T = n / sampleRate;
  const k = (f1 - f0) / T;
  const paths = [{ delay: directDelay, gain: directGain }];
  for (const e of echoes) paths.push({ delay: directDelay + e.delay, gain: e.gain });
  for (const p of paths) {
    const start = Math.ceil(p.delay);
    for (let s = start; s < p.delay + n; s++) {
      const t = (s - p.delay) / sampleRate;
      const pos = s - p.delay;
      if (pos < 0 || pos > n - 1) continue;
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * pos) / (n - 1));
      const phase = 2 * Math.PI * (f0 * t + 0.5 * k * t * t);
      frame[((s % period) + period) % period] += p.gain * w * Math.cos(phase);
    }
  }
  if (noise > 0) {
    for (let s = 0; s < period; s++) {
      // Roughly gaussian: sum of uniforms.
      const g = random() + random() + random() + random() - 2;
      frame[s] += noise * g * 1.732;
    }
  }
  return frame;
}
