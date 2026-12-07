/* ============================================================
   脉动 Pulse · game.js
   判定引擎 / 计分 / 进度存档 / 纯逻辑（无 DOM 依赖）
   ============================================================ */
window.PL = window.PL || {};

(function (PL) {
  'use strict';

  const W = PL.Charts.WINDOWS;
  const SAVE_KEY = 'pulse.save.v1';
  const SETTINGS_KEY = 'pulse.settings.v1';

  /* ---------------------------------------------------------
     判定
     --------------------------------------------------------- */
  const GRADES = {
    perfect: { n: 'Perfect', score: 300, acc: 1,    weight: 1,   cls: 'perfect' },
    good:    { n: 'Good',    score: 200, acc: .72,  weight: .72, cls: 'good' },
    ok:      { n: 'Ok',      score: 100, acc: .38,  weight: .38, cls: 'ok' },
    miss:    { n: 'Miss',    score: 0,   acc: 0,    weight: 0,   cls: 'miss' }
  };

  /**
   * 根据时间偏移（秒）判定等级
   * 正值 = 点晚了，负值 = 点早了
   */
  function gradeOf(dt) {
    const a = Math.abs(dt);
    if (a <= W.perfect) return 'perfect';
    if (a <= W.good) return 'good';
    if (a <= W.ok) return 'ok';
    return null;
  }

  /* ---------------------------------------------------------
     一局游戏（PlaySession）
     --------------------------------------------------------- */
  function Session(chart, opts) {
    opts = opts || {};
    this.chart = chart;
    this.notes = chart.notes.map(n => Object.assign({}, n, {
      hit: false, judged: false, grade: null, offset: 0
    }));
    // 判定后的表现池
    this.combo = 0;
    this.maxCombo = 0;
    this.score = 0;
    this.counts = { perfect: 0, good: 0, ok: 0, miss: 0 };
    this.totalNotes = this.notes.length;
    this.perfectCount = 0;
    // 指针：最左侧未判定音符
    this.cursor = 0;
    this.finished = false;
    this.failed = false;
    this.hp = 100;              // 稳定度（右侧 HUD 的能量条）
    this.hpEnabled = opts.hp !== false;
    this.accSum = 0;
    this.judged = 0;            // 已判定数（准确率分母，避免中途显示 100% 假象）
    this.fxQueue = [];
    this.milestone = 0;         // 最近一次连击里程碑（10/25/50…）
  }

  /** 剩余未判定数 */
  Session.prototype.remaining = function () {
    let n = 0;
    for (let i = this.cursor; i < this.notes.length; i++) if (!this.notes[i].judged) n++;
    return n;
  };

  /**
   * 玩家在某一轨道点击
   * @param lane 0|1
   * @param nowBeat 当前谱面拍数（浮点）
   * @returns {grade, note, offset} | null
   */
  Session.prototype.tap = function (lane, nowBeat) {
    if (this.finished) return null;
    const beatDur = this.chart.beatDur;

    // 双轨判定：优先只判「本轨」音符 —— 左手管左轨、右手管右轨，
    // 这样相邻的左右音符不会互相抢判定，手感才可预期。
    let own = null, ownDist = Infinity, ownIdx = -1;
    let other = null, otherDist = Infinity, otherIdx = -1;
    const limit = Math.min(this.notes.length, this.cursor + 16);
    for (let i = this.cursor; i < limit; i++) {
      const n = this.notes[i];
      if (n.judged) continue;
      const dt = (nowBeat - n.beat) * beatDur;
      if (dt < -W.ok * 1.6) break;               // 还没进窗口
      const dist = Math.abs(dt);
      if (dist > W.ok) continue;
      if (n.lane === lane) {
        if (dist < ownDist) { ownDist = dist; own = n; ownIdx = i; }
      } else if (dist <= W.perfect && dist < otherDist) {
        otherDist = dist; other = n; otherIdx = i;
      }
    }

    // 本轨没有可判音符时，才允许在 Perfect 窗口内“够到”另一轨（单指玩家兜底）
    const hit = own || other;
    const idx = own ? ownIdx : otherIdx;
    if (!hit) return null;

    const dt = (nowBeat - hit.beat) * beatDur;
    const grade = gradeOf(dt);
    if (!grade) return null;

    this._judge(hit, idx, grade, dt);
    // 判定后自行前移游标，保证即使 tick 尚未运行，后续点击也能找到正确窗口
    this._advanceCursor();
    return { grade, note: hit, offset: dt };
  };

  /** 跳过已判定的音符（游标永远停在第一个未判定音符上） */
  Session.prototype._advanceCursor = function () {
    while (this.cursor < this.notes.length && this.notes[this.cursor].judged) this.cursor++;
  };

  Session.prototype._judge = function (note, idx, grade, dt) {
    note.judged = true;
    note.hit = grade !== 'miss';
    note.grade = grade;
    note.offset = dt;

    const g = GRADES[grade];
    this.counts[grade]++;
    this.accSum += g.weight;
    this.judged++;

    if (grade === 'miss') {
      this.combo = 0;
      this.milestone = 0;
      if (this.hpEnabled) this.hp = Math.max(0, this.hp - 3.2);
    } else {
      this.combo++;
      if (this.combo > this.maxCombo) this.maxCombo = this.combo;
      // 连击加成：连击越高得分越高（上限 +50%）
      const mult = 1 + Math.min(.5, this.combo * .004);
      this.score += Math.round(g.score * mult);
      if (grade === 'perfect') this.perfectCount++;
      // 打中回一点稳定度
      if (this.hpEnabled) this.hp = Math.min(100, this.hp + (grade === 'perfect' ? .55 : .32));
      // 连击里程碑（UI 用它做鼓励提示）
      if ([10, 25, 50, 100, 150, 200].indexOf(this.combo) >= 0) this.milestone = this.combo;
    }
  };

  /**
   * 推进时间：把超时未点击的音符记为 Miss
   * @returns 本次新产生的 miss 数量
   */
  Session.prototype.tick = function (nowBeat) {
    if (this.finished) return 0;
    const beatDur = this.chart.beatDur;
    let missed = 0;

    while (this.cursor < this.notes.length) {
      const n = this.notes[this.cursor];
      if (n.judged) { this.cursor++; continue; }
      const dt = (nowBeat - n.beat) * beatDur;
      if (dt > W.ok) {
        this._judge(n, this.cursor, 'miss', dt);
        missed++;
        this.cursor++;
        continue;
      }
      break;
    }

    // 失败判定
    if (this.hpEnabled && this.hp <= 0 && !this.finished) {
      this.failed = true;
      this.finish();
    }
    // 全部判定完
    if (this.cursor >= this.notes.length && !this.finished) {
      const lastBeat = this.notes.length ? this.notes[this.notes.length - 1].beat : 0;
      if (nowBeat > lastBeat + 2) this.finish();
    }
    return missed;
  };

  /** 空点惩罚（不参与判定计数，只掉稳定度） */
  Session.prototype.penalize = function (amount) {
    if (!this.hpEnabled || this.finished) return;
    // 空点只做很轻的稳定度惩罚：移动端玩家容易多按，不该因此直接失败
    this.hp = Math.max(0, this.hp - (amount == null ? .35 : amount));
    if (this.hp <= 0) { this.failed = true; this.finish(); }
  };

  Session.prototype.finish = function () {
    if (this.finished) return;
    this.finished = true;
    // 补记剩余未判定的为 miss
    for (let i = this.cursor; i < this.notes.length; i++) {
      if (!this.notes[i].judged) {
        this.notes[i].judged = true;
        this.notes[i].grade = 'miss';
        this.counts.miss++;
        this.judged++;
      }
    }
    this.cursor = this.notes.length;
  };

  Session.prototype.accuracy = function () {
    if (!this.judged) return 1;
    return this.accSum / this.judged;
  };

  /** 评级 S/A/B/C/D */
  Session.prototype.rank = function () {
    if (this.failed) return 'F';
    const acc = this.accuracy();
    const allPerfect = this.counts.miss === 0 && this.counts.good === 0 && this.counts.ok === 0;
    if (allPerfect) return 'SS';
    if (acc >= .96 && this.counts.miss === 0) return 'S';
    if (acc >= .90) return 'A';
    if (acc >= .80) return 'B';
    if (acc >= .68) return 'C';
    return 'D';
  };

  /** 是否通关（允许 fail 关闭时全打） */
  Session.prototype.passed = function () {
    if (this.failed) return false;
    return this.accuracy() >= .55;
  };

  /* ---------------------------------------------------------
     存档
     --------------------------------------------------------- */
  function defaultSave() {
    return {
      v: 1,
      levels: {},          // { levelId: {best:{score,acc,rank,combo}, plays} }
      unlocked: { c0s0: true },
      totalPlays: 0,
      createdAt: Date.now()
    };
  }

  function loadSave() {
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return defaultSave();
      const d = JSON.parse(raw);
      if (!d || d.v !== 1 || typeof d.levels !== 'object') return defaultSave();
      return Object.assign(defaultSave(), d);
    } catch (e) { return defaultSave(); }
  }

  function writeSave(save) {
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(save)); return true; }
    catch (e) { return false; }
  }

  /** 关卡 id 顺序（用于解锁判断） */
  function levelOrder() {
    return PL.Charts.allLevels().map(l => l.id);
  }

  /**
   * 记录一次成绩，返回 {isBest, unlockedNext}
   */
  function recordResult(levelId, result) {
    const save = loadSave();
    const order = levelOrder();
    const idx = order.indexOf(levelId);
    const prev = save.levels[levelId];

    save.totalPlays = (save.totalPlays || 0) + 1;
    save.levels[levelId] = save.levels[levelId] || { plays: 0, best: null };
    save.levels[levelId].plays++;

    const isBest = !prev || !prev.best || result.score > prev.best.score;
    if (isBest) {
      save.levels[levelId].best = {
        score: result.score, acc: result.acc, rank: result.rank,
        combo: result.maxCombo, counts: result.counts, at: Date.now()
      };
    }

    // 解锁下一关（通关才解锁）
    let unlockedNext = null;
    if (result.passed && idx >= 0 && idx + 1 < order.length) {
      const nextId = order[idx + 1];
      if (!save.unlocked[nextId]) {
        save.unlocked[nextId] = true;
        unlockedNext = nextId;
      }
    }
    writeSave(save);
    return { isBest, unlockedNext, save };
  }

  function isUnlocked(levelId) {
    const save = loadSave();
    return !!save.unlocked[levelId];
  }

  function getLevelBest(levelId) {
    const save = loadSave();
    return save.levels[levelId] && save.levels[levelId].best || null;
  }

  /** 总共拿到 S 以上的关卡数 */
  function stats() {
    const save = loadSave();
    const order = levelOrder();
    let cleared = 0, sRank = 0, totalScore = 0;
    order.forEach(id => {
      const lv = save.levels[id];
      if (lv && lv.best) {
        cleared++;
        totalScore += lv.best.score;
        if (['S', 'SS'].indexOf(lv.best.rank) >= 0) sRank++;
      }
    });
    return { cleared, total: order.length, sRank, totalScore, plays: save.totalPlays || 0 };
  }

  /* ---------------------------------------------------------
     设置
     --------------------------------------------------------- */
  function defaultSettings() {
    return { theme: null, volume: .8, muted: false, offset: 0, haptics: true };
  }
  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return defaultSettings();
      return Object.assign(defaultSettings(), JSON.parse(raw) || {});
    } catch (e) { return defaultSettings(); }
  }
  function writeSettings(s) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (e) {}
  }

  /* ---------------------------------------------------------
     导出
     --------------------------------------------------------- */
  PL.Game = {
    GRADES, Session, gradeOf,
    loadSave, writeSave, recordResult, isUnlocked, getLevelBest, stats,
    loadSettings, writeSettings, defaultSettings,
    levelOrder,
    SAVE_KEY, SETTINGS_KEY
  };
})(window.PL);
