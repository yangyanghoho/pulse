/* ============================================================
   脉动 Pulse · ui.js
   Canvas 渲染 / 输入 / 视图流转 / PWA / iOS 音频生命周期
   ============================================================ */
(function (PL) {
  'use strict';

  const A = PL.Audio, G = PL.Game, C = PL.Charts;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const el = (tag, cls, html) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  };
  const icon = g => `<svg><use href="#i-${g}"/></svg>`;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  /* ---------------------------------------------------------
     状态
     --------------------------------------------------------- */
  const S = {
    view: 'loading',
    settings: null,
    chapterIdx: 0,
    levelId: null,
    chart: null,
    session: null,
    running: false,
    paused: false,
    phase: 'idle',            // idle | countdown | playing | paused | finishing
    pausedAtSec: 0,
    pauseReason: null,
    finishTimer: 0,
    raf: null,
    lastFrame: 0,
    canvas: null, ctx2d: null, dpr: 1, w: 0, h: 0,
    // 视觉
    lanePulse: [0, 0],
    laneHit: [0, 0],
    dust: [],
    shockwaves: [],
    spectrum: null,
    quality: 'high',          // high | low（低端设备自动降级）
    frameAvg: 16,
    lowFrames: 0,
    beatPulse: 0,
    particles: [],
    trails: [],
    // 判定显示
    judgeTimeout: null,
    // 音频偏移（用户校准，ms）
    offsetSec: 0,
    isIOS: /iPad|iPhone|iPod/.test(navigator.userAgent) ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),
    isStandalone: window.matchMedia('(display-mode: standalone)').matches ||
                  navigator.standalone === true,
    audioOK: false,
    pendingResume: false
  };

  /* ---------------------------------------------------------
     主题
     --------------------------------------------------------- */
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    S.settings.theme = t;
    G.writeSettings(S.settings);
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t === 'light' ? '#f4f5fa' : '#08080f');
    const b = $('#btn-theme');
    if (b) b.innerHTML = icon(t === 'dark' ? 'sun' : 'moon');
    $$('[data-theme-opt]').forEach(x => x.classList.toggle('is-on', x.dataset.themeOpt === t));
  }
  function toggleTheme() {
    applyTheme(S.settings.theme === 'dark' ? 'light' : 'dark');
  }

  /* ---------------------------------------------------------
     章节色相 → CSS 变量
     --------------------------------------------------------- */
  function setHue(h1, h2) {
    document.documentElement.style.setProperty('--hue', h1);
    document.documentElement.style.setProperty('--hue2', h2);
  }

  /* ---------------------------------------------------------
     视图
     --------------------------------------------------------- */
  function showView(name) {
    if (S.view === name) return;
    const prev = $('#view-' + S.view);
    const next = $('#view-' + name);
    if (prev) prev.classList.remove('is-active');
    if (next) next.classList.add('is-active');
    S.view = name;
    document.body.setAttribute('data-view', name);
    if (next) next.scrollTop = 0;
  }

  /* ---------------------------------------------------------
     Toast
     --------------------------------------------------------- */
  function toast(msg, kind) {
    const root = $('#toast-root');
    const t = el('div', 'toast', String(msg));
    if (kind) t.dataset.k = kind;
    root.appendChild(t);
    while (root.children.length > 3) root.firstChild.remove();
    setTimeout(() => {
      t.style.transition = 'opacity .2s, transform .2s';
      t.style.opacity = '0';
      t.style.transform = 'translateY(-8px)';
      setTimeout(() => t.remove(), 220);
    }, 2000);
  }

  /* ---------------------------------------------------------
     顶栏状态
     --------------------------------------------------------- */
  function renderTopbar() {
    const s = S.settings;
    const sb = $('#btn-sound');
    if (sb) {
      sb.innerHTML = icon(s.muted ? 'mute' : 'volume');
      sb.setAttribute('aria-label', s.muted ? '取消静音' : '静音');
    }
  }

  /* ---------------------------------------------------------
     首页
     --------------------------------------------------------- */
  function renderHome() {
    const st = G.stats();
    $('#home-stats').innerHTML = [
      [st.cleared + '/' + st.total, '已通关'],
      [st.sRank, 'S 以上'],
      [st.plays, '总游玩']
    ].map(([v, l]) => `<div class="hstat"><b>${v}</b><small>${l}</small></div>`).join('');
    const hint = $('#hero-hint');
    hint.textContent = A.unlocked ? '声音已就绪' : '点击后才会启用声音';
    hint.classList.toggle('is-on', A.unlocked);
    showView('home');
  }

  /* ---------------------------------------------------------
     选关
     --------------------------------------------------------- */
  function renderSelect() {
    const chapters = C.CHAPTERS;
    const levels = C.allLevels();
    const save = G.loadSave();

    // 章节标签
    const tabs = $('#chapter-tabs');
    tabs.innerHTML = '';
    chapters.forEach((ch, i) => {
      const done = levels.filter(l => l.chapterIdx === i && save.levels[l.id] && save.levels[l.id].best).length;
      const b = el('button', 'ctab' + (i === S.chapterIdx ? ' is-on' : ''));
      b.type = 'button';
      b.style.setProperty('--ch', ch.hue);
      b.innerHTML = `<span class="ctab-dot"></span>${ch.n}<em>${done}/5</em>`;
      b.addEventListener('click', () => {
        S.chapterIdx = i;
        A.uiClick(520 + i * 90);
        renderSelect();
      });
      tabs.appendChild(b);
    });

    // 进度
    const st = G.stats();
    $('#select-progress').textContent = `${st.cleared} / ${st.total} 通关 · ${st.sRank} 个 S`;

    // 关卡卡
    const ch = chapters[S.chapterIdx];
    setHue(ch.hue, ch.hue2);
    const grid = $('#level-grid');
    grid.innerHTML = '';
    levels.filter(l => l.chapterIdx === S.chapterIdx).forEach((lv, i) => {
      const unlocked = !!save.unlocked[lv.id];
      const best = save.levels[lv.id] && save.levels[lv.id].best;
      const card = el('button', 'lv-card' + (unlocked ? '' : ' is-locked'));
      card.type = 'button';
      card.style.setProperty('--ch', lv.hue);
      card.style.animationDelay = (i * .05) + 's';
      card.disabled = !unlocked;

      const rankHtml = best
        ? `<span class="lv-rank" data-r="${best.rank}">${best.rank}</span>`
        : `<span class="lv-rank is-empty">—</span>`;

      card.innerHTML =
        `<span class="lv-top">
          <span class="lv-num">
            <span class="lv-idx">${String(i + 1).padStart(2, '0')}</span>
            <span class="lv-name">${lv.name}</span>
            <span class="lv-en">${lv.nameEn}</span>
          </span>
          ${rankHtml}
        </span>
        <span class="lv-meta">
          <span>${icon('wave')}${lv.bpm} BPM</span>
          ${best ? `<span>${icon('star')}${best.score.toLocaleString()}</span>` : ''}
          ${best ? `<span>${Math.round(best.acc * 100)}%</span>` : ''}
        </span>` +
        (unlocked ? '' : `<span class="lv-lock">${icon('lock')}</span>`);

      if (unlocked) {
        card.addEventListener('click', () => enterLevel(lv.id));
      }
      grid.appendChild(card);
    });

    showView('select');
  }

  /* ---------------------------------------------------------
     ★ 进入关卡
     --------------------------------------------------------- */
  async function enterLevel(levelId) {
    const levels = C.allLevels();
    const lv = levels.find(l => l.id === levelId);
    if (!lv) return;

    // 重新进入时先清理上一局（重试/连关/从结算回来都走同一条路径）
    stopPlay();
    clearCountdown();
    A.stopTracking();
    A.resetClock();

    S.levelId = levelId;
    S.pausedAtSec = 0;
    S.pauseReason = null;
    S.resumeRestartsCountdown = false;
    const chart = C.buildChart(lv.chapterIdx, lv.subIdx, 0);
    S.chart = chart;
    setHue(lv.hue, lv.hue2);

    // ★ 关键：在手势调用栈内同步解锁音频
    if (!A.unlocked) A.unlockSync();
    // 同步解锁在 iOS 上常返回 suspended，用静音 buffer 兜底
    await A.unlock();
    S.audioOK = A.state === 'running';
    if (!S.audioOK) {
      toast('声音未启用，请再点一次开始', 'bad');
    }

    S.session = new G.Session(chart, { hp: true });
    S.paused = false;
    S.phase = 'countdown';
    showView('play');
    requestWakeLock();
    resizeCanvas();
    renderPlayHud();
    startCountdown();
  }

  /* ---------------------------------------------------------
     倒计时 → 开始
     --------------------------------------------------------- */
  let cdTimer = null;
  function clearCountdown() {
    if (cdTimer) { clearInterval(cdTimer); cdTimer = null; }
    const box = $('#countdown');
    if (box) box.hidden = true;
  }

  function startCountdown() {
    const box = $('#countdown');
    const num = $('#cd-num');
    const hint = $('#cd-hint');
    box.hidden = false;
    if (hint) hint.textContent = '准备';
    // 倒计时与谱面同速：4 拍预备，每拍 = 谱面 beatDur（下限 380ms 防止过快）
    const beatMs = S.chart ? clamp(S.chart.beatDur * 1000, 380, 720) : 620;
    let n = 3;
    const paint = txt => {
      num.textContent = txt;
      num.style.animation = 'none';
      void num.offsetWidth;
      num.style.animation = '';
    };
    paint(n);

    // 倒计时期间播放节拍器提示音（最后一拍更高）
    let beat = 0;
    const tick = () => {
      A.countIn(3 - Math.min(2, beat), 3);
      beat++;
      if (navigator.vibrate && S.settings.haptics) navigator.vibrate(16);
    };
    tick();

    clearInterval(cdTimer);
    cdTimer = setInterval(() => {
      n--;
      if (n > 0) {
        paint(n);
        tick();
      } else if (n === 0) {
        paint('GO');
        if (hint) hint.textContent = '跟着拍子';
        tick();
      } else {
        clearCountdown();
        beginPlay();
      }
    }, beatMs);
  }

  /* ---------------------------------------------------------
     ★ 开始播放（音频 + 渲染循环）
     --------------------------------------------------------- */
  function beginPlay() {
    if (!S.chart) return;
    S.phase = 'playing';
    S.running = true;
    S.paused = false;
    S.session = new G.Session(S.chart, { hp: true });
    S.particles = [];
    S.trails = [];
    S.lanePulse = [0, 0];
    S.laneHit = [0, 0];
    S.lastFrame = performance.now();
    S.finishTimer = 0;
    S.lastMilestone = 0;
    S.frameAvg = 16;
    S.lowFrames = 0;
    if (S.quality === 'low') S.quality = 'high';

    A.restoreGain();
    A.startTracking(S.chart);
    renderPlayHud();
    loop();
  }

  function stopPlay() {
    S.running = false;
    S.phase = 'idle';
    A.stopTracking();
    if (S.raf) { cancelAnimationFrame(S.raf); S.raf = null; }
    releaseWakeLock();
  }

  /* ---------------------------------------------------------
     渲染循环
     --------------------------------------------------------- */
  function loop() {
    if (!S.running) return;
    S.raf = requestAnimationFrame(loop);
    const now = performance.now();
    const raw = now - S.lastFrame;
    const dt = Math.min(.05, raw / 1000);
    S.lastFrame = now;

    // 自适应画质：连续掉帧就关掉浮尘/声纹，保证判定手感优先
    if (raw > 0 && raw < 200) {
      S.frameAvg += (raw - S.frameAvg) * .05;
      if (S.frameAvg > 26) {
        if (++S.lowFrames > 45 && S.quality === 'high') {
          S.quality = 'low';
          S.dust.length = 0;
        }
      } else if (S.frameAvg < 19) {
        S.lowFrames = 0;
      }
    }

    if (!S.paused) {
      update(dt);
      draw(dt);
    }
  }

  /* 时间源：以 AudioContext 为主时钟 */
  function songBeat() {
    if (!S.chart) return 0;
    // 用音频时钟，加上用户校准偏移
    const t = A.songTime() - S.offsetSec;
    return t / S.chart.beatDur;
  }

  let lastJudgedCursor = 0;
  function update(dt) {
    if (!S.session || !S.chart) return;
    const beat = songBeat();

    // 超时判 Miss
    const before = S.session.counts.miss;
    S.session.tick(beat);
    if (S.session.counts.miss > before) {
      showJudge('miss');
      flashMiss();
    }

    // 更新视觉衰减
    for (let i = 0; i < 2; i++) {
      S.lanePulse[i] = Math.max(0, S.lanePulse[i] - dt * 3.6);
      S.laneHit[i] = Math.max(0, S.laneHit[i] - dt * 4.2);
    }
    S.beatPulse = Math.max(0, S.beatPulse - dt * 4);

    // 强拍脉冲
    const barBeat = beat % 4;
    if (barBeat < .08 && Math.abs(beat - Math.round(beat)) < .08) {
      const b = Math.round(beat);
      if (b !== lastBeatCursor) {
        lastBeatCursor = b;
        S.beatPulse = b % 4 === 0 ? 1 : .5;
        if (b % 4 === 0) {
          S.trails.push({ t: 0, life: .8 });
          if (navigator.vibrate && S.settings.haptics && b % 8 === 0) navigator.vibrate(8);
        }
      }
    }

    // 音频数据（每帧取一次，绘制和尘埃共用）
    S.spectrum = A.spectrum();

    // 环境浮尘：缓慢上升，被强拍推一下（低画质时关闭）
    if (S.quality === 'high' && S.dust.length < 22 && Math.random() < .18) {
      S.dust.push({
        x: Math.random() * S.w,
        y: S.h * (.25 + Math.random() * .75),
        r: .8 + Math.random() * 1.8,
        vy: -(6 + Math.random() * 18),
        vx: (Math.random() - .5) * 8,
        a: .12 + Math.random() * .25,
        hue: Math.random() < .5 ? 0 : 1,
        ph: Math.random() * Math.PI * 2
      });
    }
    const boost = 1 + S.beatPulse * 2.4;
    for (let i = S.dust.length - 1; i >= 0; i--) {
      const d = S.dust[i];
      d.ph += dt * 2;
      d.x += (d.vx + Math.sin(d.ph) * 6) * dt;
      d.y += d.vy * dt * boost;
      if (d.y < -10 || d.x < -10 || d.x > S.w + 10) S.dust.splice(i, 1);
    }

    // 冲击波
    for (let i = S.shockwaves.length - 1; i >= 0; i--) {
      const w = S.shockwaves[i];
      w.t += dt;
      if (w.t >= w.life) S.shockwaves.splice(i, 1);
    }

    // 粒子
    for (let i = S.particles.length - 1; i >= 0; i--) {
      const p = S.particles[i];
      p.life -= dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 420 * dt;
      if (p.life <= 0) S.particles.splice(i, 1);
    }
    for (let i = S.trails.length - 1; i >= 0; i--) {
      S.trails[i].life -= dt;
      if (S.trails[i].life <= 0) S.trails.splice(i, 1);
    }

    // 进度 / HUD
    renderPlayHudDynamic(beat);

    // 结束：最后一音之后再留 2.2 秒余韵，并把音频淡出
    const lastBeat = S.chart.notes.length ? S.chart.notes[S.chart.notes.length - 1].beat : 0;
    if (S.session.failed) {
      finishLevel();
      return;
    }
    if (S.session.remaining() === 0) {
      if (S.phase !== 'finishing' && beat > lastBeat + .4) {
        S.phase = 'finishing';
        A.fadeOut(.7);
      }
      if (beat > lastBeat + 2.6) {
        S.session.finish();
        finishLevel();
      }
    }
  }

  let lastBeatCursor = -1;

  /* ---------------------------------------------------------
     绘制
     --------------------------------------------------------- */
  function resizeCanvas() {
    const cv = $('#track-canvas');
    if (!cv) return;
    const stage = $('#play-stage');
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    S.canvas = cv;
    S.ctx2d = cv.getContext('2d');
    S.dpr = dpr;
    S.w = rect.width;
    S.h = rect.height;
    cv.width = Math.round(rect.width * dpr);
    cv.height = Math.round(rect.height * dpr);
    S.ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** 色相值转回 css 片段（避免在模板里写两次取整） */
  function c2s(v) { return v.toFixed(1); }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function draw(dt) {
    const g = S.ctx2d;
    if (!g || !S.chart) return;
    const W = S.w, H = S.h;
    g.clearRect(0, 0, W, H);

    const beat = songBeat();
    const bd = S.chart.beatDur;
    const judgeY = H * .88;              // 判定线 Y
    const travel = Math.max(1.6, 2.6);   // 音符从出现到判定的提前量（秒）
    const leadBeats = travel / bd;
    const isDark = S.settings.theme !== 'light';

    // 色相
    const hue = parseFloat(cssVar('--hue')) || 195;
    const hue2 = parseFloat(cssVar('--hue2')) || 265;

    /* ---- 背景：垂直光带 ---- */
    const bgGrad = g.createLinearGradient(0, 0, 0, H);
    if (isDark) {
      bgGrad.addColorStop(0, `hsla(${hue}, 70%, 50%, .05)`);
      bgGrad.addColorStop(.6, 'hsla(0,0%,0%,0)');
      bgGrad.addColorStop(1, `hsla(${hue2}, 70%, 52%, .1)`);
    } else {
      bgGrad.addColorStop(0, `hsla(${hue}, 80%, 62%, .09)`);
      bgGrad.addColorStop(.6, 'hsla(0,0%,100%,0)');
      bgGrad.addColorStop(1, `hsla(${hue2}, 80%, 60%, .13)`);
    }
    g.fillStyle = bgGrad;
    g.fillRect(0, 0, W, H);

    /* ---- 声纹：底部一条回声波，包络由实时频谱驱动（低画质时关闭） ---- */
    const spec = S.quality === 'high' ? S.spectrum : null;
    if (spec) {
      const n = 84;
      const bins = spec.length;
      const ampBase = Math.min(H * .04, 22);
      const midY = H - ampBase - 14;
      const env = S.waveEnv || (S.waveEnv = new Float32Array(n));
      for (let i = 0; i < n; i++) {
        // 两端低、中间频段强：对数取样让中高频也能推动包络
        const p0 = Math.pow(i / n, 1.4);
        const p1 = Math.pow((i + 1) / n, 1.4);
        const b0 = Math.max(0, Math.floor(p0 * bins));
        const b1 = Math.max(b0 + 1, Math.ceil(p1 * bins));
        let v = 0;
        for (let k = b0; k < b1 && k < bins; k++) v = Math.max(v, spec[k]);
        const target = Math.pow(v / 255, .5) * 1.5 * (1 - Math.abs(i / n - .5) * .9);
        env[i] += (target - env[i]) * (target > env[i] ? .5 : .14);
      }
      const phase = (S.wavePhase = (S.wavePhase || 0) + .14);
      const stepX = W / (n - 1);
      const yAt = i => {
        const k = Math.sin(i / (n - 1) * Math.PI);
        // 多频叠加：既有细节抖动，也有整体起伏
        const carrier =
          Math.sin(i * .78 + phase) * .58 +
          Math.sin(i * .31 - phase * 1.1) * .3 +
          Math.sin(i * 1.9 + phase * .6) * .12;
        return midY + env[i] * ampBase * k * carrier;
      };

      g.save();
      // 填充主体
      g.beginPath();
      g.moveTo(0, yAt(0));
      for (let i = 1; i < n; i++) g.lineTo(i * stepX, yAt(i));
      g.lineTo(W, midY);
      for (let i = n - 1; i >= 0; i--) g.lineTo(i * stepX, midY - (yAt(i) - midY) * 1.0);
      g.closePath();
      const fg = g.createLinearGradient(0, midY - ampBase, 0, midY + ampBase);
      fg.addColorStop(0, `hsla(${hue}, 94%, ${isDark ? 72 : 54}%, ${isDark ? .5 : .34})`);
      fg.addColorStop(.5, `hsla(${hue2}, 94%, ${isDark ? 74 : 52}%, ${isDark ? .34 : .24})`);
      fg.addColorStop(1, `hsla(${hue2}, 94%, ${isDark ? 70 : 50}%, ${isDark ? .16 : .12})`);
      g.fillStyle = fg;
      g.fill();

      // 上下两条边线（发光线）：先画一层宽柔光，再画锐线
      g.strokeStyle = `hsla(${hue2}, 96%, ${isDark ? 80 : 50}%, ${isDark ? .22 : .16})`;
      g.lineWidth = 5;
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const x = i * stepX, y = yAt(i);
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();

      const stroke = `hsla(${hue2}, 96%, ${isDark ? 86 : 44}%, ${isDark ? .78 : .62})`;
      g.strokeStyle = stroke;
      g.lineWidth = 1.4;
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const x = i * stepX, y = yAt(i);
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();

      g.strokeStyle = `hsla(${hue}, 96%, ${isDark ? 84 : 48}%, ${isDark ? .5 : .4})`;
      g.lineWidth = 1.2;
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const x = i * stepX, y = midY - (yAt(i) - midY);
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
      g.restore();
    }

    /* ---- 轨道中线 ---- */
    const laneW = W / 2;
    [0, 1].forEach(i => {
      const cx = laneW * i + laneW / 2;
      const pulse = S.lanePulse[i];
      const grd = g.createLinearGradient(cx, 0, cx, judgeY);
      grd.addColorStop(0, `hsla(${i ? hue2 : hue}, 85%, 62%, 0)`);
      const laneBase = isDark ? .06 : .2;
      const laneTip = isDark ? .14 : .34;
      grd.addColorStop(.55, `hsla(${i ? hue2 : hue}, 85%, ${isDark ? 62 : 50}%, ${laneBase + pulse * .16})`);
      grd.addColorStop(1, `hsla(${i ? hue2 : hue}, 85%, ${isDark ? 66 : 48}%, ${laneTip + pulse * .4})`);
      g.strokeStyle = grd;
      g.lineWidth = 1 + pulse * 5;
      g.beginPath();
      g.moveTo(cx, 0);
      g.lineTo(cx, judgeY);
      g.stroke();

      // 命中光晕
      if (S.laneHit[i] > 0) {
        const r = laneW * .42 * (.5 + S.laneHit[i] * .8);
        const rg = g.createRadialGradient(cx, judgeY, 0, cx, judgeY, r);
        const c = i ? hue2 : hue;
        rg.addColorStop(0, `hsla(${c}, 95%, 72%, ${S.laneHit[i] * .55})`);
        rg.addColorStop(.45, `hsla(${c}, 92%, 66%, ${S.laneHit[i] * .2})`);
        rg.addColorStop(1, `hsla(${c}, 92%, 66%, 0)`);
        g.fillStyle = rg;
        g.beginPath();
        g.arc(cx, judgeY, r, 0, Math.PI * 2);
        g.fill();
      }
    });

    /* ---- 节拍网格：每拍一条细线，小节线更亮（帮助“看见节拍”） ---- */
    const gridBeat = Math.ceil((beat - .2));
    for (let b = gridBeat; b <= beat + leadBeats; b++) {
      if (b < 0) continue;
      const y = (1 - clamp((b - beat) / leadBeats, 0, 1)) * judgeY;
      if (y < 0 || y > judgeY) continue;
      const isBar = b % 4 === 0;
      g.strokeStyle = `hsla(${hue}, 70%, ${isDark ? 78 : 34}%, ${isBar ? (isDark ? .14 : .3) : (isDark ? .05 : .16)})`;
      g.lineWidth = isBar ? 1.4 : 1;
      g.beginPath();
      g.moveTo(0, y + .5);
      g.lineTo(W, y + .5);
      g.stroke();
    }

    /* ---- 判定线呼吸（驱动 CSS 变量，避免每帧改 DOM 属性） ---- */
    const stageEl = S.stageEl || (S.stageEl = $('#play-stage'));
    if (stageEl) {
      const breathe = .55 + S.beatPulse * .45 + (S.laneHit[0] + S.laneHit[1]) * .22;
      stageEl.style.setProperty('--jl-glow', breathe.toFixed(3));
    }

    /* ---- 判定线已由 DOM 渲染，这里只画它下方的倒影 ---- */
    const refGrad = g.createLinearGradient(0, judgeY, 0, H);
    refGrad.addColorStop(0, `hsla(${hue}, 88%, 66%, .16)`);
    refGrad.addColorStop(1, `hsla(${hue}, 88%, 66%, 0)`);
    g.fillStyle = refGrad;
    g.fillRect(0, judgeY, W, H - judgeY);

    /* ---- 中缝 ---- */
    g.strokeStyle = `hsla(0, 0%, ${isDark ? 100 : 0}%, .05)`;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(W / 2, 0);
    g.lineTo(W / 2, judgeY);
    g.stroke();

    /* ---- 轨道底部光垫：给两个按键区一个明确的“落点” ---- */
    [0, 1].forEach(i => {
      const cx = laneW * i + laneW / 2;
      const c = i ? hue2 : hue;
      const hit = S.laneHit[i];
      const padR = laneW * (.26 + hit * .07);
      const pg = g.createRadialGradient(cx, judgeY, 0, cx, judgeY, padR);
      pg.addColorStop(0, `hsla(${c}, 92%, ${isDark ? 70 : 52}%, ${(isDark ? .12 : .1) + hit * .3})`);
      pg.addColorStop(.6, `hsla(${c}, 92%, ${isDark ? 66 : 50}%, ${(isDark ? .06 : .05) + hit * .14})`);
      pg.addColorStop(1, `hsla(${c}, 92%, 64%, 0)`);
      g.fillStyle = pg;
      g.beginPath();
      g.ellipse(cx, judgeY, padR, padR * .28, 0, 0, Math.PI * 2);
      g.fill();

      g.strokeStyle = `hsla(${c}, 92%, ${isDark ? 74 : 46}%, ${(isDark ? .12 : .16) + hit * .45})`;
      g.lineWidth = 1 + hit * 1.4;
      g.beginPath();
      g.ellipse(cx, judgeY, padR * .8, padR * .19, 0, Math.PI * 1.04, Math.PI * 1.96);
      g.stroke();
    });

    /* ---- 环境浮尘 ---- */
    S.dust.forEach(d => {
      const c = d.hue ? hue2 : hue;
      g.fillStyle = `hsla(${c}, 88%, ${isDark ? 76 : 52}%, ${d.a * (.55 + S.beatPulse * .6)})`;
      g.beginPath();
      g.arc(d.x, d.y, d.r, 0, Math.PI * 2);
      g.fill();
    });

    /* ---- 音符：光轨 + 瓦片 ---- */
    const leadSec = travel;
    const notes = S.chart.notes;
    const fromBeat = beat - .4;
    const toBeat = beat + leadSec / bd;
    const tileW = Math.min(58, laneW * .40);
    const tileH = 13;
    const spin = beat * .55;

    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (n.beat < fromBeat) continue;
      if (n.beat > toBeat) break;
      if (n.judged) continue;               // 已判定：交给粒子和冲击波

      const dtSec = (n.beat - beat) * bd;
      const prog = 1 - clamp(dtSec / travel, 0, 1);
      const y = prog * judgeY;
      const cx = laneW * n.lane + laneW / 2;
      const c = n.lane ? hue2 : hue;
      const near = clamp(1 - Math.abs(dtSec) / travel, 0, 1);
      const fadeIn = clamp(prog * 6, 0, 1);
      const tintL = isDark ? 66 : 44;

      /* 拖尾：越靠近判定线越长，形成“送下来”的速度感 */
      const tailLen = 46 + near * 58;
      const tg = g.createLinearGradient(cx, y - tailLen, cx, y);
      tg.addColorStop(0, `hsla(${c}, 92%, ${tintL}%, 0)`);
      tg.addColorStop(.55, `hsla(${c}, 92%, ${tintL}%, ${.22 * fadeIn})`);
      tg.addColorStop(1, `hsla(${c}, 95%, ${isDark ? 74 : 52}%, ${.5 * fadeIn})`);
      g.strokeStyle = tg;
      g.lineWidth = 2 + near * 1.4;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(cx, y - tailLen);
      g.lineTo(cx, y - tileH * .5);
      g.stroke();

      /* 外发光 */
      const glowR = tileW * .95;
      const rg = g.createRadialGradient(cx, y, 0, cx, y, glowR);
      rg.addColorStop(0, `hsla(${c}, 95%, ${isDark ? 70 : 54}%, ${(isDark ? .3 : .2) + near * .3})`);
      rg.addColorStop(1, `hsla(${c}, 92%, 62%, 0)`);
      g.fillStyle = rg;
      g.beginPath();
      g.arc(cx, y, glowR, 0, Math.PI * 2);
      g.fill();

      /* 瓦片本体：胶囊 + 斜切高光 */
      g.save();
      g.translate(cx, y);
      const w = tileW * (.86 + near * .14);
      const h = tileH * (.9 + near * .1);
      const r = h / 2;
      g.beginPath();
      g.moveTo(-w / 2 + r, -h / 2);
      g.lineTo(w / 2 - r, -h / 2);
      g.arc(w / 2 - r, 0, r, -Math.PI / 2, Math.PI / 2);
      g.lineTo(-w / 2 + r, h / 2);
      g.arc(-w / 2 + r, 0, r, Math.PI / 2, -Math.PI / 2);

      g.fillStyle = `hsla(${c}, 88%, ${isDark ? 58 : 50}%, ${(.55 + near * .3) * fadeIn})`;
      g.fill();
      g.strokeStyle = `hsla(${c}, 96%, ${isDark ? 80 : 42}%, ${(.65 + near * .35) * fadeIn})`;
      g.lineWidth = 1.4;
      g.stroke();

      // 内部高光条
      const hg = g.createLinearGradient(0, -h / 2, 0, h / 2);
      hg.addColorStop(0, `hsla(0, 0%, 100%, ${.42 * fadeIn})`);
      hg.addColorStop(.5, `hsla(0, 0%, 100%, ${.08 * fadeIn})`);
      hg.addColorStop(1, `hsla(0, 0%, 100%, ${.22 * fadeIn})`);
      g.fillStyle = hg;
      g.beginPath();
      g.moveTo(-w / 2 + r, -h / 2 + 2);
      g.lineTo(w / 2 - r, -h / 2 + 2);
      g.lineTo(w / 2 - r, -h / 2 + 4.6);
      g.lineTo(-w / 2 + r, -h / 2 + 4.6);
      g.closePath();
      g.fill();

      // 中心亮芯
      g.fillStyle = `hsla(0, 0%, 100%, ${(.7 + near * .3) * fadeIn})`;
      g.beginPath();
      g.arc(0, 0, 2 + near * 1.6, 0, Math.PI * 2);
      g.fill();
      g.restore();

      /* 判定环：接近判定线时出现，像靶心收拢 */
      if (near > .55) {
        const k = (near - .55) / .45;                // 0→1
        const ringR = tileW * (.72 - k * .34);
        g.strokeStyle = `hsla(${c}, 96%, ${isDark ? 78 : 44}%, ${k * .85})`;
        g.lineWidth = 1.8;
        g.setLineDash([5, 6]);
        g.lineDashOffset = -spin * 26;
        g.beginPath();
        g.ellipse(cx, y, ringR, ringR * .52, 0, 0, Math.PI * 2);
        g.stroke();
        g.setLineDash([]);
      }
    }

    /* ---- 强拍波纹 ---- */
    S.trails.forEach(tr => {
      const k = 1 - tr.life / .8;
      const r = W * .04 + k * W * .34;
      g.strokeStyle = `hsla(${hue}, 92%, ${isDark ? 70 : 48}%, ${(1 - k) * .26})`;
      g.lineWidth = 1.4;
      g.beginPath();
      g.arc(W / 2, judgeY, r, Math.PI * 1.08, Math.PI * 1.92);
      g.stroke();
    });

    /* ---- 粒子 ---- */
    S.particles.forEach(p => {
      const a = clamp(p.life / p.maxLife, 0, 1);
      g.fillStyle = `hsla(${p.hue}, 95%, 72%, ${a * .9})`;
      g.beginPath();
      g.arc(p.x, p.y, p.r * a, 0, Math.PI * 2);
      g.fill();
    });

    /* ---- 命中冲击波 ---- */
    S.shockwaves.forEach(w => {
      const k = clamp(w.t / w.life, 0, 1);
      const r = w.r0 + (w.r1 - w.r0) * (1 - Math.pow(1 - k, 2));
      const a = (1 - k) * .55;
      g.strokeStyle = `hsla(${w.hue}, 96%, ${isDark ? 78 : 46}%, ${a})`;
      g.lineWidth = (1 - k) * 3.4 + .6;
      g.beginPath();
      g.ellipse(w.x, w.y, r, r * .42, 0, 0, Math.PI * 2);
      g.stroke();
    });

    /* ---- 顶部余辉（强拍） ---- */
    if (S.beatPulse > 0) {
      const rg = g.createLinearGradient(0, 0, 0, H * .4);
      rg.addColorStop(0, `hsla(${hue}, 92%, 66%, ${S.beatPulse * .14})`);
      rg.addColorStop(1, `hsla(${hue}, 92%, 66%, 0)`);
      g.fillStyle = rg;
      g.fillRect(0, 0, W, H * .4);
    }
  }

  /* ---------------------------------------------------------
     ★ 输入：多点触控 + 键盘
     --------------------------------------------------------- */
  const activeTouches = new Map();  // identifier → lane

  function doTap(lane) {
    if (!S.running || S.paused || !S.session) return;
    const beat = songBeat();
    const res = S.session.tap(lane, beat);

    // 视觉反馈（无论是否命中都要有）
    S.lanePulse[lane] = 1;
    const zone = $('#zone-' + lane);
    if (zone) {
      zone.classList.add('is-hit');
      setTimeout(() => zone.classList.remove('is-hit'), 260);
    }

    if (res) {
      // 命中
      S.laneHit[lane] = 1;
      const g = res.grade;
      showJudge(g);
      spawnHitParticles(lane, g);
      const note = res.note;
      const t = A.ctx ? Math.max(A.ctx.currentTime, A.ctx.currentTime) : 0;
      // 判定音：用音符音高 + 连击提升
      try {
        A.hitNote(A.ctx.currentTime, note.hz, S.session.combo, g);
      } catch (e) {}
      if (g === 'perfect' && navigator.vibrate && S.settings.haptics) navigator.vibrate(12);
      bumpCombo();
    } else {
      // 空点：轻微扣稳定度（不算 Miss，不打断连击）
      S.session.penalize(.35);
      S.laneHit[lane] = .35;
    }
    renderPlayHudDynamic(beat);
  }

  let comboBumpTimer = null;
  function bumpCombo() {
    const c = $('#hud-combo');
    c.classList.add('is-bump');
    clearTimeout(comboBumpTimer);
    comboBumpTimer = setTimeout(() => c.classList.remove('is-bump'), 130);
  }

  function showJudge(grade) {
    const t = $('#judge-text');
    const map = { perfect: 'Perfect', good: 'Good', ok: 'Ok', miss: 'Miss' };
    t.textContent = map[grade] || grade;
    t.dataset.g = grade;
    t.classList.remove('is-on');
    void t.offsetWidth;
    t.classList.add('is-on');
  }

  function flashMiss() {
    const s = $('#play-stage');
    s.animate(
      [{ filter: 'brightness(1)' }, { filter: 'brightness(.72) saturate(.5)' }, { filter: 'brightness(1)' }],
      { duration: 180, easing: 'ease-out' }
    );
  }

  function spawnHitParticles(lane, grade) {
    const W = S.w, H = S.h;
    const swHue = lane ? parseFloat(cssVar('--hue2')) : parseFloat(cssVar('--hue'));
    S.shockwaves.push({
      x: lane ? W * .75 : W * .25,
      y: H * .88,
      r0: 10, r1: grade === 'perfect' ? 130 : grade === 'good' ? 96 : 64,
      t: 0, life: .42, hue: swHue
    });
    if (S.shockwaves.length > 10) S.shockwaves.shift();
    const laneW = W / 2;
    const cx = laneW * lane + laneW / 2;
    const cy = H * .88;
    const hue = lane ? parseFloat(cssVar('--hue2')) : parseFloat(cssVar('--hue'));
    const n = grade === 'perfect' ? 14 : grade === 'good' ? 9 : 5;
    for (let i = 0; i < n; i++) {
      const ang = -Math.PI / 2 + (Math.random() - .5) * 2.4;
      const spd = 120 + Math.random() * 260;
      S.particles.push({
        x: cx, y: cy,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 60,
        r: 1.6 + Math.random() * 2.8,
        life: .45 + Math.random() * .4,
        maxLife: .85,
        hue: hue + (Math.random() - .5) * 30
      });
    }
  }

  function bindInput() {
    // 触控：多点同时按下（两个大拇指）
    const zones = [$('#zone-0'), $('#zone-1')];
    zones.forEach((z, lane) => {
      if (!z) return;
      z.addEventListener('touchstart', e => {
        e.preventDefault();
        // 每个触摸点各自记录，防止同一手指滑动造成连发
        for (const t of e.changedTouches) {
          if (activeTouches.has(t.identifier)) continue;
          activeTouches.set(t.identifier, lane);
          doTap(lane);
        }
      }, { passive: false });

      const end = e => {
        for (const t of e.changedTouches) activeTouches.delete(t.identifier);
      };
      z.addEventListener('touchend', end);
      z.addEventListener('touchcancel', end);

      // 鼠标 / 触控笔
      z.addEventListener('pointerdown', e => {
        if (e.pointerType === 'touch') return; // 已由 touchstart 处理
        e.preventDefault();
        doTap(lane);
        z.classList.add('is-hit');
        setTimeout(() => z.classList.remove('is-hit'), 240);
      });
    });

    // 键盘：F / J（也支持 D / K，方便不同手位）
    const keyLane = { f: 0, j: 1, d: 0, k: 1, ' ': null };
    const down = new Set();
    document.addEventListener('keydown', e => {
      if (S.view !== 'play' || S.paused) {
        if (e.key === 'Escape' && S.view === 'play') { pauseGame(); }
        return;
      }
      const k = e.key.toLowerCase();
      if (e.key === 'Escape') { e.preventDefault(); pauseGame(); return; }
      const lane = keyLane[k];
      if (lane === undefined || lane === null) return;
      e.preventDefault();
      if (down.has(k)) return;
      down.add(k);
      const hint = $(`.key-hint[data-lane="${lane}"]`);
      if (hint) hint.classList.add('is-down');
      doTap(lane);
    });
    document.addEventListener('keyup', e => {
      const k = e.key.toLowerCase();
      down.delete(k);
      const lane = keyLane[k];
      if (lane !== null && lane !== undefined) {
        const hint = $(`.key-hint[data-lane="${lane}"]`);
        if (hint) hint.classList.remove('is-down');
      }
    });

    // 阻止双指缩放等默认手势
    document.addEventListener('gesturestart', e => e.preventDefault());
    document.addEventListener('dblclick', e => e.preventDefault(), { passive: false });
  }

  /* ---------------------------------------------------------
     HUD
     --------------------------------------------------------- */
  function renderPlayHud() {
    $('#hud-combo b').textContent = '0';
    $('#hud-score').textContent = '0';
    $('#hud-acc').textContent = '100%';
    $('#prog-fill').style.width = '0%';
    const hp = $('#hp-fill');
    if (hp) { hp.style.width = '100%'; if (hp.parentElement) hp.parentElement.dataset.low = '0'; }
  }

  function renderPlayHudDynamic(beat) {
    if (!S.session) return;
    const combo = S.session.combo;
    const comboEl = $('#hud-combo b');
    if (comboEl.textContent !== String(combo)) comboEl.textContent = combo;
    $('#hud-score').textContent = S.session.score.toLocaleString();
    const acc = S.session.accuracy();
    $('#hud-acc').textContent = S.session.judged ? Math.round(acc * 100) + '%' : '—';

    const total = S.chart.totalBeats;
    const pct = clamp(beat / total * 100, 0, 100);
    $('#prog-fill').style.width = pct + '%';

    const hpEl = $('#hp-fill');
    if (hpEl) {
      const hp = S.session.hpEnabled ? S.session.hp : 100;
      hpEl.style.width = clamp(hp, 0, 100) + '%';
      const rail = hpEl.parentElement;
      if (rail) rail.dataset.low = hp < 34 ? '1' : '0';
    }

    // 连击里程碑
    if (S.session.milestone && S.session.milestone !== S.lastMilestone) {
      S.lastMilestone = S.session.milestone;
      toast(S.session.milestone + ' 连击', 'good');
      if (navigator.vibrate && S.settings.haptics) navigator.vibrate([10, 30, 14]);
    }
  }

  /* ---------------------------------------------------------
     暂停
     --------------------------------------------------------- */
  function pauseGame(reason) {
    if (S.paused) return;
    if (S.phase !== 'countdown' && !S.running) return;
    if (S.phase === 'finishing') return;

    // 倒计时阶段被暂停：不丢局，继续时重新倒计时
    if (S.phase === 'countdown') {
      clearCountdown();
      S.paused = true;
      S.phase = 'paused';
      S.pauseReason = reason || 'manual';
      S.resumeRestartsCountdown = true;
      S.pausedAtSec = 0;
      renderPausePanel();
      showView('pause');
      return;
    }

    S.phase = 'paused';
    S.paused = true;
    S.pauseReason = reason || 'manual';
    // ★ 先记录曲内时间，再停音频（顺序很重要）
    S.pausedAtSec = Math.max(0, A.songTime());
    A.stopTracking();
    if (A.ctx && A.ctx.state === 'running') {
      try { A.ctx.suspend(); } catch (e) {}
    }
    if (S.raf) { cancelAnimationFrame(S.raf); S.raf = null; }
    renderPausePanel();
    showView('pause');
    releaseWakeLock();
  }

  function renderPausePanel() {
    const t = $('#pause-title');
    const d = $('#pause-desc');
    if (!t || !d) return;
    if (S.resumeRestartsCountdown) {
      t.textContent = '准备中';
      d.textContent = '点击「继续」会重新倒数三拍再开始。';
    } else if (S.pauseReason === 'background') {
      t.textContent = '已自动暂停';
      d.textContent = '刚刚切到了后台或被打断。iOS 需要你点一次「继续」才能重新启用声音，进度会从暂停处接上。';
    } else if (S.pauseReason === 'interrupted') {
      t.textContent = '声音被中断';
      d.textContent = '来电或其他 App 抢占了音频。点击「继续」会从当前位置重新开始计时，不会补发积压的音符。';
    } else {
      t.textContent = '已暂停';
      d.textContent = '恢复时会从当前位置继续。iOS 需要你点击一次才能重新启用声音。';
    }
  }

  async function resumeGame() {
    if (S.phase !== 'paused' && !S.running) return;
    // ★ 必须先恢复 AudioContext（iOS 需要用户手势）
    const ok = await resumeAudio();
    if (!ok) {
      toast('声音仍未恢复，请再试一次', 'bad');
      return;
    }
    S.paused = false;
    S.pauseReason = null;
    if (S.resumeRestartsCountdown) {
      S.resumeRestartsCountdown = false;
      S.phase = 'countdown';
      showView('play');
      requestWakeLock();
      resizeCanvas();
      renderPlayHud();
      // 倒计时暂停时 AudioContext 从未挂起，直接重新倒计时即可
      startCountdown();
      return;
    }
    const played = S.pausedAtSec || 0;
    S.phase = 'playing';
    showView('play');
    requestWakeLock();
    resizeCanvas();
    // 恢复调度：时钟在 suspend 期间冻结，保持已排定位置，避免音符重发/漏发
    A.resumeTracking(played);
    S.lastFrame = performance.now();
    renderPausePanel();
    loop();
  }

  /** ★ 恢复音频（iOS 关键路径） */
  async function resumeAudio() {
    if (!A.ctx) {
      A.unlockSync();
      await A.unlock();
    } else {
      try {
        if (A.ctx.state !== 'running') await A.ctx.resume();
      } catch (e) {}
      if (A.ctx.state !== 'running') {
        // iOS 兜底：再走一次完整解锁
        A.unlockSync();
        await A.unlock();
      }
    }
    return A.state === 'running';
  }

  /* ---------------------------------------------------------
     结束关卡
     --------------------------------------------------------- */
  let finishing = false;
  function finishLevel() {
    if (finishing) return;
    finishing = true;
    S.phase = 'finishing';
    stopPlay();

    const s = S.session;
    if (!s) { finishing = false; return; }
    try { A.fadeOut(.35); } catch (e) {}
    s.finish();
    const passed = s.passed();
    const rank = s.rank();
    const prevBest = G.getLevelBest(S.levelId);
    const isNewBest = !prevBest || s.score > prevBest.score;

    const result = {
      score: s.score,
      acc: s.accuracy(),
      rank,
      maxCombo: s.maxCombo,
      counts: s.counts,
      passed
    };

    const rec = G.recordResult(S.levelId, result);

    // 音效（AudioContext 可能被系统挂起，失败不影响结算）
    try {
      if (A.ctx && A.ctx.state === 'running') {
        if (passed) A.fanfare(S.chart.chapter.root * 2);
        else A.missNote(A.ctx.currentTime + .1);
      }
    } catch (e) {}

    renderResult(result, isNewBest);
    showView('result');
    finishing = false;

    if (rec.unlockedNext) {
      setTimeout(() => toast('新关卡已解锁', 'good'), 700);
    }
  }

  /** 结算分数滚动（尊重 prefers-reduced-motion） */
  let countUpRaf = null;
  function countUpScore(target) {
    const b = $('#result-stats [data-k="score"] b');
    if (!b) return;
    if (countUpRaf) cancelAnimationFrame(countUpRaf);
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      b.textContent = target.toLocaleString();
      return;
    }
    const t0 = performance.now();
    const dur = 620;
    const step = now => {
      const k = clamp((now - t0) / dur, 0, 1);
      const eased = 1 - Math.pow(1 - k, 3);
      b.textContent = Math.round(target * eased).toLocaleString();
      if (k < 1) countUpRaf = requestAnimationFrame(step);
      else countUpRaf = null;
    };
    countUpRaf = requestAnimationFrame(step);
  }

  function renderResult(r, isNewBest) {
    const lv = C.allLevels().find(l => l.id === S.levelId);
    const rk = $('#result-rank');
    rk.textContent = r.rank;
    rk.dataset.rank = r.rank;
    $('#result-eyebrow').textContent = r.passed ? '通过' : '未通过';
    $('#result-title').textContent = lv ? `${lv.chapterN} · ${lv.name}` : '结果';
    $('#result-sub').textContent =
      `Perfect ${r.counts.perfect} · Good ${r.counts.good} · Ok ${r.counts.ok} · Miss ${r.counts.miss}`;

    $('#result-stats').innerHTML = [
      ['perfect', r.counts.perfect, 'Perfect'],
      ['good', r.counts.good, 'Good'],
      ['ok', r.counts.ok, 'Ok'],
      ['miss', r.counts.miss, 'Miss'],
      ['acc', Math.round(r.acc * 100) + '%', '准确率'],
      ['score', '0', '得分'],
      ['combo', r.maxCombo, '最大连击']
    ].map(([k, v, l]) => `<div class="rstat"${k ? ` data-k="${k}"` : ''}><b>${v}</b><small>${l}</small></div>`).join('');

    const bestEl = $('#result-best');
    if (bestEl) bestEl.hidden = !(isNewBest && r.passed && r.score > 0);
    countUpScore(r.score);

    // 下一关按钮
    const levels = C.allLevels();
    const idx = levels.findIndex(l => l.id === S.levelId);
    const next = levels[idx + 1];
    const nextBtn = $('#btn-result-next');
    const save = G.loadSave();
    if (next && save.unlocked[next.id] && r.passed) {
      nextBtn.hidden = false;
      nextBtn.onclick = () => { A.uiClick(720); enterLevel(next.id); };
    } else {
      nextBtn.hidden = true;
    }
  }

  /* ---------------------------------------------------------
     设置
     --------------------------------------------------------- */
  function openSettings() {
    const s = S.settings;
    $('#set-volume').value = Math.round(s.volume * 100);
    $('#set-offset').textContent = (s.offset > 0 ? '+' : '') + s.offset + ' ms';
    $('#set-haptics').setAttribute('aria-checked', s.haptics ? 'true' : 'false');
    $$('[data-theme-opt]').forEach(x => x.classList.toggle('is-on', x.dataset.themeOpt === s.theme));

    const st = $('#audio-status');
    const stateMap = {
      running: '音频运行中', suspended: '音频已挂起', interrupted: '被系统中断', closed: '已关闭', none: '未初始化'
    };
    st.textContent = `AudioContext: ${stateMap[A.state] || A.state}` +
      (A.unlocked ? ' · 已解锁' : ' · 未解锁') +
      (S.isIOS ? ' · iOS' : '');
    showView('settings');
  }

  /* ---------------------------------------------------------
     PWA
     --------------------------------------------------------- */
  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }

  /* ---------------------------------------------------------
     ★ 后台 / 前台生命周期（iOS 关键）
     --------------------------------------------------------- */
  function bindLifecycle() {
    // 音频状态变化
    A.watchState();
    A.on('interrupted', () => {
      if (S.running && !S.paused && S.phase === 'playing') {
        pauseGame('interrupted');
        toast('声音被系统中断，点击继续恢复', 'bad');
      }
    });

    // 页面隐藏 → 立即暂停（不要等 iOS 杀音频）
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (S.running && !S.paused) pauseGame('background');
      } else if (S.running && S.paused) {
        // 回到前台：保持暂停，并提示一次
        if (!S.resumeToastShown) {
          S.resumeToastShown = true;
          toast('已回到前台，点击「继续」恢复声音', 'bad');
          setTimeout(() => { S.resumeToastShown = false; }, 4000);
        }
      }
    });

    // iOS 的 pagehide / freeze
    window.addEventListener('pagehide', () => {
      if (S.running && !S.paused) pauseGame('background');
    });

    // 回前台时主动尝试恢复音频（Chrome/Android 可自动；iOS 需要用户点「继续」才能出声）
    window.addEventListener('focus', () => {
      if (S.running && S.paused && S.pauseReason === 'background') {
        A.resumeFromBackground().then(ok => {
          if (!ok) S.audioNeedsGesture = true;
        }).catch(() => { S.audioNeedsGesture = true; });
      }
    });

    // 全局手势兜底：任何一次点击都尝试解锁音频
    const tryUnlock = () => {
      if (!A.unlocked) {
        A.unlockSync();
      }
    };
    document.addEventListener('touchend', tryUnlock, { passive: true });
    document.addEventListener('click', tryUnlock, { passive: true });

    // 窗口尺寸变化
    let rt;
    window.addEventListener('resize', () => {
      clearTimeout(rt);
      rt = setTimeout(() => {
        if (S.view === 'play') resizeCanvas();
      }, 120);
    });
    window.addEventListener('orientationchange', () => {
      setTimeout(() => { if (S.view === 'play') resizeCanvas(); }, 320);
    });
  }

  /* ---------------------------------------------------------
     屏幕常亮（游戏时防止自动锁屏）
     --------------------------------------------------------- */
  let wakeLock = null;
  async function requestWakeLock() {
    try {
      if (!('wakeLock' in navigator) || document.hidden) return;
      if (wakeLock) return;
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (e) { wakeLock = null; }
  }
  function releaseWakeLock() {
    try { if (wakeLock) { wakeLock.release(); wakeLock = null; } } catch (e) {}
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.running && !S.paused) requestWakeLock();
  });

  /* ---------------------------------------------------------
     初始化
     --------------------------------------------------------- */
  function init() {
    S.settings = G.loadSettings();
    // 主题
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(S.settings.theme || cur);
    S.settings.theme = document.documentElement.getAttribute('data-theme');

    // 音量 / 静音
    A.setVolume(S.settings.volume);
    A.setMuted(S.settings.muted);
    renderTopbar();

    // 顶栏
    $('#tb-brand').addEventListener('click', () => {
      if (S.running) { pauseGame(); return; }
      A.uiClick(560);
      renderHome();
    });
    $('#btn-theme').addEventListener('click', () => { toggleTheme(); A.uiClick(700); });
    $('#btn-sound').addEventListener('click', () => {
      S.settings.muted = !S.settings.muted;
      A.setMuted(S.settings.muted);
      G.writeSettings(S.settings);
      renderTopbar();
      if (!S.settings.muted) { A.unlockSync(); A.uiClick(660); }
    });
    $('#btn-settings').addEventListener('click', () => { A.uiClick(620); openSettings(); });

    // 首页
    $('#btn-start').addEventListener('click', async () => {
      // ★ 首页「开始」也是关键的解锁手势
      A.unlockSync();
      await A.unlock();
      const hint = $('#hero-hint');
      hint.textContent = A.unlocked ? '声音已就绪' : '声音未启用（可再点一次）';
      hint.classList.toggle('is-on', A.unlocked);
      A.uiClick(760);
      renderSelect();
    });

    // 选关
    $('#view-select').addEventListener('click', e => {
      // 空白处点击返回
      if (e.target === $('#view-select')) renderHome();
    });

    // 游戏
    $('#btn-quit').addEventListener('click', () => {
      if (S.phase === 'countdown') {
        clearCountdown();
        stopPlay();
        S.session = null;
        renderSelect();
        return;
      }
      if (S.running) pauseGame();
      else renderSelect();
    });
    $('#btn-pause').addEventListener('click', () => pauseGame());
    $('#btn-resume').addEventListener('click', resumeGame);
    $('#btn-restart').addEventListener('click', async () => {
      A.uiClick(680);
      S.paused = false;
      // 音频可能被暂停面板 suspend 过，先恢复再重开（iOS 手势内执行）
      A.unlockSync();
      await resumeAudio();
      enterLevel(S.levelId);
    });
    $('#btn-pause-exit').addEventListener('click', () => {
      A.uiClick(480);
      stopPlay();
      S.paused = false;
      S.session = null;
      showView('select');
      renderSelect();
    });
    // 返回选关/首页时若音频被暂停，恢复到 running，保证下一次进入即有声
    document.addEventListener('click', () => {
      if (S.view !== 'play' && S.view !== 'pause' && A.ctx && A.state !== 'running') {
        A.ctx.resume().catch(() => {});
      }
    }, { passive: true });

    // 结算
    $('#btn-result-retry').addEventListener('click', () => {
      A.uiClick(700);
      S.paused = false;
      enterLevel(S.levelId);
    });
    $('#btn-result-select').addEventListener('click', () => {
      A.uiClick(560);
      renderSelect();
    });

    // 设置
    $('#set-volume').addEventListener('input', e => {
      const v = e.target.value / 100;
      S.settings.volume = v;
      A.setVolume(v);
      G.writeSettings(S.settings);
    });
    $$('[data-offset]').forEach(b => {
      b.addEventListener('click', () => {
        S.settings.offset = clamp((S.settings.offset || 0) + parseInt(b.dataset.offset, 10), -200, 200);
        S.offsetSec = S.settings.offset / 1000;
        $('#set-offset').textContent = (S.settings.offset > 0 ? '+' : '') + S.settings.offset + ' ms';
        G.writeSettings(S.settings);
      });
    });
    $('#set-haptics').addEventListener('click', () => {
      S.settings.haptics = !S.settings.haptics;
      $('#set-haptics').setAttribute('aria-checked', S.settings.haptics ? 'true' : 'false');
      G.writeSettings(S.settings);
    });
    $$('[data-theme-opt]').forEach(b => {
      b.addEventListener('click', () => applyTheme(b.dataset.themeOpt));
    });

    // 测试声音
    const audioTestBtn = $('#btn-audio-test');
    if (audioTestBtn) audioTestBtn.addEventListener('click', async () => {
      await resumeAudio();
      if (A.state !== 'running') {
        A.unlockSync();
        await A.unlock();
      }
      try {
        if (A.ctx && A.ctx.state === 'running') {
          A.fanfare(440);
        }
      } catch (e) {}
      toast(A.state === 'running' ? '音频通路正常' : '仍无声音：请检查静音键/音量', A.state === 'running' ? 'good' : 'bad');
    });

    // 安装
    const installBtn = $('#btn-install');
    if (installBtn) installBtn.addEventListener('click', async () => {
      A.uiClick(700);
      if (S.installPrompt) {
        S.installPrompt.prompt();
        try { await S.installPrompt.userChoice; } catch (e) {}
        S.installPrompt = null;
        return;
      }
      if (S.isStandalone) {
        toast('已经在独立窗口里运行了', 'good');
        return;
      }
      $('#install-tip').hidden = false;
    });
    $('#install-tip-close').addEventListener('click', () => { $('#install-tip').hidden = true; });
    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      S.installPrompt = e;
    });
    window.addEventListener('appinstalled', () => { S.installPrompt = null; });
    $$('[data-close-settings]').forEach(b => {
      b.addEventListener('click', () => {
        if (S.paused) { showView('pause'); return; }
        if (S.running) { showView('play'); return; }
        showView('home');
        renderHome();
      });
    });
    $('#btn-reset').addEventListener('click', () => {
      if (!confirm('确定清除所有进度？此操作无法撤销。')) return;
      try {
        localStorage.removeItem(G.SAVE_KEY);
      } catch (e) {}
      toast('进度已清除', 'good');
      renderHome();
    });

    // iOS 提示
    if (S.isIOS && !S.isStandalone) {
      setTimeout(() => {
        if (!A.unlocked) $('#ios-tip').hidden = false;
      }, 2200);
    }
    $('#ios-tip-close').addEventListener('click', () => { $('#ios-tip').hidden = true; });

    bindInput();
    bindLifecycle();
    registerSW();

    // 初始化偏移
    S.offsetSec = (S.settings.offset || 0) / 1000;

    setTimeout(() => renderHome(), 240);
  }

  /* 测试钩子 */
  PL.__S = S;
  PL.__api = {
    renderHome, renderSelect, enterLevel, beginPlay, pauseGame, resumeGame,
    finishLevel, applyTheme, doTap, songBeat, resizeCanvas, openSettings,
    renderResult, showView, resumeAudio, startCountdown, clearCountdown,
    requestWakeLock, releaseWakeLock, renderPausePanel
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window.PL);
