'use strict';
{
const $ = (s) => document.querySelector(s);
const NT = 6;
const COLORS = ['#2ec4b6', '#4ea8ff', '#b5e655', '#ff6fa8', '#a991ff', '#e0c88f'];
const MAX_FIRST_SEC = 90;
const LS = {
  get(k, d) { try { const v = localStorage.getItem('ost.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('ost.' + k, JSON.stringify(v)); } catch (e) { /* storage unavailable */ } },
};
const cfg = Object.assign({
  tempo: false, bpm: 120, beats: 4, bars: 4, metro: true, metroVol: 0.5, countIn: true,
  quant: 0, auto: false, trig: -36, inMode: 0, inGain: 1, latMs: null, monitor: false, dev: '', out: '',
}, LS.get('cfg', {}));
const vols = LS.get('vols', Array(NT).fill(1));
const mults = Array(NT).fill(1);
let midiMap = LS.get('midi', {});
let ctx = null, node = null, src = null, stream = null, monGain = null, sr = 48000;
let S = null, tickAt = 0, outLatS = 0, lastTrack = 0, learn = false, learnAct = null, retries = 0;
const saveCfg = () => LS.set('cfg', cfg);
const post = (m, x) => node && node.port.postMessage(m, x || []);
const mod = (a, n) => ((a % n) + n) % n;

/* ---------- toast ---------- */
let toastT = 0;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600);
}

/* ---------- pads ---------- */
const pads = [];
$('#pads').innerHTML = COLORS.map((c, i) => `
  <div class="pad empty" style="--c:${c}" id="p${i}">
    <button class="ring" data-act="pad:${i}" aria-label="Track ${i + 1}">
      <svg viewBox="0 0 100 100"><circle class="trk" cx="50" cy="50" r="45"/><circle class="pr" cx="50" cy="50" r="45" pathLength="100"/></svg>
      <span class="core"><span class="n">${i + 1}</span><span class="st">Tap to record</span><span class="ln"></span></span>
    </button>
    <div class="row">
      <select class="mu" aria-label="Track ${i + 1} length"><option value="1">×1</option><option value="2">×2</option><option value="4">×4</option><option value="8">×8</option></select>
      <button class="sm pl" data-act="play:${i}" disabled>Stop</button>
      <button class="sm un" data-act="undo:${i}" disabled>Undo</button>
      <button class="sm cl" data-act="clear:${i}" disabled>Clear</button>
    </div>
    <div class="vrow"><input type="range" class="vo" min="0" max="1.5" step="0.01" value="${vols[i]}" aria-label="Track ${i + 1} volume"><span class="lv"><i></i></span></div>
  </div>`).join('');
for (let i = 0; i < NT; i++) {
  const el = $('#p' + i);
  const p = {
    el, pr: el.querySelector('.pr'), st: el.querySelector('.st'), ln: el.querySelector('.ln'),
    mu: el.querySelector('.mu'), pl: el.querySelector('.pl'), un: el.querySelector('.un'),
    cl: el.querySelector('.cl'), lv: el.querySelector('.lv i'), cls: 'empty', txt: {},
  };
  p.mu.onchange = () => { mults[i] = +p.mu.value; post({ t: 'mult', i, v: mults[i] }); };
  el.querySelector('.vo').oninput = (e) => { vols[i] = +e.target.value; post({ t: 'vol', i, v: vols[i] }); LS.set('vols', vols); };
  pads.push(p);
}
const setTxt = (p, k, el, v) => { if (p.txt[k] !== v) { p.txt[k] = v; el.textContent = v; } };

/* ---------- actions ---------- */
function trk(i) { return S ? S.tr[i] : [0, 0, 0, 0, 0, 1]; }

function startRec(i, forceLen) {
  if (!S) return;
  const [len] = trk(i);
  if (!S.master) {
    if (S.mi >= 0) return;
    const n = Math.round(MAX_FIRST_SEC * sr);
    const L = new Float32Array(n), R = new Float32Array(n);
    post({ t: 'rec', i, L, R, quant: cfg.quant }, [L.buffer, R.buffer]);
  } else {
    const n = forceLen || len || S.master * trk(i)[5];
    const L = new Float32Array(n), R = new Float32Array(n);
    post({ t: 'rec', i, L, R, quant: cfg.quant, auto: !!cfg.auto }, [L.buffer, R.buffer]);
  }
  lastTrack = i;
  if (!forceLen) retries = 0;
}
function padTap(i) {
  if (!S) return;
  const [len, pl, rs] = trk(i);
  lastTrack = i;
  if (S.mi === i || rs) { post({ t: 'stop', i }); return; }
  if (!len) startRec(i);
  else if (!pl) post({ t: 'play', i, on: true });
  else startRec(i);
}
function togglePlay(i) { const [len, pl] = trk(i); if (len) post({ t: 'play', i, on: !pl }); }
function undo(i) { post({ t: 'undo', i }); }
function clearT(i) { post({ t: 'clear', i }); }
function transport() { if (S) post({ t: 'transport', on: !S.run }); }

const clearArm = {};
function doAct(a, direct) {
  const [k, s] = a.split(':'); const i = +s;
  if (k === 'pad') padTap(i);
  else if (k === 'play') togglePlay(i);
  else if (k === 'undo') { undo(i); lastTrack = i; }
  else if (k === 'undoLast') undo(lastTrack);
  else if (k === 'transport') transport();
  else if (k === 'clear') {
    if (direct || clearArm[i]) { clearT(i); clearTimeout(clearArm[i]); clearArm[i] = 0; pads[i].cl.classList.remove('warn'); pads[i].cl.textContent = 'Clear'; }
    else {
      pads[i].cl.classList.add('warn'); pads[i].cl.textContent = 'Sure?';
      clearArm[i] = setTimeout(() => { clearArm[i] = 0; pads[i].cl.classList.remove('warn'); pads[i].cl.textContent = 'Clear'; }, 2500);
    }
  }
}
const actName = (a) => {
  const [k, s] = a.split(':'); const n = +s + 1;
  return { pad: `Pad ${n}`, play: `Play/stop ${n}`, undo: `Undo ${n}`, clear: `Clear ${n}`, undoLast: 'Undo last', transport: 'Play/stop all' }[k] || a;
};

// Pads and transport fire on press (tight timing); everything else on click.
document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('[data-act]'); if (!el || el.disabled) return;
  if (learn) {
    e.preventDefault();
    document.querySelectorAll('.pick').forEach((x) => x.classList.remove('pick'));
    el.classList.add('pick'); learnAct = el.dataset.act;
    $('#learnT').textContent = `${actName(learnAct)}: now press a pedal or key on your MIDI device.`;
    return;
  }
  const a = el.dataset.act;
  if (a.startsWith('pad:') || a === 'transport') { e.preventDefault(); doAct(a); }
});
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]'); if (!el || learn) return;
  const a = el.dataset.act;
  if (!(a.startsWith('pad:') || a === 'transport')) doAct(a);
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('#bpm') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.matches('select,input[type=range]') && !/^Arrow/.test(e.code)) e.target.blur();
  const m = /^Digit([1-6])$/.exec(e.code);
  if (m) { e.preventDefault(); doAct((e.shiftKey ? 'play:' : 'pad:') + (m[1] - 1)); }
  else if (e.code === 'Space') { e.preventDefault(); transport(); }
  else if (e.code === 'KeyZ' || e.code === 'Backspace') { e.preventDefault(); undo(lastTrack); }
  else if (e.code === 'Escape') { $('#sheet').hidden = true; endLearn(); }
});

/* ---------- top controls ---------- */
function seg(id, key, conv, after) {
  const el = $(id);
  const paint = () => el.querySelectorAll('button').forEach((b) => b.classList.toggle('on', conv(b.dataset.v) === cfg[key]));
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    cfg[key] = conv(b.dataset.v); paint(); saveCfg(); after && after();
  });
  paint();
}
function toggle(id, key, after) {
  const el = $(id);
  const paint = () => { el.classList.toggle('on', !!cfg[key]); el.setAttribute('aria-pressed', !!cfg[key]); };
  el.onclick = () => { cfg[key] = !cfg[key]; paint(); saveCfg(); after && after(); };
  paint();
}
function sendCfg() {
  post({ t: 'cfg', v: {
    tempo: cfg.tempo, bpm: cfg.bpm, beats: cfg.beats, bars: cfg.bars, metro: cfg.metro,
    metroVol: cfg.metroVol, countIn: cfg.countIn, inMode: cfg.inMode, inGain: cfg.inGain,
    lat: Math.round((cfg.latMs || 0) / 1000 * sr), thr: Math.pow(10, cfg.trig / 20),
  } });
}
seg('#mode', 'tempo', (v) => v === 'tempo', () => { paintTempo(); sendCfg(); });
seg('#quant', 'quant', Number);
toggle('#auto', 'auto');
toggle('#metro', 'metro', sendCfg);
toggle('#countIn', 'countIn', sendCfg);
toggle('#mon', 'monitor', () => { if (monGain) monGain.gain.setTargetAtTime(cfg.monitor ? 1 : 0, ctx.currentTime, 0.01); });
const bpmEl = $('#bpm');
function setBpm(v) { cfg.bpm = Math.max(30, Math.min(300, Math.round(v) || 120)); bpmEl.value = cfg.bpm; saveCfg(); sendCfg(); }
bpmEl.value = cfg.bpm;
bpmEl.onchange = () => { setBpm(+bpmEl.value); bpmEl.blur(); };
$('#bpmD').onclick = () => setBpm(cfg.bpm - 1);
$('#bpmU').onclick = () => setBpm(cfg.bpm + 1);
$('#beats').value = cfg.beats; $('#bars').value = cfg.bars;
$('#beats').onchange = (e) => { cfg.beats = +e.target.value; saveCfg(); sendCfg(); };
$('#bars').onchange = (e) => { cfg.bars = +e.target.value; saveCfg(); sendCfg(); };
function paintTempo() {
  const locked = S && S.lock;
  $('#gtempo').style.display = cfg.tempo ? '' : 'none';
  $('#gclick').style.display = cfg.tempo ? '' : 'none';
  $('#gtempo').classList.toggle('dis', !!locked);
  $('#gmode').classList.toggle('dis', !!locked);
}
paintTempo();

/* ---------- settings sheet ---------- */
$('#setb').onclick = () => { $('#sheet').hidden = false; listDevices(); };
$('#close').onclick = () => { $('#sheet').hidden = true; };
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') $('#sheet').hidden = true; });
seg('#inMode', 'inMode', Number, sendCfg);
function range(id, key, fmt, after) {
  const el = $(id), v = $(id + 'V');
  const paint = () => { el.value = cfg[key] ?? 0; v.textContent = fmt(+el.value); };
  el.oninput = () => { cfg[key] = +el.value; v.textContent = fmt(cfg[key]); saveCfg(); after && after(); };
  paint();
  return paint;
}
range('#inGain', 'inGain', (x) => x === 0 ? '−∞ dB' : `${(20 * Math.log10(x)).toFixed(1)} dB`, sendCfg);
range('#trig', 'trig', (x) => `${x} dB`, sendCfg);
range('#metroVol', 'metroVol', (x) => `${Math.round(x * 100)}%`, sendCfg);
const paintLat = range('#lat', 'latMs', (x) => `${x} ms`, sendCfg);
$('#dev').onchange = async (e) => {
  cfg.dev = e.target.value; cfg.devLabel = e.target.selectedOptions[0].textContent; saveCfg();
  try { await openInput(cfg.dev); toast('Input switched'); } catch (err) { toast('Could not open that input'); }
};
$('#out').onchange = async (e) => {
  cfg.out = e.target.value; saveCfg();
  try { await ctx.setSinkId(cfg.out); } catch (err) { toast('Could not switch output'); }
};
async function listDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  const ds = await navigator.mediaDevices.enumerateDevices();
  const cur = stream && stream.getAudioTracks()[0] && stream.getAudioTracks()[0].getSettings().deviceId;
  const fill = (sel, kind, val) => {
    sel.textContent = '';
    const list = ds.filter((d) => d.kind === kind && d.deviceId);
    list.forEach((d, k) => {
      const o = document.createElement('option');
      o.value = d.deviceId; o.textContent = d.label || `${kind === 'audioinput' ? 'Input' : 'Output'} ${k + 1}`;
      if (d.deviceId === val) o.selected = true;
      sel.appendChild(o);
    });
    return list.length;
  };
  fill($('#dev'), 'audioinput', cur || cfg.dev);
  const outs = ctx && 'setSinkId' in ctx ? fill($('#out'), 'audiooutput', cfg.out || 'default') : 0;
  $('#outF').hidden = !outs; $('#outH').hidden = !!outs;
}

/* ---------- latency measurement ---------- */
let calAt = [];
$('#cal').onclick = () => {
  if (!node) return;
  if (S && S.run) post({ t: 'transport', on: false });
  if (monGain) monGain.gain.value = 0;
  const b = new Float32Array(Math.round(3.2 * sr));
  calAt = [0, 1, 2, 3, 4, 5].map((k) => Math.round((0.3 + 0.45 * k) * sr));
  post({ t: 'cal', b, at: calAt }, [b.buffer]);
  $('#calR').textContent = ' Listening…';
};
function calDone(b) {
  if (monGain) monGain.gain.value = cfg.monitor ? 1 : 0;
  let pk = 0; for (let k = 0; k < b.length; k++) { const a = Math.abs(b[k]); if (a > pk) pk = a; }
  if (pk < 0.02) { $('#calR').textContent = ' No click heard. Check the loopback cable or input gain.'; return; }
  const thr = pk * 0.35, ds = [];
  for (const at of calAt) {
    const end = Math.min(b.length, at + Math.round(0.4 * sr));
    for (let k = at; k < end; k++) if (Math.abs(b[k]) > thr) { ds.push(k - at); break; }
  }
  if (ds.length < 3) { $('#calR').textContent = ' Result unclear, try again a bit louder.'; return; }
  ds.sort((x, y) => x - y);
  const ms = Math.round(ds[ds.length >> 1] / sr * 1000);
  cfg.latMs = Math.min(300, ms); saveCfg(); paintLat(); sendCfg();
  $('#calR').textContent = ` Measured ${ms} ms and applied.`;
}

/* ---------- MIDI ---------- */
const ccDown = {};
const keyName = (k) => {
  const [t, rest] = [k[0], k.slice(1)]; const [ch, n] = rest.split('.');
  return `${{ n: 'Note', c: 'CC', p: 'Program' }[t]} ${n} (ch ${+ch + 1})`;
};
function renderMaps() {
  const ks = Object.keys(midiMap);
  $('#maps').innerHTML = ks.length
    ? ks.map((k) => `<div><span>${keyName(k)}</span><b>${actName(midiMap[k])}</b></div>`).join('')
    : '<div><span>No mappings yet</span></div>';
}
renderMaps();
function onMidi(e) {
  const [st, d1, d2] = e.data; const ty = st & 0xf0, ch = st & 15;
  let key = null;
  if (ty === 0x90 && d2 > 0) key = `n${ch}.${d1}`;
  else if (ty === 0xb0) { const id = `c${ch}.${d1}`; if (d2 >= 64) { if (!ccDown[id]) { ccDown[id] = 1; key = id; } } else ccDown[id] = 0; }
  else if (ty === 0xc0) key = `p${ch}.${d1}`;
  if (!key) return;
  if (learn) {
    if (!learnAct) return;
    for (const k in midiMap) if (k === key) delete midiMap[k];
    midiMap[key] = learnAct; LS.set('midi', midiMap); renderMaps();
    toast(`${keyName(key)} → ${actName(learnAct)}`);
    $('#learnT').textContent = 'Mapped. Tap another control, or Done.';
    document.querySelectorAll('.pick').forEach((x) => x.classList.remove('pick')); learnAct = null;
    return;
  }
  const a = midiMap[key]; if (a) doAct(a, true);
}
async function initMIDI() {
  if (!navigator.requestMIDIAccess) { $('#midiS').textContent = 'This browser has no Web MIDI (Safari on iPhone/iPad doesn\'t). Use Chrome or Edge on a computer or Android for MIDI pedals. Bluetooth keyboards still work with the shortcut keys.'; return; }
  try {
    const acc = await navigator.requestMIDIAccess();
    const hook = () => {
      const names = [];
      for (const inp of acc.inputs.values()) { inp.onmidimessage = onMidi; names.push(inp.name); }
      $('#midiS').textContent = names.length ? `Connected: ${names.join(', ')}` : 'No MIDI devices found. Plug one in; it shows up here automatically.';
    };
    hook(); acc.onstatechange = hook;
  } catch (err) { $('#midiS').textContent = 'MIDI access was blocked.'; }
}
function endLearn() { learn = false; learnAct = null; document.body.classList.remove('learning'); $('#learnbar').hidden = true; document.querySelectorAll('.pick').forEach((x) => x.classList.remove('pick')); }
$('#learn').onclick = () => { $('#sheet').hidden = true; learn = true; document.body.classList.add('learning'); $('#learnbar').hidden = false; $('#learnT').textContent = 'Tap a control, then press a pedal or key on your MIDI device.'; };
$('#learnDone').onclick = endLearn;
$('#unmap').onclick = () => { midiMap = {}; LS.set('midi', midiMap); renderMaps(); };

/* ---------- export ---------- */
$('#exp').onclick = () => post({ t: 'dump' });
function exportDone(tracks) {
  const ts = tracks.filter((t) => t.len && t.playing);
  if (!ts.length) { toast('Nothing playing to export'); return; }
  const N = Math.max(...ts.map((t) => t.len));
  const L = new Float32Array(N), R = new Float32Array(N);
  for (const t of ts) for (let k = 0; k < N; k++) { const p = k % t.len; L[k] += t.L[p] * t.vol; R[k] += t.R[p] * t.vol; }
  const buf = new ArrayBuffer(44 + N * 4), v = new DataView(buf);
  const w = (o, s) => { for (let k = 0; k < s.length; k++) v.setUint8(o + k, s.charCodeAt(k)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + N * 4, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, sr, true);
  v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, N * 4, true);
  for (let k = 0, o = 44; k < N; k++, o += 4) {
    v.setInt16(o, Math.max(-1, Math.min(1, L[k])) * 32767, true);
    v.setInt16(o + 2, Math.max(-1, Math.min(1, R[k])) * 32767, true);
  }
  const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  const d = new Date(), pad2 = (x) => String(x).padStart(2, '0');
  const a = document.createElement('a'); a.href = url;
  a.download = `ostinato-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}.wav`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  toast('Mix downloaded');
}

/* ---------- audio engine ---------- */
let inLabel = '', lost = false, reconnecting = false;
function setLost(v) {
  lost = v;
  const m = $('#inLbl'); m.textContent = v ? 'No input' : 'In'; m.classList.toggle('lost', v);
}
// A device came or went: refresh the list, and reconnect the chosen input if it is back.
async function onDevices() {
  await listDevices();
  if (!ctx || reconnecting || !navigator.mediaDevices.enumerateDevices) return;
  const ds = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const want = ds.find((d) => d.deviceId === cfg.dev) || (cfg.devLabel && ds.find((d) => d.label === cfg.devLabel));
  const tr = stream && stream.getAudioTracks()[0];
  const live = tr && tr.readyState === 'live';
  const onIt = live && want && tr.getSettings().deviceId === want.deviceId;
  if (onIt && lost) setLost(false);
  if (want && !onIt && (lost || !live || (cfg.dev && tr.getSettings().deviceId !== cfg.dev))) {
    reconnecting = true;
    try { cfg.dev = want.deviceId; saveCfg(); await openInput(want.deviceId); toast(`${want.label || 'Input'} reconnected`); listDevices(); }
    catch (e) { /* try again on the next change */ }
    reconnecting = false;
  }
}
async function openInput(id) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (src) src.disconnect();
  const a = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, latency: { ideal: 0 } };
  if (id) a.deviceId = { exact: id };
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: a }); }
  catch (e) { if (id) return openInput(''); throw e; }        // keep the chosen input remembered
  src = ctx.createMediaStreamSource(stream);
  src.connect(node); src.connect(monGain);
  const tr = stream.getAudioTracks()[0], mine = stream;
  inLabel = tr.label || 'Your input';
  if (!cfg.dev || tr.getSettings().deviceId === cfg.dev) { cfg.devLabel = inLabel; saveCfg(); }
  setLost(false);
  tr.addEventListener('ended', () => {
    if (stream !== mine) return;
    setLost(true);
    toast(`${inLabel} disconnected. Your loops keep playing; it reconnects when you plug it back in.`);
  });
  if (cfg.latMs == null) {
    const s = stream.getAudioTracks()[0].getSettings();
    cfg.latMs = Math.round(((ctx.baseLatency || 0.005) + (ctx.outputLatency || 0.01) + (s.latency || 0.008)) * 1000);
    saveCfg(); paintLat(); sendCfg();
  }
}
function onMsg(e) {
  const m = e.data;
  if (m.t === 'tick') { S = m; tickAt = performance.now(); }
  else if (m.t === 'retry') { if (retries++ < 3) startRec(m.i, m.len); else retries = 0; }
  else if (m.t === 'short') toast('Too short. Hold on a little longer before stopping.');
  else if (m.t === 'cal') calDone(m.b);
  else if (m.t === 'dump') exportDone(m.tracks);
}
let wake = null;
async function keepAwake() { try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wake = await navigator.wakeLock.request('screen'); } catch (e) { /* not allowed */ } }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { keepAwake(); if (ctx && ctx.state !== 'running') ctx.resume(); }
});

async function start() {
  $('#err').hidden = true;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({ latencyHint: 'interactive' });
    ctx.resume();
    sr = ctx.sampleRate;
    if (!ctx.audioWorklet) throw new Error('This browser is too old for Ostinato (no AudioWorklet). Update it or try Chrome.');
    await ctx.audioWorklet.addModule('worklet.js');
    node = new AudioWorkletNode(ctx, 'looper', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
      channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
    });
    node.port.onmessage = onMsg;
    node.connect(ctx.destination);
    monGain = ctx.createGain(); monGain.gain.value = cfg.monitor ? 1 : 0; monGain.connect(ctx.destination);
    if (cfg.out && ctx.setSinkId) ctx.setSinkId(cfg.out).catch(() => {});
    sendCfg();
    for (let i = 0; i < NT; i++) post({ t: 'vol', i, v: vols[i] });
    await openInput(cfg.dev);
    await ctx.resume();
    outLatS = ((ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * sr;
    $('#start').hidden = true;
    listDevices(); initMIDI(); keepAwake();
    if (navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', onDevices);
  } catch (err) {
    const msg = err && err.name === 'NotAllowedError' ? 'Audio input permission was denied. Allow microphone/input access for this site in your browser settings, then try again.'
      : err && err.name === 'NotFoundError' ? 'No audio input found. Plug in your interface (or enable the built-in mic) and try again.'
      : (err && err.message) || String(err);
    $('#err').textContent = msg; $('#err').hidden = false;
    if (ctx) { ctx.close(); ctx = null; node = null; }
  }
}
const monStart = $('#monStart');
if (monStart) monStart.checked = cfg.monAsked ? !!cfg.monitor : true;
$('#go').onclick = () => {
  if (monStart) { cfg.monitor = monStart.checked; cfg.monAsked = true; saveCfg(); }
  $('#mon').classList.toggle('on', cfg.monitor); $('#mon').setAttribute('aria-pressed', cfg.monitor);
  start();
};
if (!window.isSecureContext) $('#secure').hidden = false;

/* ---------- render loop ---------- */
const fmtT = (s) => s >= 60 ? `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}` : `${s.toFixed(1)} s`;
const meterW = (pk) => Math.max(0, Math.min(1, (20 * Math.log10(pk + 1e-9) + 54) / 54));
let lastLock = null, ticksFor = '', sigFrames = 0, nudged = false;
function frame() {
  requestAnimationFrame(frame);
  if (!S) return;
  let g = S.g;
  if (S.run) g += (performance.now() - tickAt) / 1000 * sr - outLatS;
  if (S.lock !== lastLock) { lastLock = S.lock; paintTempo(); }

  const tp = $('#tp');
  if (tp.classList.contains('on') !== S.run) {
    tp.classList.toggle('on', S.run);
    $('#tpi').innerHTML = S.run ? '<rect x="4" y="4" width="12" height="12" rx="1.5" fill="currentColor"/>' : '<path d="M5 3l12 7-12 7z" fill="currentColor"/>';
  }
  const M = S.master;
  if (M && S.lock || (M && S.tempo)) {
    $('#mfill').style.width = (g < 0 ? 0 : mod(g, M) / M * 100) + '%';
    if (S.tempo) {
      const nb = Math.round(M / S.bl), key = nb + '';
      if (ticksFor !== key) { ticksFor = key; $('#ticks').innerHTML = Array.from({ length: nb - 1 }, (_, k) => `<span class="bt" style="left:${(k + 1) / nb * 100}%;opacity:${(k + 1) % S.beats ? 0.35 : 0.9}"></span>`).join(''); }
      const beat = Math.floor((g < 0 ? g : mod(g, M)) / S.bl);
      $('#mtime').innerHTML = `<b>${Math.round(60 * sr / S.bl)} BPM</b> · ${M / S.bl / S.beats} bar${M / S.bl / S.beats > 1 ? 's' : ''}`;
      $('#mpos').textContent = g < 0 ? `Count-in ${Math.ceil(-g / S.bl)}` : S.run ? `Bar ${Math.floor(beat / S.beats) + 1} · ${beat % S.beats + 1}` : 'Stopped';
    } else {
      if (ticksFor) { ticksFor = ''; $('#ticks').innerHTML = ''; }
      $('#mtime').innerHTML = `<b>${fmtT(M / sr)}</b> loop`;
      $('#mpos').textContent = S.run ? fmtT(Math.max(0, mod(g, M)) / sr) : 'Stopped';
    }
  } else {
    $('#mfill').style.width = '0';
    if (ticksFor) { ticksFor = ''; $('#ticks').innerHTML = ''; }
    $('#mtime').textContent = S.mw ? `Pad ${S.mi + 1} is armed: play to start recording` : S.mi >= 0 ? `Recording first loop on pad ${S.mi + 1}` : 'Tap any pad to record your first loop';
    $('#mpos').textContent = S.mi >= 0 ? fmtT(S.mn / sr) : '';
  }
  if (!cfg.monitor && S.inPk > 0.02 && !nudged && ++sigFrames >= 45) { nudged = true; $('#mon').classList.add('nudge'); toast("Can't hear your synth? Tap Hear input."); }
  if (cfg.monitor && nudged) { nudged = false; sigFrames = 0; $('#mon').classList.remove('nudge'); }
  const tm = $('#thrm'), showT = cfg.quant === 2;
  if (tm.hidden === showT) tm.hidden = !showT;
  if (showT) tm.style.left = meterW(Math.pow(10, cfg.trig / 20)) * 100 + '%';
  const im = $('#inm'), om = $('#outm');
  im.style.width = meterW(S.inPk) * 100 + '%'; im.classList.toggle('hot', S.inPk > 0.98);
  om.style.width = meterW(S.outPk) * 100 + '%'; om.classList.toggle('hot', S.outPk > 0.98);

  for (let i = 0; i < NT; i++) {
    const p = pads[i], [len, pl, rs, ly, pk, mult] = S.tr[i];
    let cls, st, ln = '', prog = 0;
    if (S.mi === i && S.mw) { cls = 'arm'; st = 'Play to start'; }
    else if (S.mi === i) { cls = 'rec'; st = 'Recording'; ln = fmtT(S.mn / sr); prog = (S.mn / sr % 1); }
    else if (rs === 2) { cls = 'arm'; st = cfg.quant === 2 ? 'Play to start' : g < 0 ? `Count-in ${Math.ceil(-g / S.bl)}` : 'Waiting for the one'; }
    else if (rs === 3) { cls = 'rec'; st = 'Recording'; }
    else if (rs === 4) { cls = 'dub'; st = 'Overdubbing'; }
    else if (!len) { cls = 'empty'; st = S.mi >= 0 ? '' : 'Tap to record'; }
    else if (pl) { cls = 'play'; st = S.run ? 'Playing' : 'Paused'; }
    else { cls = 'stop'; st = 'Stopped'; }
    if (len) {
      if (g >= 0 && S.run) prog = mod(g, len) / len;
      ln = `${fmtT(len / sr)}${mult > 1 ? ` · ×${mult}` : ''}${ly ? ` · ${ly + 1} layers` : ''}`;
    }
    if (p.cls !== cls) { p.el.classList.remove(p.cls); p.el.classList.add(cls); p.cls = cls; }
    setTxt(p, 'st', p.st, st);
    setTxt(p, 'ln', p.ln, ln);
    p.pr.style.strokeDashoffset = 100 - prog * 100;
    p.pr.classList.toggle('z', prog < 0.004);
    p.lv.style.height = meterW(pk) * 100 + '%';
    const busy = len > 0 || S.mi === i || rs > 0;
    if (p.pl.disabled === !!len) p.pl.disabled = !len;
    setTxt(p, 'pl', p.pl, pl ? 'Stop' : 'Play');
    if (p.un.disabled === busy) p.un.disabled = !busy;
    if (p.cl.disabled === busy) p.cl.disabled = !busy;
    const muLock = len > 0 || S.mi === i || !S.master || S.mi >= 0;
    if (p.mu.disabled !== muLock) p.mu.disabled = muLock;
    if (len && +p.mu.value !== mult) p.mu.value = mult;
  }
}
requestAnimationFrame(frame);

/* ---------- offline / install ---------- */
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
}
