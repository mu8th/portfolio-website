/* CodeRAG demo: ask a question about the CodeRAG repository, then see how the
   index scored every passage for it, which words of the question did the
   scoring, and the answer wired to the code it quotes.

   Every number drawn here is code-rag's own, for this question: the server
   ranks the whole index with BM25 and reports each passage's score split by
   word, each word's weight, where those words occur in the cited code and
   where each quoted sentence was read. An older code-rag server without that
   report still answers, and the demo then shows the answer and its sources
   alone. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var demo = document.querySelector('[data-demo="rag"]');
  if (!P || !demo) return;

  function pick(selector) { return demo.querySelector(selector); }
  var el = {
    form: pick('[data-rag-form]'),
    input: pick('[data-rag-input]'),
    ask: pick('[data-rag-form] button'),
    presets: pick('.rag-presets'),
    error: pick('[data-rag-error]'),
    board: pick('[data-rag-board]'),
    terms: pick('[data-rag-terms]'),
    termsNote: pick('[data-rag-terms-note]'),
    sky: pick('[data-rag-sky]'),
    caption: pick('[data-rag-caption]'),
    readout: pick('[data-rag-readout]'),
    result: pick('[data-rag-result]'),
    answer: pick('[data-rag-answer]'),
    meta: pick('[data-rag-meta]'),
    sources: pick('[data-rag-sources]'),
    evidence: pick('[data-rag-evidence]'),
    codeHead: pick('[data-rag-code-head]'),
    code: pick('[data-rag-code]'),
    wire: pick('[data-rag-wire]'),
  };
  var C = P.color;
  var FIRST = el.presets.querySelector('[data-question]').getAttribute('data-question');
  var fine = window.matchMedia('(pointer: fine)');      // previews on hover need a mouse
  var wide = window.matchMedia('(min-width: 900px)');   // the answer and its code side by side

  var state = {
    view: null,       // the answer on screen, from prepare()
    busy: false,
    active: -1,       // source shown in the code view; its bar is outlined
    word: -1,        // word pinned in the chart
    hoverWord: -1,    // word previewed in the chart
    inspect: -1,      // bar read out under the chart
    visible: false,
    wired: null,      // citation the wire is drawn from
  };

  /* ── Small helpers ─────────────────────────────────────────────────── */

  function key(row) { return row.path + '\n' + row.symbol + '\n' + row.start_line; }
  function has(object, name) { return Object.prototype.hasOwnProperty.call(object, name); }
  function base(path) { return String(path).split('/').pop(); }
  function isModule(row) { return row.symbol === '<module>'; }
  function name(row) {
    if (isModule(row)) return base(row.path) + ' module';
    if (row.symbol === '<unparsed>') return base(row.path);
    return row.symbol;
  }
  function lines(row) {
    return row.start_line === row.end_line ? 'line ' + row.start_line : 'lines ' + row.start_line + '–' + row.end_line;
  }
  function score(v) { return Number(v || 0).toFixed(2); }
  function quoted(word) { return '“' + P.esc(word) + '”'; }
  function list(items) {
    if (items.length < 2) return items.join('');
    return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
  }
  function plural(n, one, many) { return n === 1 ? one : many; }
  function ease(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }

  /* ── The answer, prepared for drawing ──────────────────────────────── */

  function prepare(d) {
    var v = { d: d, sources: d.sources || [], confident: d.confident !== false, rel: null };
    var rel = d.relevance;
    if (!rel || !rel.ranking || !rel.ranking.length) return v;
    v.rel = rel;
    v.rows = rel.ranking;
    v.terms = rel.terms || [];
    v.floor = rel.floor;
    v.n = v.rows.length;
    v.total = rel.index_size;
    // Which bars are the cited sources: matched by location, not by position.
    var bySource = {};
    v.sources.forEach(function (s, i) { bySource[key(s)] = i; });
    v.cited = {};
    v.rowOf = {};
    v.rows.forEach(function (row, i) {
      var k = key(row);
      if (has(bySource, k)) { v.cited[i] = bySource[k]; v.rowOf[bySource[k]] = i; }
    });
    // The ranking is sorted, so these three groups are three runs of ranks.
    v.clear = 0;
    v.under = 0;
    v.zero = 0;
    v.rows.forEach(function (row) {
      if (!(row.score > 0)) v.zero++;
      else if (row.score >= v.floor) v.clear++;
      else v.under++;
    });
    v.k = v.confident ? v.sources.length : 0;
    // Words the code never uses still weigh on the score, so the most any
    // passage can reach is the weight of the words that occur somewhere.
    v.absent = v.terms.filter(function (t) { return !t.passages; });
    v.ceiling = v.terms.reduce(function (sum, t) { return sum + (t.passages ? t.weight : 0); }, 0);
    v.map = codebase(v.rows, v.total);
    return v;
  }

  // The whole index in the codebase's own order, file by file, so each bar
  // can be traced to where its passage lives. Only when the ranking lists
  // every passage: a partial ranking would draw a partial codebase.
  function codebase(rows, total) {
    if (rows.length !== total) return null;
    var order = rows.map(function (row, i) { return i; }).sort(function (a, b) {
      var pa = rows[a].path, pb = rows[b].path;
      return pa < pb ? -1 : pa > pb ? 1 : rows[a].start_line - rows[b].start_line;
    });
    var files = [], slot = {};
    order.forEach(function (i, at) {
      var path = rows[i].path, file = files[files.length - 1];
      if (!file || file.path !== path) { file = { path: path, from: at, to: at }; files.push(file); }
      file.to = at + 1;
      slot[i] = { at: at, file: files.length - 1 };
    });
    return { slot: slot, files: files, rank: order, n: order.length };
  }

  /* ── The chart: every passage's score, best first ──────────────────── */

  // One bar per passage. A passage keeps its bar from question to question,
  // so a new ranking moves each bar from its old rank to its new one.
  var sky = { bars: [], byKey: {}, anim: null, labels: 1, reveal: false };

  function shownWord() { return state.hoverWord >= 0 ? state.hoverWord : state.word; }

  // The first answer is shown as the ranking it is: each bar rises over its
  // passage's place in the code, then the bars sort themselves into rank
  // order. Later answers move each bar from its old rank to its new one.
  function rerank(v) {
    // A new answer while the first one is still sorting: finish that first.
    if (sky.anim && sky.anim.sort) settle();
    var old = sky.byKey, bars = [], byKey = {};
    var fresh = !sky.bars.length;
    var sorting = fresh && mapShown(v, el.sky.clientWidth);
    v.rows.forEach(function (row, i) {
      var k = key(row), prev = old[k];
      var b = { key: k, row: row, i: i, x1: i, h1: row.score };
      b.x0 = prev ? prev.x : i;
      b.h0 = prev ? prev.h : 0;
      b.x = b.x0;
      b.h = b.h0;
      b.fb = sorting ? 1 : 0;   // 1: over its place in the code; 0: at its rank
      bars.push(b);
      byKey[k] = b;
    });
    sky.bars = bars;
    sky.byKey = byKey;
    sky.sorting = sorting;
    if (fresh && !state.visible && !P.reducedMotion) { sky.reveal = true; return; }
    play(fresh);
  }

  function play(fresh) {
    if (P.reducedMotion || !state.visible) { settle(); return; }
    // The same ranking again (the question asked twice): nothing moved, so nothing plays.
    var moved = sky.sorting || sky.bars.some(function (b) { return b.x0 !== b.x1 || Math.abs(b.h0 - b.h1) > 1e-6; });
    if (!moved) { settle(); return; }
    sky.anim = sky.sorting
      ? { t0: performance.now(), sort: true, rise: 550, riseSpread: 300, hold: 250, dur: 900, stagger: 300 }
      : { t0: performance.now(), dur: fresh ? 1150 : 950, stagger: fresh ? 700 : 420 };
    sky.sorting = false;
    sky.labels = 0;
    painter.redraw();
  }

  // Every bar at its rank and score exactly (an eased step can land a hair
  // off). quiet: called while painting, which draws the end state itself.
  function settle(quiet) {
    sky.anim = null;
    sky.sorting = false;
    sky.labels = 1;
    sky.bars.forEach(function (b) { b.x = b.x1; b.h = b.h1; b.fb = 0; });
    if (!quiet) painter.redraw();
  }

  function clamp01(p) { return p < 0 ? 0 : p > 1 ? 1 : p; }

  function advance(now) {
    var a = sky.anim, v = state.view;
    if (!a) return false;
    var n = Math.max(1, sky.bars.length), done = true, cited = 1, t = now - a.t0;
    sky.bars.forEach(function (b) {
      var p;
      if (a.sort && v && v.map) {
        // Rise in the order of the code, then travel to rank order.
        var rise = clamp01((t - a.riseSpread * (v.map.slot[b.i].at / n)) / a.rise);
        b.h = b.h1 * ease(rise);
        p = clamp01((t - a.rise - a.riseSpread - a.hold - a.stagger * (b.x1 / n)) / a.dur);
        b.fb = 1 - ease(p);
        b.x = b.x1;
      } else {
        p = clamp01((t - a.stagger * (b.x1 / n)) / a.dur);
        var e = ease(p);
        b.x = b.x0 + (b.x1 - b.x0) * e;
        b.h = b.h0 + (b.h1 - b.h0) * e;
        b.fb = 0;
      }
      if (p < 1) done = false;
      if (v && v.k && v.cited[b.i] != null) cited = Math.min(cited, p);
    });
    // The citation numbers settle onto the cited bars as those bars arrive.
    sky.labels = clamp01((cited - 0.75) / 0.25);
    if (done) settle(true);
    return !done;
  }

  function frame(w, h) {
    var v = state.view;
    var narrow = w < MAP_MIN;
    var f = { w: w, h: h, narrow: narrow, left: narrow ? 24 : 30, right: 2, top: 26, bottom: narrow ? 10 : 38 };
    // Under the scores, the codebase: a strip of every passage in file order,
    // with a line from each bar that matched to where its passage lives.
    f.map = mapShown(v, w) ? v.map : null;
    if (f.map) f.bottom = 80;
    f.x0 = f.left;
    f.x1 = w - f.right;
    f.y0 = f.top;
    f.y1 = h - f.bottom;
    var n = v && v.n ? v.n : 1;
    f.pitch = (f.x1 - f.x0) / n;
    f.bar = Math.max(1, Math.min(9, Math.round(f.pitch * 0.55)));
    if (f.map) {
      f.fileGap = 5;
      f.cell = (f.x1 - f.x0 - f.fileGap * (f.map.files.length - 1)) / f.map.n;
      f.stripY = h - 30;
    }
    return f;
  }
  function cellX(f, slot) { return f.x0 + (slot.at + 0.5) * f.cell + slot.file * f.fileGap; }
  function Y(f, value) { return f.y1 - Math.max(0, Math.min(1, value)) * (f.y1 - f.y0); }
  function X(f, i) { return f.x0 + (i + 0.5) * f.pitch; }
  // Where a bar stands: at its rank, or (while the first answer sorts) over
  // its passage's place in the code.
  function barX(f, b) {
    var x = X(f, b.x);
    return b.fb && f.map ? x + (cellX(f, f.map.slot[b.i]) - x) * b.fb : x;
  }
  function font(weight) { return weight + ' 11px Archivo, "Segoe UI", system-ui, sans-serif'; }
  // Text with a ring of night around it, so it stays legible where it crosses a line.
  function halo(ctx, text, x, y) {
    ctx.lineWidth = 4;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = C.night;
    ctx.strokeText(text, x, y);
    ctx.fillText(text, x, y);
    ctx.lineWidth = 1;
  }
  function hline(ctx, f, y) {
    ctx.beginPath();
    ctx.moveTo(f.x0, y);
    ctx.lineTo(f.x1, y);
    ctx.stroke();
  }

  // The codebase strip needs room for one cell per passage. The canvas is
  // taller while it shows the strip; when a resize adds or removes the strip,
  // the new height redraws the canvas (canvas2d watches its size).
  var MAP_MIN = 560;
  function mapShown(v, w) { return !!(v && v.map) && w >= MAP_MIN; }

  function draw(ctx, w, h) {
    var strip = mapShown(state.view, w);
    if (el.sky.classList.contains('has-map') !== strip) el.sky.classList.toggle('has-map', strip);
    var moving = advance(performance.now());
    paint(ctx, frame(w, h));
    if (moving) painter.redraw();
  }

  function paint(ctx, f) {
    var v = state.view;
    ctx.textBaseline = 'alphabetic';
    ctx.lineWidth = 1;
    // Grid: quarters of the score, which runs from 0 to 1 (every word matched).
    ctx.strokeStyle = C.rule;
    [0.25, 0.5, 0.75, 1].forEach(function (t) { hline(ctx, f, Math.round(Y(f, t)) + 0.5); });
    ctx.strokeStyle = 'rgba(199, 211, 255, 0.34)';
    hline(ctx, f, Math.round(f.y1) + 0.5);
    ctx.font = font(500);
    ctx.fillStyle = C.dim;
    ctx.textAlign = 'right';
    ctx.fillText('1', f.x0 - 8, Y(f, 1) + 4);
    ctx.fillText('0.5', f.x0 - 8, Y(f, 0.5) + 4);
    ctx.fillText('0', f.x0 - 8, f.y1 + 4);
    ctx.textAlign = 'left';
    ctx.fillText('Score', 0, f.y0 - 13);
    if (!v || !v.rel) return;

    var word = shownWord();
    var term = word >= 0 ? v.terms[word] : null;
    var active = state.active >= 0 && v.rowOf[state.active] != null ? v.rowOf[state.active] : -1;

    bars(ctx, f, v, word);

    // A limit drawn in light: what the pinned word can add at most, or, when
    // some words occur nowhere in the code, the most any passage can score.
    var limit = term ? term.weight : v.absent.length && v.terms.length ? v.ceiling : null;
    var limitY = limit != null && limit > 0 ? Math.round(Y(f, limit)) + 0.5 : null;
    var floorY = Math.round(Y(f, v.floor));
    // Labels sit above their lines; when the two lines are close, the lower
    // line's label goes under it, so the labels never overlap.
    var floorUnder = false, limitUnder = false;
    if (limitY != null) {
      var gap = floorY - limitY;
      if (gap > 2 && gap < 18) floorUnder = true;
      else if (gap > -18 && gap <= 2) limitUnder = true;
      if (limitY - 18 < f.y0 - 14) limitUnder = true;
    }

    // The relevance floor: the best passage must reach it, or CodeRAG refuses.
    ctx.globalAlpha = term ? 0.4 : 1;
    ctx.strokeStyle = C.amber;
    ctx.lineWidth = 2;
    hline(ctx, f, floorY);
    ctx.lineWidth = 1;
    ctx.fillStyle = C.amber;
    ctx.textAlign = 'right';
    ctx.font = font(600);
    halo(ctx, score(v.floor) + ' floor' + (f.narrow ? '' : ': the best passage must reach it'), f.x1, floorUnder ? floorY + 15 : floorY - 7);
    ctx.globalAlpha = 1;

    if (limitY != null) {
      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = C.ice;
      hline(ctx, f, limitY);
      ctx.setLineDash([]);
      ctx.fillStyle = C.ice;
      ctx.font = font(500);
      var text = !term ? 'the most any passage can score: ' + score(limit)
        : term.passages ? 'the most “' + term.word + '” can add: ' + score(limit)
          : '“' + term.word + '” occurs in no passage: it adds nothing, yet holds ' + score(limit);
      halo(ctx, f.narrow && term ? 'at most ' + score(limit) : text, f.x1, limitUnder ? limitY + 14 : limitY - 6);
    }

    // The passage shown in the code view, and the bar being read out.
    if (active >= 0) outline(ctx, f, sky.bars[active], C.trace);
    if (state.inspect >= 0 && state.inspect < v.n && state.inspect !== active) {
      var ib = sky.bars[state.inspect];
      var ix = Math.round(barX(f, ib)) + 0.5;
      ctx.strokeStyle = 'rgba(238, 242, 255, 0.45)';
      ctx.beginPath(); ctx.moveTo(ix, f.y0 - 10); ctx.lineTo(ix, Math.round(Y(f, ib.h)) - 4); ctx.stroke();
      outline(ctx, f, ib, 'rgba(238, 242, 255, 0.8)');
    }

    citations(ctx, f, v, active);
    if (f.map) codemap(ctx, f, v, active);
    else if (!f.narrow && !term) groups(ctx, f, v);
  }

  // The codebase strip: every passage at its place in the code, lit by its
  // score, and a thread from each cited bar (and the bar being read out) down
  // to where that passage lives.
  function codemap(ctx, f, v, active) {
    var map = f.map, top = Math.round(f.y1) + 3, bottom = f.stripY - 3, d = bottom - top;
    var inspected = state.inspect >= 0 && state.inspect < v.n ? state.inspect : -1;
    function tone(b) {
      return v.k && v.cited[b.i] != null ? 0 : !(b.row.score > 0) ? 3 : b.row.score >= v.floor ? 1 : 2;
    }
    var CELL = [C.trace, 'rgba(199, 211, 255, 0.74)', 'rgba(122, 134, 182, 0.92)', 'rgba(199, 211, 255, 0.16)'];
    sky.bars.forEach(function (b) {
      var lit = b.i === active || b.i === inspected;
      if (!lit && tone(b) !== 0) return;
      var ax = barX(f, b), bx = cellX(f, map.slot[b.i]);
      ctx.strokeStyle = lit ? C.trace : 'rgba(238, 242, 255, 0.55)';
      ctx.lineWidth = lit ? 1.5 : 1;
      ctx.globalAlpha = tone(b) === 0 ? sky.labels : 1;
      ctx.beginPath();
      ctx.moveTo(ax, top);
      ctx.bezierCurveTo(ax, top + d * 0.5, bx, bottom - d * 0.5, bx, bottom);
      ctx.stroke();
    });
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1;
    var cw = Math.max(1, f.cell - 1.5), word = shownWord();
    sky.bars.forEach(function (b) {
      var slot = map.slot[b.i];
      // With a word pinned, the strip shows where in the code that word scored.
      var fill = b.h <= 0.0005 ? CELL[3] : CELL[tone(b)];
      if (word >= 0) fill = (b.row.parts && b.row.parts[word]) > 0 ? C.trace : b.h > 0.0005 ? 'rgba(122, 134, 182, 0.4)' : CELL[3];
      ctx.fillStyle = fill;
      ctx.fillRect(Math.round(cellX(f, slot) - cw / 2), f.stripY, Math.max(1, Math.round(cw)), 6);
    });
    [active, inspected].forEach(function (i) {
      if (i < 0) return;
      var x = Math.round(cellX(f, map.slot[i]) - cw / 2);
      ctx.strokeStyle = C.trace;
      ctx.strokeRect(x - 2.5, f.stripY - 2.5, Math.round(cw) + 5, 11);
    });
    fileLabels(ctx, f, v, active, inspected);
  }

  // File names under the strip, for the files the answer cites and the file
  // of the bar being read out: the bar being read out wins a tight spot.
  function fileLabels(ctx, f, v, active, inspected) {
    var map = f.map, want = {};
    Object.keys(v.cited).forEach(function (i) { if (v.k) want[map.slot[i].file] = 1; });
    [active, inspected].forEach(function (i) { if (i >= 0) want[map.slot[i].file] = i === inspected ? 3 : 2; });
    ctx.font = '500 10px "Martian Mono", ui-monospace, Consolas, monospace';
    if ('fontStretch' in ctx) ctx.fontStretch = 'semi-condensed';
    ctx.textAlign = 'center';
    var placed = [], y = f.h - 8;
    var files = map.files.map(function (file, j) {
      var x0 = f.x0 + file.from * f.cell + j * f.fileGap, x1 = f.x0 + file.to * f.cell + j * f.fileGap;
      return { j: j, name: base(file.path), x0: x0, x1: x1, rank: want[j] || 0 };
    }).filter(function (file) { return file.rank; }).sort(function (a, b) { return b.rank - a.rank || a.x0 - b.x0; });
    files.forEach(function (file) {
      var width = ctx.measureText(file.name).width;
      var cx = Math.max(f.x0 + width / 2, Math.min(f.x1 - width / 2, (file.x0 + file.x1) / 2));
      var a = cx - width / 2 - 6, b = cx + width / 2 + 6;
      if (placed.some(function (p) { return a < p[1] && b > p[0]; })) return;
      placed.push([a, b]);
      ctx.fillStyle = file.rank >= 2 ? C.trace : C.ice;
      ctx.fillText(file.name, cx, y);
    });
    if ('fontStretch' in ctx) ctx.fontStretch = 'normal';
  }

  function bars(ctx, f, v, word) {
    sky.bars.forEach(function (b) {
      var bx = Math.round(barX(f, b) - f.bar / 2);
      var top = Math.round(Y(f, b.h)), tall = Math.round(f.y1) - top;
      var cited = v.k && v.cited[b.i] != null;
      if (tall < 1) {
        // Shares no word with the question: a mark on the baseline, no bar.
        ctx.fillStyle = 'rgba(199, 211, 255, 0.3)';
        ctx.fillRect(bx, Math.round(f.y1) - 2, f.bar, 2);
        return;
      }
      var light = cited ? C.trace : b.row.score >= v.floor ? 'rgba(199, 211, 255, 0.74)' : 'rgba(122, 134, 182, 0.92)';
      if (word >= 0) {
        // One word pinned: the whole bar fades and the part that word added lights up.
        var part = (b.row.parts && b.row.parts[word]) || 0;
        ctx.fillStyle = 'rgba(122, 134, 182, 0.3)';
        ctx.fillRect(bx, top, f.bar, tall);
        var lit = b.row.score > 0 ? Math.round(tall * part / b.row.score) : 0;
        if (lit > 0) {
          ctx.fillStyle = C.trace;
          ctx.fillRect(bx, Math.round(f.y1) - lit, f.bar, lit);
        }
        return;
      }
      // A score is the sum of what each word added: one segment per word that
      // matched, bottom to top in the order of the question, with a hairline
      // of night between them.
      ctx.fillStyle = light;
      var parts = (b.row.parts || []).filter(function (p) { return p > 0; });
      var sum = parts.reduce(function (s, p) { return s + p; }, 0);
      if (parts.length < 2 || tall < parts.length * 4) {
        ctx.fillRect(bx, top, f.bar, tall);
        return;
      }
      var y = Math.round(f.y1);
      parts.forEach(function (p, j) {
        var next = j === parts.length - 1 ? top : Math.round(y - tall * p / sum);
        var gap = j === parts.length - 1 ? 0 : 1;
        ctx.fillRect(bx, next + gap, f.bar, Math.max(1, y - next - gap));
        y = next;
      });
    });
  }

  function outline(ctx, f, b, color) {
    var bx = Math.round(barX(f, b) - f.bar / 2);
    var top = Math.min(Math.round(Y(f, b.h)), Math.round(f.y1) - 2);
    ctx.strokeStyle = color;
    ctx.strokeRect(bx - 2.5, top - 2.5, f.bar + 5, Math.round(f.y1) - top + 2);
  }

  // Citation numbers over the cited bars, once those bars have arrived.
  function citations(ctx, f, v, active) {
    if (!v.k || sky.labels <= 0) return;
    ctx.globalAlpha = sky.labels;
    ctx.font = font(700);
    ctx.textAlign = 'center';
    var idx = Object.keys(v.cited).map(Number);
    if (f.pitch >= 13) {
      idx.forEach(function (i) {
        var b = sky.bars[i], n = String(v.cited[i] + 1);
        var cx = Math.round(barX(f, b)), ty = Math.round(Y(f, b.h)) - 9;
        if (i === active) {
          ctx.fillStyle = C.trace;
          ctx.fillRect(cx - 7, ty - 11, 14, 15);
          ctx.fillStyle = C.night;
          ctx.fillText(n, cx, ty);
        } else {
          ctx.fillStyle = C.trace;
          halo(ctx, n, cx, ty);
        }
      });
    } else {
      // Too narrow to number each bar: one bracket over all of them.
      var lo = Math.min.apply(null, idx), hi = Math.max.apply(null, idx);
      var x0 = Math.round(barX(f, sky.bars[lo]) - f.bar / 2) + 0.5;
      var x1 = Math.round(barX(f, sky.bars[hi]) + f.bar / 2) - 0.5;
      var top = Math.min.apply(null, idx.map(function (i) { return Y(f, sky.bars[i].h); }));
      var by = Math.round(top) - 7.5;
      ctx.strokeStyle = C.trace;
      ctx.beginPath(); ctx.moveTo(x0, by + 4); ctx.lineTo(x0, by); ctx.lineTo(x1, by); ctx.lineTo(x1, by + 4); ctx.stroke();
      ctx.fillStyle = C.trace;
      ctx.textAlign = 'left';
      halo(ctx, v.k === 1 ? 'cited' : '1 to ' + v.k + ' cited', x0, by - 5);
    }
    ctx.globalAlpha = 1;
  }

  // Under the axis: how the whole index splits for this question. The bars
  // are in score order, so each group is one run of ranks; the cited
  // passages come first and are left out of the groups after them.
  function groups(ctx, f, v) {
    var k = v.k, clearEnd = v.clear, underEnd = v.clear + v.under;
    var spans = [];
    if (k) spans.push({ from: 0, to: k, long: k + ' cited', short: 'cited' });
    function add(from, to, words, short) {
      var start = Math.max(from, k), n = to - start;
      if (n <= 0) return;
      var more = k > 0 && start === k ? ' more' : '';
      spans.push({ from: start, to: to, long: n + more + words(n), short: n + short });
    }
    add(0, clearEnd, function (n) { return ' ' + plural(n, 'reaches', 'reach') + ' the floor'; }, ' more');
    add(clearEnd, underEnd, function () { return ' under the floor'; }, ' under');
    add(underEnd, v.n, function (n) { return plural(n, ' shares', ' share') + ' no word with the question'; }, ' no match');
    var y = Math.round(f.y1) + 13.5;
    ctx.font = font(500);
    ctx.textAlign = 'left';
    spans.forEach(function (s) {
      var a = Math.round(f.x0 + s.from * f.pitch + 1.5), b = Math.round(f.x0 + s.to * f.pitch - 1.5);
      if (b - a < 3) return;
      ctx.strokeStyle = 'rgba(199, 211, 255, 0.34)';
      ctx.beginPath(); ctx.moveTo(a + 0.5, y - 4); ctx.lineTo(a + 0.5, y); ctx.lineTo(b - 0.5, y); ctx.lineTo(b - 0.5, y - 4); ctx.stroke();
      var room = b - a;
      var label = ctx.measureText(s.long).width <= room ? s.long : ctx.measureText(s.short).width <= room ? s.short : '';
      if (!label) return;
      ctx.fillStyle = C.dim;
      ctx.fillText(label, a, y + 14);
    });
  }

  var painter = P.canvas2d(el.sky, draw);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { painter.redraw(); });

  P.whileVisible(el.sky, function (visible) {
    state.visible = visible;
    if (!visible) { if (sky.anim) settle(); return; }
    if (sky.reveal) {
      sky.reveal = false;
      play(true);
    }
  });

  /* ── The readout: the bar, or the word, being pointed at ────────────── */

  // One line under the caption, its height reserved, says what the pointer
  // (or the keyboard) is on: a bar, else a word of the question, else how to
  // read the chart. The caption above it never changes until the next answer,
  // so pointing at things never moves the answer below.
  function hint(v) {
    if (!v.terms.length) return '';
    var mapped = mapShown(v, el.sky.clientWidth);
    var strip = mapped ? 'Under the bars, the same passages in file order' +
      (v.k ? ', with a line from each cited bar to its place' : '') + '. ' : '';
    var target = mapped ? 'a bar or a passage on the strip' : 'a bar';
    return strip + (fine.matches
      ? 'Point at ' + target + ' to read its score, or focus the chart and use the arrow keys.'
      : 'Tap ' + target + ' to read its score.');
  }

  function barText(v, i) {
    var row = v.rows[i];
    var what = isModule(row) ? 'the module code of <code>' + P.esc(row.path) + '</code>'
      : '<code>' + P.esc(row.symbol) + '</code> in <code>' + P.esc(row.path) + '</code>, ' + lines(row);
    if (!(row.score > 0)) {
      // Every passage at 0 ties with the others, so it has no rank of its own.
      var others = v.zero - 1;
      return what.charAt(0).toUpperCase() + what.slice(1) + ' shares no word with the question, so it scores <b>0</b>' +
        (others > 0 ? ', like ' + P.num(others) + ' other ' + plural(others, 'passage', 'passages') : '') + '.';
    }
    var parts = [];
    v.terms.forEach(function (t, j) {
      var part = (row.parts && row.parts[j]) || 0;
      if (part > 0) parts.push({ word: t.word, part: part });
    });
    // A long question can match many words: name the three that added most.
    var shown = parts;
    if (parts.length > 4) {
      var top = parts.slice().sort(function (a, b) { return b.part - a.part; }).slice(0, 3);
      shown = parts.filter(function (p) { return top.indexOf(p) >= 0; });
    }
    var items = shown.map(function (p) { return quoted(p.word) + ' ' + score(p.part); });
    if (parts.length > shown.length) items.push(parts.length - shown.length + ' more words');
    var cited = v.k && v.cited[i] != null ? ', cited as [' + (v.cited[i] + 1) + ']' : '';
    return '<b>Rank ' + (i + 1) + ' of ' + v.n + '</b>' + cited + ': ' + what + '. Score <b>' + score(row.score) +
      '</b>, from ' + list(items) + '.';
  }

  function wordText(v, t) {
    return t.passages
      ? quoted(t.word) + ' occurs in <b>' + P.num(t.passages) + '</b> of ' + P.num(v.total) + ' passages and can add at most <b>' +
        score(t.weight) + '</b> to a score, its weight. The lit part of each bar is what it added.'
      : quoted(t.word) + ' occurs in no passage, so it adds nothing to any score, yet it holds <b>' + score(t.weight) +
        '</b> of a perfect one.';
  }

  function readout() {
    var v = state.view;
    if (!v || !v.rel) { el.readout.textContent = ''; return; }
    var i = state.inspect, w = shownWord();
    if (i >= 0 && i < v.n) el.readout.innerHTML = barText(v, i);
    else if (w >= 0 && v.terms[w]) el.readout.innerHTML = wordText(v, v.terms[w]);
    else el.readout.textContent = hint(v);
  }

  function inspect(i) {
    var v = state.view;
    if (!v || !v.rel) return;
    state.inspect = i < 0 ? -1 : Math.max(0, Math.min(v.n - 1, i));
    readout();
    painter.redraw();
  }

  function barAt(event) {
    var v = state.view;
    if (!v || !v.rel) return -1;
    var rect = el.sky.getBoundingClientRect();
    var f = frame(rect.width, rect.height);
    var x = event.clientX - rect.left, y = event.clientY - rect.top;
    if (x < f.x0 - 4 || x > f.x1 + 4) return -1;
    if (f.map && y > f.stripY - 12) {
      // On the codebase strip: the passage at that place in the code.
      var best = -1, gap = Infinity;
      f.map.rank.forEach(function (i) {
        var dx = Math.abs(cellX(f, f.map.slot[i]) - x);
        if (dx < gap) { gap = dx; best = i; }
      });
      return best;
    }
    return Math.max(0, Math.min(v.n - 1, Math.floor((x - f.x0) / f.pitch)));
  }

  el.sky.addEventListener('mousemove', function (e) { var i = barAt(e); if (i !== state.inspect) inspect(i); });
  el.sky.addEventListener('mouseleave', function () { if (document.activeElement !== el.sky) inspect(-1); });
  el.sky.addEventListener('click', function (e) {
    var i = barAt(e), v = state.view;
    if (i < 0 || !v) return;
    inspect(i);
    if (v.k && v.cited[i] != null) activate(v.cited[i], firstQuote(v.cited[i]), false);
  });
  el.sky.addEventListener('focus', function () {
    var v = state.view;
    if (state.inspect < 0 && v && v.rel) inspect(state.active >= 0 && v.rowOf[state.active] != null ? v.rowOf[state.active] : 0);
  });
  el.sky.addEventListener('blur', function () { inspect(-1); });
  el.sky.addEventListener('keydown', function (e) {
    var v = state.view;
    if (!v || !v.rel) return;
    var i = state.inspect;
    var next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1
      : e.key === 'Home' ? 0 : e.key === 'End' ? v.n - 1
        : e.key === 'PageDown' ? i + 10 : e.key === 'PageUp' ? i - 10 : null;
    if (next !== null) { e.preventDefault(); inspect(next); return; }
    if (e.key === 'Enter' || e.key === ' ') {
      // Space would scroll the page; on a cited bar both keys open its code.
      e.preventDefault();
      if (v.k && v.cited[i] != null) activate(v.cited[i], firstQuote(v.cited[i]), false);
    }
  });

  /* ── Words of the question ─────────────────────────────────────────── */

  function renderTerms(v) {
    if (!v.terms.length) {
      el.terms.innerHTML = '<li class="rag-term-none">None: every word of this question is too common to count.</li>';
      el.termsNote.hidden = true;
      return;
    }
    el.termsNote.hidden = false;
    // In the order asked, so the list reads as the question does.
    el.terms.innerHTML = v.terms.map(function (t, i) {
      var where = t.passages ? 'in ' + P.num(t.passages) + ' ' + plural(t.passages, 'passage', 'passages') : 'in no passage';
      return '<li><button type="button" class="rag-term' + (t.passages ? '' : ' is-absent') + '" data-word="' + i + '" aria-pressed="false"' +
        ' aria-label="' + P.esc(t.word + ', ' + where + ', can add at most ' + score(t.weight) + ' to a score. Show what it adds to each passage.') + '">' +
        '<span class="rag-term-word">' + P.esc(t.word) + ' <span class="rag-term-in">' + where + '</span></span>' +
        '<span class="rag-term-weight">' + score(t.weight) + '</span>' +
        '<span class="rag-term-meter" aria-hidden="true"><i style="width:' + (t.weight * 100).toFixed(1) + '%"></i></span></button></li>';
    }).join('');
    // A long question's words scroll inside their column; say so, since a
    // scroll bar may not show until the list is touched.
    var more = el.terms.scrollHeight > el.terms.clientHeight + 1;
    el.termsNote.textContent = 'Rarer words weigh more. Select a word to see what it adds to each passage.' +
      (more ? ' Scroll the list to see all ' + v.terms.length + ' words.' : '');
  }

  function setWord(i, pinned) {
    var v = state.view;
    if (!v || !v.rel) return;
    if (pinned) {
      state.word = state.word === i ? -1 : i;
      el.terms.querySelectorAll('[data-word]').forEach(function (b) {
        b.setAttribute('aria-pressed', Number(b.getAttribute('data-word')) === state.word ? 'true' : 'false');
      });
    } else {
      if (state.hoverWord === i) return;
      state.hoverWord = i;
    }
    markWord();
    readout();
    painter.redraw();
  }

  el.terms.addEventListener('click', function (e) {
    var b = e.target.closest('[data-word]');
    if (b) setWord(Number(b.getAttribute('data-word')), true);
  });
  el.terms.addEventListener('mouseover', function (e) {
    var b = e.target.closest('[data-word]');
    if (b && fine.matches) setWord(Number(b.getAttribute('data-word')), false);
  });
  el.terms.addEventListener('mouseleave', function () { if (state.hoverWord >= 0) setWord(-1, false); });

  /* ── What the chart shows, in words ────────────────────────────────── */

  function caption(v) {
    var of = ' of ' + P.num(v.total) + ' passages';
    var html;
    if (!v.terms.length) {
      html = 'Every word of the question is too common to count, so no passage can match it.';
    } else if (v.confident) {
      html = '<b>' + P.num(v.rel.matching) + '</b>' + of + ' share a word with the question. <b>' + v.clear + '</b> ' +
        plural(v.clear, 'reaches', 'reach') + ' the ' + score(v.floor) + ' floor, and the answer cites the top <b>' + v.k + '</b>' +
        (v.clear < v.k ? ': the floor decides whether to answer, not how many to cite.' : '.');
    } else {
      html = '<b>' + P.num(v.rel.matching) + '</b>' + of + ' share a word with the question, and none reaches the ' + score(v.floor) +
        ' floor: the best scored <b>' + score(v.rows[0].score) + '</b>, so CodeRAG refuses.';
    }
    if (v.absent.length && v.terms.length) {
      var gone = v.absent.reduce(function (s, t) { return s + t.weight; }, 0);
      html += ' ' + list(v.absent.map(function (t) { return quoted(t.word); })) + ' ' +
        plural(v.absent.length, 'occurs', 'occur') + ' nowhere in the code, yet ' + plural(v.absent.length, 'holds', 'hold') + ' <b>' +
        score(gone) + '</b> of a perfect score, so the most any passage can score is <b>' + score(v.ceiling) + '</b>' +
        (v.ceiling < v.floor ? ', under the floor.' : '.');
    }
    if (v.n < v.total) html += ' The chart shows the best ' + v.n + '.';
    el.caption.innerHTML = html;
    el.sky.setAttribute('aria-label', skyLabel(v));
  }

  function skyLabel(v) {
    var text = 'Scores of ' + (v.n < v.total ? 'the best ' + v.n + ' of ' : 'all ') + v.total + ' passages for “' + v.d.question + '”, best first. ' +
      v.rel.matching + ' share a word with the question; ' + v.clear + ' reach the ' + score(v.floor) + ' floor. ';
    if (v.k) {
      text += 'The cited passages score ' + list(v.sources.map(function (s, i) { return '[' + (i + 1) + '] ' + score(s.score); })) + '.';
      var files = [];
      v.sources.forEach(function (s) { if (files.indexOf(s.path) < 0) files.push(s.path); });
      text += ' They come from ' + list(files) + '.';
    } else {
      text += 'The best scored ' + score(v.rows[0].score) + ', so the question is refused.';
    }
    return text;
  }

  /* ── The answer ────────────────────────────────────────────────────── */

  function inline(text) {
    return P.esc(text).replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\(lines \d+-\d+\)/g, '<span class="rag-nowrap">$&</span>');
  }

  // The answer with each quoted sentence wrapped, and every [n] a button that
  // shows source n (and the sentence it quotes, when it follows one).
  function answerHtml(d, sources) {
    var text = String(d.answer || '').trim();
    var said = [];
    sources.forEach(function (s, si) {
      (s.quotes || []).forEach(function (q, qi) {
        var at = q.text ? text.indexOf(q.text + ' [' + (si + 1) + ']') : -1;
        if (at >= 0) said.push({ start: at, end: at + q.text.length, cite: at + q.text.length + 1, si: si, qi: qi });
      });
    });
    var events = [];
    said.forEach(function (r) {
      events.push({ at: r.start, order: 2, r: r, open: true });
      events.push({ at: r.end, order: 0, r: r });
    });
    text.replace(/\[(\d{1,2})\]/g, function (m, n, at) {
      n = Number(n);
      if (n >= 1 && n <= sources.length) events.push({ at: at, order: 1, cite: n, len: m.length });
      return m;
    });
    events.sort(function (a, b) { return a.at - b.at || a.order - b.order; });
    var html = '', pos = 0, inside = null;
    events.forEach(function (ev) {
      if (ev.at < pos) return;
      html += inline(text.slice(pos, ev.at));
      pos = ev.at;
      if (ev.cite) {
        var r = null;
        said.forEach(function (s) { if (s.si === ev.cite - 1 && s.cite === ev.at) r = s; });
        var s = sources[ev.cite - 1];
        var button = '<button type="button" class="rag-cite" data-src="' + (ev.cite - 1) + '" data-q="' + (r ? r.qi : -1) + '" aria-label="' +
          P.esc('Source ' + ev.cite + ', ' + name(s) + (r ? ', and the sentence it quotes' : '')) + '">' + ev.cite + '</button>';
        pos += ev.len;
        // Punctuation right after a citation stays on its line.
        var tail = /^[.,;:)]/.exec(text.slice(pos, pos + 1));
        if (tail) {
          html += '<span class="rag-nowrap">' + button + P.esc(tail[0]) + '</span>';
          pos += 1;
        } else {
          html += button;
        }
      } else if (ev.open && !inside) {
        html += '<span class="rag-said" data-src="' + ev.r.si + '" data-q="' + ev.r.qi + '">';
        inside = ev.r;
      } else if (!ev.open && inside === ev.r) {
        html += '</span>';
        inside = null;
      }
    });
    html += inline(text.slice(pos));
    if (inside) html += '</span>';
    return html;
  }

  function renderAnswer(v) {
    var d = v.d;
    var over = v.rel ? ' over ' + P.num(v.total) + ' passages' : '';
    if (v.confident) {
      el.answer.className = 'rag-answer';
      el.answer.innerHTML = answerHtml(d, v.sources);
      var marked = !!el.answer.querySelector('.rag-said');
      el.meta.textContent = 'Answered in ' + P.ms(d.latency_ms) + ' by BM25 retrieval' + over + ' and extractive synthesis, ' +
        (d.model && d.model !== 'simulated' ? 'with the model ' + d.model + '.'
          : 'with no language model: each ' + (marked ? 'brighter' : 'quoted') + ' sentence was read from the code it cites.');
    } else {
      el.answer.className = 'rag-answer is-refused';
      el.answer.innerHTML = '<span class="rag-verdict">Refused</span>' + inline(String(d.answer || '').trim());
      el.meta.textContent = 'Decided in ' + P.ms(d.latency_ms) + ' by BM25 retrieval' + over + '.';
    }
  }

  /* ── The evidence: cited passages and their code ───────────────────── */

  function renderSources(v) {
    el.sources.innerHTML = v.sources.map(function (s, i) {
      var what = isModule(s) ? 'module code' : '<code>' + P.esc(s.symbol) + '</code>';
      return '<li><button type="button" class="rag-src" data-src="' + i + '" aria-pressed="false" aria-label="' +
        P.esc('Show source ' + (i + 1) + ': ' + name(s) + ' in ' + s.path + ', ' + lines(s) + ', score ' + score(s.score)) + '">' +
        '<span class="rag-src-n">' + (i + 1) + '</span>' +
        '<span class="rag-src-what">' + what + '</span>' +
        '<span class="rag-src-where"><code>' + P.esc(base(s.path)) + '</code> ' + (isModule(s) ? '' : s.start_line + '–' + s.end_line) + '</span>' +
        '<span class="rag-src-score">' + score(s.score) + '</span></button></li>';
    }).join('');
    el.sources.hidden = !v.sources.length;
  }

  // The first sentence quoted from source si that the answer shows, or -1.
  function firstQuote(si) {
    var s = state.view && state.view.sources[si];
    var quotes = (s && s.quotes) || [];
    for (var qi = 0; qi < quotes.length; qi++) if (answerHas(si, qi)) return qi;
    return -1;
  }
  function answerHas(si, qi) {
    return !!el.answer.querySelector('.rag-said[data-src="' + si + '"][data-q="' + qi + '"]');
  }

  // The passage's code with the question's words marked and each quoted
  // sentence wrapped, line by line, numbered where the lines are the file's.
  function codeHtml(s) {
    var text = String(s.text || s.snippet || '');
    var marks = (s.marks || []).slice().sort(function (a, b) { return a[0] - b[0]; });
    var quotes = s.quotes || [];
    // A module passage is its docstring, imports and constants joined
    // together, so its lines are not consecutive lines of the file.
    var numbered = !isModule(s);
    var out = [], pos = 0, m = 0;
    text.split('\n').forEach(function (line, li) {
      var ls = pos, le = pos + line.length;
      pos = le + 1;
      var cuts = [ls, le];
      while (m < marks.length && marks[m][1] <= ls) m++;
      var here = [];
      for (var j = m; j < marks.length && marks[j][0] < le; j++) {
        here.push(marks[j]);
        cuts.push(Math.max(ls, marks[j][0]), Math.min(le, marks[j][1]));
      }
      var qs = [];
      quotes.forEach(function (q, qi) {
        if (q.start < le && q.end > ls) { qs.push(qi); cuts.push(Math.max(ls, q.start), Math.min(le, q.end)); }
      });
      cuts = cuts.filter(function (c, i, all) { return all.indexOf(c) === i; }).sort(function (a, b) { return a - b; });
      var html = '';
      for (var c = 0; c + 1 < cuts.length; c++) {
        var a = cuts[c], b = cuts[c + 1];
        if (b <= a) continue;
        // A split identifier is marked whole and by its parts, as the index
        // counts it: a piece of it can stand for more than one word.
        var terms = [], said = [];
        here.forEach(function (mk) { if (mk[0] <= a && mk[1] >= b && terms.indexOf(mk[2]) < 0) terms.push(mk[2]); });
        quotes.forEach(function (q, qi) { if (q.start <= a && q.end >= b) said.push(qi); });
        var cls = (terms.length ? ['rag-hit'] : []).concat(said.length ? ['rag-q'] : []);
        var attrs = (terms.length ? ' data-term="' + terms.join(' ') + '"' : '') + (said.length ? ' data-q="' + said[0] + '"' : '');
        var chunk = P.esc(text.slice(a, b));
        html += cls.length ? '<span class="' + cls.join(' ') + '"' + attrs + '>' + chunk + '</span>' : chunk;
      }
      // Long lines wrap under their own indentation (see demo-rag.css), so a
      // quoted sentence is never cut off at the edge of the view.
      var indent = Math.min(24, line.length - line.replace(/^[ \t]+/, '').length);
      out.push('<div class="code-line" data-q="' + qs.join(' ') + '" style="--ind:' + indent + 'ch"><span class="ln">' +
        (numbered ? s.start_line + li : '') + '</span><span class="tx">' + (html || ' ') + '</span></div>');
    });
    return out.join('');
  }

  function codeHead(v, si) {
    var s = v.sources[si];
    var row = v.rel && v.rowOf[si] != null ? v.rows[v.rowOf[si]] : null;
    var html = '<code>' + P.esc(s.path) + '</code>, ' + (isModule(s)
      ? 'the module’s own code: its docstring, imports and constants. '
      : lines(s) + '. ');
    if (!v.rel) return html + 'Score ' + score(s.score) + '.';
    var counts = v.terms.map(function () { return 0; });
    (s.marks || []).forEach(function (mk) { if (mk[2] < counts.length) counts[mk[2]]++; });
    var found = [], elsewhere = [];
    v.terms.forEach(function (t, j) {
      if (counts[j]) found.push({ word: t.word, n: counts[j] });
      // The index also reads each passage's file path and name, which are not in its code.
      else if (row && row.parts[j] > 0) elsewhere.push('<b>' + P.esc(t.word) + '</b>');
    });
    // A long question can mark many words: name the three marked most often.
    var named = found.length > 4
      ? found.slice().sort(function (a, b) { return b.n - a.n; }).slice(0, 3) : found;
    var items = found.filter(function (f) { return named.indexOf(f) >= 0; }).map(function (f) {
      return '<b>' + P.esc(f.word) + '</b> ' + f.n + plural(f.n, ' time', ' times');
    });
    if (found.length > named.length) items.push(found.length - named.length + ' more words');
    if (found.length) html += 'Marked here: ' + list(items) + '.';
    if (elsewhere.length) html += ' ' + list(elsewhere) + ' matched its path or name.';
    if (!found.length && !elsewhere.length) html += 'No word of the question occurs here; retrieval returns the top ' + v.sources.length + ' even so.';
    return html;
  }

  function markWord() {
    var w = shownWord();
    el.code.querySelectorAll('.rag-hit').forEach(function (h) {
      var terms = h.getAttribute('data-term').split(' ').map(Number);
      h.classList.toggle('is-dim', w >= 0 && terms.indexOf(w) < 0);
    });
  }

  // Show source si in the code view with its quote qi lit (-1: none), and
  // wire it to the citation that points at it (button, when one was used).
  function activate(si, qi, fromCitation, button) {
    var v = state.view;
    if (!v || !v.sources[si]) return;
    var s = v.sources[si];
    if (si !== state.active) {
      state.active = si;
      el.code.innerHTML = codeHtml(s);
      el.code.classList.toggle('is-module', isModule(s));
      el.code.setAttribute('aria-label', 'Code of source ' + (si + 1) + ': ' + name(s) + ', ' + s.path + ', ' + lines(s));
      el.codeHead.innerHTML = codeHead(v, si);
      markWord();
      el.sources.querySelectorAll('[data-src]').forEach(function (b) {
        b.setAttribute('aria-pressed', Number(b.getAttribute('data-src')) === si ? 'true' : 'false');
      });
    }
    var lit = null;
    el.code.querySelectorAll('.code-line').forEach(function (line) {
      var on = qi >= 0 && (' ' + line.getAttribute('data-q') + ' ').indexOf(' ' + qi + ' ') >= 0;
      line.classList.toggle('is-hl', on);
      if (on && !lit) lit = line;
    });
    el.code.querySelectorAll('.rag-q').forEach(function (q) {
      q.classList.toggle('is-on', Number(q.getAttribute('data-q')) === qi);
    });
    el.answer.querySelectorAll('.rag-said').forEach(function (q) {
      q.classList.toggle('is-on', Number(q.getAttribute('data-src')) === si && Number(q.getAttribute('data-q')) === qi);
    });
    el.answer.querySelectorAll('.rag-cite').forEach(function (b) {
      var bq = Number(b.getAttribute('data-q'));
      b.classList.toggle('is-on', Number(b.getAttribute('data-src')) === si && (qi < 0 ? bq < 0 : bq === qi));
    });
    // Bring the quoted lines into the code view (this never scrolls the
    // page), a few whole lines below its top edge so no line is cut in half.
    var top = 0;
    if (lit) {
      var step = lit.offsetHeight || 1;
      top = Math.max(0, lit.offsetTop - Math.floor(el.code.clientHeight * 0.22 / step) * step);
    }
    if (Math.abs(el.code.scrollTop - top) > 2) {
      el.code.scrollTo({ top: top, behavior: P.reducedMotion || !fromCitation ? 'auto' : 'smooth' });
    }
    painter.redraw();
    // Whatever the code view shows stays wired to the citation pointing at
    // it, so the link from a sentence to its source is always on screen.
    state.wired = button || citationFor(si, qi);
    wire();
  }

  // The citation in the answer that points at source si: the one after its
  // quote qi when the answer quotes it, else its first mention.
  function citationFor(si, qi) {
    return el.answer.querySelector('.rag-cite[data-src="' + si + '"][data-q="' + qi + '"]') ||
      el.answer.querySelector('.rag-cite[data-src="' + si + '"]');
  }

  function selectCitation(button) {
    activate(Number(button.getAttribute('data-src')), Number(button.getAttribute('data-q')), true, button);
  }

  el.answer.addEventListener('mouseover', function (e) {
    var b = e.target.closest('.rag-cite');
    if (!b) {
      // Pointing at a quoted sentence works like pointing at its citation.
      var said = e.target.closest('.rag-said');
      b = said && said.nextElementSibling && said.nextElementSibling.classList.contains('rag-cite') ? said.nextElementSibling : null;
    }
    if (b && b !== state.wired) selectCitation(b);
  });
  el.answer.addEventListener('focusin', function (e) {
    var b = e.target.closest('.rag-cite');
    if (b && b !== state.wired) selectCitation(b);
  });
  el.answer.addEventListener('click', function (e) {
    var b = e.target.closest('.rag-cite');
    if (!b) return;
    selectCitation(b);
    // Stacked layout: the code is below, so take the reader there.
    if (!wide.matches) el.codeHead.scrollIntoView({ block: 'start', behavior: P.reducedMotion ? 'auto' : 'smooth' });
  });
  el.sources.addEventListener('click', function (e) {
    var b = e.target.closest('[data-src]');
    if (!b) return;
    var si = Number(b.getAttribute('data-src'));
    activate(si, firstQuote(si), false);
    if (!wide.matches) el.codeHead.scrollIntoView({ block: 'start', behavior: P.reducedMotion ? 'auto' : 'smooth' });
  });
  /* ── The wire from a citation to the code it points at ─────────────── */

  function unwire() {
    state.wired = null;
    el.wire.replaceChildren();
  }

  // Redrawn whenever the answer or the code moves under it.
  var wirePending = 0;
  function rewire() {
    if (!wirePending) wirePending = requestAnimationFrame(function () { wirePending = 0; wire(); });
  }
  if (window.ResizeObserver) new ResizeObserver(rewire).observe(el.result);
  el.code.addEventListener('scroll', rewire, { passive: true });
  window.addEventListener('resize', rewire);
  if (wide.addEventListener) wide.addEventListener('change', rewire);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(rewire);

  // Side by side, a bracket in the margin of the answer spans the cited
  // sentence (or the citation alone when it quotes nothing), and a hairline
  // runs from it across the gutter to the quoted lines in the code, or to
  // the passage's first line. It stays in the gutter, so it crosses no text.
  function wire() {
    el.wire.replaceChildren();
    var button = state.wired;
    if (!wide.matches || el.result.hidden || !button || !button.isConnected) return;
    var box = el.result.getBoundingClientRect();
    var column = el.answer.getBoundingClientRect();
    var said = el.answer.querySelector('.rag-said.is-on');
    var rects = Array.prototype.slice.call((said && said.nextElementSibling === button ? said : button).getClientRects());
    if (!rects.length) return;
    var top = Math.min.apply(null, rects.map(function (r) { return r.top; })) - box.top + 3;
    var bottom = Math.max.apply(null, rects.map(function (r) { return r.bottom; })) - box.top - 3;
    var ax = Math.round(column.right - box.left) + 14.5, ay = (top + bottom) / 2;
    var view = el.code.getBoundingClientRect();
    var lit = el.code.querySelectorAll('.code-line.is-hl');
    var target = lit.length ? [lit[0], lit[lit.length - 1]] : [el.code.querySelector('.code-line'), el.code.querySelector('.code-line')];
    if (!target[0]) return;
    var first = target[0].getBoundingClientRect(), last = target[1].getBoundingClientRect();
    var bx = Math.round(view.left - box.left) - 3.5;
    var by = Math.max(view.top + 8, Math.min(view.bottom - 8, (first.top + last.bottom) / 2)) - box.top;
    if (bx - ax < 12) return;
    var mid = (ax + bx) / 2;
    el.wire.appendChild(P.svg('path', { class: 'rag-wire-bracket', d: 'M' + (ax - 5) + ' ' + top.toFixed(1) + ' H' + ax + ' V' +
      bottom.toFixed(1) + ' H' + (ax - 5) }));
    el.wire.appendChild(P.svg('path', { d: 'M' + ax + ' ' + ay.toFixed(1) + ' C' + mid.toFixed(1) + ' ' + ay.toFixed(1) + ' ' +
      mid.toFixed(1) + ' ' + by.toFixed(1) + ' ' + bx + ' ' + by.toFixed(1) }));
    el.wire.appendChild(P.svg('circle', { cx: bx, cy: by.toFixed(1), r: 2.5 }));
  }

  /* ── Asking ────────────────────────────────────────────────────────── */

  function show(v) {
    state.view = v;
    state.active = -1; state.word = -1; state.hoverWord = -1; state.inspect = -1;
    unwire();
    el.error.hidden = true;
    el.result.hidden = false;
    el.board.hidden = !v.rel;
    el.result.classList.toggle('is-refused', !v.sources.length);
    el.sky.classList.toggle('has-map', mapShown(v, el.sky.clientWidth));
    renderAnswer(v);
    renderSources(v);
    if (v.rel) {
      renderTerms(v);
      caption(v);
      readout();
      rerank(v);
    }
    el.evidence.hidden = !v.sources.length;
    if (v.sources.length) activate(0, firstQuote(0), false);
  }

  function fail(error) {
    state.view = null;
    sky.bars = []; sky.byKey = {}; sky.anim = null; sky.reveal = false;
    unwire();
    el.board.hidden = true;
    el.result.hidden = true;
    el.error.hidden = false;
    // What went wrong, then what to do (a rate limit already says when).
    var text = String(error.message || '').trim() || 'The CodeRAG server is unreachable.';
    el.error.textContent = /try again/i.test(text) ? text : text + ' Try again in a minute.';
    painter.redraw();
  }

  function busy(on) {
    state.busy = on;
    el.ask.disabled = on;
    el.board.setAttribute('aria-busy', on ? 'true' : 'false');
    el.result.setAttribute('aria-busy', on ? 'true' : 'false');
  }

  function ask(question) {
    question = String(question || '').trim();
    if (!question || state.busy) return Promise.resolve(null);
    busy(true);
    el.input.value = question;
    P.setStatus(demo, 'loading', state.view && state.view.rel ? 'Scoring ' + P.num(state.view.total) + ' passages…' : 'Searching the code…');
    el.presets.querySelectorAll('[data-question]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-question') === question ? 'true' : 'false');
    });
    var call = question === FIRST
      ? P.shared('rag:' + question, function () { return P.post('/api/rag', { question: question }); })
      : P.post('/api/rag', { question: question });
    return call.then(function (d) {
      if (d.status === 'ERROR') {
        var error = new Error(d.error || 'The CodeRAG server is unreachable.');
        error.unreachable = /unreachable/.test(error.message);
        throw error;
      }
      var v = prepare(d);
      show(v);
      report(v);
      if (v.confident) {
        P.setStatus(demo, 'live', v.rel ? 'Answered from ' + v.sources.length + ' of ' + P.num(v.total) + ' passages'
          : v.sources.length + ' cited ' + plural(v.sources.length, 'passage', 'passages'));
      } else {
        P.setStatus(demo, 'live', 'Refused: nothing reached ' + score(v.rel ? v.floor : 0.2));
      }
      return v;
    }).catch(function (error) {
      fail(error);
      if (error.unreachable) P.setStatus(demo, 'error', 'Server unreachable');
      else P.failStatus(demo, error, error.status === 429 ? 'Too many questions' : 'No answer');
      throw error;
    }).finally(function () { busy(false); });
  }

  el.form.addEventListener('submit', function (e) { e.preventDefault(); ask(el.input.value).catch(function () {}); });
  el.presets.addEventListener('click', function (e) {
    var b = e.target.closest('[data-question]');
    if (b) ask(b.getAttribute('data-question')).catch(function () {});
  });

  // The results index reports the first answer this page view got: the
  // default question's, or, if the server was down then, the first question
  // that was answered once it came back.
  var reported = false;
  function report(v) {
    if (reported || !v) return;
    reported = true;
    var top = v.sources[0];
    if (v.rel && top) {
      P.board('rag', 'Cites ' + v.k + ' of ' + P.num(v.total) + ' passages, best <span class="good">' + score(top.score) + '</span>&nbsp;vs&nbsp;' +
        score(v.floor) + '&nbsp;floor');
    } else if (top) {
      P.board('rag', 'Cites <span class="good">' + P.esc(name(top)) + '</span>, score ' + score(top.score));
    } else {
      P.board('rag', 'Refused the question');
    }
  }

  ask(el.input.value).catch(function () { if (!reported) P.board('rag', 'Server unreachable', 'error'); });
})();
