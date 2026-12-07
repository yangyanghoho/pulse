/* ============================================================
   脉动 Pulse · charts.js
   关卡定义 + 程序化谱面生成
   拍号统一为 4/4，谱面用「拍」为单位（浮点），运行时乘以 beatDur 换算成秒
   ============================================================ */
window.PL = window.PL || {};

(function (PL) {
  'use strict';

  /* ---------------------------------------------------------
     音阶：用五声 / 自然小调，保证任何组合听起来都和谐
     （无版权音乐的关键——程序化生成但音乐性成立）
     --------------------------------------------------------- */
  // A 自然小调（根音 A2 = 55Hz 的整数倍频）
  const MINOR_A = [0, 2, 3, 5, 7, 8, 10];        // A B C D E F G
  const PENTA_A = [0, 3, 5, 7, 10];               // A C D E G（五声音阶，绝对无冲突）
  const DORIAN_D = [0, 2, 3, 5, 7, 9, 10];

  /** 音名 → 半音数（相对 C） */
  const NOTE_BASE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

  /**
   * scaleNote(rootHz, scale, degree) → Hz
   * degree 可为任意整数（自动跨八度）
   */
  function scaleNote(rootHz, scale, degree) {
    const oct = Math.floor(degree / scale.length);
    const idx = ((degree % scale.length) + scale.length) % scale.length;
    const semi = scale[idx] + oct * 12;
    return rootHz * Math.pow(2, semi / 12);
  }

  /* ---------------------------------------------------------
     关卡主题：每个大关一种音乐性格 + 一套视觉配色
     --------------------------------------------------------- */
  const CHAPTERS = [
    {
      id: 'aurora',
      n: '极光',
      en: 'Aurora',
      hue: 195,
      hue2: 265,
      bpm: 88,
      desc: '缓慢升起的光。适合熟悉节拍。',
      root: 110,               // A2
      scale: PENTA_A,
      feel: 'mellow',
      drums: 'soft',
      // 每关的密度曲线（子关卡 1..5）
      density: [.28, .36, .46, .58, .70]
    },
    {
      id: 'ember',
      n: '余烬',
      en: 'Ember',
      hue: 22,
      hue2: 330,
      bpm: 112,
      desc: '燃烧的脉搏。节奏开始加速。',
      root: 98,                // G2
      scale: DORIAN_D,
      feel: 'warm',
      drums: 'punch',
      density: [.42, .52, .62, .72, .84]
    },
    {
      id: 'neon',
      n: '霓虹',
      en: 'Neon',
      hue: 288,
      hue2: 160,
      bpm: 138,
      desc: '电流穿过城市。极限的速度。',
      root: 92.5,              // F#2
      scale: MINOR_A,
      feel: 'sharp',
      drums: 'hard',
      density: [.55, .66, .76, .86, .96]
    }
  ];

  /* 子关卡名 */
  const SUB_NAMES = [
    ['初醒', '漂流', '交叠', '涌动', '破晓'],
    ['引燃', '蔓延', '炽热', '沸腾', '余烬'],
    ['接通', '载波', '脉冲', '过载', '临界']
  ];
  const SUB_EN = [
    ['Awake', 'Drift', 'Weave', 'Surge', 'Daybreak'],
    ['Ignite', 'Spread', 'Blaze', 'Boil', 'Afterglow'],
    ['Connect', 'Carrier', 'Pulse', 'Overload', 'Critical']
  ];

  /* ---------------------------------------------------------
     确定性随机（种子 = 章节 + 子关卡 + 谱面版本）
     --------------------------------------------------------- */
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  /* ---------------------------------------------------------
     小节节奏型库（以「拍」为单位偏移，4/4 拍）
     每个 pattern 是一个小节内音符的拍偏移数组
     设计依据：贴合底鼓(kick 在 0、2)与军鼓(snare 在 1、3)，
     这样「听到的拍点」与「要点的位置」一致，手感才成立
     --------------------------------------------------------- */
  const PATTERNS = {
    // 只有强拍（最容易）
    whole:    [[0, 2]],
    // 四分音符
    quarter:  [[0, 1, 2, 3]],
    // 二分 + 切分
    half:     [[0, 2]],
    // 经典流行：0 1 2 3 + 2.5 加花
    pop:      [[0, 1, 2, 2.5, 3]],
    // 反拍（强调 1 3 的后半）
    offbeat:  [[0, .5, 1.5, 2, 2.5, 3.5]],
    // 附点律动
    dotted:   [[0, 1.5, 2, 3.5]],
    // 八分音符（密集）
    eighth:   [[0, .5, 1, 1.5, 2, 2.5, 3, 3.5]],
    // 三连音感（近似摇摆）
    shuffle:  [[0, 2 / 3, 4 / 3, 2, 8 / 3, 10 / 3]],
    // 十六分密集
    sixteenth:[[0, .25, .5, .75, 1, 1.5, 2, 2.25, 2.5, 3, 3.5, 3.75]],
    // 顿挫（重音后空）
    stab:     [[0, 1, 1.5, 2, 3, 3.5]],
    // 加花（半拍交替）
    fill:     [[0, .5, 1, 1.5, 2, 2.5, 3, 3.5]]
  };

  /** 难度 → 可用的节奏型池（按顺序由易到难） */
  const PATTERN_TIERS = [
    ['whole', 'half', 'quarter'],                    // tier 0
    ['quarter', 'half', 'pop'],                      // tier 1
    ['quarter', 'pop', 'dotted'],                    // tier 2
    ['pop', 'offbeat', 'stab'],                      // tier 3
    ['offbeat', 'eighth', 'stab'],                   // tier 4
    ['eighth', 'shuffle', 'offbeat'],                // tier 5
    ['eighth', 'shuffle', 'sixteenth'],              // tier 6
    ['sixteenth', 'shuffle', 'eighth'],              // tier 7
    ['sixteenth', 'fill', 'shuffle']                 // tier 8
  ];

  function tierFor(density) {
    if (density < .32) return 0;
    if (density < .40) return 1;
    if (density < .48) return 2;
    if (density < .56) return 3;
    if (density < .64) return 4;
    if (density < .72) return 5;
    if (density < .80) return 6;
    if (density < .90) return 7;
    return 8;
  }
  function buildChart(chapterIdx, subIdx, version) {
    const ch = CHAPTERS[chapterIdx];
    const sub = subIdx;                    // 0..4
    const density = ch.density[sub];
    const rnd = mulberry32(1000003 * (chapterIdx + 1) + 7919 * (sub + 1) + (version || 0) * 31337);

    const BARS = 16;                       // 16 小节（约 1 分半）
    const BPL = 4;                         // 每小节 4 拍
    const totalBeats = BARS * BPL;

    const notes = [];                      // 玩家需要点击的音符
    const accents = [];                    // 背景强拍装饰
    const chords = [];                     // 音乐声部（不参与判定）

    /* ---- 1. 底鼓 / 军鼓骨架（每一小节） ---- */
    for (let bar = 0; bar < BARS; bar++) {
      const b0 = bar * BPL;
      // 底鼓：1、3 拍
      chords.push({ beat: b0, kind: 'kick', vel: 1 });
      chords.push({ beat: b0 + 2, kind: 'kick', vel: .8 });
      // 军鼓：2、4 拍
      chords.push({ beat: b0 + 1, kind: 'snare', vel: .7 });
      chords.push({ beat: b0 + 3, kind: 'snare', vel: .7 });
      // 踩镲：八分音符，密度高时全部，低时只后半
      for (let h = 0; h < 8; h++) {
        const hb = b0 + h * .5;
        if (h % 2 === 0 || density > .5) {
          chords.push({ beat: hb, kind: 'hat', vel: h % 2 === 0 ? .55 : .32 });
        }
      }
      // 低音：每小节二分音符
      const bassDeg = [0, 0, -2, -3][bar % 4];
      chords.push({ beat: b0, kind: 'bass', vel: .9, hz: scaleNote(ch.root / 2, ch.scale, bassDeg) });
      chords.push({ beat: b0 + 2, kind: 'bass', vel: .6, hz: scaleNote(ch.root / 2, ch.scale, bassDeg + (bar % 8 === 7 ? 2 : 0)) });
    }

    /* ---- 2. 和声铺底（每 2 小节换一次） ---- */
    for (let bar = 0; bar < BARS; bar += 2) {
      const deg = [0, 3, 4, 2][Math.floor(bar / 2) % 4];
      [0, 2, 4].forEach(o => {
        chords.push({ beat: bar * BPL, kind: 'pad', vel: .18, hz: scaleNote(ch.root, ch.scale, deg + o), dur: BPL * 2 });
      });
    }

    /* ---- 2b. 段落镲片 / 上扬音效：给结构一个“呼吸点” ---- */
    [0, 8, 12].forEach(bar => {
      chords.push({ beat: bar * BPL, kind: 'crash', vel: bar === 0 ? .62 : .45 });
    });
    [7, 15].forEach(bar => {
      chords.push({ beat: bar * BPL + 2, kind: 'riser', vel: .38, dur: 2 });
    });

    /* ---- 2c. 章节旋律动机（不参与判定，但每章有一个记得住的“歌”） ----
       每个动机写在 2 小节（8 拍）内：[拍偏移, 音阶级数, 时值(拍)] */
    const MOTIFS = [
      // 极光：长音、留白、五声
      [
        [[0, 7, 1.6], [2, 9, 1.2], [3.5, 6, .8], [5, 7, 1.4], [7, 4, 2.2]],
        [[0, 4, 1.4], [1.5, 6, 1], [3, 9, 1.6], [6, 7, 2.2]]
      ],
      // 余烬：附点、切分，温暖
      [
        [[0, 7, .8], [1.5, 9, .7], [2.5, 11, 1.2], [5, 9, .8], [6.5, 7, 1.4]],
        [[0, 7, 1.2], [2, 6, .8], [3.5, 4, 1], [5.5, 6, .8], [6.5, 7, 1.6]]
      ],
      // 霓虹：短促、高音、重复音型
      [
        [[0, 9, .5], [1, 9, .5], [1.5, 11, .5], [3, 9, .5], [4, 7, .5], [5, 9, .5], [6.5, 11, 1]],
        [[0, 11, .5], [1.5, 12, .5], [2.5, 11, .5], [4, 9, .5], [5.5, 12, .5], [7, 14, 1]]
      ]
    ];
    const motifSet = MOTIFS[chapterIdx] || MOTIFS[0];
    for (let bar = 0; bar < BARS; bar += 2) {
      const phrase = bar / 2;
      const isB = bar >= 8 && bar < 12;
      let motif = motifSet[isB ? 1 : phrase % motifSet.length];
      if (bar >= 12) motif = motifSet[0];
      motif.forEach(([off, deg, len]) => {
        chords.push({
          beat: bar * BPL + off,
          kind: 'lead',
          vel: isB ? .17 : .14,
          hz: scaleNote(ch.root * 2, ch.scale, deg),
          dur: len
        });
      });
    }

    /* ---- 3. 玩家音符：基于节奏型库 ---- */
    const tier = tierFor(density);
    const pool = PATTERN_TIERS[tier];
    const tier_next = PATTERN_TIERS[Math.min(PATTERN_TIERS.length - 1, tier + 1)];

    let noteIdx = 0;
    // 结构：AABA —— 4 小节一个乐句
    // bar 0-3: A   bar 4-7: A   bar 8-11: B（更难）   bar 12-15: A'（加花）
    let lastPattern = null;
    for (let bar = 0; bar < BARS; bar++) {
      const b0 = bar * BPL;
      const phrasePos = bar % 4;          // 0..3
      const isB = bar >= 8 && bar < 12;
      const isFillBar = bar === 7 || bar === 11 || bar === 15;

      // 选节奏型：B 段用更高一级的池，其余用当前池；避免连续重复
      let candidates = isB ? tier_next : pool;
      let pname = candidates[Math.floor(rnd() * candidates.length)];
      let guard = 0;
      while (pname === lastPattern && guard++ < 6) {
        pname = candidates[Math.floor(rnd() * candidates.length)];
      }
      lastPattern = pname;

      // 加花小节换 fill
      if (isFillBar) pname = 'fill';

      const pat = PATTERNS[pname] || PATTERNS.quarter;
      const offsets = pat[0];

      // 乐句末尾（第 3 小节最后一拍）留白，制造呼吸
      const skipTail = phrasePos === 3 && !isFillBar && rnd() < .35;

      offsets.forEach((off, k) => {
        // A' 段偶尔省略弱拍，制造变化
        if (bar >= 12 && off % 1 !== 0 && rnd() < .18) return;
        if (skipTail && off >= 3) return;
        // 音符 beat
        const beat = b0 + off;
        notes.push(mkNote(beat, noteIdx++, ch, rnd, isFillBar));
      });

      // 强拍装饰（视觉脉冲，不是判定音符）
      accents.push({ beat: b0, strength: 1 });
      accents.push({ beat: b0 + 2, strength: .6 });
    }

    /* ---- 3b. B 段偶尔加入双押（两个轨道同时） ---- */
    // 只在较高难度出现，且不放在开头
    if (tier >= 5) {
      const bStart = 8 * BPL, bEnd = 12 * BPL;
      const vs = notes.filter(n => n.beat >= bStart && n.beat < bEnd);
      vs.forEach(n => {
        if (rnd() < .14) {
          // 在同一拍补一个音符（后处理时会给不同 lane）
          notes.push(mkNote(n.beat, noteIdx++, ch, rnd, false));
        }
      });
    }

    /* ---- 4. 排序 + 去重 + 分配轨道 ---- */
    notes.sort((a, b) => a.beat - b.beat);

    // 同一拍的两个音符视为「双押」，保留但标记；单拍则去重
    const grouped = [];
    for (const n of notes) {
      const last = grouped[grouped.length - 1];
      if (last && Math.abs(last.beat - n.beat) < .05) {
        // 同拍：最多两个（双押）
        if (!last._twin) { last._twin = n; }
        continue;
      }
      grouped.push(n);
    }

    // 展平并排序
    const flat = [];
    grouped.forEach(n => {
      flat.push(n);
      if (n._twin) flat.push(n._twin);
    });
    flat.sort((a, b) => a.beat - b.beat || a.idx - b.idx);

    // 首尾留白
    const clean = flat.filter(n => n.beat >= 2 && n.beat < totalBeats - 6);

    /* 轨道分配策略：
       - 双押：必定左 + 右
       - 单音符：以「交替」为主，但在八分/十六分密集处按手位惯性分配
         （同侧连续 2-3 个再切换，更符合双手轮指的直觉） */
    let lastLane = 0;
    let sameRun = 0;
    for (let i = 0; i < clean.length; i++) {
      const n = clean[i];
      const next = clean[i + 1];
      const isTwin = next && Math.abs(next.beat - n.beat) < .05;

      if (isTwin) {
        n.lane = 0;
        next.lane = 1;
        i++;
        lastLane = 1;
        sameRun = 0;
        continue;
      }

      // 与前一个音符的间隔（拍）
      const gap = i > 0 ? n.beat - clean[i - 1].beat : 1;
      // 间隔大 → 自由交替；间隔小（八分/十六分）→ 保持同侧连续 2 个
      if (gap >= .9) {
        n.lane = lastLane === 0 ? 1 : 0;
        sameRun = 0;
      } else {
        if (sameRun >= 1) {
          n.lane = lastLane === 0 ? 1 : 0;
          sameRun = 0;
        } else {
          n.lane = lastLane;
          sameRun++;
        }
      }
      lastLane = n.lane;
    }

    // 清理临时字段
    clean.forEach(n => { delete n._twin; });

    chords.sort((a, b) => a.beat - b.beat);
    accents.sort((a, b) => a.beat - b.beat);

    return {
      chapterIdx, subIdx, version: version || 0,
      chapter: ch, sub,
      bpm: ch.bpm,
      beatDur: 60 / ch.bpm,
      totalBeats,
      bars: BARS,
      notes: clean,
      chords,
      accents,
      density
    };
  }

  function mkNote(beat, idx, ch, rnd, isFill) {
    // 音高：五声/调内随机游走，视觉上对应轨道高度
    const degree = 2 + Math.floor(rnd() * 8);
    return {
      beat: +beat.toFixed(3),
      idx,
      hz: scaleNote(ch.root * 2, ch.scale, degree),
      lane: 0,
      isFill: !!isFill,
      // 判定用，运行时填充
      hit: false,
      judged: false,
      grade: null,
      offset: 0
    };
  }

  /* ---------------------------------------------------------
     关卡列表（展平）
     --------------------------------------------------------- */
  function allLevels() {
    const out = [];
    CHAPTERS.forEach((ch, ci) => {
      for (let s = 0; s < 5; s++) {
        out.push({
          id: `c${ci}s${s}`,
          chapterIdx: ci,
          subIdx: s,
          chapterN: ch.n,
          name: SUB_NAMES[ci][s],
          nameEn: SUB_EN[ci][s],
          bpm: ch.bpm,
          hue: ch.hue,
          hue2: ch.hue2,
          indexInChapter: s
        });
      }
    });
    return out;
  }

  /* 判定窗口（秒）：Perfect / Good / Ok */
  const WINDOWS = { perfect: 0.055, good: 0.105, ok: 0.16 };

  PL.Charts = {
    CHAPTERS, SUB_NAMES, SUB_EN, WINDOWS,
    buildChart, allLevels, scaleNote,
    PENTA_A, MINOR_A, DORIAN_D, mulberry32
  };
})(window.PL);
