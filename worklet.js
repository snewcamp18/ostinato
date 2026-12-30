// Ostinato looper engine. Runs on the audio thread: every record, overdub,
// playback and metronome event happens here, sample-accurately.
'use strict';
const NT = 6;
const MAX_LAYERS = 8;
const PRE = 512;           // pre-roll kept for sound-triggered starts (~10 ms)
const mod = (a, n) => { a %= n; return a < 0 ? a + n : a; };

class Looper extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sr = sampleRate;
    this.tr = Array.from({ length: NT }, () => ({
      L: null, R: null, len: 0, mult: 1, playing: false, vol: 1,
      pass: null, layers: [], pk: 0,
    }));
    this.master = 0;      // loop length in samples (0 = none yet, free mode)
    this.g = 0;           // global sample clock
    this.run = false;
    this.mrec = null;     // first (free-length) recording
    this.lat = 0;         // round-trip latency compensation, samples
    this.inMode = 0;      // 0 stereo, 1 input 1, 2 input 2
    this.inGain = 1;
    this.tempo = false; this.bpm = 120; this.beats = 4; this.bars = 4;
    this.metro = true; this.metroVol = 0.5; this.countIn = true;
    this.bl = this.beatLen();
    this.click = 0; this.clickW = 0; this.clickPh = 0;
    this.cal = null;
    this.blk = 0; this.inPk = 0; this.outPk = 0;
    this.thr = 0.016;                                   // trigger level for "when I play"
    this.preL = new Float32Array(PRE); this.preR = new Float32Array(PRE); this.pi = 0;
    this.waitRun = false;                               // transport waits for sound
    this.port.onmessage = (e) => this.cmd(e.data);
  }

  beatLen() { return Math.round((60 / this.bpm) * this.sr); }
  hasContent() { return this.tr.some((t) => t.len > 0) || !!this.mrec; }
  post(m, x) { this.port.postMessage(m, x || []); }

  cmd(m) {
    const t = this.tr[m.i];
    switch (m.t) {
      case 'cfg': {
        const v = m.v;
        if (this.hasContent()) { delete v.tempo; delete v.bpm; delete v.beats; delete v.bars; }
        Object.assign(this, v);
        this.bl = this.beatLen();
        if (!this.hasContent()) {
          if (this.tempo) this.master = this.bl * this.beats * this.bars;
          else { this.master = 0; this.run = false; this.g = 0; }
        }
        break;
      }
      case 'rec': this.rec(m); break;
      case 'stop':
        if (this.mrec && this.mrec.i === m.i) this.finishMaster();
        else if (t.pass) this.endPass(m.i);
        break;
      case 'play': if (t.len) t.playing = !!m.on; break;
      case 'mult': if (!t.len) t.mult = m.v; break;
      case 'vol': t.vol = m.v; break;
      case 'clear': this.clearT(m.i); break;
      case 'undo': this.undo(m.i); break;
      case 'transport':
        if (m.on) {
          if (this.master && !this.run) { this.run = true; this.g = 0; }
        } else {
          if (this.mrec) this.finishMaster();
          for (let k = 0; k < NT; k++) if (this.tr[k].pass) this.endPass(k);
          this.run = false; this.g = 0;
        }
        break;
      case 'cal': this.cal = { b: m.b, n: 0, at: m.at, w: 2 * Math.PI * 1000 / this.sr }; break;
      case 'dump':
        this.post({
          t: 'dump',
          tracks: this.tr.map((x) => ({
            L: x.len ? x.L.slice(0, x.len) : null, R: x.len ? x.R.slice(0, x.len) : null,
            len: x.len, vol: x.vol, playing: x.playing,
          })),
        });
        break;
    }
  }

  rec(m) {
    const t = this.tr[m.i];
    if (t.pass || (this.mrec && this.mrec.i === m.i)) return;
    if (!this.master) {                       // free mode: this take sets the loop length
      if (this.mrec) return;
      this.mrec = { i: m.i, L: m.L, R: m.R, n: 0, wait: m.quant === 2, pL: null, pR: null };
      t.mult = 1;
      return;
    }
    const len = t.len || this.master * t.mult;
    if (!m.L || m.L.length !== len) { this.post({ t: 'retry', i: m.i, len }); return; }
    const first = !t.len;
    if (first) { t.L = m.L; t.R = m.R; t.len = len; t.layers = []; }
    const p = { first, lL: first ? null : m.L, lR: first ? null : m.R, start: 0, stop: Infinity, sig: m.quant === 2, auto: !!m.auto };
    if (p.sig) {
      p.start = Infinity;                       // set when sound arrives
      if (!this.run) this.waitRun = true;
    } else if (!this.run) {
      this.run = true;
      this.g = this.tempo && this.countIn ? -this.bl * this.beats : 0;
    } else if (m.quant) {
      p.start = Math.max(0, Math.ceil(this.g / this.master) * this.master);
    } else {
      p.start = Math.max(0, this.g);
    }
    if (m.auto && !p.sig) p.stop = p.start + len;
    t.pass = p;
    t.playing = true;
  }

  endPass(i) {
    const t = this.tr[i], p = t.pass;
    t.pass = null;
    if (!p) return;
    if (this.g <= p.start) { if (p.first) this.clearT(i); this.syncWait(); return; }   // armed but never started
    if (!p.first) {
      t.layers.push([p.lL, p.lR]);
      if (t.layers.length > MAX_LAYERS) t.layers.shift();
    }
  }

  syncWait() {
    if (this.waitRun && !this.tr.some((t) => t.pass && t.pass.sig)) this.waitRun = false;
  }

  writePre(t, p, g) {                            // put the pre-roll just before the trigger point
    for (let k = 1; k <= PRE; k++) {
      const w = mod(g - this.lat - k, t.len), j = (this.pi - k + PRE) % PRE;
      const a = this.preL[j], b = this.preR[j];
      t.L[w] += a; t.R[w] += b;
      if (p.lL) { p.lL[w] += a; p.lR[w] += b; }
    }
  }

  finishMaster() {
    const r = this.mrec, t = this.tr[r.i];
    this.mrec = null;
    if (r.wait) { return; }                      // stopped before any sound: cancel
    const n = r.n;
    if (n < this.sr * 0.25) { this.post({ t: 'short' }); return; }
    const L = r.L.subarray(0, n), R = r.R.subarray(0, n);
    if (r.pL) for (let k = 0; k < PRE; k++) { L[n - PRE + k] += r.pL[k]; R[n - PRE + k] += r.pR[k]; }  // pre-roll wraps to the loop's end
    const f = Math.min(96, n >> 3);                 // tiny seam fade, kills the loop click
    for (let k = 0; k < f; k++) {
      const a = k / f;
      L[k] *= a; R[k] *= a;
      if (!r.pL) { L[n - 1 - k] *= a; R[n - 1 - k] *= a; }
    }
    t.L = L; t.R = R; t.len = n; t.mult = 1; t.playing = true; t.layers = [];
    this.master = n; this.g = 0; this.run = true;
  }

  clearT(i) {
    const t = this.tr[i];
    if (this.mrec && this.mrec.i === i) this.mrec = null;
    t.L = t.R = null; t.len = 0; t.pass = null; t.layers = []; t.playing = false;
    this.syncWait();
    if (!this.hasContent() && !this.tempo) { this.master = 0; this.run = false; this.g = 0; }
  }

  undo(i) {
    const t = this.tr[i];
    if (this.mrec && this.mrec.i === i) { this.mrec = null; return; }
    if (t.pass) this.endPass(i);
    if (t.layers.length) {
      const [a, b] = t.layers.pop();
      for (let k = 0; k < t.len; k++) { t.L[k] -= a[k]; t.R[k] -= b[k]; }
    } else if (t.len) this.clearT(i);
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const oL = out[0], oR = out[1] || out[0];
    const F = oL.length;
    const inp = inputs[0];
    let a = inp && inp[0], b = inp && inp[1];
    if (!a) a = this.z || (this.z = new Float32Array(F));
    if (!b) b = a;
    if (this.inMode === 1) b = a; else if (this.inMode === 2) a = b;
    const ig = this.inGain;
    let inPk = this.inPk, outPk = this.outPk;

    if (this.cal) {                                   // latency measurement: clicks out, listen in
      const c = this.cal;
      for (let s = 0; s < F; s++) {
        let o = 0;
        for (const at of c.at) { const d = c.n - at; if (d >= 0 && d < 240) o = 0.8 * Math.sin(d * c.w); }
        oL[s] = o; if (oR !== oL) oR[s] = o;
        if (c.n < c.b.length) c.b[c.n] = (a[s] + b[s]) * 0.5;
        c.n++;
      }
      if (c.n >= c.b.length) { this.cal = null; this.post({ t: 'cal', b: c.b }, [c.b.buffer]); }
      return true;
    }

    const tr = this.tr, lat = this.lat, bl = this.bl, bar = bl * this.beats;
    const mr = this.mrec;
    for (let s = 0; s < F; s++) {
      const il = a[s] * ig, ir = b[s] * ig;
      const ia = il > 0 ? il : -il; if (ia > inPk) inPk = ia;
      const loud = ia > this.thr || (ir > 0 ? ir : -ir) > this.thr;
      let l = 0, r = 0;
      if (mr) {
        if (mr.wait && loud) {
          mr.wait = false;
          mr.pL = new Float32Array(PRE); mr.pR = new Float32Array(PRE);
          for (let k = 0; k < PRE; k++) { const j = (this.pi + k) % PRE; mr.pL[k] = this.preL[j]; mr.pR[k] = this.preR[j]; }
        }
        if (!mr.wait && mr.n < mr.L.length) { mr.L[mr.n] = il; mr.R[mr.n] = ir; mr.n++; }
      }
      if (this.waitRun && loud) { this.waitRun = false; this.run = true; this.g = 0; }
      if (this.run) {
        const g = this.g;
        if (this.tempo && (this.metro || g < 0) && mod(g, bl) === 0) {
          this.click = 1; this.clickPh = 0;
          this.clickW = 2 * Math.PI * (mod(g, bar) === 0 ? 1760 : 1175) / this.sr;
        }
        if (g >= 0) {
          for (let k = 0; k < NT; k++) {
            const t = tr[k];
            if (!t.len) continue;
            if (t.playing) {
              const pos = g % t.len, v = t.vol;
              const sl = t.L[pos] * v, sr = t.R[pos] * v;
              l += sl; r += sr;
              const pa = sl > 0 ? sl : -sl; if (pa > t.pk) t.pk = pa;
            }
            const p = t.pass;
            if (p && p.sig && loud) {
              p.sig = false; p.start = g;
              if (p.auto) p.stop = g + t.len;
              this.writePre(t, p, g);
            }
            if (p && g >= p.start) {
              if (g >= p.stop) this.endPass(k);
              else {
                const w = mod(g - lat, t.len);
                t.L[w] += il; t.R[w] += ir;
                if (p.lL) { p.lL[w] += il; p.lR[w] += ir; }
              }
            }
          }
        }
        this.g = g + 1;
      }
      if (this.click > 0.001) {
        const c = Math.sin(this.clickPh) * this.click * this.metroVol * 0.6;
        this.clickPh += this.clickW; this.click *= 0.9988;
        l += c; r += c;
      }
      this.preL[this.pi] = il; this.preR[this.pi] = ir; this.pi = (this.pi + 1) % PRE;
      oL[s] = l; if (oR !== oL) oR[s] = r;
      const oa = l > 0 ? l : -l; if (oa > outPk) outPk = oa;
    }
    if (mr && mr.n >= mr.L.length && this.mrec === mr) this.finishMaster();

    this.inPk = inPk; this.outPk = outPk;
    if (++this.blk >= 10) {
      this.blk = 0;
      this.post({
        t: 'tick', g: this.g, run: this.run, master: this.master,
        mi: this.mrec ? this.mrec.i : -1, mn: this.mrec ? this.mrec.n : 0, mw: !!(this.mrec && this.mrec.wait), wr: this.waitRun,
        lock: this.hasContent(), tempo: this.tempo, bl: this.bl, beats: this.beats,
        inPk, outPk,
        tr: tr.map((t) => [t.len, t.playing ? 1 : 0,
          t.pass ? (this.g < t.pass.start ? 2 : t.pass.first ? 3 : 4) : 0,
          t.layers.length, t.pk, t.mult]),
      });
      this.inPk = this.outPk = 0;
      for (const t of tr) t.pk = 0;
    }
    return true;
  }
}
registerProcessor('looper', Looper);
