/* ============================================================
   脉动 Pulse · audio.js
   Web Audio 实时合成 + 前瞻调度器 + iOS 全兼容

   ★ iOS 三大难题的处理（本文件核心）★
   1. 必须用户手势解锁：unlock() 要在 click/touchend 同步调用栈内执行，
      并播放一个 1 采样的静音 buffer 才能真正激活音频通路。
   2. 静音拨片（硬件侧键）：iOS 默认把 Web Audio 视为「环境音」，
      静音键打开时无声。Safari 16.4+ 的 navigator.audioSession.type='playback'
      可声明为媒体播放，绕过静音键。
   3. 后台/来电中断：iOS 会把 AudioContext 变为 'interrupted'，
      已调度的音符全部丢失。回前台后必须 resume() 并「重新锚定时钟」，
      否则会有一堆音符瞬间涌出（俗称 audio burst）。
      → 我们不做自动续播，而是回前台时进入暂停态，等用户确认后重新计时。
   ============================================================ */
window.PL = window.PL || {};

(function (PL) {
  'use strict';

  const AudioCtx = window.AudioContext || window.webkitAudioContext;

  /* ---------------------------------------------------------
     状态
     --------------------------------------------------------- */
  const S = {
    ctx: null,
    master: null,       // 总音量
    comp: null,         // 压缩器（防止叠加削波）
    musicBus: null,     // 音乐
    sfxBus: null,       // 音效
    ready: false,
    unlocked: false,
    muted: false,
    volume: .8,
    usingWebkit: !window.AudioContext && !!window.webkitAudioContext,
    // 调度器
    timer: null,
    lookahead: 25,       // ms，调度器轮询间隔
    scheduleAhead: .12,  // s，向前调度窗口
    chart: null,
    startedAt: 0,        // ctx.currentTime 上的「第 0 拍」时刻
    nextIdx: 0,          // 下一个待调度的 chord 索引
    running: false,
    onNote: null,        // 回调：音符发声（供 UI 做视觉同步）
    lastBeatEmit: -1,
    // 当前章节的音色性格
    tone: 'soft',
    delay: null,
    analyser: null,
    freqData: null,
    waveData: null
  };

  /* 章节音色参数：同一套合成器，三种性格 */
  const TONES = {
    soft:  { kickFrom: 132, kickTo: 44, kickDecay: .32, click: 700,  snareBp: 1500, snareDecay: .16, hatHp: 6400, hatDecay: .05, padCut: 1500, leadWave: 'sine',     leadDecay: .9 },
    warm:  { kickFrom: 156, kickTo: 48, kickDecay: .24, click: 950,  snareBp: 2000, snareDecay: .12, hatHp: 7200, hatDecay: .04, padCut: 2100, leadWave: 'triangle', leadDecay: .55 },
    sharp: { kickFrom: 182, kickTo: 52, kickDecay: .16, click: 1400, snareBp: 2600, snareDecay: .09, hatHp: 8600, hatDecay: .028, padCut: 3000, leadWave: 'square',   leadDecay: .3 }
  };
  function toneOf(v) { return TONES[v] || TONES.soft; }
  function curTone() { return toneOf(S.tone); }

  /* ---------------------------------------------------------
     初始化
     --------------------------------------------------------- */
  function create() {
    if (S.ctx) return S.ctx;
    if (!AudioCtx) return null;

    // iOS 建议用默认采样率，避免额外重采样
    const ctx = new AudioCtx({ latencyHint: 'interactive' });

    const master = ctx.createGain();
    master.gain.value = S.muted ? 0 : S.volume;

    // 压缩器：多音符叠加时抑制削波
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 18;
    comp.ratio.value = 4;
    comp.attack.value = .004;
    comp.release.value = .18;

    const musicBus = ctx.createGain();
    musicBus.gain.value = .85;
    const sfxBus = ctx.createGain();
    sfxBus.gain.value = .9;

    // 立体声延迟（给 lead 一点空间感；移动端开销很小）
    const delay = ctx.createDelay(.6);
    delay.delayTime.value = .28;
    const fb = ctx.createGain();
    fb.gain.value = .28;
    const wet = ctx.createGain();
    wet.gain.value = .22;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2400;
    delay.connect(lp); lp.connect(fb); fb.connect(delay);
    lp.connect(wet); wet.connect(comp);

    musicBus.connect(comp);
    sfxBus.connect(comp);
    comp.connect(master);
    master.connect(ctx.destination);

    S.ctx = ctx;
    S.master = master;
    S.comp = comp;
    S.musicBus = musicBus;
    S.sfxBus = sfxBus;
    // 频谱分析（作为游戏区背景可视化，不参与音质）
    try {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = .8;
      master.connect(analyser);
      S.analyser = analyser;
      S.freqData = new Uint8Array(analyser.frequencyBinCount);
      S.waveData = new Uint8Array(analyser.fftSize);
    } catch (e) {}

    S.delay = delay;
    S.ready = true;
    // ctx 创建后再挂状态监听（init 阶段还没有 ctx）
    try { watchState(); } catch (e) {}
    return ctx;
  }

  /* ---------------------------------------------------------
     ★ iOS 解锁
     必须在用户手势的同步调用栈里执行（不能 await 之后再调）
     --------------------------------------------------------- */
  async function unlock() {
    const ctx = create();
    if (!ctx) return false;

    // 关键 1：显式声明为媒体播放，绕过 iOS 静音拨片
    try {
      if (navigator.audioSession) {
        navigator.audioSession.type = 'playback';
      }
    } catch (e) { /* 旧版 Safari 忽略 */ }

    // 关键 2：播放 1 采样静音 buffer 才能真正点亮音频通路
    try {
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
    } catch (e) {}

    // 关键 3：resume（iOS 上常常返回 pending，需配合静音 buffer）
    try {
      if (ctx.state !== 'running') await ctx.resume();
    } catch (e) {}

    // 兜底：再播一个极短的静音振荡器
    try {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      g.gain.value = 0.0001;
      o.connect(g); g.connect(ctx.destination);
      o.start(ctx.currentTime);
      o.stop(ctx.currentTime + .02);
    } catch (e) {}

    S.unlocked = ctx.state === 'running';
    return S.unlocked;
  }

  /** 同步版解锁（在手势内直接调用，不 await） */
  function unlockSync() {
    const ctx = create();
    if (!ctx) return;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
    try {
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf; src.connect(ctx.destination); src.start(0);
    } catch (e) {}
    if (ctx.state !== 'running') { try { ctx.resume(); } catch (e) {} }
    S.unlocked = ctx.state === 'running';
  }

  /* ---------------------------------------------------------
     音量 / 静音
     --------------------------------------------------------- */
  function setVolume(v) {
    S.volume = Math.max(0, Math.min(1, v));
    if (S.master) {
      const now = S.ctx.currentTime;
      S.master.gain.cancelScheduledValues(now);
      S.master.gain.setTargetAtTime(S.muted ? 0 : S.volume, now, .02);
    }
  }

  function setMuted(m) {
    S.muted = !!m;
    if (S.master && S.ctx) {
      const now = S.ctx.currentTime;
      S.master.gain.cancelScheduledValues(now);
      S.master.gain.setTargetAtTime(S.muted ? 0 : S.volume, now, .015);
    }
    // iOS 静音键：声明媒体播放
    try {
      if (navigator.audioSession) {
        navigator.audioSession.type = S.muted ? 'ambient' : 'playback';
      }
    } catch (e) {}
  }

  /* ---------------------------------------------------------
     合成音色
     所有音色都是程序生成，无任何采样文件
     --------------------------------------------------------- */
  function env(gainNode, t, a, d, peak) {
    const g = gainNode.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(0.0001, t);
    g.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + a);
    g.exponentialRampToValueAtTime(0.0001, t + a + d);
  }

  /** 底鼓：正弦下扫 */
  function kick(t, vel) {
    const T = curTone();
    const o = S.ctx.createOscillator();
    const g = S.ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(T.kickFrom, t);
    o.frequency.exponentialRampToValueAtTime(T.kickTo, t + .12);
    env(g, t, .002, T.kickDecay, .9 * vel);
    o.connect(g); g.connect(S.musicBus);
    o.start(t); o.stop(t + T.kickDecay + .06);
    // 点击感
    const c = S.ctx.createOscillator();
    const cg = S.ctx.createGain();
    c.type = 'triangle';
    c.frequency.value = T.click;
    env(cg, t, .001, .025, .16 * vel);
    c.connect(cg); cg.connect(S.musicBus);
    c.start(t); c.stop(t + .05);
  }

  /** 军鼓：噪声 + 短音调 */
  function snare(t, vel) {
    const T = curTone();
    const noise = noiseBuffer(.2);
    const n = S.ctx.createBufferSource();
    n.buffer = noise;
    const bp = S.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = T.snareBp;
    bp.Q.value = .8;
    const g = S.ctx.createGain();
    env(g, t, .001, T.snareDecay, .34 * vel);
    n.connect(bp); bp.connect(g); g.connect(S.musicBus);
    n.start(t); n.stop(t + T.snareDecay + .05);

    const o = S.ctx.createOscillator();
    const og = S.ctx.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(220, t);
    o.frequency.exponentialRampToValueAtTime(140, t + .08);
    env(og, t, .001, .09, .18 * vel);
    o.connect(og); og.connect(S.musicBus);
    o.start(t); o.stop(t + .12);
  }

  /** 踩镲：高通噪声 */
  function hat(t, vel) {
    const T = curTone();
    const n = S.ctx.createBufferSource();
    n.buffer = noiseBuffer(.05);
    const hp = S.ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = T.hatHp;
    const g = S.ctx.createGain();
    env(g, t, .001, T.hatDecay, .13 * vel);
    n.connect(hp); hp.connect(g); g.connect(S.musicBus);
    n.start(t); n.stop(t + T.hatDecay + .04);
  }

  /** 低音：三角波 + 低通 */
  function bass(t, hz, vel) {
    const o = S.ctx.createOscillator();
    const g = S.ctx.createGain();
    const lp = S.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1200, t);
    lp.frequency.exponentialRampToValueAtTime(300, t + .3);
    lp.Q.value = 4;
    o.type = 'triangle';
    o.frequency.value = hz;
    env(g, t, .008, .34, .3 * vel);
    o.connect(lp); lp.connect(g); g.connect(S.musicBus);
    o.start(t); o.stop(t + .5);
  }

  /** 铺底和声：两个微失谐锯齿 + 低通 */
  function pad(t, hz, vel, dur) {
    const g = S.ctx.createGain();
    const lp = S.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = curTone().padCut;
    lp.Q.value = .7;
    env(g, t, .25, (dur || 2) * .9, .045 * vel);
    lp.connect(g); g.connect(S.musicBus);
    [-6, 6].forEach(det => {
      const o = S.ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = hz;
      o.detune.value = det;
      o.connect(lp);
      o.start(t); o.stop(t + (dur || 2) + .6);
    });
  }

  /** 旋律主音：按章节性格换波形，带一点延迟 */
  function lead(t, hz, vel, dur) {
    const T = curTone();
    const g = S.ctx.createGain();
    const lp = S.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(T.padCut * 1.6, t);
    lp.frequency.exponentialRampToValueAtTime(T.padCut * .9, t + (dur || .5));
    lp.Q.value = 1.1;
    env(g, t, .012, Math.min(1.2, (dur || .5)), .085 * vel);
    lp.connect(g);
    g.connect(S.musicBus);
    if (S.delay) g.connect(S.delay);
    const o = S.ctx.createOscillator();
    o.type = T.leadWave;
    o.frequency.value = hz;
    o.connect(lp);
    o.start(t); o.stop(t + (dur || .5) + .25);
    // 八度下方的弱衬音（soft 章节给一点厚度）
    if (S.tone === 'soft') {
      const o2 = S.ctx.createOscillator();
      const g2 = S.ctx.createGain();
      o2.type = 'sine';
      o2.frequency.value = hz / 2;
      env(g2, t, .03, (dur || .5) * .9, .04 * vel);
      o2.connect(g2); g2.connect(S.musicBus);
      o2.start(t); o2.stop(t + (dur || .5) + .3);
    }
  }

  /** 段落镲：宽带噪声长衰减 */
  function crash(t, vel) {
    const n = S.ctx.createBufferSource();
    n.buffer = noiseBuffer(.8);
    const hp = S.ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 4200;
    const g = S.ctx.createGain();
    env(g, t, .004, .62, .16 * vel);
    n.connect(hp); hp.connect(g); g.connect(S.musicBus);
    n.start(t); n.stop(t + .75);
  }

  /** 段落上扬：滤波扫频噪声 */
  function riser(t, vel, dur) {
    const d = dur || 1.6;
    const n = S.ctx.createBufferSource();
    n.buffer = noiseBuffer(d + .2);
    const bp = S.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.6;
    bp.frequency.setValueAtTime(320, t);
    bp.frequency.exponentialRampToValueAtTime(5200, t + d);
    const g = S.ctx.createGain();
    g.gain.setValueAtTime(.0001, t);
    g.gain.exponentialRampToValueAtTime(.12 * vel, t + d * .92);
    g.gain.exponentialRampToValueAtTime(.0001, t + d);
    n.connect(bp); bp.connect(g); g.connect(S.musicBus);
    n.start(t); n.stop(t + d);
  }

  /** ★ 判定音（玩家点中时的反馈音，随连击升高音高） */
  function hitNote(t, hz, combo, grade) {
    const o = S.ctx.createOscillator();
    const g = S.ctx.createGain();
    o.type = grade === 'perfect' ? 'triangle' : 'sine';
    // 连击越高，加一点上扬
    const lift = Math.min(12, Math.floor(combo / 8));
    o.frequency.setValueAtTime(hz * Math.pow(2, lift / 12), t);
    o.frequency.exponentialRampToValueAtTime(hz * Math.pow(2, lift / 12) * 1.01, t + .1);

    env(g, t, .002, grade === 'perfect' ? .28 : .18, (grade === 'perfect' ? .3 : .2));
    o.connect(g); g.connect(S.sfxBus);
    o.start(t); o.stop(t + .4);

    // Perfect 额外加一个高八度闪烁
    if (grade === 'perfect') {
      const o2 = S.ctx.createOscillator();
      const g2 = S.ctx.createGain();
      o2.type = 'sine';
      o2.frequency.value = hz * 2 * Math.pow(2, lift / 12);
      env(g2, t, .001, .16, .1);
      o2.connect(g2); g2.connect(S.sfxBus);
      o2.start(t); o2.stop(t + .2);
    }
  }

  /** 未点击（Miss）：短促低频 */
  function missNote(t) {
    const o = S.ctx.createOscillator();
    const g = S.ctx.createGain();
    o.type = 'square';
    o.frequency.setValueAtTime(140, t);
    o.frequency.exponentialRampToValueAtTime(70, t + .14);
    env(g, t, .002, .16, .085);
    const lp = S.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 600;
    o.connect(lp); lp.connect(g); g.connect(S.sfxBus);
    o.start(t); o.stop(t + .2);
  }

  /** UI 点击 */
  function uiClick(freq) {
    if (!S.ctx || S.ctx.state !== 'running') return;
    const t = S.ctx.currentTime;
    const o = S.ctx.createOscillator();
    const g = S.ctx.createGain();
    o.type = 'sine';
    o.frequency.value = freq || 660;
    env(g, t, .001, .06, .07);
    o.connect(g); g.connect(S.sfxBus);
    o.start(t); o.stop(t + .1);
  }

  /** 倒计时节拍器：每拍一短音，最后一拍更高（与歌曲网格对齐） */
  function countIn(n, total) {
    if (!S.ctx || S.ctx.state !== 'running') return;
    const t = S.ctx.currentTime + .015;
    const o = S.ctx.createOscillator();
    const g = S.ctx.createGain();
    o.type = 'sine';
    o.frequency.value = n <= 1 ? 1040 : 660;
    env(g, t, .001, n <= 1 ? .12 : .07, n <= 1 ? .2 : .13);
    o.connect(g); g.connect(S.sfxBus);
    o.start(t); o.stop(t + .2);
  }

  /** 过关和弦（大三和弦琶音） */
  function fanfare(baseHz) {
    if (!S.ctx || S.ctx.state !== 'running') return;
    const t0 = S.ctx.currentTime + .02;
    const ratio = [1, 1.25, 1.5, 2];
    ratio.forEach((r, i) => {
      const o = S.ctx.createOscillator();
      const g = S.ctx.createGain();
      o.type = 'triangle';
      o.frequency.value = baseHz * r;
      env(g, t0 + i * .09, .01, .5, .13);
      o.connect(g); g.connect(S.sfxBus);
      o.start(t0 + i * .09); o.stop(t0 + i * .09 + .7);
    });
  }

  /* 噪声 buffer 缓存 */
  let _noise = null;
  function noiseBuffer(sec) {
    if (_noise && _noise.duration >= sec) return _noise;
    const len = Math.max(1, Math.floor(S.ctx.sampleRate * Math.max(sec, .2)));
    const b = S.ctx.createBuffer(1, len, S.ctx.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    _noise = b;
    return b;
  }

  /* ---------------------------------------------------------
     前瞻调度器
     核心思想：每 25ms 检查一次，把未来 120ms 内该发的音符全部
     用 ctx.currentTime 精确排定。这样即使 JS 主线程卡顿，
     音频也不会掉拍（这是 Web Audio 节奏游戏的标准做法）。
     --------------------------------------------------------- */
  /**
   * 开始调度
   * @param chart 谱面
   * @param fromSec 从第几秒开始（用于暂停恢复）。不传则从头开始。
   */
  function startTracking(chart, fromSec) {
    const ctx = create();
    if (!ctx) return;

    // 清掉可能残留的旧调度器，避免双份音符
    if (S.timer) { clearInterval(S.timer); S.timer = null; }

    S.chart = chart;
    S.running = true;
    S.lastBeatEmit = -1;
    // 章节音色性格
    S.tone = chart.chapter && chart.chapter.feel || 'soft';
    if (S.delay && chart.chapter) {
      S.delay.delayTime.value = S.tone === 'soft' ? .34 : S.tone === 'warm' ? .26 : .18;
    }

    if (fromSec && fromSec > 0) {
      // 恢复：把 startedAt 锚到「当前时间 - 已播放秒数」，进度接续
      S.startedAt = ctx.currentTime - fromSec;
      const beat = fromSec / chart.beatDur;
      S.nextIdx = 0;
      while (S.nextIdx < chart.chords.length && chart.chords[S.nextIdx].beat < beat) {
        S.nextIdx++;
      }
    } else {
      // 新开：「第 0 拍」= 当前时间 + 一点点缓冲，避免第一拍漏调度
      S.startedAt = ctx.currentTime + .12;
      S.nextIdx = 0;
    }

    scheduleLoop();
    S.timer = setInterval(scheduleLoop, S.lookahead);
  }

  /** 从指定秒数恢复（语义化别名，供 UI 调用） */
  function startTrackingFrom(fromSec) {
    if (!S.chart) return;
    startTracking(S.chart, fromSec);
  }

  /**
   * ★ 从暂停恢复：AudioContext 的时钟在 suspend 时冻结，
   * 因此 startedAt 无需平移，nextIdx 也不能归零（否则已排定的音符会重发）。
   * 先做 120ms 的快速淡入，避免恢复瞬间挤出的少量音符造成“爆音”。
   */
  function resumeTracking(playedSec) {
    if (!S.chart) return;
    const ctx = create();
    if (!ctx) return;
    const expected = Math.max(0, playedSec || 0);
    const drift = (ctx.currentTime - S.startedAt) - expected;
    if (!isFinite(S.startedAt) || Math.abs(drift) > .5) {
      // 时钟被系统重建过（或在后台被暂停过很久）：按已播放秒数重新锚定，
      // 并跳过已经过去的和弦，绝不补发积压音符。
      S.startedAt = ctx.currentTime - expected;
      S.nextIdx = 0;
      const beat = expected / S.chart.beatDur;
      while (S.nextIdx < S.chart.chords.length && S.chart.chords[S.nextIdx].beat < beat) {
        S.nextIdx++;
      }
    }
    S.running = true;
    if (S.timer) { clearInterval(S.timer); S.timer = null; }
    // 淡入，掩盖暂停期间残留的已排定音符
    try {
      const now = ctx.currentTime;
      S.master.gain.cancelScheduledValues(now);
      S.master.gain.setValueAtTime(.0001, now);
      S.master.gain.exponentialRampToValueAtTime(S.muted ? .0001 : S.volume, now + .12);
    } catch (e) {}
    scheduleLoop();
    S.timer = setInterval(scheduleLoop, S.lookahead);
  }

  /** 恢复主音量（新关卡开始时调用） */
  function restoreGain() {
    if (!S.ctx || !S.master) return;
    try {
      const now = S.ctx.currentTime;
      S.master.gain.cancelScheduledValues(now);
      S.master.gain.setValueAtTime(S.muted ? .0001 : S.volume, now);
    } catch (e) {}
  }

  function scheduleLoop() {
    if (!S.running || !S.ctx) return;
    const ctx = S.ctx;
    // ctx.state 可能是 interrupted（iOS 后台）→ 不调度，等待恢复
    if (ctx.state !== 'running') return;

    const now = ctx.currentTime;
    const horizon = now + S.scheduleAhead;
    const ch = S.chart;
    if (!ch) return;

    const chords = ch.chords;
    while (S.nextIdx < chords.length) {
      const c = chords[S.nextIdx];
      const when = S.startedAt + c.beat * ch.beatDur;
      if (when > horizon) break;
      if (when < now - .05) { S.nextIdx++; continue; }  // 已过期，跳过

      emitChord(c, when, ch);
      S.nextIdx++;
    }
  }

  function emitChord(c, when, ch) {
    const t = Math.max(when, S.ctx.currentTime);
    try {
      switch (c.kind) {
        case 'kick':  kick(t, c.vel); break;
        case 'snare': snare(t, c.vel); break;
        case 'hat':   hat(t, c.vel); break;
        case 'bass':  bass(t, c.hz, c.vel); break;
        case 'pad':   pad(t, c.hz, c.vel, c.dur); break;
        case 'lead':  lead(t, c.hz, c.vel, c.dur); break;
        case 'crash': crash(t, c.vel); break;
        case 'riser': riser(t, c.vel, c.dur); break;
      }
    } catch (e) { /* 单音符失败不中断调度 */ }
  }

  /** 停止调度（暂停/退出时） */
  function stopTracking() {
    S.running = false;
    if (S.timer) { clearInterval(S.timer); S.timer = null; }
  }

  /** 归零曲内时钟（重进关卡时避免沿用上一局的进度） */
  function resetClock() {
    stopTracking();
    S.chart = null;
    S.startedAt = S.ctx ? S.ctx.currentTime : 0;
    S.nextIdx = 0;
  }

  /** 结尾淡出：压低主音量，配合曲末余韵 */
  function fadeOut(sec) {
    if (!S.ctx || !S.master) return;
    const now = S.ctx.currentTime;
    const d = sec || .6;
    try {
      S.master.gain.cancelScheduledValues(now);
      S.master.gain.setValueAtTime(Math.max(.0001, S.master.gain.value), now);
      S.master.gain.exponentialRampToValueAtTime(.0001, now + d);
      setTimeout(() => {
        if (!S.ctx) return;
        const t = S.ctx.currentTime;
        S.master.gain.cancelScheduledValues(t);
        S.master.gain.setValueAtTime(S.muted ? .0001 : S.volume, t);
      }, (d + .12) * 1000);
    } catch (e) {}
  }

  /** 当前曲内时间（秒）。用 AudioContext 时钟，不是 performance.now */
  function songTime() {
    if (!S.ctx || !S.chart) return 0;
    return S.ctx.currentTime - S.startedAt;
  }

  /** 当前拍号（浮点） */
  function currentBeat() {
    if (!S.chart) return 0;
    return songTime() / S.chart.beatDur;
  }

  /**
   * ★ 重新锚定时钟（iOS 从后台回来 / 暂停恢复）
   * 把 startedAt 平移到「当前时间 - 已播放秒数」，让谱面进度接续，
   * 但不会把暂停期间累积的音符一次性补发。
   */
  function reanchor(playedSeconds) {
    if (!S.ctx) return;
    S.startedAt = S.ctx.currentTime - playedSeconds;
    // 重算 nextIdx：跳过已经过去的和弦
    if (S.chart) {
      const beat = playedSeconds / S.chart.beatDur;
      S.nextIdx = 0;
      while (S.nextIdx < S.chart.chords.length && S.chart.chords[S.nextIdx].beat < beat) {
        S.nextIdx++;
      }
    }
  }

  /* ---------------------------------------------------------
     状态监听（iOS 中断处理）
     --------------------------------------------------------- */
  const listeners = { statechange: [], interrupted: [], resumed: [] };
  function on(evt, fn) { (listeners[evt] || (listeners[evt] = [])).push(fn); }
  function emit(evt, data) { (listeners[evt] || []).forEach(fn => { try { fn(data); } catch (e) {} }); }

  let stateWatched = false;
  function watchState() {
    const ctx = S.ctx;
    if (!ctx || stateWatched) return;
    stateWatched = true;

    const handle = () => {
      emit('statechange', ctx.state);
      if (ctx.state === 'running') {
        emit('resumed');
      } else if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        emit('interrupted', ctx.state);
      }
    };
    ctx.addEventListener ? ctx.addEventListener('statechange', handle) : (ctx.onstatechange = handle);

    // iOS 特有：Safari 有时不触发 statechange，用 audioSession 监听
    try {
      if (navigator.audioSession && navigator.audioSession.addEventListener) {
        navigator.audioSession.addEventListener('statechange', () => {
          emit('statechange', 'session:' + navigator.audioSession.state);
          if (navigator.audioSession.state === 'interrupted') emit('interrupted', 'interrupted');
        });
      }
    } catch (e) {}
  }

  /** 从后台回来时调用：尝试恢复并告知结果 */
  async function resumeFromBackground() {
    if (!S.ctx) return false;
    try {
      if (S.ctx.state === 'interrupted' || S.ctx.state === 'suspended') {
        await S.ctx.resume();
      }
      // iOS 有时 resume 后仍不是 running，需要一次静音 buffer 触发
      if (S.ctx.state !== 'running') {
        unlockSync();
      }
      return S.ctx.state === 'running';
    } catch (e) {
      return false;
    }
  }

  /** 取一帧频谱（0..255），供画面做可视化 */
  function spectrum() {
    if (!S.analyser || !S.freqData) return null;
    try {
      S.analyser.getByteFrequencyData(S.freqData);
      return S.freqData;
    } catch (e) { return null; }
  }

  /** 取一帧波形（-1..1 近似），给「心电图」用 */
  function waveform() {
    if (!S.analyser || !S.waveData) return null;
    try {
      S.analyser.getByteTimeDomainData(S.waveData);
      return S.waveData;
    } catch (e) { return null; }
  }

  /* ---------------------------------------------------------
     导出
     --------------------------------------------------------- */
  PL.Audio = {
    get ctx() { return S.ctx; },
    get state() { return S.ctx ? S.ctx.state : 'none'; },
    get unlocked() { return S.unlocked; },
    get muted() { return S.muted; },
    get volume() { return S.volume; },
    create, unlock, unlockSync, setVolume, setMuted,
    startTracking, startTrackingFrom, resumeTracking, stopTracking, resetClock, restoreGain,
    songTime, currentBeat, reanchor, spectrum, waveform,
    hitNote, missNote, uiClick, fanfare, countIn, fadeOut,
    on, resumeFromBackground, watchState,
    // 便于测试
    _S: S
  };
})(window.PL);
