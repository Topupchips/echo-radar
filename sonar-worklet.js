// Runs on the audio thread. Plays the chirp and records the mic in the same
// loop, sample for sample, so the timing between "sent" and "heard" is fixed.
// Every `period` samples it posts one recorded frame to the page.
class SonarProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chirp = new Float32Array(0);
    this.period = 2400;
    this.frame = new Float32Array(this.period);
    this.pos = 0;
    this.volume = 0.5;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.chirp) {
        this.chirp = m.chirp;
        this.period = m.period;
        this.frame = new Float32Array(this.period);
        this.pos = 0;
      }
      if (typeof m.volume === 'number') this.volume = m.volume;
    };
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const out = outputs[0];
    const left = out[0];
    const n = left.length;
    const chirp = this.chirp;
    for (let i = 0; i < n; i++) {
      // One speaker only. Two speakers would make two overlapping pings.
      left[i] = this.pos < chirp.length ? chirp[this.pos] * this.volume : 0;
      this.frame[this.pos] = input ? input[i] : 0;
      this.pos++;
      if (this.pos >= this.period) {
        const done = this.frame;
        this.frame = new Float32Array(this.period);
        this.pos = 0;
        this.port.postMessage({ frame: done }, [done.buffer]);
      }
    }
    for (let c = 1; c < out.length; c++) out[c].fill(0);
    return true;
  }
}

registerProcessor('sonar-processor', SonarProcessor);
