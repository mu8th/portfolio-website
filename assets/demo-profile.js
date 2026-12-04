/* Performance Profiler demo: measure the order report, fix the function the
   measurements point at, measure again.

   Every run is one bar: the report's functions in the order they were
   called, each as long as its measured wall time, split into CPU time
   (solid) and waiting (hatched amber) where the server's CPU clock can tell
   them apart. Each new run is added under the last, so the page builds a
   ladder of runs getting shorter. On one time scale (Time) the drop is the
   picture; with every run filling the width (Share of run) the parts of a
   fast run stay readable and the hot spot is seen moving. On wide screens
   thin lines carry the end of each function from one run to the next, and
   the fixed function's span before and after is filled between them. A new
   bar grows at the speed the report ran on the server, so the first takes
   as long to draw as the report took and a fixed one appears at once.
   Nothing on it is estimated. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var demo = document.querySelector('[data-demo="profile"]');
  if (!P || !demo) return;

  var C = P.color;
  var STEPS = ['load_orders', 'match_vip', 'totals_by_day'];  // the call order, if a run omits it
  var SANS = "Archivo, 'Segoe UI', system-ui, sans-serif";
  var MONO = "'Martian Mono', ui-monospace, Consolas, monospace";
  var FG2 = '#a9b4de';                            // --fg-2 on night
  var WAIT_FILL = 'rgba(255, 165, 61, 0.16)';
  var OPEN_FILL = 'rgba(238, 242, 255, 0.13)';
  var OPEN_EDGE = 'rgba(238, 242, 255, 0.7)';
  var LINK = 'rgba(199, 211, 255, 0.42)';        // where a function ends, carried to the next run
  var LINK_FILL = 'rgba(199, 211, 255, 0.14)';   // the function that was fixed, before and after
  var LABEL_H = 15;   // room under each bar for its segment labels, px
  var LINK_MIN = 48;  // the longer of two bars must reach this far for lines to join them, px
  var SHORT_PX = 24;  // on one time scale, a bar shorter than this is too short to read, px
  var wide = window.matchMedia('(min-width: 900px)');   // the breakpoint in demo-profile.css

  function q(selector) { return demo.querySelector(selector); }
  var el = {
    head: q('[data-prof-head]'), total: q('[data-prof-total]'), totalLabel: q('[data-prof-total-label]'),
    gain: q('[data-prof-gain]'), speedup: q('[data-prof-speedup]'), speedupLabel: q('[data-prof-speedup-label]'),
    check: q('[data-prof-check]'), scale: q('[data-prof-scale]'),
    ladder: q('[data-prof-ladder]'), canvas: q('[data-prof-canvas]'), axis: q('[data-prof-axis]'),
    track: q('[data-prof-track]'), runs: q('[data-prof-runs]'), empty: q('[data-prof-empty]'),
    legend: q('[data-prof-legend]'), keyOpen: q('[data-prof-key-open]'), keyLink: q('[data-prof-key-link]'),
    keyWedge: q('[data-prof-key-wedge]'),
    axisNote: q('[data-prof-axis-note]'),
    next: q('[data-prof-next]'), readout: q('[data-prof-readout]'), readoutTitle: q('[data-prof-readout-title]'),
    table: q('[data-prof-table]'), note: q('[data-prof-note]'),
  };

  var state = {
    runs: [],          // see makeRun
    scale: 'time',     // 'time': one scale for every run; 'share': each run fills the width
    max: 1,            // the longest run on the ladder, ms
    selected: -1,      // the run shown in the readout
    busy: false,
    visible: false,    // the demo is on screen and the tab is visible
    inView: false,     // the ladder itself is well inside the viewport
  };

  /* ── Formatting ──────────────────────────────────────────────────── */

  // Three significant figures: 576 ms, 31.1 ms, 2.62 ms, 0.138 ms.
  function ms(value) {
    if (value == null || !isFinite(value)) return '–';
    return (value >= 100 ? P.num(value, 0) : String(Number(value.toPrecision(3)))) + ' ms';
  }
  function factor(before, after) {
    var f = before / after;
    if (!isFinite(f) || f <= 0) return '–';
    return (f >= 10 ? P.num(f, 0) : f.toFixed(1)) + '×';
  }
  // How a time changed, in words that stay true when a measurement got slower:
  // within 5% either way is reported as about the same.
  var NOISE = 1.05;
  function change(before, after) {
    var f = before / after;
    if (f >= NOISE) return factor(before, after) + ' faster';
    if (f <= 1 / NOISE) return factor(after, before) + ' slower';
    return 'about the same';
  }
  function kb(value) { return P.num(value, 1) + ' KB'; }
  function code(name) { return '<code>' + P.esc(name) + '()</code>'; }
  function queries(n) {
    return n === 0 ? 'no database queries' : n === 1 ? 'one database query' : P.num(n) + ' database queries';
  }
  function ageOf(run) { return (run.r.age_s || 0) + (Date.now() - run.at) / 1000; }
  function agoText(seconds) {
    return seconds < 5 ? 'just now' : seconds < 90 ? Math.round(seconds) + ' s ago' : P.ago(Date.now() / 1000 - seconds);
  }

  /* ── Data ────────────────────────────────────────────────────────── */

  function fetchRun(fixes, shared) {
    var key = fixes.slice().sort().join(',');
    var get = function () {
      return P.get('/api/profile?fixes=' + encodeURIComponent(key), { timeout: 60000 });
    };
    return (shared ? P.shared('profile:' + key, get) : get()).then(function (r) {
      if (r.error || !r.functions || !r.functions.length) {
        throw new Error('The profiler could not run on the server' + (r.error ? ': ' + r.error : '.'));
      }
      return r;
    });
  }

  // One measured run, as the ladder holds it.
  function makeRun(r, fixed) {
    var by = {}, seg = {};
    r.functions.forEach(function (f) { by[f.function_name] = f; });
    var order = (r.order && r.order.length ? r.order : STEPS).filter(function (name) { return by[name]; });
    var t = 0;
    var segs = order.map(function (name) {
      var f = by[name];
      var wall = Math.max(0, f.avg_wall_time_ms);
      var s = { name: name, f: f, start: t, wall: wall,
        cpu: Math.max(0, Math.min(f.avg_cpu_time_ms, wall)), resolved: f.cpu_resolved !== false };
      t += wall;
      seg[name] = s;
      return s;
    });
    return {
      r: r, by: by, seg: seg, order: order, segs: segs, total: t || 1e-6,
      fixes: (r.fixes || []).slice(), fixed: fixed || null,
      at: Date.now(),                                // when the answer arrived, for its age
      shown: 0, elapsed: 0, last: 0, done: false,    // growth: ms of the run drawn so far
      el: null, slot: null,
    };
  }

  function latest() { return state.runs[state.runs.length - 1] || null; }

  /* ── The ladder: rows ────────────────────────────────────────────── */

  function stepParts(run, prev) {
    if (!prev || !run.fixed) {
      if (run.fixes.length) {
        return { html: '<span class="prof-run-title">Measured with ' + run.fixes.map(code).join(', ') + ' fixed</span>',
          text: 'measured with ' + run.fixes.join(', ') + ' fixed' };
      }
      return { html: '<span class="prof-run-title">Nothing fixed yet</span><span class="prof-run-step">The report as written</span>',
        text: 'nothing fixed yet' };
    }
    var a = prev.by[run.fixed].avg_wall_time_ms, b = run.by[run.fixed].avg_wall_time_ms;
    var gain = change(a, b);
    return {
      html: '<span class="prof-run-title">' + code(run.fixed) + ' fixed</span>' +
        '<span class="prof-run-step"><b>' + ms(a) + '</b> → <b>' + ms(b) + '</b>, ' + gain + '</span>',
      text: run.fixed + '() fixed, ' + ms(a) + ' to ' + ms(b) + ', ' + gain.replace('×', ' times'),
    };
  }

  function addRow(run, index) {
    var step = stepParts(run, state.runs[index - 1]);
    var flags = '', said = '';
    if (run.r.disturbed) {
      flags += '<span class="prof-flag is-warn">Other requests overlapped the timing</span>';
      said += ' Other requests overlapped the timing.';
    }
    if (index > 0 && run.r.output.digest !== state.runs[0].r.output.digest) {
      flags += '<span class="prof-flag is-fail">Output differs from run 1</span>';
      said += ' Its output differs from run 1.';
    }
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'prof-run is-growing';
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', 'false');
    button.setAttribute('data-run', String(index));
    button.tabIndex = -1;
    button.setAttribute('aria-label', 'Run ' + (index + 1) + ', ' + step.text + '. The report took ' +
      ms(run.r.report_wall_ms) + '.' + said);
    button.innerHTML = '<span class="prof-run-n">' + (index + 1) + '</span>' +
      '<span class="prof-run-what">' + step.html + flags + '</span>' +
      '<span class="prof-run-slot"></span>' +
      '<span class="prof-run-total">' + ms(run.r.report_wall_ms) + '</span>';
    run.el = button;
    run.slot = button.querySelector('.prof-run-slot');
    el.runs.appendChild(button);
  }

  function select(index, focus) {
    state.selected = index;
    state.runs.forEach(function (run, i) {
      run.el.setAttribute('aria-checked', i === index ? 'true' : 'false');
      run.el.tabIndex = i === index ? 0 : -1;
    });
    if (focus && state.runs[index]) state.runs[index].el.focus();
    renderReadout();
  }

  /* ── The ladder: drawing ─────────────────────────────────────────── */

  var view = P.canvas2d(el.canvas, draw);

  // Where the DOM put the axis and each run's bar, in canvas pixels.
  function geometry() {
    var base = el.canvas.getBoundingClientRect();
    var track = el.track.getBoundingClientRect();
    if (!track.width || !state.runs.length) return null;
    var g = { x0: track.left - base.left, x1: track.right - base.left, axis: track.bottom - base.top, rows: [],
      wide: wide.matches };   // the words sit in a column beside the bars, not between them
    state.runs.forEach(function (run) {
      var slot = run.slot.getBoundingClientRect();
      g.rows.push({ y: Math.round(slot.top - base.top), h: Math.max(10, Math.round(slot.height - LABEL_H)) });
    });
    var last = g.rows[g.rows.length - 1];
    g.bottom = last.y + last.h + LABEL_H;
    return g;
  }

  // Milliseconds of a run to x: one scale for every run, or the run's own length.
  function scaleFor(g, run) {
    var per = (g.x1 - g.x0) / (state.scale === 'share' ? run.total : state.max);
    return function (t) { return g.x0 + t * per; };
  }

  function niceStep(raw) {
    var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var steps = [1, 2, 2.5, 5, 10];
    for (var i = 0; i < steps.length; i++) if (steps[i] * mag >= raw * 0.999) return steps[i] * mag;
    return 10 * mag;
  }

  function ticks(g) {
    var span = g.x1 - g.x0, out = [];
    if (state.scale === 'share') {
      var parts = span < 320 ? [0, 50, 100] : [0, 25, 50, 75, 100];
      parts.forEach(function (p, i) {
        out.push({ x: g.x0 + span * p / 100, label: p + (i === parts.length - 1 ? '%' : '') });
      });
      return out;
    }
    var step = niceStep(state.max / Math.max(2, Math.min(8, Math.floor(span / 110))));
    if (!(step > 0) || !isFinite(step)) return out;
    var digits = step >= 1 ? 0 : Math.ceil(-Math.log(step) / Math.LN10 - 1e-9);
    for (var v = 0; v <= state.max * 1.0001 && out.length < 20; v += step) out.push(v);
    return out.map(function (v, i) {
      return { x: g.x0 + span * v / state.max, label: P.num(v, digits) + (i === out.length - 1 ? ' ms' : '') };
    });
  }

  function hatch(ctx, x, y, w, h) {
    if (!isFinite(x) || !isFinite(w) || w > 1e5) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.fillStyle = WAIT_FILL;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = C.amber;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    // Stripes are anchored to the canvas, so they stay put while a bar grows.
    for (var sx = Math.floor((x - h) / 5) * 5; sx < x + w; sx += 5) {
      ctx.moveTo(sx, y + h);
      ctx.lineTo(sx + h, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawSegment(ctx, seg, X, y, h, shown, isLast) {
    var a = seg.start, end = seg.start + seg.wall, b = Math.min(end, shown);
    if (b <= a) return;
    var xa = X(a), xEnd = X(end);
    // A hairline of the well between functions, where there is room for one.
    var xb = Math.min(X(b), xEnd - (!isLast && xEnd - xa >= 6 ? 1.5 : 0));
    if (xb <= xa) return;
    if (!seg.resolved) {
      ctx.fillStyle = OPEN_FILL;
      ctx.fillRect(xa, y, xb - xa, h);
      if (xb - xa >= 3) {
        ctx.strokeStyle = OPEN_EDGE;
        ctx.lineWidth = 1;
        ctx.strokeRect(xa + 0.5, y + 0.5, xb - xa - 1, h - 1);
      }
      return;
    }
    var xc = Math.min(xb, X(seg.start + seg.cpu));
    if (xc > xa) {
      ctx.fillStyle = C.trace;
      ctx.fillRect(xa, y, xc - xa, h);
    }
    if (xb > xc) hatch(ctx, xc, y, xb - xc, h);
  }

  // Code is set narrower than text, as on the rest of the page.
  function codeFont(ctx, on) {
    ctx.font = on ? '400 10.5px ' + MONO : '500 11.5px ' + SANS;
    if ('fontStretch' in ctx) ctx.fontStretch = on ? 'semi-condensed' : 'normal';
  }

  // A segment is named under itself only when the name fits inside it, so a
  // label can never be read as belonging to its neighbour. Its time and, for
  // a function that queries the database, its queries per call follow when
  // there is room.
  function labelSegments(ctx, run, X, y) {
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    run.segs.forEach(function (seg) {
      var x = X(seg.start) + 4;
      var room = X(seg.start + seg.wall) - x - 6;
      codeFont(ctx, true);
      var name = seg.name + '()', nameW = ctx.measureText(name).width;
      if (nameW > room) return;
      ctx.fillStyle = C.ice;
      ctx.fillText(name, x, y);
      codeFont(ctx, false);
      var n = seg.f.queries, parts = [' ' + ms(seg.wall)], text = '';
      if (n > 0) parts.push(', ' + (n === 1 ? '1 query' : P.num(n) + ' queries'));
      for (var i = 0; i < parts.length; i++) {
        if (nameW + ctx.measureText(text + parts[i]).width > room) break;
        text += parts[i];
      }
      if (text) {
        ctx.fillStyle = FG2;
        ctx.fillText(text, x + nameW, y);
      }
    });
    codeFont(ctx, false);
  }

  function drawBar(ctx, run, X, y, h, shown) {
    run.segs.forEach(function (seg, k) { drawSegment(ctx, seg, X, y, h, shown, k === run.segs.length - 1); });
  }

  // Projection lines from the run above to this one: each function's end
  // drops below its bar and runs to the same function's end in this run.
  // The function that was fixed is filled between the two, so the time the
  // fix removed is the wedge that narrows from one bar to the next.
  function drawLinks(ctx, g, i) {
    var a = state.runs[i - 1], b = state.runs[i];
    if (!a.done || !b.done) return;
    var ra = g.rows[i - 1], rb = g.rows[i];
    var Xa = scaleFor(g, a), Xb = scaleFor(g, b);
    var top = ra.y + ra.h + 2, mid = ra.y + ra.h + LABEL_H, bottom = rb.y - 2;
    if (bottom - mid < 6) return;
    // Between two bars only a few pixels long the lines would be a scribble at
    // the axis; there the totals in the last column say what changed.
    if (Math.max(Xa(a.total), Xb(b.total)) - g.x0 < LINK_MIN) return;
    var was = b.fixed && a.seg[b.fixed], now = b.fixed && b.seg[b.fixed];
    if (was && now) {
      ctx.fillStyle = LINK_FILL;
      ctx.beginPath();
      ctx.moveTo(Xa(was.start), mid);
      ctx.lineTo(Xa(was.start + was.wall), mid);
      ctx.lineTo(Xb(now.start + now.wall), bottom);
      ctx.lineTo(Xb(now.start), bottom);
      ctx.closePath();
      ctx.fill();
    }
    ctx.strokeStyle = LINK;
    ctx.lineWidth = 1;
    ctx.beginPath();
    b.segs.forEach(function (sb) {
      var sa = a.seg[sb.name];
      if (!sa) return;
      var xa = Math.round(Xa(sa.start + sa.wall)) + 0.5, xb = Math.round(Xb(sb.start + sb.wall)) + 0.5;
      ctx.moveTo(xa, top);
      ctx.lineTo(xa, mid);
      ctx.lineTo(xb, bottom);
    });
    ctx.stroke();
  }

  function drawRun(ctx, g, run, i) {
    var row = g.rows[i], X = scaleFor(g, run);
    var shown = run.done ? run.total : run.shown;
    drawBar(ctx, run, X, row.y, row.h, shown);
    if (!run.done) {
      // The leading edge of a bar that is still growing: the one lit mark on
      // the chart, and only while the measured time is being played out.
      if (shown > 0) {
        ctx.save();
        ctx.shadowColor = 'rgba(238, 242, 255, 0.9)';
        ctx.shadowBlur = 9;
        ctx.fillStyle = C.trace;
        ctx.fillRect(X(shown) - 0.75, row.y - 4, 1.5, row.h + 8);
        ctx.restore();
      }
      return;
    }
    labelSegments(ctx, run, X, row.y + row.h + 12);
  }

  // "Run 3", "Runs 2 and 4", "Runs 2 to 4".
  function runList(numbers) {
    var n = numbers.length, first = numbers[0], last = numbers[n - 1];
    if (n === 1) return 'Run ' + first;
    if (n > 2 && last - first === n - 1) return 'Runs ' + first + ' to ' + last;
    return 'Runs ' + numbers.slice(0, -1).join(', ') + ' and ' + last;
  }

  // Under the scale control: what the scale does, and on one time scale which
  // runs it draws too short to read, so the visitor knows the other view is there.
  function scaleNote(g) {
    if (state.scale === 'share') return 'Each run fills the width';
    var short = [];
    state.runs.forEach(function (run, i) {
      if ((g.x1 - g.x0) * run.total / state.max < SHORT_PX) short.push(i + 1);
    });
    return 'One linear scale for all runs' + (short.length
      ? '. ' + runList(short) + (short.length > 1 ? ' are' : ' is') + ' too short to read on it; Share of run shows ' +
        (short.length > 1 ? 'their' : 'its') + ' parts.'
      : '');
  }

  function draw(ctx) {
    var growing = advance(performance.now());
    var g = geometry();
    if (!g) return;
    var note = scaleNote(g);
    if (el.axisNote.textContent !== note) el.axisNote.textContent = note;
    var marks = ticks(g);
    ctx.strokeStyle = C.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    marks.forEach(function (m) {
      var x = Math.round(m.x) + 0.5;
      if (g.wide) {
        ctx.moveTo(x, g.axis - 5);
        ctx.lineTo(x, g.bottom + 4);
        return;
      }
      // Where the words sit between the bars, the grid runs through the bars only.
      ctx.moveTo(x, g.axis - 5);
      ctx.lineTo(x, g.axis);
      g.rows.forEach(function (row) {
        ctx.moveTo(x, row.y - 4);
        ctx.lineTo(x, row.y + row.h + LABEL_H);
      });
    });
    ctx.stroke();
    ctx.font = '500 11.5px ' + SANS;
    if ('fontStretch' in ctx) ctx.fontStretch = 'normal';
    ctx.fillStyle = C.dim;
    ctx.textBaseline = 'alphabetic';
    // On the baseline of the column headings beside the axis, where there are some.
    var baseline = g.axis - (g.wide ? 12 : 9);
    marks.forEach(function (m, i) {
      ctx.textAlign = i === 0 ? 'left' : i === marks.length - 1 && m.x > g.x1 - 30 ? 'right' : 'center';
      ctx.fillText(m.label, m.x, baseline);
    });
    // Projection lines need the bars stacked close; where each run's words sit
    // between the bars, the lines would run through them, and the words say it.
    if (g.wide) for (var i = 1; i < state.runs.length; i++) drawLinks(ctx, g, i);
    state.runs.forEach(function (run, k) { drawRun(ctx, g, run, k); });
    if (growing) view.redraw();
  }

  /* ── Growth: a new bar is drawn in the time the report took ───────── */

  function canGrow() { return state.visible && state.inView && !document.hidden; }

  function finish(run) {
    run.done = true;
    run.shown = run.total;
    run.last = 0;
    if (run.el) run.el.classList.remove('is-growing');
  }

  // Moves every growing bar forward by the real time since the last frame.
  // Returns true while a bar is still growing and another frame is wanted.
  function advance(now) {
    var more = false;
    state.runs.forEach(function (run) {
      if (run.done) return;
      if (P.reducedMotion) { finish(run); return; }
      if (!canGrow()) { run.last = 0; return; }
      if (run.last) run.elapsed += now - run.last;
      run.last = now;
      run.shown = Math.min(run.total, run.elapsed);
      if (run.shown >= run.total) finish(run); else more = true;
    });
    return more;
  }

  P.whileVisible(demo, function (visible) {
    state.visible = visible;
    if (visible) view.redraw();
  });
  if ('IntersectionObserver' in window) {
    // A bar starts growing once the ladder is well up the screen, not at its edge.
    new IntersectionObserver(function (entries) {
      state.inView = entries[entries.length - 1].isIntersecting;
      if (state.inView) view.redraw();
    }, { rootMargin: '0px 0px -20% 0px' }).observe(el.ladder);
  } else {
    state.inView = true;
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { view.redraw(); });

  /* ── Head: the display numbers and the output check ──────────────── */

  function renderHead() {
    var first = state.runs[0], last = latest(), n = state.runs.length;
    el.head.hidden = !last;
    if (!last) return;
    el.total.textContent = ms(last.r.report_wall_ms);
    el.totalLabel.textContent = 'per report in run ' + n;
    el.gain.hidden = n < 2;
    if (n > 1) {
      var a = first.r.report_wall_ms, b = last.r.report_wall_ms, slower = a / b <= 1 / NOISE;
      el.speedup.textContent = slower ? factor(b, a) : factor(a, b);
      el.speedupLabel.textContent = a / b >= NOISE ? 'faster than run 1' : slower ? 'slower than run 1' : 'the speed of run 1';
    }
    var digest = first.r.output.digest, changed = -1;
    state.runs.forEach(function (run, i) { if (changed < 0 && run.r.output.digest !== digest) changed = i; });
    el.check.className = 'prof-check' + (changed >= 0 ? ' is-changed' : n > 1 ? ' is-same' : '');
    el.check.innerHTML = '<span class="prof-lamp" aria-hidden="true"></span><span>' + (changed >= 0
      ? 'Run ' + (changed + 1) + ' produced a different report: digest <code>' +
        P.esc(state.runs[changed].r.output.digest) + '</code>, not <code>' + P.esc(digest) + '</code>'
      : n > 1
        ? 'Same report output in ' + (n === 2 ? 'both runs' : 'all ' + n + ' runs') +
          ': digest <code>' + P.esc(digest) + '</code>'
        : 'Report output digest <code>' + P.esc(digest) + '</code>, checked again on every run') + '</span>';
  }

  /* ── What to fix next ────────────────────────────────────────────── */

  // Waiting per database query in one call of f, where the clock splits the
  // call into CPU and waiting; null otherwise.
  function waitPerQuery(f) {
    if (!f.cpu_resolved || !(f.queries > 0)) return null;
    return Math.max(0, f.avg_wall_time_ms - f.avg_cpu_time_ms) / f.queries;
  }

  // What the measurement says about the function to fix, in one sentence.
  function evidence(run, f) {
    var text = 'It took ' + ms(f.avg_wall_time_ms) + ' of the run\'s ' + ms(run.r.report_wall_ms);
    var per = f.queries > 0 ? ' per call' : '';
    if (f.cpu_resolved && f.waiting_pct != null) {
      return text + (f.queries > 0
        ? ', and ' + Math.round(f.waiting_pct) + '% of that was waiting rather than computing: ' +
          queries(f.queries) + per + ', ' + ms(waitPerQuery(f)) + ' of waiting for each.'
        : ', ' + Math.round(100 - f.waiting_pct) + '% of it CPU time, with ' + queries(f.queries) + '.');
    }
    return text + ', with ' + queries(f.queries) + per + '.';
  }

  // After a fix to a function that was a small part of the run, say what that
  // bought: the time the function itself saved. The run totals also move by
  // run-to-run variation in the functions that did not change, so the
  // difference between them is not credited to the fix.
  function lesson() {
    var n = state.runs.length, run = latest(), prev = state.runs[n - 2];
    if (!prev || !run.fixed) return '';
    var before = prev.by[run.fixed], after = run.by[run.fixed];
    if (before.wall_pct >= 20 || before.avg_wall_time_ms / after.avg_wall_time_ms < NOISE) return '';
    return '<p class="prof-lesson">That fix made ' + code(run.fixed) + ' ' +
      change(before.avg_wall_time_ms, after.avg_wall_time_ms) + ' but saved ' +
      ms(before.avg_wall_time_ms - after.avg_wall_time_ms) + ', because it was ' + Math.round(before.wall_pct) +
      '% of a ' + ms(prev.r.report_wall_ms) + ' report.</p>';
  }

  function renderNext() {
    var run = latest();
    if (!run) { el.next.innerHTML = ''; return; }
    var r = run.r, name = r.next_fix;
    var reset = '<button type="button" class="link-btn" data-prof-reset>Start over</button>';
    if (!name) {
      var first = state.runs[0].r;
      var same = state.runs.every(function (x) { return x.r.output.digest === first.output.digest; });
      el.next.innerHTML = '<p class="prof-advice"><strong>All three fixes are in.</strong> The report takes ' +
        ms(r.report_wall_ms) + ' instead of ' + ms(first.report_wall_ms) + ', ' +
        change(first.report_wall_ms, r.report_wall_ms) +
        (same ? ', and its output was the same in every run.' : ', but its output changed.') + '</p>' +
        '<div class="row-actions">' + reset + '</div>';
      return;
    }
    var f = run.by[name];
    var rest = run.order.filter(function (n) { return n !== name && !run.by[n].fixed; });
    // When every other function is a sliver of the run, fixing one first is the lesson worth offering.
    var slivers = rest.every(function (n) { return run.by[n].wall_pct < 20; });
    var others = rest.map(function (n) {
      return '<button type="button" class="link-btn" data-prof-apply="' + P.esc(n) + '" aria-label="Fix ' +
        P.esc(n) + '() instead, and measure again">' + code(n) + '</button>';
    });
    // The runner-up is named when it is close enough that the choice needs the
    // numbers, and called level when the two are within measurement noise.
    var second = rest.slice().sort(function (x, y) {
      return run.by[y].avg_wall_time_ms - run.by[x].avg_wall_time_ms;
    })[0];
    var runnerUp = second ? run.by[second].avg_wall_time_ms : 0;
    var close = !second || runnerUp < f.avg_wall_time_ms / 2 ? ''
      : f.avg_wall_time_ms / runnerUp < NOISE
        ? ' ' + code(second) + ' took about as long, ' + ms(runnerUp) + ', so either is worth fixing next.'
        : ' ' + code(second) + ' comes next at ' + ms(runnerUp) + '.';
    el.next.innerHTML = lesson() +
      '<p class="prof-advice"><strong>Fix ' + code(name) + ' next: it is the slowest function' +
      (run.fixes.length ? ' left' : '') + ', ' + Math.round(f.wall_pct) + '% of this run.</strong> ' +
      evidence(run, f) + close + '</p>' +
      '<p class="prof-why">' + P.esc(f.problem).replace(/`([^`]+)`/g, '<code>$1</code>') + ' ' + P.esc(f.fix) + '</p>' +
      '<div class="row-actions"><button type="button" class="btn btn-run" data-prof-apply="' + P.esc(name) + '">' +
      P.esc(f.action) + ' and measure again</button>' + (state.runs.length > 1 ? reset : '') + '</div>' +
      (others.length ? '<p class="prof-alt">Or fix ' + others.join(' or ') + ' instead' +
        (slivers ? ', to see what a fix away from the hot path buys.' : '.') + '</p>' : '');
  }

  function setBusy(button) {
    el.next.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
    if (button) {
      button.setAttribute('aria-busy', 'true');
      button.disabled = false;
      button.setAttribute('aria-disabled', 'true');
      if (button.classList.contains('btn')) button.textContent = 'Measuring on the server…';
    }
  }

  /* ── The readout: what @profile recorded in one run ──────────────── */

  function renderReadout() {
    var run = state.runs[state.selected];
    el.readout.hidden = !run;
    if (!run) return;
    var r = run.r, open = false;
    el.readoutTitle.innerHTML = 'What <code>@profile</code> recorded in run ' + (state.selected + 1);
    // On a phone the units move from the cells into the headings, and the query
    // count moves under the function's name with its column hidden, so the
    // table fits without scrolling (see demo-profile.css).
    function unit(text) { return text.replace(/ (ms|KB)$/, '<span class="prof-unit"> $1</span>'); }
    function head(name, u) {
      return '<th scope="col"' + (u ? '' : ' class="prof-col-q"') + '>' + name +
        (u ? '<span class="prof-unit-head"> ' + u + '</span>' : '') + '</th>';
    }
    var rows = run.order.map(function (name) {
      var f = run.by[name], seg = run.seg[name];
      if (!seg.resolved) open = true;
      var count = f.queries === 0 ? 'no queries' : f.queries === 1 ? '1 query' : P.num(f.queries) + ' queries';
      return '<tr><th scope="row">' + code(name) + (f.fixed ? '<span class="prof-fixed">fixed</span>' : '') +
        '<span class="prof-sub">' + (f.fixed ? ', ' : '') + count + '</span></th>' +
        '<td>' + unit(ms(f.avg_wall_time_ms)) + '</td>' +
        (seg.resolved ? '<td>' + unit(ms(seg.cpu)) + '</td><td>' + unit(ms(seg.wall - seg.cpu)) + '</td>'
          : '<td colspan="2" class="prof-na">too short to split</td>') +
        '<td class="prof-col-q">' + P.num(f.queries) + '</td>' +
        '<td>' + unit(kb(f.memory_kb)) + '</td></tr>';
    });
    el.table.innerHTML = '<thead><tr><th scope="col">Function</th>' + head('Wall', 'ms') + head('CPU', 'ms') +
      head('Waiting', 'ms') + head('Queries') + head('Memory kept', 'KB') + '</tr></thead>' +
      '<tbody>' + rows.join('') + '</tbody>';
    // The waiting is stated as measured, beside the sleep each query asks for,
    // because the operating system decides how long that sleep really lasts.
    var waiter = run.order.map(function (name) { return run.by[name]; })
      .filter(function (f) { return waitPerQuery(f) != null; })[0];
    var notes = [
      'Wall, CPU and waiting are per call, averaged over ' + r.workload.repeat + ' calls. Waiting is wall time minus ' +
        'CPU time. Each database query asks for a ' + r.workload.round_trip_ms + ' ms sleep to stand in for a ' +
        'network round trip' + (waiter
          ? '; in ' + waiter.function_name + '() the waiting came to ' + ms(waitPerQuery(waiter)) + ' per query.'
          : '.'),
      'Memory kept is what a call left allocated, traced with tracemalloc in one more call.',
    ];
    if (open && r.cpu_resolved_ms != null) {
      notes.push('This server\'s CPU clock moves in ' + ms(r.cpu_clock_step_ms) + ' steps, so a call shorter than ' +
        ms(r.cpu_resolved_ms) + ' is too short to split into CPU and waiting.');
    }
    if (r.disturbed) {
      notes.push('Other requests used the server\'s CPU during every timing pass of this run, so its CPU times may ' +
        'include some of their work.');
    } else if (r.attempts > 1) {
      notes.push('The timing was taken ' + (r.attempts === 2 ? 'twice: the first pass' : r.attempts +
        ' times: the earlier passes') + ' overlapped other requests on the server and ' +
        (r.attempts === 2 ? 'was' : 'were') + ' set aside.');
    }
    if (r.memory_disturbed) {
      notes.push('Other requests were running during the memory pass, so memory kept may include some of their ' +
        'allocations.');
    }
    if (state.runs.length > 1) notes.push('Select another run in the chart to read its numbers.');
    el.note.textContent = notes.join(' ');
  }

  /* ── Rendering a change in the runs or the scale ─────────────────── */

  function describe() {
    var runs = state.runs;
    if (!runs.length) return 'No runs measured yet.';
    var last = latest(), hot = last.by[last.r.hot_path];
    return (state.scale === 'time' ? 'Runs of the order report on one time scale: '
      : 'Runs of the order report, each drawn at its own length: ') +
      runs.map(function (run, i) {
        return 'run ' + (i + 1) + (run.fixed ? ', ' + run.fixed + '() fixed' : '') + ', ' + ms(run.r.report_wall_ms);
      }).join('; ') +
      '. In run ' + runs.length + ', ' + hot.function_name + '() takes the most time, ' + ms(hot.avg_wall_time_ms) + '.';
  }

  // Everything that follows a change in the runs. The advice is a live region,
  // so it is rewritten only here, never for a change of scale.
  function renderRuns() {
    var any = state.runs.length > 0;
    el.empty.hidden = any;
    el.axis.hidden = !any;
    el.legend.hidden = !any;
    state.max = Math.max.apply(null, state.runs.map(function (run) { return run.total; }).concat([1e-6]));
    el.keyOpen.hidden = !state.runs.some(function (run) { return run.segs.some(function (s) { return !s.resolved; }); });
    syncLinkKey();
    renderHead();
    renderNext();
    renderReadout();
    renderPicture();
  }

  // The chart and its text alternative, which also follow the scale.
  function renderPicture() {
    el.canvas.setAttribute('aria-label', describe());
    view.redraw();
  }

  // The legend names the projection lines and the fix's wedge only where they are drawn.
  function syncLinkKey() { el.keyLink.hidden = el.keyWedge.hidden = state.runs.length < 2 || !wide.matches; }
  if (wide.addEventListener) wide.addEventListener('change', syncLinkKey);

  function setScale(scale) {
    state.scale = scale;
    var active = el.scale.querySelector('[data-scale="' + scale + '"]');
    P.pressed(el.scale, '[data-scale]', active);
    el.scale.querySelectorAll('[data-scale]').forEach(function (b) { b.tabIndex = b === active ? 0 : -1; });
    renderPicture();   // the drawing also rewrites the axis note, which depends on the bars' lengths
  }

  // Short: the shared status line does not wrap, and must fit a phone.
  function liveStatus(run) {
    var r = run.r, text;
    if (r.disturbed) text = 'Measured while the server was busy';
    else if (r.cached) text = 'Reusing a measurement from ' + agoText(ageOf(run));
    else text = 'Measured on the server just now';
    P.setStatus(demo, 'live', text);
  }

  function addRun(run, fresh) {
    if (fresh) {
      state.runs = [];
      el.runs.replaceChildren();
    }
    // Only the newest bar grows; anything still growing is shown whole.
    state.runs.forEach(finish);
    state.runs.push(run);
    addRow(run, state.runs.length - 1);
    select(state.runs.length - 1, false);
    renderRuns();
    liveStatus(run);
    if (!run.fixes.length) board(run.r);
  }

  // A row for the run being measured, so the ladder answers the click at once.
  // It has no bar: one is drawn only when the measurement arrives.
  function pendingRow(fixed) {
    var row = document.createElement('div');
    row.className = 'prof-run is-pending';
    row.setAttribute('aria-hidden', 'true');
    row.innerHTML = '<span class="prof-run-n">' + (state.runs.length + 1) + '</span>' +
      '<span class="prof-run-what"><span class="prof-run-title">' + code(fixed) + ' fixed</span>' +
      '<span class="prof-run-step">Measuring on the server…</span></span>' +
      '<span class="prof-run-slot"></span><span class="prof-run-total"></span>';
    el.runs.appendChild(row);
    return row;
  }

  /* ── Actions ─────────────────────────────────────────────────────── */

  // A gateway error is what a visitor gets while the backend restarts behind the proxy.
  function unreachable(error) { return !!error && (error.offline || error.status >= 500); }

  // A rate limit is a limit, not a failure: amber, like every limit on the page.
  function limited(error) { return !!error && error.status === 429; }

  function failText(error, what) {
    if (unreachable(error)) {
      return 'The demo server is not answering right now, so ' + what + ' was not measured. Try again in a minute.';
    }
    return (error && error.message) || 'The server could not measure ' + what + '. Try again in a minute.';
  }

  function failStatus(error) {
    if (unreachable(error)) P.setStatus(demo, 'error', 'Server unreachable');
    else if (limited(error)) P.setStatus(demo, 'limit', 'Too many runs for now');
    else P.failStatus(demo, error, 'Profiling failed');
  }

  function showFirstError(error) {
    el.empty.hidden = false;
    el.empty.innerHTML = '<p>' + P.esc(unreachable(error)
      ? 'The demo server is unreachable right now, so there is no measurement to show. Try again in a minute.'
      : failText(error, 'the report')) + '</p>' +
      '<button type="button" class="btn" data-prof-retry>Try again</button>';
  }

  function measure(fixes, fixed, fresh, button) {
    if (state.busy) return;
    state.busy = true;
    // The controls are rewritten when the answer comes, so focus is carried over by hand.
    var active = document.activeElement;
    var hadFocus = !!active && (el.next.contains(active) || el.empty.contains(active));
    setBusy(button);
    P.setStatus(demo, 'loading', 'Profiling on the server…');
    var pending = fixed ? pendingRow(fixed) : null;
    fetchRun(fixes, false).then(function (r) {
      state.busy = false;
      if (pending) pending.remove();
      addRun(makeRun(r, fixed), fresh);
      if (hadFocus) {
        var next = el.next.querySelector('.btn, [data-prof-reset]');
        if (next) next.focus();
      }
    }, function (error) {
      state.busy = false;
      if (pending) pending.remove();
      failStatus(error);
      if (!state.runs.length) {
        showFirstError(error);
        if (hadFocus) el.empty.querySelector('[data-prof-retry]').focus();
        return;
      }
      renderNext();
      el.next.insertAdjacentHTML('afterbegin', '<p class="error-box prof-error' + (limited(error) ? ' is-limit' : '') + '">' +
        P.esc(failText(error, fixed ? 'the fix' : 'the report')) + '</p>');
      if (hadFocus) {
        var again = !button ? null : button.hasAttribute('data-prof-reset') ? el.next.querySelector('[data-prof-reset]')
          : el.next.querySelector('[data-prof-apply="' + button.getAttribute('data-prof-apply') + '"]');
        again = again || el.next.querySelector('button');
        if (again) again.focus();
      }
    });
  }

  el.next.addEventListener('click', function (e) {
    var apply = e.target.closest('[data-prof-apply]');
    var run = latest();
    if (apply && run && !state.busy) {
      var name = apply.getAttribute('data-prof-apply');
      if (run.fixes.indexOf(name) < 0) measure(run.fixes.concat([name]), name, false, apply);
      return;
    }
    var reset = e.target.closest('[data-prof-reset]');
    if (reset && !state.busy) measure([], null, true, reset);
  });

  el.empty.addEventListener('click', function (e) {
    var retry = e.target.closest('[data-prof-retry]');
    if (!retry || state.busy) return;
    el.empty.querySelector('p').textContent = 'Profiling the report on the server…';
    measure([], null, true, retry);
  });

  el.runs.addEventListener('click', function (e) {
    var row = e.target.closest('[data-run]');
    if (row) select(Number(row.getAttribute('data-run')), false);
  });
  el.runs.addEventListener('keydown', function (e) {
    var n = state.runs.length, i = state.selected;
    var move = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
    if (move) i = (i + move + n) % n;
    else if (e.key === 'Home') i = 0;
    else if (e.key === 'End') i = n - 1;
    else return;
    e.preventDefault();
    select(i, true);
  });

  el.scale.addEventListener('click', function (e) {
    var b = e.target.closest('[data-scale]');
    if (b && b.getAttribute('data-scale') !== state.scale) setScale(b.getAttribute('data-scale'));
  });
  P.radioKeys(el.scale);

  /* ── First run, and the line in the results index ────────────────── */

  // The results index gets the report as written against all three fixes,
  // both measured for this page view. It is written when the first run 1
  // arrives, so a successful "Try again" after a failed load still fills it.
  var boarded = false;
  function board(before) {
    if (boarded) return;
    boarded = true;
    fetchRun(STEPS, true).then(function (after) {
      var same = before.output.digest === after.output.digest;
      P.board('profile', ms(before.report_wall_ms) + ' → <span class="' + (same ? 'good' : 'bad') + '">' +
        ms(after.report_wall_ms) + '</span>, ' + (same
          ? change(before.report_wall_ms, after.report_wall_ms) + ', same output'
          : 'but the output changed'));
    }, function (error) {
      boarded = false;
      boardError(error);
    });
  }
  function boardError(error) {
    P.board('profile', unreachable(error) ? 'Server unreachable' : limited(error) ? 'Too many runs for now' : 'Profiling failed',
      'error');
  }

  P.setStatus(demo, 'loading', 'Profiling on the server…');
  state.busy = true;
  fetchRun([], true).then(function (r) {
    state.busy = false;
    addRun(makeRun(r, null), true);
  }, function (error) {
    state.busy = false;
    failStatus(error);
    showFirstError(error);
    boardError(error);
  });
})();
