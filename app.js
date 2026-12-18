import {
  makeChirp, matchedFilter, findDirectPath, alignProfile, subtractBackground,
  pickPeak, averageMagnitudes, median, lagToMetres, metresToLag, simulateFrame,
} from './dsp.js';

const $ = (id) => document.getElementById(id);
const ui = {
  status: $('status'), distance: $('distance'), detail: $('detail'),
  start: $('start'), calibrate: $('calibrate'), demo: $('demo'),
  band: $('band'), range: $('range'), volume: $('volume'), avg: $('avg'),
  thresh: $('thresh'), drift: $('drift'), level: $('level'),
  directInfo: $('directInfo'),
  volumeOut: $('volumeOut'), avgOut: $('avgOut'), threshOut: $('threshOut'),
  radar: $('radar'), profile: $('profile'), waterfall: $('waterfall'),
};

const CHIRP_SECONDS = 0.008;
const PING_SECONDS = 0.05; // 20 pings per second
const MIN_RANGE = 0.3;
const WARMUP_FRAMES = 8;
const CALIBRATION_FRAMES = 24;

const state = {
  mode: 'idle', // idle | live | demo
  sampleRate: 48000,
  period: 2400,
  chirp: null,
  f0: 15000, f1: 19000,
  maxRange: 3,
  profileLen: 0,
  frames: 0,
  ring: [], // echo strength of the last N pings
  background: null,
  calibrating: 0,
  calSum: null,
  mag: null, // latest background-subtracted profile
  floor: 0,
  recent: [], // last few distance estimates
  distance: null,
  snr: 0,
  lastPing: 0,
  errors: [],
  ctx: null, node: null, stream: null, demoTimer: null, demoT: 0,
};
window.__echo = state; // handy for debugging in the console

function setStatus(text, kind = '') {
  ui.status.textContent = text;
  ui.status.className = 'status ' + kind;
}

function readSettings() {
  const [f0, f1] = ui.band.value.split(',').map(Number);
  state.f0 = f0;
  state.f1 = Math.min(f1, state.sampleRate * 0.45);
  state.maxRange = Number(ui.range.value);
  ui.volumeOut.textContent = Math.round(ui.volume.value * 100) + '%';
  ui.avgOut.textContent = ui.avg.value;
  ui.threshOut.textContent = ui.thresh.value + 'x';
}

// Rebuild the chirp and throw away everything measured with the old one.
function configure() {
  readSettings();
  state.period = Math.round(state.sampleRate * PING_SECONDS);
  state.chirp = makeChirp(state.sampleRate, state.f0, state.f1, CHIRP_SECONDS);
  // Keep a little past max range so the plots have some margin.
  state.profileLen = Math.ceil(metresToLag(state.maxRange * 1.05, state.sampleRate));
  state.ring = [];
  state.background = null;
  state.mag = null;
  state.recent = [];
  state.distance = null;
  state.frames = 0;
  wfClear();
  if (state.node) {
    state.node.port.postMessage({
      chirp: state.chirp.i.slice(), period: state.period,
      volume: Number(ui.volume.value),
    });
  }
  startCalibration();
}

function startCalibration() {
  if (state.mode === 'idle') return;
  state.calibrating = CALIBRATION_FRAMES;
  state.calSum = null;
  state.demoT = 0; // demo: the fake object waits until calibration is done
  state.recent = [];
  state.distance = null;
  setStatus('Calibrating. Keep still and stay back for a second.', 'warn');
}

// One frame = the mic recording of one ping period.
function handleFrame(frame) {
  state.frames++;
  state.lastPing = performance.now();

  // Level meter.
  let peak = 0;
  for (let i = 0; i < frame.length; i += 4) {
    const a = Math.abs(frame[i]);
    if (a > peak) peak = a;
  }
  state.level = peak;
  state.maxLevel = Math.max(state.maxLevel || 0, peak);
  ui.level.style.width = Math.min(100, peak * 100).toFixed(0) + '%';
  ui.level.className = peak > 0.98 ? 'clip' : '';

  if (state.frames <= WARMUP_FRAMES) return; // let the audio path settle

  // 1. Matched filter. 2. Find the direct speaker-to-mic path. 3. Align.
  const corr = matchedFilter(frame, state.chirp);
  const direct = findDirectPath(corr);
  const profile = alignProfile(corr, direct.index, state.profileLen);

  // Can we hear our own chirp at all? Compare the direct path to the
  // typical correlation level far from it.
  if (state.frames % 10 === 0) {
    const noise = Math.sqrt(median(corr.re.map((v, k) => v * v + corr.im[k] * corr.im[k])));
    const ratio = noise > 0 ? direct.magnitude / noise : 0;
    state.directRatio = ratio;
    ui.directInfo.textContent = 'direct path: ' + (ratio > 0 ? (20 * Math.log10(ratio)).toFixed(0) + ' dB above noise' : '--');
    if (!state.calibrating && state.background) {
      if (ratio < 8) setStatus('I cannot hear my own chirp. Raise the volume or try an audible band.', 'warn');
      else setStatus(state.mode === 'demo' ? 'Demo running (simulated echoes, not your room).' : 'Listening. Move something big toward the laptop.', 'ok');
    }
  }

  if (state.calibrating > 0) {
    if (!state.calSum) state.calSum = { re: new Float32Array(state.profileLen), im: new Float32Array(state.profileLen), n: 0 };
    const s = state.calSum;
    for (let k = 0; k < state.profileLen; k++) { s.re[k] += profile.re[k]; s.im[k] += profile.im[k]; }
    s.n++;
    state.calibrating--;
    if (state.calibrating === 0) {
      for (let k = 0; k < state.profileLen; k++) { s.re[k] /= s.n; s.im[k] /= s.n; }
      state.background = { re: s.re, im: s.im };
      state.ring = [];
      setStatus(state.mode === 'demo' ? 'Demo running (simulated echoes, not your room).' : 'Listening. Move something big toward the laptop.', 'ok');
    }
    return;
  }
  if (!state.background) return;

  // 4. Subtract the empty-room background from this ping. What is left is
  //    what changed since calibration.
  const pingMag = subtractBackground(profile, state.background);

  // 5. Average the echo strength of the last N pings to smooth the noise.
  //    Strengths, not raw waves: at 17 kHz the wavelength is 2 cm, so the
  //    waves from a moving object would cancel each other out.
  const N = Number(ui.avg.value);
  state.ring.push(pingMag);
  while (state.ring.length > N) state.ring.shift();
  state.mag = averageMagnitudes(state.ring, state.mag);

  if (ui.drift.checked) {
    const a = 0.01;
    const bg = state.background;
    for (let k = 0; k < state.profileLen; k++) {
      bg.re[k] += a * (profile.re[k] - bg.re[k]);
      bg.im[k] += a * (profile.im[k] - bg.im[k]);
    }
  }

  // 6. Strongest peak between 0.3 m and max range.
  const lo = metresToLag(MIN_RANGE, state.sampleRate);
  const hi = Math.min(state.profileLen - 2, metresToLag(state.maxRange, state.sampleRate));
  const peakInfo = pickPeak(state.mag, lo, hi, Number(ui.thresh.value));
  const fl = median(state.mag, Math.floor(lo), Math.floor(hi));
  state.floor = state.floor ? state.floor * 0.9 + fl * 0.1 : fl;

  if (peakInfo) {
    state.recent.push(lagToMetres(peakInfo.index, state.sampleRate));
    state.snr = peakInfo.snr;
    state.missed = 0;
  } else {
    state.missed = (state.missed || 0) + 1;
    if (state.missed > 10) state.recent = [];
  }
  while (state.recent.length > 5) state.recent.shift();
  state.distance = state.recent.length >= 3 ? median(state.recent) : null;

  if (state.distance !== null) {
    ui.distance.textContent = state.distance.toFixed(2);
    const ms = (state.distance * 2 / 343) * 1000;
    ui.detail.textContent = `echo came back after ${ms.toFixed(1)} ms, ${state.snr.toFixed(0)}x above the floor`;
  } else {
    ui.distance.textContent = '--';
    ui.detail.textContent = 'nothing moving in range';
  }
  wfPush();
}

// ---------- audio ----------

async function startLive() {
  stopAll();
  try {
    if (!navigator.mediaDevices || !window.AudioWorkletNode) {
      throw new Error('This browser has no mic or AudioWorklet support. Open the page on localhost or https.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        // Turn off everything that would "helpfully" delete our echoes.
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        channelCount: 1,
      },
    });
    const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    await ctx.audioWorklet.addModule('sonar-worklet.js');
    const node = new AudioWorkletNode(ctx, 'sonar-processor', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
    });
    node.port.onmessage = (e) => {
      if (e.data.frame && state.mode === 'live') handleFrame(e.data.frame);
    };
    ctx.createMediaStreamSource(stream).connect(node);
    node.connect(ctx.destination);
    await ctx.resume();
    Object.assign(state, { ctx, node, stream, mode: 'live', sampleRate: ctx.sampleRate });
    ui.start.textContent = 'Stop';
    ui.calibrate.disabled = false;
    configure();
  } catch (err) {
    state.errors.push(String(err));
    stopAll();
    setStatus('Could not start: ' + (err.message || err) + ' You can still try the demo.', 'warn');
  }
}

function startDemo() {
  stopAll();
  state.mode = 'demo';
  state.sampleRate = 48000;
  ui.demo.textContent = 'Stop demo';
  ui.calibrate.disabled = false;
  configure();
  state.demoT = 0;
  state.demoTimer = setInterval(() => {
    state.demoT += PING_SECONDS;
    // Nothing moves for the first 2.5 s so calibration sees an empty room.
    const echoes = [
      { delay: metresToLag(0.25, 48000), gain: 0.12 },
      { delay: metresToLag(1.9, 48000), gain: 0.024 },
      { delay: metresToLag(2.7, 48000), gain: 0.016 },
    ];
    if (state.demoT > 2.5) {
      const d = 1.4 + 0.9 * Math.sin((state.demoT - 2.5) * 0.35);
      state.demoTruth = d;
      echoes.push({ delay: metresToLag(d, 48000), gain: 0.024 / (d * d) });
    }
    handleFrame(simulateFrame({
      sampleRate: 48000, period: state.period, f0: state.f0, f1: state.f1,
      seconds: CHIRP_SECONDS, directDelay: 412.6, directGain: 0.4, echoes, noise: 0.004,
    }));
  }, PING_SECONDS * 1000);
}

function stopAll() {
  if (state.demoTimer) clearInterval(state.demoTimer);
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  if (state.ctx) state.ctx.close();
  Object.assign(state, { ctx: null, node: null, stream: null, demoTimer: null, mode: 'idle', distance: null, mag: null, background: null });
  ui.start.textContent = 'Start';
  ui.demo.textContent = 'Demo (simulated)';
  ui.calibrate.disabled = true;
  ui.distance.textContent = '--';
  ui.detail.textContent = 'no echo yet';
  ui.level.style.width = '0';
}

ui.start.onclick = () => {
  if (state.mode === 'live') { stopAll(); setStatus('Stopped.'); } else startLive();
};
ui.demo.onclick = () => {
  if (state.mode === 'demo') { stopAll(); setStatus('Stopped.'); } else startDemo();
};
ui.calibrate.onclick = startCalibration;
ui.band.onchange = () => { readSettings(); if (state.mode !== 'idle') configure(); };
ui.range.onchange = () => { readSettings(); if (state.mode !== 'idle') configure(); };
ui.volume.oninput = () => {
  readSettings();
  if (state.node) state.node.port.postMessage({ volume: Number(ui.volume.value) });
};
ui.volume.onchange = () => { if (state.mode === 'live') startCalibration(); };
ui.avg.oninput = readSettings;
ui.thresh.oninput = readSettings;
readSettings();

// ---------- drawing ----------

const ACCENT = [125, 255, 176];

function fit(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  return dpr;
}

// 0..1 brightness for a profile value: log scale above the noise floor.
function shade(v) {
  if (!state.floor || v <= state.floor) return 0;
  return Math.min(1, Math.log(v / state.floor) / Math.log(100));
}

function drawRadar() {
  const c = ui.radar;
  const dpr = fit(c);
  const g = c.getContext('2d');
  const W = c.width, H = c.height;
  g.clearRect(0, 0, W, H);
  const cx = W / 2, cy = H - 26 * dpr;
  const R = Math.min(W / 2 - 16 * dpr, cy - 12 * dpr);
  const pxPerM = R / state.maxRange;

  // Echo strength as arcs. Distance only, so every echo is a full arc.
  if (state.mag) {
    const bins = 110;
    for (let b = 0; b < bins; b++) {
      const m0 = (b / bins) * state.maxRange;
      const m1 = ((b + 1) / bins) * state.maxRange;
      const k0 = Math.floor(metresToLag(m0, state.sampleRate));
      const k1 = Math.max(k0 + 1, Math.floor(metresToLag(m1, state.sampleRate)));
      let v = 0;
      for (let k = k0; k < k1 && k < state.mag.length; k++) v = Math.max(v, state.mag[k]);
      const s = m0 < MIN_RANGE ? 0 : shade(v);
      if (s <= 0.3) continue; // hide the noise floor
      g.strokeStyle = `rgba(${ACCENT[0]},${ACCENT[1]},${ACCENT[2]},${(s * 0.55).toFixed(3)})`;
      g.lineWidth = (R / bins) + 1;
      g.beginPath();
      g.arc(cx, cy, ((m0 + m1) / 2) * pxPerM, Math.PI, 2 * Math.PI);
      g.stroke();
    }
  }

  // Range rings and labels.
  g.font = `${11 * dpr}px system-ui, sans-serif`;
  g.textAlign = 'center';
  const step = state.maxRange > 3 || 0.5 * pxPerM < 44 * dpr ? 1 : 0.5;
  for (let m = step; m <= state.maxRange + 1e-6; m += step) {
    g.strokeStyle = 'rgba(127,146,158,0.25)';
    g.lineWidth = 1;
    g.beginPath();
    g.arc(cx, cy, m * pxPerM, Math.PI, 2 * Math.PI);
    g.stroke();
    g.fillStyle = 'rgba(127,146,158,0.8)';
    g.fillText(m.toFixed(1) + ' m', cx + m * pxPerM - 4 * dpr, cy + 15 * dpr);
  }
  g.strokeStyle = 'rgba(127,146,158,0.25)';
  g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.stroke();

  // Outgoing ping ring, drawn slowed down so you can see it.
  if (state.mode !== 'idle') {
    const t = (performance.now() % 1200) / 1200;
    g.strokeStyle = `rgba(230,237,240,${(0.35 * (1 - t)).toFixed(3)})`;
    g.lineWidth = 1.5 * dpr;
    g.beginPath(); g.arc(cx, cy, t * R, Math.PI, 2 * Math.PI); g.stroke();
  }

  // The laptop.
  g.fillStyle = '#e6edf0';
  g.fillRect(cx - 14 * dpr, cy - 3 * dpr, 28 * dpr, 6 * dpr);

  // Detected target.
  if (state.distance !== null && state.distance <= state.maxRange) {
    const r = state.distance * pxPerM;
    g.strokeStyle = `rgb(${ACCENT})`;
    g.lineWidth = 3 * dpr;
    g.beginPath(); g.arc(cx, cy, r, Math.PI * 1.08, Math.PI * 1.92); g.stroke();
    g.fillStyle = `rgb(${ACCENT})`;
    g.beginPath(); g.arc(cx, cy - r, 5 * dpr, 0, 2 * Math.PI); g.fill();
    g.font = `600 ${13 * dpr}px system-ui, sans-serif`;
    g.fillText(state.distance.toFixed(2) + ' m', cx, cy - r - 10 * dpr);
  }
}

function drawProfile() {
  const c = ui.profile;
  const dpr = fit(c);
  const g = c.getContext('2d');
  const W = c.width, H = c.height;
  g.clearRect(0, 0, W, H);
  const padB = 18 * dpr;
  g.font = `${10 * dpr}px system-ui, sans-serif`;
  g.fillStyle = 'rgba(127,146,158,0.8)';
  g.strokeStyle = 'rgba(127,146,158,0.18)';
  g.textAlign = 'center';
  for (let m = 0.5; m <= state.maxRange + 1e-6; m += 0.5) {
    const x = (m / state.maxRange) * W;
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H - padB); g.stroke();
    if (m < state.maxRange) g.fillText(m.toFixed(1) + ' m', x, H - 5 * dpr);
  }
  if (!state.mag) return;
  // Shaded blind zone below 0.3 m.
  g.fillStyle = 'rgba(127,146,158,0.08)';
  g.fillRect(0, 0, (MIN_RANGE / state.maxRange) * W, H - padB);
  g.strokeStyle = `rgb(${ACCENT})`;
  g.lineWidth = 1.5 * dpr;
  g.beginPath();
  const kMax = Math.min(state.mag.length, metresToLag(state.maxRange, state.sampleRate));
  for (let x = 0; x < W; x += 2) {
    const k0 = Math.floor((x / W) * kMax);
    const k1 = Math.max(k0 + 1, Math.floor(((x + 2) / W) * kMax));
    let v = 0;
    for (let k = k0; k < k1 && k < state.mag.length; k++) v = Math.max(v, state.mag[k]);
    const y = (H - padB) * (1 - 0.95 * shade(v)) ;
    if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.stroke();
  if (state.distance !== null) {
    const x = (state.distance / state.maxRange) * W;
    g.strokeStyle = 'rgba(230,237,240,0.7)';
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H - padB); g.stroke();
  }
}

// Waterfall: each new profile becomes one row at the top, old rows slide down.
const WF_W = 300, WF_H = 150;
const wf = document.createElement('canvas');
wf.width = WF_W; wf.height = WF_H;
const wfG = wf.getContext('2d');
let wfSkip = 0;

function wfClear() {
  wfG.fillStyle = '#0b0f12';
  wfG.fillRect(0, 0, WF_W, WF_H);
}

function wfPush() {
  if (!state.mag || (wfSkip++ % 2)) return; // 10 rows per second
  wfG.drawImage(wf, 0, 0, WF_W, WF_H - 1, 0, 1, WF_W, WF_H - 1);
  const row = wfG.createImageData(WF_W, 1);
  const kMax = Math.min(state.mag.length, metresToLag(state.maxRange, state.sampleRate));
  for (let x = 0; x < WF_W; x++) {
    const k0 = Math.floor((x / WF_W) * kMax);
    const k1 = Math.max(k0 + 1, Math.floor(((x + 1) / WF_W) * kMax));
    let v = 0;
    for (let k = k0; k < k1 && k < state.mag.length; k++) v = Math.max(v, state.mag[k]);
    const s = (x / WF_W) * state.maxRange < MIN_RANGE ? 0 : shade(v);
    row.data[x * 4] = 11 + s * (ACCENT[0] - 11);
    row.data[x * 4 + 1] = 15 + s * (ACCENT[1] - 15);
    row.data[x * 4 + 2] = 18 + s * (ACCENT[2] - 18);
    row.data[x * 4 + 3] = 255;
  }
  wfG.putImageData(row, 0, 0);
}

function drawWaterfall() {
  const c = ui.waterfall;
  fit(c);
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = true;
  g.drawImage(wf, 0, 0, c.width, c.height);
}

function loop() {
  drawRadar();
  drawProfile();
  drawWaterfall();
  requestAnimationFrame(loop);
}
wfClear();
loop();
