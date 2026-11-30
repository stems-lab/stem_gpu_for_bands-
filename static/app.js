'use strict';

/* ============================================================
   人声伴奏分离 · 浏览器版（整段一次推理 · 时间轴对齐）
   流程：声道均衡（M/S 整段）→ 一次推理出 6 轨 → 六轨任意多选、实时开关 → 导出
   对齐：原曲那条是时间基准，六轨的 currentTime 每 0.5s 被拉到原曲上（>80ms 才纠）
   ============================================================ */

let SR = 44100;
const $ = (id) => document.getElementById(id);

const TRACKS = [
  ['original', '原曲'], ['vocals', '人声'], ['drums', '鼓'],
  ['bass', '贝斯'], ['guitar', '吉他'], ['piano', '钢琴'], ['other', '其他'],
];

const ui = {
  drop: $('drop'), file: $('file'), srcInfo: $('srcInfo'),
  statusDot: $('statusDot'), statusText: $('statusText'), metaInfo: $('metaInfo'),
  midGain: $('midGain'), midVal: $('midVal'),
  sideGain: $('sideGain'), sideVal: $('sideVal'),
  splitBtn: $('splitBtn'), splitFill: $('splitFill'), splitInfo: $('splitInfo'),
  tl: $('tl'), tlHint: $('tlHint'),
  playBtn: $('playBtn'), pauseBtn: $('pauseBtn'), stopBtn: $('stopBtn'), clock: $('clock'),
  masterGain: $('masterGain'), masterVal: $('masterVal'),
  trackList: $('trackList'), tracksHint: $('tracksHint'),
  dlVocals: $('dlVocals'), dlInst: $('dlInst'), exportBtn: $('exportBtn'), exportHint: $('exportHint'),
  log: $('log'), rtfInfo: $('rtfInfo'),
};

const S = {
  ctx: null, buf: null, dur: 0, name: '输出',
  job: null, tracks: [], device: '',
  els: {}, nodes: {}, on: {}, gains: {},
  master: null, playing: false, position: 0,
  pollTimer: null, syncTimer: null, peaks: null, dpr: 1,
  exporting: false,
};

/* ---------------- 工具 ---------------- */
function log(msg, cls) {
  const d = document.createElement('div');
  if (cls) d.className = cls;
  const t = new Date();
  d.textContent = `[${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}] ${msg}`;
  ui.log.appendChild(d);
  ui.log.scrollTop = ui.log.scrollHeight;
}
function setStatus(text, kind) {
  ui.statusText.textContent = text;
  ui.statusDot.className = 'dot' + (kind ? ' ' + kind : '');
}
function fmtTime(sec) {
  sec = Math.max(0, sec || 0);
  return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
}
function fmtSize(bytes) {
  if (!bytes) return '';
  return bytes > 1048576 ? (bytes / 1048576).toFixed(1) + 'MB' : Math.round(bytes / 1024) + 'KB';
}

/* ---------------- WAV 编码（带声道均衡） ---------------- */
function encodeCondWav(buf, mid, side) {
  const n = buf.length;
  const chs = buf.numberOfChannels;
  const L = buf.getChannelData(0);
  const R = chs > 1 ? buf.getChannelData(1) : L;
  const ab = new ArrayBuffer(44 + n * 4);
  const v = new DataView(ab);
  const bytes = n * 4;
  v.setUint32(0, 0x46464952, true);      // RIFF
  v.setUint32(4, 36 + bytes, true);
  v.setUint32(8, 0x45564157, true);      // WAVE
  v.setUint32(12, 0x20746d66, true);     // 'fmt '
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);              // PCM
  v.setUint16(22, 2, true);              // 立体声
  v.setUint32(24, SR, true);
  v.setUint32(28, SR * 4, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 16, true);
  v.setUint32(36, 0x61746164, true);     // 'data'
  v.setUint32(40, bytes, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    const l = L[i], r = R[i];
    const m = (l + r) * 0.5;
    const s = chs > 1 ? (l - r) * 0.5 : 0;
    let lo = m * mid + s * side;
    let ro = m * mid - s * side;
    lo = lo > 1 ? 1 : lo < -1 ? -1 : lo;
    ro = ro > 1 ? 1 : ro < -1 ? -1 : ro;
    v.setInt16(o, (lo * 32767) | 0, true); o += 2;
    v.setInt16(o, (ro * 32767) | 0, true); o += 2;
  }
  return new Uint8Array(ab);
}

/* ---------------- 时间轴波形 ---------------- */
function fitCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const cssW = Math.max(240, ui.tl.clientWidth || 900);
  const cssH = 90;
  const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
  if (ui.tl.width !== w || ui.tl.height !== h) {
    ui.tl.width = w; ui.tl.height = h;
    S.peaks = null;
    if (S.buf) computePeaks();
  }
  S.dpr = dpr;
}
function computePeaks() {
  fitCanvas();
  const W = ui.tl.width;
  const buckets = Math.min(W, 2600);
  const peaks = new Float32Array(buckets);
  const ch0 = S.buf.getChannelData(0);
  const ch1 = S.buf.numberOfChannels > 1 ? S.buf.getChannelData(1) : ch0;
  const per = Math.max(1, Math.floor(ch0.length / buckets));
  for (let b = 0; b < buckets; b++) {
    let m = 0;
    const s = b * per, e = Math.min(ch0.length, s + per);
    for (let i = s; i < e; i += 2) {
      const a = Math.abs(ch0[i]), c = Math.abs(ch1[i]);
      if (a > m) m = a;
      if (c > m) m = c;
    }
    peaks[b] = m;
  }
  S.peaks = peaks;
}
function drawTimeline() {
  fitCanvas();
  const cv = ui.tl, ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height, dpr = S.dpr || 1;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, W, H);
  const mid = H / 2;
  if (S.peaks && S.dur) {
    ctx.strokeStyle = '#333';
    ctx.beginPath();
    for (let x = 0; x < W; x++) {
      const v = S.peaks[Math.floor((x / W) * S.peaks.length)] || 0;
      const y = v * mid * 0.92;
      ctx.moveTo(x + 0.5, mid);
      ctx.lineTo(x + 0.5, mid - y);
      ctx.lineTo(x + 0.5, mid + y);
    }
    ctx.stroke();
    // 已播放部分
    const t = S.playing ? currentTime() : (S.position || 0);
    const px = (Math.min(t, S.dur) / S.dur) * W;
    ctx.fillStyle = 'rgba(63,191,127,0.06)';
    ctx.fillRect(0, 0, px, H);
    ctx.fillStyle = '#e83c3c';
    ctx.fillRect(px - 1, 0, 2, H);
    // 刻度
    ctx.fillStyle = '#7a7a7a';
    ctx.font = (10 * dpr) + 'px sans-serif';
    const step = S.dur > 360 ? 60 : S.dur > 120 ? 30 : S.dur > 60 ? 15 : 5;
    for (let s = 0; s <= S.dur; s += step) {
      const x = (s / S.dur) * W;
      ctx.fillRect(x, H - 6 * dpr, 1 * dpr, 6 * dpr);
      if (s > 0 && (W / (S.dur / step)) > 28 * dpr) ctx.fillText(fmtTime(s), x + 3 * dpr, H - 14 * dpr);
    }
  } else {
    ctx.fillStyle = '#555';
    ctx.font = (12 * dpr) + 'px sans-serif';
    ctx.fillText('载入原曲后显示时间轴', 12 * dpr, 26 * dpr);
  }
}

/* ---------------- 载入 ---------------- */
async function loadFile(file) {
  if (!file) return;
  resetAll();
  S.name = (file.name || '输出').replace(/\.(mp3|m4a|flac|wav|ogg|aac|opus)$/i, '') || '输出';
  if (!S.ctx) {
    S.ctx = new AudioContext({ sampleRate: 44100 });
    SR = S.ctx.sampleRate || 44100;
  }
  await S.ctx.resume();
  setStatus('解码中…', 'busy');
  try {
    const ab = await file.arrayBuffer();
    const buf = await S.ctx.decodeAudioData(ab);
    S.buf = buf;
    S.dur = buf.duration;
    S.position = 0;
    ui.srcInfo.textContent = `${file.name} · ${buf.numberOfChannels === 1 ? '单声道' : '立体声'} · ${fmtTime(S.dur)} · ${buf.sampleRate}Hz`;
    ui.clock.textContent = `0:00 / ${fmtTime(S.dur)}`;
    ui.splitBtn.disabled = false;
    ui.splitInfo.textContent = '待分离';
    ui.tlHint.textContent = '点波形任意位置跳转，六轨共用这条时间轴';
    setStatus('就绪', 'on');
    computePeaks();
    drawTimeline();
    log(`载入 ${file.name}，时长 ${fmtTime(S.dur)}`);
    if (buf.numberOfChannels === 1) log('单声道文件的中置/两侧会退化，声道均衡基本不起作用', 'warn');
  } catch (e) {
    setStatus('解码失败', 'err');
    log('解码失败：' + e.message, 'err');
  }
}

function resetAll() {
  stopPlayback(true);
  S.tracks = []; S.job = null;
  S.els = {}; S.nodes = {}; S.master = null;
  S.on = {}; S.gains = {}; S.position = 0;
  ui.trackList.innerHTML = '<div class="placeholder">还没有结果：载入音频后点「开始分离」</div>';
  ui.splitFill.style.width = '0%';
  ui.playBtn.disabled = ui.pauseBtn.disabled = ui.stopBtn.disabled = true;
  ui.exportBtn.disabled = true;
  ui.dlVocals.classList.add('disabled');
  ui.dlInst.classList.add('disabled');
  ui.dlVocals.removeAttribute('href'); ui.dlInst.removeAttribute('href');
  ui.exportHint.textContent = '按当前勾选与增益混音';
  if (S.pollTimer) { clearTimeout(S.pollTimer); S.pollTimer = null; }
}

/* ---------------- 分离 ---------------- */
async function startSplit() {
  if (!S.buf) return;
  stopPlayback();
  S.tracks = []; S.job = null;
  S.els = {}; S.nodes = {};
  ui.trackList.innerHTML = '<div class="placeholder">推理中…整段一次跑完，别关页面</div>';
  ui.splitBtn.disabled = true;
  ui.exportBtn.disabled = true;
  ui.dlVocals.classList.add('disabled');
  ui.dlInst.classList.add('disabled');
  setStatus('推理中', 'busy');
  const mid = parseFloat(ui.midGain.value);
  const side = parseFloat(ui.sideGain.value);
  const wav = encodeCondWav(S.buf, mid, side);
  log(`声道均衡（中置 ${mid.toFixed(2)} / 两侧 ${side.toFixed(2)}）后上传：${(wav.length / 1048576).toFixed(1)}MB`);
  try {
    const res = await fetch('/api/split?name=' + encodeURIComponent(S.name), {
      method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav,
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || ('HTTP ' + res.status));
    S.job = j.job;
    S.device = j.device || '';
    ui.metaInfo.textContent = j.device ? 'device=' + j.device : '';
    log(`推理已开始（job ${j.job}），设备 ${j.device}`);
    poll();
  } catch (e) {
    setStatus('启动失败', 'err');
    log('分离失败：' + e.message, 'err');
    ui.splitBtn.disabled = false;
    ui.trackList.innerHTML = '<div class="placeholder">分离没跑起来，看日志</div>';
  }
}

function poll() {
  clearTimeout(S.pollTimer);
  S.pollTimer = setTimeout(async () => {
    if (!S.job) return;
    let again = false;
    try {
      const res = await fetch('/api/job/' + S.job);
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || ('HTTP ' + res.status));
      const el = j.elapsed || 0;
      ui.splitInfo.textContent = `${j.status === 'running' ? '推理中' : (j.status === 'error' ? '失败' : '完成')} ${el.toFixed(1)}s`;
      ui.rtfInfo.textContent = `推理 ${el.toFixed(1)}s / 音频 ${fmtTime(S.dur)}`;
      if (j.status === 'running') {
        const est = Math.max(3, S.dur / 4);
        ui.splitFill.style.width = Math.min(96, (el / est) * 100).toFixed(1) + '%';
        again = true;
      } else if (j.status === 'error') {
        setStatus('推理失败', 'err');
        log('推理失败：' + (j.error || '未知错误'), 'err');
        ui.splitBtn.disabled = false;
        ui.trackList.innerHTML = '<div class="placeholder">推理失败，看日志与 split.log</div>';
      } else {
        onSplitDone(j);
      }
    } catch (e) {
      log('轮询失败：' + e.message, 'warn');
      again = true;
    }
    if (again) poll();
  }, 700);
}

function onSplitDone(j) {
  S.tracks = j.tracks || [];
  ui.splitFill.style.width = '100%';
  ui.splitBtn.disabled = false;
  ui.splitInfo.textContent = `完成 ${(j.elapsed || 0).toFixed(1)}s`;
  ui.rtfInfo.textContent = `整段推理 ${(j.elapsed || 0).toFixed(1)}s / ${fmtTime(S.dur)} 音频`;
  if (!S.tracks.length) {
    setStatus('没有输出', 'err');
    return;
  }
  renderTracks();
  ui.playBtn.disabled = false;
  ui.exportBtn.disabled = false;
  ui.pauseBtn.disabled = true;
  ui.stopBtn.disabled = true;
  setStatus('六轨就绪', 'on');
  const ratio = (S.dur / Math.max(0.1, j.elapsed || 1)).toFixed(1);
  log(`分离完成：${S.tracks.length} 条（含原曲），用时 ${(j.elapsed || 0).toFixed(1)}s（约 ${ratio}× 实时）`, 'ok');
  drawTimeline();
}

/* ---------------- 轨道 UI ---------------- */
function renderTracks() {
  ui.trackList.innerHTML = '';
  for (const [name, label] of TRACKS) {
    const t = S.tracks.find(x => x.name === name);
    if (!t) continue;
    if (!(name in S.gains)) S.gains[name] = 1;
    if (!(name in S.on)) S.on[name] = (name !== 'original');   // 原曲默认不混入，只当时间基准

    const row = document.createElement('div');
    row.className = 'trackrow';
    row.dataset.track = name;

    const btn = document.createElement('button');
    btn.className = 'tbtn' + (S.on[name] ? ' on' : '');
    btn.textContent = label;
    btn.title = name === 'original' ? '原曲：时间基准，也可打开做 A/B 对听' : '点击开关这一轨（可同时开多个）';
    btn.addEventListener('click', () => {
      S.on[name] = !S.on[name];
      btn.classList.toggle('on', S.on[name]);
      applyGains();
      if (S.playing && S.on[name]) joinTrack(name);
      log(`${label} ${S.on[name] ? '已加入' : '已关闭'}混音`);
    });

    const gainWrap = document.createElement('div');
    gainWrap.className = 'tgain';
    const lab = document.createElement('div');
    lab.className = 'slabel';
    lab.innerHTML = `<span>音量</span><span class="val">${S.gains[name].toFixed(2)}</span>`;
    const rng = document.createElement('input');
    rng.type = 'range'; rng.min = '0'; rng.max = '1.5'; rng.step = '0.01'; rng.value = S.gains[name];
    rng.addEventListener('input', () => {
      S.gains[name] = parseFloat(rng.value);
      lab.querySelector('.val').textContent = S.gains[name].toFixed(2);
      applyGains();
    });
    gainWrap.appendChild(lab); gainWrap.appendChild(rng);

    const meta = document.createElement('div');
    meta.className = 'tname';
    meta.textContent = `${fmtTime(t.seconds)}\n${fmtSize(t.bytes)}`;
    meta.style.whiteSpace = 'pre-line';

    const dl = document.createElement('a');
    dl.className = 'tdl';
    dl.href = t.url;
    dl.download = `${S.name}_${name}.wav`;
    dl.textContent = '下载';

    row.appendChild(btn); row.appendChild(gainWrap); row.appendChild(meta); row.appendChild(dl);
    ui.trackList.appendChild(row);

    const el = new Audio(t.url);
    el.preload = 'auto';
    el.crossOrigin = 'anonymous';
    S.els[name] = el;
  }
  ui.tracksHint.textContent = '原曲 + 六轨共用同一条时间轴：可同时开多个，开关立即生效';
}

/* ---------------- 播放 ---------------- */
async function ensureNodes() {
  if (!S.ctx) {
    S.ctx = new AudioContext();
    SR = S.ctx.sampleRate;
  }
  await S.ctx.resume();
  if (!S.master) {
    S.master = S.ctx.createGain();
    S.master.gain.value = parseFloat(ui.masterGain.value) || 1;
    S.master.connect(S.ctx.destination);
  }
  for (const t of S.tracks) {
    if (S.nodes[t.name]) continue;
    const el = S.els[t.name];
    if (!el) continue;
    const src = S.ctx.createMediaElementSource(el);
    const g = S.ctx.createGain();
    src.connect(g); g.connect(S.master);
    S.nodes[t.name] = { src, g };
  }
  applyGains();
}

function applyGains() {
  if (S.master) S.master.gain.value = parseFloat(ui.masterGain.value) || 1;
  for (const [name, node] of Object.entries(S.nodes)) {
    const g = S.on[name] ? (S.gains[name] != null ? S.gains[name] : 1) : 0;
    node.g.gain.value = g;
  }
}

function currentTime() {
  const el = S.els.original || S.els.vocals;
  return el ? el.currentTime : (S.position || 0);
}

function joinTrack(name) {
  const el = S.els[name];
  const m = S.els.original;
  if (!el) return;
  try { el.currentTime = m ? m.currentTime : (S.position || 0); } catch (e) {}
  el.play().catch(() => {});
}

async function play() {
  if (!S.tracks.length) return;
  await ensureNodes();
  const els = Object.values(S.els);
  const from = S.position || 0;
  for (const el of els) { try { el.currentTime = from; } catch (e) {} }
  els.forEach(el => el.play().catch(() => {}));
  S.playing = true;
  ui.playBtn.disabled = true;
  ui.pauseBtn.disabled = false;
  ui.stopBtn.disabled = false;
  setStatus('播放中', 'on');
  startSync();
  tick();
}

function pause() {
  S.position = currentTime();
  Object.values(S.els).forEach(el => { try { el.pause(); } catch (e) {} });
  S.playing = false;
  stopSync();
  ui.playBtn.disabled = false;
  ui.pauseBtn.disabled = true;
  setStatus('已暂停', '');
  drawTimeline();
}

function stopPlayback(silent) {
  Object.values(S.els).forEach(el => { try { el.pause(); el.currentTime = 0; } catch (e) {} });
  S.playing = false;
  S.position = 0;
  stopSync();
  if (!silent) {
    ui.playBtn.disabled = !S.tracks.length;
    ui.pauseBtn.disabled = true;
    ui.stopBtn.disabled = true;
    ui.clock.textContent = `0:00 / ${fmtTime(S.dur)}`;
    ui.splitFill.style.width = S.tracks.length ? '100%' : '0%';
    drawTimeline();
  }
}

function startSync() {
  stopSync();
  S.syncTimer = setInterval(() => {
    if (!S.playing) return;
    const m = S.els.original;
    if (!m) return;
    const mt = m.currentTime;
    S.position = mt;
    for (const [name, el] of Object.entries(S.els)) {
      if (name === 'original' || !S.on[name] || el.seeking) continue;
      if (Math.abs(el.currentTime - mt) > 0.08) el.currentTime = mt;   // 漂了才拉回，避免频繁 seek
    }
  }, 500);
}
function stopSync() {
  if (S.syncTimer) { clearInterval(S.syncTimer); S.syncTimer = null; }
}

function tick() {
  if (!S.playing) return;
  const t = currentTime();
  ui.clock.textContent = `${fmtTime(t)} / ${fmtTime(S.dur)}`;
  ui.splitFill.style.width = (S.dur ? (t / S.dur) * 100 : 0).toFixed(1) + '%';
  drawTimeline();
  if (t >= S.dur - 0.05) { pause(); return; }
  requestAnimationFrame(tick);
}

function seek(t) {
  if (!S.dur) return;
  const target = Math.max(0, Math.min(S.dur - 0.05, t));
  S.position = target;
  for (const el of Object.values(S.els)) {
    try { el.currentTime = target; } catch (e) {}
  }
  ui.clock.textContent = `${fmtTime(target)} / ${fmtTime(S.dur)}`;
  if (S.playing) Object.values(S.els).forEach(el => el.play().catch(() => {}));
  drawTimeline();
}

/* ---------------- 导出 ---------------- */
async function doExport() {
  if (!S.job || S.exporting) return;
  S.exporting = true;
  ui.exportBtn.disabled = true;
  ui.exportHint.textContent = '混音导出中…';
  try {
    const res = await fetch('/api/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ job: S.job, name: S.name, on: S.on, gain: S.gains }),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || ('HTTP ' + res.status));
    if (j.vocals) { ui.dlVocals.href = j.vocals; ui.dlVocals.classList.remove('disabled'); }
    else ui.dlVocals.classList.add('disabled');
    if (j.inst) { ui.dlInst.href = j.inst; ui.dlInst.classList.remove('disabled'); }
    else ui.dlInst.classList.add('disabled');
    const parts = [];
    if (j.vocalsInfo) parts.push(`人声 ${fmtTime(j.vocalsInfo.seconds)} ${fmtSize(j.vocalsInfo.bytes)}`);
    if (j.instInfo) parts.push(`乐器 ${fmtTime(j.instInfo.seconds)} ${fmtSize(j.instInfo.bytes)}`);
    ui.exportHint.textContent = '已生成：' + (parts.join(' / ') || '无');
    log('导出完成：' + (parts.join(' / ') || '无'), 'ok');
  } catch (e) {
    ui.exportHint.textContent = '导出失败';
    log('导出失败：' + e.message, 'err');
  } finally {
    S.exporting = false;
    ui.exportBtn.disabled = false;
  }
}

/* ---------------- 事件 ---------------- */
ui.midGain.addEventListener('input', () => { ui.midVal.textContent = parseFloat(ui.midGain.value).toFixed(2); });
ui.sideGain.addEventListener('input', () => { ui.sideVal.textContent = parseFloat(ui.sideGain.value).toFixed(2); });
ui.masterGain.addEventListener('input', () => {
  ui.masterVal.textContent = parseFloat(ui.masterGain.value).toFixed(2);
  applyGains();
});
ui.file.addEventListener('change', (e) => loadFile(e.target.files[0]));
ui.drop.addEventListener('dragover', (e) => { e.preventDefault(); ui.drop.classList.add('hot'); });
ui.drop.addEventListener('dragleave', () => ui.drop.classList.remove('hot'));
ui.drop.addEventListener('drop', (e) => {
  e.preventDefault(); ui.drop.classList.remove('hot');
  loadFile(e.dataTransfer.files[0]);
});
ui.splitBtn.addEventListener('click', startSplit);
ui.playBtn.addEventListener('click', play);
ui.pauseBtn.addEventListener('click', pause);
ui.stopBtn.addEventListener('click', () => stopPlayback());
ui.exportBtn.addEventListener('click', doExport);
ui.tl.addEventListener('click', (e) => {
  if (!S.dur) return;
  const rect = ui.tl.getBoundingClientRect();
  seek(((e.clientX - rect.left) / rect.width) * S.dur);
});
window.addEventListener('resize', () => { if (S.buf) { computePeaks(); drawTimeline(); } });

/* ---------------- 启动 ---------------- */
(function boot() {
  ui.midVal.textContent = parseFloat(ui.midGain.value).toFixed(2);
  ui.sideVal.textContent = parseFloat(ui.sideGain.value).toFixed(2);
  ui.masterVal.textContent = parseFloat(ui.masterGain.value).toFixed(2);
  fitCanvas();
  drawTimeline();
  setStatus('就绪', 'on');
  log('页面就绪：载入原曲 → 开始分离 → 六轨任意开关，共用一条时间轴');
})();
