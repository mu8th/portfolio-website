/* FaultLine demo: a chaos experiment, drawn as a recording.

   The server runs FaultLine's own engine against its bundled shop service: a
   steady-state window, one injected fault, a recovery window, with
   POST /api/orders and GET /health probed every 0.4 s. A saved run, or a live
   one as its frames arrive, is drawn like a chart recorder: orders latency as
   the bright trace on a log scale, the health probe dimmer, the fault as an
   amber band, the p95 limit as an amber dashed line, failed requests in a lane
   of their own. When the runs with and without the fix both exist, the other
   one is drawn faintly behind. The three hypotheses are read out under the
   windows they judge, then the verdict. Every number on screen comes from the
   server; this file only supplies the words. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var demo = document.querySelector('[data-demo="faultline"]');
  if (!P || !demo || !P.canvas2d) return;

  var C = P.color;
  var WINDOWS = ['baseline', 'fault', 'recovery'];
  var WORDS = {
    cpu: { name: 'CPU pressure', band: 'CPU pressure', during: 'under CPU pressure' },
    latency: { name: 'network delay', band: 'Network delay', during: 'during the network delay' },
    kill: { name: 'process kill', band: 'Process killed', during: 'after the kill' },
  };
  var TICKS = [0.1, 0.3, 1, 3, 10, 30, 100, 300, 1000, 3000, 10000, 30000];
  var FONT = 'Archivo, "Segoe UI", system-ui, sans-serif';
  var PEN_FONT = '700 11px ' + FONT;
  var HEAD_MS = 280;        // how long the pen takes to reach a sample that just arrived
  var GLOW_MS = 1100;       // how long a just-drawn stretch of the live trace stays hot
  // The server stops a run that has not finished after 60 s and says so in its last frame,
  // so the page waits past that before it gives up on its own.
  var QUIET_MS = 3000;      // a gap this long between samples is shown as waiting
  var STALL_MS = 75000;     // a live run that sends nothing for this long is reported as stalled
  var GIVE_UP_MS = 100000;  // and one still going after this long is abandoned by the page
  var STUCK_S = 90;         // a run in flight for longer than this is not finishing on its own

  var el = {
    choice: demo.querySelector('[data-fault-choice]'),
    toggle: demo.querySelector('[data-mitigation]'),
    toggleLabel: demo.querySelector('[data-mitigation-label]'),
    run: demo.querySelector('[data-run]'),
    describe: demo.querySelector('[data-fault-describe]'),
    notice: demo.querySelector('[data-fl-notice]'),
    legend: demo.querySelector('[data-fl-legend]'),
    logBox: demo.querySelector('.fl-log'),
    ghostKey: demo.querySelector('[data-fl-ghost-key]'),
    ghostText: demo.querySelector('[data-fl-ghost-text]'),
    downKey: demo.querySelector('[data-fl-down-key]'),
    scope: demo.querySelector('[data-fl-scope]'),
    canvas: demo.querySelector('[data-fl-canvas]'),
    tip: demo.querySelector('[data-fl-tip]'),
    msg: demo.querySelector('[data-fl-msg]'),
    readout: demo.querySelector('[data-fl-readout]'),
    windows: demo.querySelector('[data-fl-windows]'),
    verdict: demo.querySelector('[data-fl-verdict]'),
    fix: demo.querySelector('[data-fl-fix]'),
    log: demo.querySelector('[data-fl-log]'),
    logSummary: demo.querySelector('[data-fl-log-summary]'),
  };

  var state = {
    scenario: 'cpu',
    mitigation: false,
    defs: null,       // the three faults as the server describes them
    plan: null,       // baseline_s, recovery_s, interval_s
    slo: null,        // the p95 limit, ms
    engine: true,
    saved: {},        // "cpu:0" -> run, or null when the server has none saved
    live: null,       // the run being recorded right now
    offline: false,
    failed: null,     // why loading failed, when the server answered with an error
    stuck: null,      // an in-flight run that will not finish on its own
    hover: -1,        // index of the order under the cursor
    visible: false,
  };

  /* ── Small helpers ─────────────────────────────────────────────────── */

  function key(scenario, mitigation) { return scenario + ':' + (mitigation ? 1 : 0); }
  function def(scenario) { return state.defs && state.defs[scenario]; }
  function hasFix(scenario) { var d = def(scenario); return d ? !!d.mitigation : scenario !== 'latency'; }
  function capital(text) { text = String(text || ''); return text.charAt(0).toUpperCase() + text.slice(1); }
  function lower(text) { text = String(text || ''); return text.charAt(0).toLowerCase() + text.slice(1); }
  var NB = '\u00a0';  // a number never wraps away from its unit
  function num(v) { return P.num(v, v < 100 ? 1 : 0); }
  function ms(v) { return v == null ? 'no data' : num(v) + NB + 'ms'; }
  function secs(v) { return v.toFixed(1) + NB + 's'; }
  function pct(v) { return v == null ? 'no data' : P.pct(v); }
  function plural(n, word) { return P.num(n) + ' ' + word + (n === 1 ? '' : 's'); }
  function setHTML(node, html) { if (node._html !== html) { node._html = html; node.innerHTML = html; } }
  function mark(pass) { return '<span class="fl-mark ' + (pass ? 'is-pass' : 'is-fail') + '" aria-hidden="true"></span>'; }
  // The selected setting's saved run: undefined while it loads, null when none is saved.
  function shown() { return state.saved[key(state.scenario, state.mitigation)]; }
  function current() { return state.live || shown(); }
  function endOf(m) { return m.end != null ? m.end : m.last; }

  function hypothesis(report, window) {
    var list = (report && report.slo_results) || [];
    for (var i = 0; i < list.length; i++) if (list[i].window === window) return list[i];
    return null;
  }
  function check(result, name) {
    var list = (result && result.checks) || [];
    for (var i = 0; i < list.length; i++) if (list[i].check === name) return list[i];
    return null;
  }

  /* ── Data ──────────────────────────────────────────────────────────── */

  function load(scenario, mitigation) {
    var k = key(scenario, mitigation);
    return P.shared('chaos:' + k, function () {
      return P.get('/api/chaos?scenario=' + scenario + '&mitigation=' + (mitigation ? 'true' : 'false'));
    }).then(function (d) {
      if (!d.scenarios) throw new Error(d.error || 'The server did not describe the experiment.');
      state.defs = d.scenarios;
      state.plan = d.plan || state.plan;
      state.slo = d.slo_p95_ms || state.slo;
      state.engine = d.engine !== false;
      state.stuck = d.busy && d.running && d.running.elapsed_s > STUCK_S ? d.running : null;
      if (!(k in state.saved)) state.saved[k] = d.last ? prepare(d.last) : null;
      return state.saved[k];
    });
  }

  function prepare(raw) {
    var run = {
      scenario: raw.scenario,
      mitigation: !!raw.mitigation,
      finishedAt: raw.finished_at,
      report: raw.report,
      stats: raw.probe_stats || {},
      events: raw.events || [],
      live: false,
    };
    run.m = model(run.events);
    return run;
  }

  /* Everything the drawing needs, from the events alone. Times are seconds
     from the start of the steady-state window. */
  function model(events) {
    var m = { t0: null, win: {}, orders: [], health: [], kill: null, restart: null, end: null, last: null, phase: null };
    var i;
    for (i = 0; i < events.length; i++) {
      if (events[i].phase === 'baseline') { m.t0 = events[i].ts; break; }
    }
    if (events.length) m.phase = events[events.length - 1].phase;
    if (m.t0 == null) return m;
    var starts = {};
    for (i = 0; i < events.length; i++) {
      var e = events[i], t = e.ts - m.t0;
      if (e.phase === 'target') continue;
      if (m.last == null || t > m.last) m.last = t;
      if (WINDOWS.indexOf(e.phase) >= 0 && starts[e.phase] == null) starts[e.phase] = t;
      if ((e.phase === 'evaluate' || e.phase === 'done') && m.end == null) m.end = t;
      if (e.probe === 'orders' || e.probe === 'health') {
        // A sample's time is when its answer (or its failure) came back.
        var ok = e.ok === true && typeof e.latency_ms === 'number' && e.latency_ms > 0;
        var code = ok ? null : /->\s*(\d{3})\b/.exec(String(e.message || ''));
        (e.probe === 'orders' ? m.orders : m.health).push({ t: t, ms: ok ? e.latency_ms : null, phase: e.phase, code: code ? +code[1] : null });
      }
      if (e.mark === 'kill' && m.kill == null) m.kill = t;
      if (e.mark === 'restart' && m.restart == null) m.restart = t;
    }
    var stop = endOf(m);
    WINDOWS.forEach(function (w, j) {
      if (starts[w] == null) return;
      var next = null;
      for (var n = j + 1; n < WINDOWS.length && next == null; n++) if (starts[WINDOWS[n]] != null) next = starts[WINDOWS[n]];
      m.win[w] = { a: starts[w], b: next != null ? next : stop, open: next == null && m.end == null };
    });
    return m;
  }

  function ghostOf(run) {
    if (!run || !hasFix(run.scenario)) return null;
    var other = state.saved[key(run.scenario, !run.mitigation)];
    return other && other.m.t0 != null ? other : null;
  }

  function planned(scenario) {
    var d = def(scenario), p = state.plan;
    return p && d && d.fault ? p.baseline_s + d.fault.duration_s + p.recovery_s : null;
  }

  /* ── The instrument ────────────────────────────────────────────────── */

  var painter = P.canvas2d(el.canvas, paint);
  var frame = null;  // the last painted layout, for hit-testing

  function headAt(live, now) {
    if (!live.headStart || P.reducedMotion) return live.headTo;
    var k = Math.min(1, (now - live.headStart) / HEAD_MS);
    k = 1 - Math.pow(1 - k, 3);
    return live.headFrom + (live.headTo - live.headFrom) * k;
  }

  // The latency every run of a fault has needed so far in this page view. The axis is fitted to it, so
  // the data fill the plot, both settings of a fault share one scale, and a live run starts on the scale
  // its earlier runs needed. It only ever widens, so nothing rescales when a live run ends.
  var reach = {};

  function latencyAxis(scenario, runs) {
    var r = reach[scenario] || (reach[scenario] = { min: Infinity, max: 0 });
    runs.forEach(function (run) {
      if (!run || run.scenario !== scenario) return;
      run.m.orders.concat(run.m.health).forEach(function (p) {
        if (p.ms == null) return;
        if (p.ms < r.min) r.min = p.ms;
        if (p.ms > r.max) r.max = p.ms;
      });
    });
    // The limit is always on the scale; with no sample yet, the decade around it.
    var limit = state.slo != null ? state.slo : 60;
    var min = Math.min(r.min, limit), max = Math.max(r.max, limit);
    if (r.max === 0) { min = limit / 3; max = limit * 1.5; }
    // A quarter of headroom past the extremes, out to the nearest ticks.
    var lo = TICKS[0], hi = TICKS[TICKS.length - 1];
    TICKS.forEach(function (t) { if (t <= min / 1.25) lo = t; });
    for (var i = TICKS.length - 1; i >= 0; i--) if (TICKS[i] >= max * 1.25) hi = TICKS[i];
    return { lo: lo, hi: hi };
  }

  function view(now) {
    var live = state.live, main = current();
    var v = { main: main, ghost: ghostOf(main), live: !!live };
    v.axes = !state.offline && !state.failed && state.slo != null;
    v.head = live ? headAt(live, now) : Infinity;
    var scenario = main ? main.scenario : state.scenario;
    // The planned schedule with room for the probes that overrun it; wider only if a run needed more.
    var span = (planned(scenario) || 11.5) + 1.5;
    [main, v.ghost].forEach(function (r) { var end = r && endOf(r.m); if (end != null) span = Math.max(span, end + 0.3); });
    v.T = Math.ceil(span - 1e-9);
    var axis = latencyAxis(scenario, [main, v.ghost, state.saved[key(scenario, false)], state.saved[key(scenario, true)]]);
    v.lo = axis.lo; v.hi = axis.hi;
    return v;
  }

  function geometry(w, h) {
    var narrow = w < 560;
    var g = { w: w, h: h, narrow: narrow };
    g.x0 = narrow ? 46 : 60;
    g.x1 = w - (narrow ? 12 : 20);
    g.top = 8;
    g.y0 = narrow ? 46 : 40;  // on narrow screens "log scale" takes two lines above the top tick
    g.axis = h - 9;
    g.laneB = h - 28;
    g.laneT = g.laneB - 18;
    g.lane = (g.laneT + g.laneB) / 2;
    g.y1 = g.laneT - 10;
    return g;
  }

  function scales(g, v) {
    var la = Math.log(v.lo), lb = Math.log(v.hi);
    return {
      x: function (t) { return g.x0 + (g.x1 - g.x0) * (t / v.T); },
      y: function (value) { return g.y1 - (g.y1 - g.y0) * (Math.log(value) - la) / (lb - la); },
    };
  }

  function crisp(v) { return Math.round(v) + 0.5; }
  function line(ctx, x1, y1, x2, y2) { ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); }
  function isDecade(t) { var l = Math.log10(t); return Math.abs(l - Math.round(l)) < 1e-9; }
  function tickLabel(t) {
    if (t >= 1000) return t / 1000 + ' s';
    return isDecade(t) ? t + ' ms' : String(t);
  }

  // Text on a small patch of the well, so a label stays readable over a trace.
  function label(ctx, text, x, y, color, align) {
    var w = ctx.measureText(text).width;
    var left = align === 'right' ? x - w : x;
    ctx.save();
    ctx.globalAlpha = 0.86;
    ctx.fillStyle = C.well;
    ctx.fillRect(left - 4, y - 8, w + 8, 16);
    ctx.restore();
    ctx.textAlign = align || 'left';
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    return w;
  }

  function paint(ctx, w, h) {
    var g = geometry(w, h);
    var v = view(performance.now());
    var s = scales(g, v);
    frame = { g: g, v: v, s: s };
    alignWindows(g, v);
    renderTip();  // on its sample, wherever this paint draws it
    if (!v.axes) return;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    drawGrid(ctx, g, v, s);
    var main = v.main;
    if (main && main.m.t0 != null) drawWindows(ctx, g, v, s);
    drawLimit(ctx, g, v, s);
    if (main && main.m.t0 != null) {
      if (v.ghost) drawGhost(ctx, g, v, s);
      drawTrace(ctx, g, s, main.m.health, v.head, false);
      drawTrace(ctx, g, s, main.m.orders, v.head, true, v.live ? state.live.arrivals : null);
      drawLane(ctx, g, v, s);
      if (!v.live) drawP95(ctx, g, v, s);
      if (v.live) drawBeam(ctx, g, v, s);
      drawHover(ctx, g, v, s);
    }
    // While the pen travels to the newest sample, or what it just drew is still cooling, keep drawing.
    // Nothing moves once samples stop arriving.
    if (v.live && state.visible && (v.head < state.live.headTo - 1e-6 || hot(state.live))) painter.redraw();
  }

  function hot(live) { return !P.reducedMotion && performance.now() - live.lastArrival < GLOW_MS; }

  function drawGrid(ctx, g, v, s) {
    ctx.save();
    ctx.font = '500 11px ' + FONT;
    ctx.lineWidth = 1;
    ctx.textBaseline = 'middle';
    var limitY = state.slo != null && state.slo >= v.lo && state.slo <= v.hi ? s.y(state.slo) : null;
    TICKS.forEach(function (t) {
      if (t < v.lo * 0.999 || t > v.hi * 1.001) return;
      var decade = isDecade(t), y = crisp(s.y(t));
      ctx.strokeStyle = decade ? C.rule : 'rgba(199, 211, 255, 0.06)';
      line(ctx, g.x0, y, g.x1, y);
      if (limitY != null && Math.abs(y - limitY) < 13) return;  // the limit's own label is there
      ctx.textAlign = 'right';
      ctx.fillStyle = decade ? C.ice : C.dim;
      ctx.fillText(tickLabel(t), g.x0 - 9, y);
    });
    ctx.textAlign = 'right';
    ctx.fillStyle = C.dim;
    if (g.narrow) {
      ctx.fillText('log', g.x0 - 9, g.top + 8);
      ctx.fillText('scale', g.x0 - 9, g.top + 21);
    } else {
      ctx.fillText('log scale', g.x0 - 9, g.top + 15);
    }
    var step = g.narrow ? 4 : 2, pen = penStamp(ctx, g, v, s);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    for (var t = 0; t <= v.T + 1e-6; t += step) {
      var x = crisp(s.x(t)), tick = t + ' s', half = ctx.measureText(tick).width / 2;
      var at = Math.min(x, g.w - 4 - half);  // the last label stays inside the well
      ctx.strokeStyle = 'rgba(199, 211, 255, 0.05)';
      line(ctx, x, g.y0, x, g.laneB);
      if (pen && Math.abs(at - pen.x) < half + pen.w / 2 + 8) continue;  // the pen's own time is there
      ctx.fillStyle = C.dim;
      ctx.fillText(tick, at, g.axis);
    }
    ctx.strokeStyle = 'rgba(199, 211, 255, 0.07)';
    line(ctx, g.x0, crisp(g.lane), g.x1, crisp(g.lane));
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = C.dim;
    ctx.fillText('Failed', g.x0 - 9, g.lane);
    ctx.restore();
  }

  function windowLabel(run, w, duration, narrow) {
    if (w === 'fault') {
      var name = WORDS[run.scenario] ? WORDS[run.scenario].band : 'Fault';
      if (duration == null) return [name];
      return [name + ', ' + secs(duration) + (run.scenario === 'kill' ? ' window' : ''), name];
    }
    var base = w === 'baseline' ? 'Baseline' : 'Recovery';
    return duration == null || narrow ? [base] : [base + ', ' + secs(duration), base];
  }

  function drawWindows(ctx, g, v, s) {
    var run = v.main, m = run.m;
    ctx.save();
    ctx.font = '600 11.5px ' + FONT;
    ctx.textBaseline = 'middle';
    WINDOWS.forEach(function (w) {
      var win = m.win[w];
      if (!win || win.a > v.head) return;
      var closed = !win.open && win.b <= v.head;
      var b = closed ? win.b : Math.max(win.a, Math.min(v.head, endOf(m)));
      var xa = s.x(win.a), xb = s.x(b);
      if (w === 'fault') {
        ctx.fillStyle = 'rgba(255, 165, 61, 0.045)';
        ctx.fillRect(xa, g.top, Math.max(1, xb - xa), g.laneB - g.top);
        ctx.fillStyle = 'rgba(255, 165, 61, 0.85)';
        ctx.fillRect(xa, g.top, Math.max(1, xb - xa), 2);
        ctx.strokeStyle = 'rgba(255, 165, 61, 0.5)';
        ctx.lineWidth = 1;
        line(ctx, crisp(xa), g.top, crisp(xa), g.laneB);
        if (closed) line(ctx, crisp(xb), g.top, crisp(xb), g.laneB);
      } else if (w === 'recovery' && !m.win.fault) {
        ctx.strokeStyle = C.rule;
        line(ctx, crisp(xa), g.top, crisp(xa), g.laneB);
      }
      var active = v.live && !closed;
      var room = active ? Infinity : xb - xa - 12;
      var options = windowLabel(run, w, closed ? win.b - win.a : null, g.narrow);
      for (var i = 0; i < options.length; i++) {
        if (ctx.measureText(options[i]).width <= room) {
          ctx.fillStyle = w === 'fault' ? C.amber : active ? C.trace : C.dim;
          ctx.textAlign = 'left';
          ctx.fillText(options[i], xa + 7, g.top + 15);
          break;
        }
      }
    });
    ctx.restore();
  }

  // The limit every hypothesis is graded against, labelled on the axis it belongs to.
  function drawLimit(ctx, g, v, s) {
    if (state.slo == null || state.slo < v.lo || state.slo > v.hi) return;
    var y = crisp(s.y(state.slo));
    ctx.save();
    ctx.strokeStyle = C.amber;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([6, 5]);
    line(ctx, g.x0, y, g.x1, y);
    ctx.setLineDash([]);
    ctx.font = '700 11px ' + FONT;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    ctx.fillStyle = C.amber;
    ctx.fillText(state.slo + ' ms', g.x0 - 9, y);
    ctx.restore();
  }

  // A trace as one path that lifts the pen at failed requests. During a live
  // run it ends where the pen is, part of the way to the newest sample.
  function tracePath(points, s, until) {
    var path = new Path2D(), pen = false, prev = null;
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      if (p.t > until) {
        if (pen && prev && p.ms != null && until > prev.t) {
          var k = (until - prev.t) / (p.t - prev.t);
          path.lineTo(s.x(until), s.y(Math.exp(Math.log(prev.ms) + (Math.log(p.ms) - Math.log(prev.ms)) * k)));
        }
        break;
      }
      if (p.ms == null) { pen = false; prev = null; continue; }
      if (pen) path.lineTo(s.x(p.t), s.y(p.ms)); else path.moveTo(s.x(p.t), s.y(p.ms));
      pen = true;
      prev = p;
    }
    return path;
  }

  function clipPlot(ctx, g) {
    ctx.beginPath();
    ctx.rect(g.x0 - 6, g.y0 - 6, g.x1 - g.x0 + 12, g.y1 - g.y0 + 12);
    ctx.clip();
  }

  function drawGhost(ctx, g, v, s) {
    var path = tracePath(v.ghost.m.orders, s, Infinity);
    ctx.save();
    clipPlot(ctx, g);
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = C.ice;
    ctx.globalAlpha = 0.07;
    ctx.lineWidth = 7;
    ctx.stroke(path);
    ctx.globalAlpha = 0.34;
    ctx.lineWidth = 1.5;
    ctx.stroke(path);
    ctx.restore();
  }

  function drawTrace(ctx, g, s, points, head, bright, arrivals) {
    ctx.save();
    clipPlot(ctx, g);
    if (!bright) {
      // The health probe is context, not the subject: its samples as dim points.
      ctx.fillStyle = C.dim;
      points.forEach(function (p) {
        if (p.ms == null || p.t > head) return;
        ctx.beginPath();
        ctx.arc(s.x(p.t), s.y(p.ms), 1.7, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.restore();
      return;
    }
    var path = tracePath(points, s, head);
    // The measured thing glows: soft passes of added light on night, then the line itself.
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = C.trace;
    [[16, 0.035], [9, 0.07], [4.5, 0.13], [2.6, 0.24]].forEach(function (pass) {
      ctx.lineWidth = pass[0];
      ctx.globalAlpha = pass[1];
      ctx.stroke(path);
    });
    // During a live run, each stretch is hot when the pen draws it and cools over GLOW_MS.
    if (arrivals && !P.reducedMotion) {
      var now = performance.now();
      for (var i = 1; i < points.length; i++) {
        var age = arrivals[i] ? now - arrivals[i] : Infinity;
        if (age >= GLOW_MS || points[i - 1].ms == null || points[i].ms == null || points[i - 1].t > head) continue;
        var heat = Math.pow(1 - age / GLOW_MS, 2), stretch = tracePath([points[i - 1], points[i]], s, head);
        ctx.globalAlpha = 0.16 * heat;
        ctx.lineWidth = 18;
        ctx.stroke(stretch);
        ctx.globalAlpha = 0.45 * heat;
        ctx.lineWidth = 5;
        ctx.stroke(stretch);
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.7;
    ctx.stroke(path);
    ctx.fillStyle = C.trace;
    points.forEach(function (p) {
      if (p.ms == null || p.t > head) return;
      ctx.beginPath();
      ctx.arc(s.x(p.t), s.y(p.ms), 2, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();
  }

  function cross(ctx, x, y, r) {
    ctx.beginPath();
    ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r);
    ctx.moveTo(x - r, y + r); ctx.lineTo(x + r, y - r);
    ctx.stroke();
  }

  // When a killed process was back: the first probe answered after the kill, or the engine's
  // confirmation if that came first. Without a restart it never was.
  function backAt(m) {
    if (m.restart == null) return endOf(m);
    var t = m.restart;
    m.orders.concat(m.health).forEach(function (p) { if (p.ms != null && p.t > m.kill && p.t < t) t = p.t; });
    return t;
  }

  // The lane under the plot: failed requests, and for a process kill, how
  // long the process was down.
  function drawLane(ctx, g, v, s) {
    var m = v.main.m;
    ctx.save();
    if (m.kill != null && m.kill <= v.head) {
      var until = Math.min(backAt(m), v.head);
      ctx.globalAlpha = 0.42;
      ctx.fillStyle = C.red;
      ctx.fillRect(s.x(m.kill), g.lane - 2, Math.max(1, s.x(until) - s.x(m.kill)), 4);
    }
    ctx.strokeStyle = C.red;
    m.health.forEach(function (p) {
      if (p.ms != null || p.t > v.head) return;
      ctx.globalAlpha = 0.6;
      ctx.lineWidth = 1.2;
      cross(ctx, s.x(p.t), g.lane, 3);
    });
    m.orders.forEach(function (p) {
      if (p.ms != null || p.t > v.head) return;
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1.7;
      cross(ctx, s.x(p.t), g.lane, 4.5);
    });
    ctx.globalAlpha = 1;
    ctx.font = '500 11px ' + FONT;
    ctx.textBaseline = 'middle';
    if (m.restart != null && m.restart <= v.head) {
      var x = crisp(s.x(m.restart));
      ctx.strokeStyle = C.green;
      ctx.globalAlpha = 0.6;
      ctx.lineWidth = 1;
      line(ctx, x, g.y0, x, g.laneB);
      ctx.globalAlpha = 1;
      // The engine reports the restart once its own poll of the new process's health check passes;
      // an order can get through a moment before that.
      var lines = ['Confirmed healthy ' + secs(m.restart - m.kill) + ' after the kill'];
      var roomRight = g.x1 - x - 8, roomLeft = x - 8 - g.x0;
      if (ctx.measureText(lines[0]).width > Math.max(roomRight, roomLeft)) {
        lines = ['Confirmed healthy', secs(m.restart - m.kill) + ' after the kill'];  // narrow screens
      }
      var wide = Math.max.apply(null, lines.map(function (t) { return ctx.measureText(t).width; }));
      var onLeft = wide > roomRight && roomLeft > roomRight;
      // Low in the plot, beside the end of the outage it closes, clear of the live pen's readings at the top.
      lines.forEach(function (t, i) {
        label(ctx, t, onLeft ? x - 8 : x + 8, g.y1 - 12 - (lines.length - 1 - i) * 15, C.green, onLeft ? 'right' : 'left');
      });
    } else if (m.kill != null && !v.live && m.end != null) {
      var down = 'Not restarted: down for the last ' + secs(m.end - m.kill) + ' of the run', kx = s.x(m.kill) + 8;
      var parts = ctx.measureText(down).width <= g.x1 - kx ? [down]
        : ['Not restarted: down for the', 'last ' + secs(m.end - m.kill) + ' of the run'];  // narrow screens
      parts.forEach(function (t, i) { label(ctx, t, kx, g.y1 - 12 - (parts.length - 1 - i) * 15, C.red, 'left'); });
    }
    ctx.restore();
  }

  // The statistic each hypothesis is graded on, where it was measured.
  function drawP95(ctx, g, v, s) {
    var run = v.main;
    ctx.save();
    ctx.font = '600 10.5px ' + FONT;
    ctx.textBaseline = 'bottom';
    ctx.lineWidth = 1.5;
    (run.report && run.report.slo_results || []).forEach(function (r) {
      var c = check(r, 'p95_latency_ms'), win = run.m.win[r.window];
      if (!c || c.actual == null || !win || c.actual < v.lo || c.actual > v.hi) return;
      var y = crisp(s.y(c.actual)), xa = s.x(win.a) + 6, xb = s.x(win.b) - 6;
      if (xb - xa < 16) return;
      var color = c.passed ? C.green : C.red;
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.9;
      line(ctx, xa, y, xb, y);
      line(ctx, xa, y - 4, xa, y + 4);
      line(ctx, xb, y - 4, xb, y + 4);
      ctx.globalAlpha = 1;
      ctx.textBaseline = 'middle';
      var text = 'p95 ' + ms(c.actual);
      label(ctx, ctx.measureText(text).width <= xb - xa - 12 ? text : 'p95', xb - 4, y - 10, color, 'right');
    });
    ctx.restore();
  }

  function latest(points, head) {
    var found = null;
    for (var i = 0; i < points.length && points[i].t <= head + 1e-9; i++) found = points[i];
    return found;
  }

  function phaseWords(run, phase) {
    if (phase === 'baseline') return 'in the steady state';
    if (phase === 'recovery') return 'in the recovery window';
    if (phase === 'fault') return WORDS[run.scenario] ? WORDS[run.scenario].during : 'under the fault';
    return '';
  }

  function phaseName(run, phase) {
    if (phase === 'fault') return WORDS[run.scenario] ? WORDS[run.scenario].band : 'Fault';
    return phase === 'baseline' ? 'Baseline' : phase === 'recovery' ? 'Recovery' : 'Grading';
  }

  // The pen of a live run: a beam at the newest sample, the value it read and
  // the window it was read in.
  function drawBeam(ctx, g, v, s) {
    var live = v.main, head = Math.max(0, v.head), x = s.x(head);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = C.trace;
    ctx.globalAlpha = 0.07;
    ctx.lineWidth = 9;
    line(ctx, x, g.y0 - 4, x, g.laneB);
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1;
    line(ctx, crisp(x), g.y0 - 4, crisp(x), g.laneB);
    ctx.globalCompositeOperation = 'source-over';
    var newest = latest(live.m.orders, head);
    if (newest && newest.ms != null) {
      var next = null;
      for (var i = 0; i < live.m.orders.length; i++) if (live.m.orders[i].t > head) { next = live.m.orders[i]; break; }
      var value = newest.ms;
      if (next && next.ms != null) {
        var k = (head - newest.t) / (next.t - newest.t);
        value = Math.exp(Math.log(newest.ms) + (Math.log(next.ms) - Math.log(newest.ms)) * k);
      }
      var py = s.y(value), px = next && next.ms != null ? x : s.x(newest.t);
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = C.trace;
      ctx.beginPath();
      ctx.arc(px, py, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(px, py, 3.4, 0, Math.PI * 2);
      ctx.fill();
    }
    var pen = penStamp(ctx, g, v, s);
    if (pen) {
      ctx.font = PEN_FONT;
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'center';
      ctx.fillStyle = C.trace;
      ctx.fillText(pen.text, pen.x, g.axis);
    }
    if (newest) {
      var text = newest.ms != null ? ms(newest.ms) : 'Failed';
      var phase = phaseName(live, newest.phase);
      ctx.textBaseline = 'middle';
      ctx.font = '700 13px ' + FONT;
      var width = ctx.measureText(text).width;
      ctx.font = '600 11px ' + FONT;
      width = Math.max(width, ctx.measureText(phase).width);
      var right = x + 10 + width > g.x1;
      var tx = right ? x - 10 : x + 10, align = right ? 'right' : 'left';
      ctx.font = '700 13px ' + FONT;
      label(ctx, text, tx, g.y0 + 12, newest.ms != null ? C.trace : C.red, align);
      ctx.font = '600 11px ' + FONT;
      label(ctx, phase, tx, g.y0 + 29, newest.phase === 'fault' ? C.amber : C.ice, align);
    }
    ctx.restore();
  }

  // Where the pen is on the time axis: the newest event's time, measured by the engine. The time
  // labels it would cover are left out.
  function penStamp(ctx, g, v, s) {
    var live = v.live && v.main;
    if (!live || live.m.last == null) return null;
    ctx.save();
    ctx.font = PEN_FONT;
    var text = secs(live.m.last), w = ctx.measureText(text).width;
    ctx.restore();
    return { text: text, w: w, x: Math.max(g.x0 + w / 2, Math.min(g.w - 4 - w / 2, s.x(Math.max(0, v.head)))) };
  }

  function nearest(points, t, within) {
    var best = null, gap = within;
    points.forEach(function (p) { var d = Math.abs(p.t - t); if (d <= gap) { gap = d; best = p; } });
    return best;
  }

  function drawHover(ctx, g, v, s) {
    var p = hits()[state.hover];
    if (!p) return;
    var x = crisp(s.x(p.t));
    ctx.save();
    ctx.strokeStyle = C.ice;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    line(ctx, x, g.y0 - 4, x, g.laneB);
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.5;
    var health = nearest(v.main.m.health, p.t, 0.35);
    if (health && health.ms != null) {
      ctx.strokeStyle = C.dim;
      ctx.beginPath(); ctx.arc(s.x(health.t), s.y(health.ms), 3.5, 0, Math.PI * 2); ctx.stroke();
    }
    var ghost = v.ghost ? nearest(v.ghost.m.orders, p.t, 0.3) : null;
    if (ghost && ghost.ms != null) {
      ctx.strokeStyle = C.ice;
      ctx.globalAlpha = 0.6;
      ctx.beginPath(); ctx.arc(s.x(ghost.t), s.y(ghost.ms), 4, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.strokeStyle = p.ms == null ? C.red : C.trace;
    ctx.beginPath();
    ctx.arc(s.x(p.t), p.ms == null ? g.lane : s.y(p.ms), 6, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  /* ── Reading the chart: pointer, touch and keyboard ───────────────── */

  function hits() {
    var run = current();
    if (!run || run.m.t0 == null) return [];
    var head = state.live ? state.live.headTo : Infinity;
    return run.m.orders.filter(function (p) { return p.t <= head; });
  }

  // The tip follows on the next paint, which knows where the sample is drawn.
  function setHover(i, announce) {
    state.hover = i;
    painter.redraw();
    if (announce) el.readout.textContent = i >= 0 ? sampleText(i) : '';
  }

  function failure(p) { return p.code ? 'failed with HTTP ' + p.code : 'failed, no response'; }
  function reading(p) { return p.ms == null ? failure(p) : ms(p.ms); }
  // "answered at 6.4 s under CPU pressure", "failed at 4.6 s after the kill"
  function moment(run, p) { return (p.ms == null ? 'failed at ' : 'answered at ') + secs(p.t) + ' ' + phaseWords(run, p.phase); }

  // One order, with the health check and the other run's order nearest to it in time.
  function sampleAt(i) {
    var list = hits(), p = list[i], run = current();
    if (!p || !run) return null;
    var ghost = ghostOf(run);
    return { p: p, run: run, n: list.length, health: nearest(run.m.health, p.t, 0.35),
      other: ghost ? nearest(ghost.m.orders, p.t, 0.3) : null };
  }

  function sampleText(i) {
    var a = sampleAt(i);
    if (!a) return '';
    var text = 'Order ' + (i + 1) + ' of ' + a.n + ', ' + moment(a.run, a.p) + ': ' + reading(a.p) + '.';
    if (a.health) text += ' Health check ' + reading(a.health) + '.';
    if (a.other) text += ' The run ' + (a.run.mitigation ? 'without' : 'with') + ' the fix at that moment: ' + reading(a.other) + '.';
    return text;
  }

  function tipLine(className, text) {
    var p = document.createElement('p');
    p.className = className;
    p.textContent = text;
    return p;
  }

  function renderTip() {
    var a = state.hover >= 0 ? sampleAt(state.hover) : null;
    if (!a || !frame) { el.tip.hidden = true; el.tip._key = null; return; }
    var s = frame.s, g = frame.g, p = a.p;
    var lines = [
      ['fl-tip-value' + (p.ms == null ? ' is-fail' : ''), capital(reading(p))],
      ['fl-tip-what', 'Order ' + moment(a.run, p)],
    ];
    if (a.health) lines.push(['fl-tip-more', 'Health check ' + reading(a.health)]);
    if (a.other) lines.push(['fl-tip-more', (a.run.mitigation ? 'Without the fix: ' : 'With the fix: ') + reading(a.other)]);
    var tipKey = JSON.stringify(lines);
    if (el.tip._key !== tipKey) {  // a live run repaints every frame: rebuild only when the words change
      el.tip._key = tipKey;
      el.tip.replaceChildren.apply(el.tip, lines.map(function (l) { return tipLine(l[0], l[1]); }));
    }
    el.tip.hidden = false;
    var x = s.x(p.t), y = p.ms == null ? g.lane : s.y(p.ms);
    var tw = el.tip.offsetWidth, th = el.tip.offsetHeight;
    // Inside the plot, so the axis labels stay readable while the tip is shown.
    var left = Math.max(Math.min(g.x0, g.w - tw - 6), Math.min(g.x1 - tw, x - tw / 2));
    var top = y - th - 14;
    if (top < 4) top = Math.min(g.h - th - 4, y + 14);
    el.tip.style.transform = 'translate(' + Math.round(left) + 'px,' + Math.round(top) + 'px)';
  }

  // The order nearest the pointer, anywhere across the plot: a killed process leaves seconds between orders.
  function hoverAt(clientX) {
    if (!frame) return;
    var rect = el.canvas.getBoundingClientRect(), x = clientX - rect.left, g = frame.g;
    var list = hits(), best = -1, gap = Infinity;
    if (x >= g.x0 - 12 && x <= g.x1 + 12) {
      list.forEach(function (p, i) { var d = Math.abs(frame.s.x(p.t) - x); if (d < gap) { gap = d; best = i; } });
    }
    if (best !== state.hover) setHover(best, false);
  }

  el.scope.addEventListener('pointermove', function (e) { hoverAt(e.clientX); });
  el.scope.addEventListener('pointerdown', function (e) { hoverAt(e.clientX); });
  el.scope.addEventListener('pointerleave', function (e) {
    if (e.pointerType === 'touch') return;  // a finger lifts after every tap: keep what it pointed at
    if (document.activeElement !== el.scope && state.hover >= 0) setHover(-1, false);
  });
  el.scope.addEventListener('focus', function () {
    if (hits().length) setHover(state.hover < 0 ? 0 : state.hover, true);
  });
  el.scope.addEventListener('blur', function () { if (state.hover >= 0) setHover(-1, false); });
  el.scope.addEventListener('keydown', function (e) {
    var n = hits().length, i = state.hover;
    if (!n) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') i = Math.min(n - 1, i + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') i = Math.max(0, i < 0 ? 0 : i - 1);
    else if (e.key === 'Home') i = 0;
    else if (e.key === 'End') i = n - 1;
    else if (e.key === 'Escape') i = -1;
    else return;
    e.preventDefault();
    setHover(i, true);
  });

  /* ── The readout under each window, the verdict, the fix ──────────── */

  // Columns that sit exactly under the windows they describe.
  function alignWindows(g, v) {
    var run = v.main, tpl = '';
    if (g.w >= 640 && run && (run.m.t0 != null || v.live)) {
      var p = state.plan || {}, d = def(run.scenario);
      var plan = { baseline: p.baseline_s || 0, fault: d && d.fault ? d.fault.duration_s : 0, recovery: p.recovery_s || 0 };
      var at = 0, cols = [];
      WINDOWS.forEach(function (w) {
        var win = run.m.win[w], a = win ? win.a : at;
        var b = win && !win.open ? win.b : a + Math.max(plan[w], win ? Math.min(v.head, endOf(run.m)) - a : 0);
        cols.push(Math.max(0.05, b - a));
        at = b;
      });
      cols.push(Math.max(0, v.T - at));
      tpl = g.x0 + 'px ' + cols.map(function (c) { return c.toFixed(3) + 'fr'; }).join(' ') + ' ' + (g.w - g.x1) + 'px';
    }
    if (el.windows._tpl !== tpl) {
      el.windows._tpl = tpl;
      el.windows.style.gridTemplateColumns = tpl;
      el.windows.classList.toggle('is-aligned', !!tpl);
    }
  }

  // A hypothesis is read by its p95, unless failures are what broke it or there is no p95 at all.
  function byErrors(r) {
    var p95 = check(r, 'p95_latency_ms'), err = check(r, 'error_rate');
    return !!err && (!p95 || p95.actual == null || (p95.passed && !err.passed));
  }

  function windowResult(run, w) {
    var r = hypothesis(run.report, w);
    if (!r) return '<li class="fl-win"><p class="fl-win-claim">No hypothesis was graded on this window.</p></li>';
    var p95 = check(r, 'p95_latency_ms'), err = check(r, 'error_rate');
    var stats = run.stats.orders && run.stats.orders[w];
    var n = stats ? stats.samples : null;
    var value, unit, detail = [], sent = n != null ? plural(n, 'order') : 'the orders';
    if (!byErrors(r) && p95 && p95.actual != null) {
      value = num(p95.actual);
      unit = 'ms';
      detail.push('p95 of ' + sent + ', limit ' + p95.limit + NB + 'ms.');
      if (err) detail.push(pct(err.actual) + ' failed, limit ' + pct(err.limit) + '.');
    } else if (err) {
      value = pct(err.actual);
      unit = 'failed';
      if (p95 && p95.actual == null) detail.push(n ? capital(sent) + ' sent, none answered, so there is no p95.' : 'No order was measured.');
      else if (p95) detail.push('p95 ' + ms(p95.actual) + ' of ' + sent + ', limit ' + p95.limit + NB + 'ms.');
      else detail.push(capital(sent) + ' sent.');
      detail.push('Up to ' + pct(err.limit) + ' may fail.');
    } else {
      value = 'no data';
      unit = '';
    }
    return '<li class="fl-win ' + (r.passed ? 'is-pass' : 'is-fail') + '">' +
      '<p class="fl-win-verdict">' + mark(r.passed) + (r.passed ? 'Held' : 'Broke') + '</p>' +
      '<p class="fl-win-claim">' + P.esc(capital(r.name)) + '</p>' +
      '<p class="fl-win-value">' + P.esc(value) + (unit ? '&nbsp;<span>' + unit + '</span>' : '') + '</p>' +
      '<p class="fl-win-detail">' + P.esc(detail.join(' ')) + '</p></li>';
  }

  function windowLive(live, w) {
    var win = live.m.win[w];
    var n = live.m.orders.filter(function (p) { return p.phase === w; }).length;
    var claim = w === 'baseline' ? 'Steady state before the fault' : w === 'fault' ? capital(WORDS[live.scenario].during) : 'Recovery after the fault';
    var now = win && win.open;
    return '<li class="fl-win ' + (now ? 'is-now' : win ? 'is-done' : 'is-next') + '">' +
      '<p class="fl-win-verdict">' + (now ? (live.quiet ? 'Waiting' : 'Recording') : win ? 'Recorded' : 'Not yet') + '</p>' +
      '<p class="fl-win-claim">' + P.esc(claim) + '</p>' +
      (win ? '<p class="fl-win-value">' + P.num(n) + '&nbsp;<span>' + (n === 1 ? 'order' : 'orders') + '</span></p>' : '') +
      '<p class="fl-win-detail">' + (win ? 'Graded when the run ends.' : '') + '</p></li>';
  }

  function renderWindows() {
    var run = current();
    if (!run || (!state.live && !run.report)) { el.windows.hidden = true; return; }
    el.windows.hidden = false;
    setHTML(el.windows, WINDOWS.map(function (w) { return state.live ? windowLive(state.live, w) : windowResult(run, w); }).join(''));
  }

  function p95Of(r) { var c = check(r, 'p95_latency_ms'); return c ? c.actual : null; }
  function errOf(r) { var c = check(r, 'error_rate'); return c ? c.actual : null; }

  // The checks a hypothesis broke, in words.
  function breach(r) {
    var p95 = check(r, 'p95_latency_ms'), err = check(r, 'error_rate'), parts = [];
    if (err && !err.passed) parts.push(pct(err.actual) + ' of orders failed where ' + pct(err.limit) + ' was allowed');
    if (p95 && !p95.passed && !(err && err.actual === 1)) {
      parts.push(p95.actual == null ? 'no order was answered, so there was no p95' : 'orders p95 was ' + ms(p95.actual) + ', over the ' + ms(p95.limit) + ' limit');
    }
    return parts.join(', and ');
  }
  function errorBreach(r) { var c = check(r, 'error_rate'); return c && !c.passed ? pct(c.actual) + ' of orders failed where ' + pct(c.limit) + ' was allowed' : ''; }

  // What happened, with the measured numbers, in the order it happened.
  function sentence(run) {
    var words = WORDS[run.scenario] || { during: 'under the fault' }, m = run.m, report = run.report;
    var base = hypothesis(report, 'baseline'), fault = hypothesis(report, 'fault'), rec = hypothesis(report, 'recovery');
    var out = [], baseBroke = base && !base.passed;
    if (baseBroke) out.push('The steady state broke before anything was injected: ' + breach(base) + '.');

    if (run.scenario === 'kill') {
      var fe = check(fault, 'error_rate');
      var share = fe ? pct(fe.actual) + ' of orders failed in the fault window, where ' + pct(fe.limit) + ' was allowed' : '';
      if (m.kill != null && m.restart != null) {
        out.push('The supervisor restarted the process, and its health check passed ' + secs(m.restart - m.kill) + ' after the kill' + (share ? '; ' + share : '') + '.');
        if (rec && !rec.passed) out.push('The recovery window still broke: ' + breach(rec) + '.');
      } else {
        out.push('Nothing restarted the process' + (share ? ': ' + share : '') +
          (rec && errOf(rec) != null ? ', and ' + pct(errOf(rec)) + ' in the recovery window' : '') + '.');
      }
      return out.join(' ');
    }

    // CPU pressure and network delay: what the fault did to p95, then whether it came back.
    var during = capital(words.during), bp = p95Of(base), fp = p95Of(fault), rp = p95Of(rec), text;
    var fc = check(fault, 'p95_latency_ms');
    if (!fault) text = 'No hypothesis was graded ' + words.during;
    else if (fp == null) text = during + ', ' + (breach(fault) || 'no order was measured');
    else if (baseBroke || bp == null) text = during + ', orders p95 was ' + ms(fp);
    else text = during + ', orders p95 went from ' + ms(bp) + ' to ' + ms(fp) + ', ' + (fc && fc.passed ? 'within' : 'past') + ' the ' + ms(fc ? fc.limit : state.slo) + ' limit';
    if (fault && fp != null && errorBreach(fault)) text += ', and ' + errorBreach(fault);
    if (rec) {
      var onlyLatency = !errorBreach(rec) && rp != null, faultBroke = fault && !fault.passed;
      if (rec.passed) text += (faultBroke ? '. It was back to ' : '. It was ') + ms(rp) + ' once the fault ended';
      else if (onlyLatency) text += faultBroke ? '. It was still ' + ms(rp) + ' after the fault ended' : '. After the fault ended it rose to ' + ms(rp) + ', over the limit';
      else text += '. After the fault ended, ' + breach(rec);
    }
    out.push(text + '.');
    return out.join(' ');
  }

  // When a run was measured. A run recorded live in this page view is not called saved.
  function when(run) { return (run.live ? 'measured ' : 'saved ') + P.ago(run.finishedAt); }
  function measured(run) {
    return (run.live ? 'Measured ' : 'Saved run, measured ') + P.ago(run.finishedAt) + ' on this server.';
  }

  function renderVerdict() {
    var run = state.live ? null : shown();
    if (state.live) { setHTML(el.verdict, '<p class="fl-verdict-wait">The verdict is graded when the run ends.</p>'); return; }
    if (!run || !run.report) { setHTML(el.verdict, ''); return; }
    var pass = run.report.verdict === 'pass';
    var results = run.report.slo_results || [];
    var broke = results.filter(function (r) { return !r.passed; }).length;
    setHTML(el.verdict,
      '<p class="fl-verdict-word ' + (pass ? 'is-pass' : 'is-fail') + '">' + (pass ? 'Pass' : 'Fail') + '</p>' +
      '<div class="fl-verdict-text"><p class="fl-verdict-line">' + P.esc(sentence(run)) + '</p>' +
      '<p class="fl-verdict-meta">' + (pass ? 'All ' + results.length + ' hypotheses held.' : broke + ' of ' + results.length + ' hypotheses broke.') +
      ' ' + P.esc(measured(run)) + '</p></div>');
  }

  // The hypothesis the fix is for, measured with and without it.
  function fixMetric(run) {
    var r = run && hypothesis(run.report, 'fault');
    if (!r) return null;
    var c = run.scenario === 'kill' ? check(r, 'error_rate') : check(r, 'p95_latency_ms');
    if (!c || c.actual == null) c = check(r, 'error_rate');
    if (!c) return null;
    // The value is colored by its own check; the word says whether the whole hypothesis held.
    var errors = c.check === 'error_rate';
    return { value: errors ? pct(c.actual) : num(c.actual), unit: errors ? 'failed' : 'ms',
      text: errors ? pct(c.actual) + ' failed' : ms(c.actual), ok: c.passed, held: r.passed };
  }

  function fixCell(run, label) {
    var metric = fixMetric(run);
    if (!metric) return '';
    return '<div class="fl-fix-cell ' + (metric.ok ? 'is-pass' : 'is-fail') + '">' +
      '<dt>' + label + '</dt>' +
      '<dd class="fl-fix-value">' + P.esc(metric.value) + '&nbsp;<span>' + metric.unit + '</span></dd>' +
      '<dd class="fl-fix-when ' + (metric.held ? 'is-pass' : 'is-fail') + '">' + mark(metric.held) + '<span>' + (metric.held ? 'Held' : 'Broke') + ', ' +
      P.esc(when(run)) + '</span></dd></div>';
  }

  function renderFix() {
    var run = state.live ? null : shown();
    if (!run) { setHTML(el.fix, ''); return; }
    var d = def(run.scenario);
    if (!hasFix(run.scenario)) {
      setHTML(el.fix, '<p class="fl-fix-none"><b>No fix to compare.</b> ' + P.esc((d && d.no_mitigation_reason) || '') + '</p>');
      return;
    }
    var without = state.saved[key(run.scenario, false)], withFix = state.saved[key(run.scenario, true)];
    var fixName = d && d.mitigation ? lower(d.mitigation.label) : 'the fix';
    if (!without || !withFix) {
      setHTML(el.fix, '<p class="fl-fix-none"><b>Nothing to compare yet.</b> No run ' + (withFix ? 'without' : 'with') +
        ' the fix is saved. Turn the fix ' + (withFix ? 'off' : 'on') + ' and run it live to measure it.</p>');
      return;
    }
    var what = run.scenario === 'kill' ? 'Orders that failed in the fault window' : 'Orders p95 ' + WORDS[run.scenario].during;
    setHTML(el.fix,
      '<p class="fl-fix-title">' + P.esc(what) + ', without and with the fix</p>' +
      '<dl class="fl-fix-pair">' + fixCell(without, 'Without the fix') + fixCell(withFix, 'With the fix') + '</dl>' +
      '<p class="fl-fix-note">The fix: ' + P.esc(fixName) + '. The run not selected is the faint trace on the chart.</p>' +
      '<button type="button" class="link-btn" data-fl-swap>Show the run ' + (run.mitigation ? 'without' : 'with') + ' the fix</button>');
  }

  /* ── The event log ─────────────────────────────────────────────────── */

  function stamp(t) { return (t < 0 ? '−' : '+') + Math.abs(t).toFixed(2) + ' s'; }

  function logLine(e, t0) {
    var li = document.createElement('li');
    var time = document.createElement('span');
    time.className = 'fl-log-t';
    time.textContent = t0 == null ? '' : stamp(e.ts - t0);
    var phase = document.createElement('span');
    phase.className = 'fl-log-phase';
    phase.textContent = e.phase;
    var text = document.createElement('span');
    text.className = 'fl-log-msg';
    text.textContent = String(e.message || '').replace(/https?:\/\/127\.0\.0\.1:\d+/g, '');
    li.append(time, phase, text);
    if (e.ok === false || e.phase === 'error' || e.passed === false || e.verdict === 'fail') li.className = 'is-fail';
    else if (e.passed === true || e.verdict === 'pass') li.className = 'is-pass';
    return li;
  }

  // The whole log for a run; lines of a live run are appended as they arrive.
  function renderLog(run) {
    if (el.log._run === run) return;
    el.log._run = run;
    var frag = document.createDocumentFragment(), events = run ? run.events : [];
    events.forEach(function (e) { frag.appendChild(logLine(e, run.m.t0)); });
    el.log.replaceChildren(frag);
    el.logSummary.textContent = events.length ? 'Event log, ' + plural(events.length, 'line') + ' from the engine' : 'Event log';
  }

  function clearLog(live) {
    el.log._run = live;
    el.log.replaceChildren();
    el.logSummary.textContent = 'Event log';
  }

  function appendLog(e, live) {
    var stick = el.log.scrollHeight - el.log.scrollTop - el.log.clientHeight < 24;
    el.log.appendChild(logLine(e, live.m.t0));
    el.logSummary.textContent = 'Event log, ' + plural(live.events.length, 'line') + ' so far';
    if (stick) el.log.scrollTop = el.log.scrollHeight;
  }

  /* ── Words around the chart ────────────────────────────────────────── */

  function describe(scenario, mitigation) {
    var d = def(scenario);
    if (!d) return '';
    var f = d.fault || {}, p = f.params || {}, text;
    if (scenario === 'cpu' && p.workers != null) {
      text = 'For ' + f.duration_s + NB + 's, ' + P.num(p.workers) + ' processes spin on arithmetic beside the shop service, competing with it for the CPU.';
    } else if (scenario === 'latency' && p.latency_ms != null) {
      // The proxy waits before forwarding each chunk it reads, in both directions.
      text = 'For ' + f.duration_s + NB + 's, requests reach the service through a proxy that holds the data for ' + P.num(p.latency_ms) +
        (p.jitter_ms ? NB + '±' + NB + P.num(p.jitter_ms) : '') + NB + 'ms in each direction, so a request and its response pay the delay twice.';
    } else if (scenario === 'kill') {
      text = 'The shop service’s process is killed, and nothing restarts it.';
    } else {
      text = d.describe;
    }
    if (mitigation && d.mitigation) {
      text = scenario === 'kill' ? 'The shop service’s process is killed. ' + d.mitigation.describe : text + ' With the fix, ' + lower(d.mitigation.describe);
    }
    return P.esc(text).replace(/\b([A-Z_]+=\d+)\b/g, '<code>$1</code>');
  }

  function updateLegend() {
    var run = current(), ghost = ghostOf(run);
    el.ghostKey.hidden = !ghost;
    if (ghost) {
      el.ghostText.textContent = 'Orders ' + (ghost.mitigation ? 'with' : 'without') + ' the fix, ' + when(ghost);
    }
    el.downKey.hidden = !(run && run.scenario === 'kill' && run.m.kill != null);
    el.legend.hidden = state.offline || !!state.failed;
    el.logBox.hidden = !run || !run.events.length && !state.live;
    demo.querySelectorAll('[data-fl-slo]').forEach(function (node) { if (state.slo != null) node.textContent = state.slo; });
  }

  function summary(run) {
    var m = run.m, parts = [];
    parts.push('Latency of every request over ' + secs(endOf(m)) + ', on a log scale, with a ' + state.slo + ' ms p95 limit.');
    WINDOWS.forEach(function (w) {
      var r = hypothesis(run.report, w);
      if (!r) return;
      var p95 = p95Of(r), err = errOf(r);
      var value = byErrors(r) ? (err != null ? pct(err) + ' of orders failed' : 'no order was measured')
        : 'orders p95 ' + (p95 != null ? ms(p95) : 'had no data');
      parts.push(capital(phaseWords(run, w)) + ', ' + value + ', ' + (r.passed ? 'held.' : 'broke.'));
    });
    var failed = m.orders.filter(function (p) { return p.ms == null; }).length;
    parts.push(failed ? plural(failed, 'order request') + ' failed.' : 'No order request failed.');
    if (m.restart != null && m.kill != null) parts.push('The restarted process passed its health check ' + secs(m.restart - m.kill) + ' after the kill.');
    else if (m.kill != null) parts.push('The process was killed and not restarted.');
    var ghost = ghostOf(run), gm = ghost && fixMetric(ghost);
    if (gm) parts.push('A faint trace shows the run ' + (ghost.mitigation ? 'with' : 'without') + ' the fix: ' + gm.text + ' under the fault.');
    return parts.join(' ');
  }

  function updateAria() {
    var run = current(), text;
    if (state.offline) text = 'No chart: the demo server is unreachable.';
    else if (state.failed) text = 'No chart: the saved run could not be loaded.';
    else if (run === undefined) text = 'Loading the saved run.';
    else if (!run) text = 'No run is saved for this setting.';
    else if (state.live) {
      var newest = latest(run.m.orders, Infinity);
      text = 'Recording live: ' + plural(run.m.orders.length, 'order') + ' so far' +
        (newest ? ', the newest ' + (newest.ms == null ? 'failed' : 'took ' + ms(newest.ms)) : '') + '.';
    } else text = summary(run);
    if (el.canvas.getAttribute('aria-label') !== text) el.canvas.setAttribute('aria-label', text);
  }

  function updateMessage() {
    var run = current(), html = '';
    if (state.offline) {
      html = '<p>The demo server is unreachable, so there are no measurements to show.</p>' +
        '<button type="button" class="btn btn-small" data-fl-retry>Try loading again</button>';
    } else if (state.failed) {
      html = '<p>The saved run could not be loaded: ' + P.esc(String(state.failed).replace(/[.\s]*$/, '.')) + '</p>' +
        '<button type="button" class="btn btn-small" data-fl-retry>Try loading again</button>';
    } else if (state.live && run.m.t0 == null) {
      html = '<p>' + (state.live.watching ? 'Joining the run in progress…' : 'Starting the shop service…') + '</p>';
    } else if (run === undefined) {
      html = '<p>Loading the saved run…</p>';
    } else if (run === null) {
      html = state.engine
        ? '<p>No run is saved for this setting yet. Run it live to record one.</p>'
        : '<p>No run is saved for this setting, and this server cannot run one live.</p>';
    }
    el.scope.classList.toggle('is-dim', run === undefined && !state.offline && !state.failed);
    if (el.msg._html !== html) {
      el.msg._html = html;
      el.msg.innerHTML = html;
      el.msg.hidden = !html;
    }
  }

  function notice(text) {
    el.notice.textContent = text || '';
    el.notice.hidden = !text;
  }

  function statusIdle() {
    if (state.offline) { P.setStatus(demo, 'error', 'Server unreachable'); return; }
    if (state.failed) { P.setStatus(demo, 'error', 'Could not load the saved run'); return; }
    var run = shown();
    if (run === undefined) P.setStatus(demo, 'loading', 'Loading the saved run…');
    else if (!run) P.setStatus(demo, '', 'No saved run for this setting');
    else P.setStatus(demo, 'live', (run.live ? 'Measured ' : 'Saved run, measured ') + P.ago(run.finishedAt));
  }

  function syncControls() {
    var busy = !!state.live, d = def(state.scenario), fix = hasFix(state.scenario);
    el.choice.querySelectorAll('[data-scenario]').forEach(function (b) {
      var on = b.getAttribute('data-scenario') === state.scenario;
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      b.disabled = busy;
    });
    el.toggle.checked = state.mitigation;
    el.toggle.disabled = busy || !fix;
    el.toggle.closest('.switch').classList.toggle('is-disabled', busy || !fix);
    el.toggleLabel.textContent = fix
      ? 'Apply the fix' + (d && d.mitigation ? ': ' + lower(d.mitigation.label) : '')
      : 'No fix to apply for ' + (WORDS[state.scenario] ? WORDS[state.scenario].name : 'this fault');
    el.run.disabled = busy || state.offline || !!state.failed || !state.engine || !!state.stuck;
    el.run.setAttribute('aria-busy', busy ? 'true' : 'false');
    el.run.textContent = busy ? (state.live.watching ? 'Watching the run…' : 'Recording…') : 'Run live, about 15 s';
    setHTML(el.describe, describe(state.scenario, state.mitigation));
  }

  function render() {
    syncControls();
    updateLegend();
    renderWindows();
    renderVerdict();
    renderFix();
    renderLog(current());
    updateMessage();
    updateAria();
    if (!state.live) statusIdle();
    painter.redraw();
  }

  /* ── Choosing a run ────────────────────────────────────────────────── */

  function select(scenario, mitigation) {
    if (state.live) return;
    state.scenario = scenario;
    state.mitigation = !!mitigation && hasFix(scenario);
    state.hover = -1;
    el.tip.hidden = true;
    notice(standing());
    var needs = [load(scenario, state.mitigation)];
    if (hasFix(scenario)) needs.push(load(scenario, !state.mitigation).catch(function () { return null; }));
    render();
    Promise.all(needs).then(function () { if (!state.live) render(); }, failed);
  }

  // No answer at all, or the reverse proxy answering for a backend that is down.
  function unreachable(error) {
    return !!error && (error.offline || error.status === 502 || error.status === 503 || error.status === 504);
  }

  function failed(error) {
    if (unreachable(error)) {
      state.offline = true;
      P.board('faultline', 'Server unreachable', 'error');
    } else {
      state.failed = (error && error.message) || 'the server returned an error.';
    }
    render();
  }

  function cpuFault(run) {
    var r = run && hypothesis(run.report, 'fault'), c = check(r, 'p95_latency_ms');
    return c && c.actual != null ? c : null;
  }

  function updateBoard() {
    var a = cpuFault(state.saved['cpu:0']), b = cpuFault(state.saved['cpu:1']);
    function value(c) { return '<span class="' + (c.passed ? 'good' : 'bad') + '">' + P.esc(ms(c.actual)) + '</span>'; }
    // Orders p95 under CPU pressure, without and with the fix; short enough for one line of the index.
    if (a && b) P.board('faultline', 'p95 ' + value(a) + ' → ' + value(b) + ' with the fix');
    else if (a) P.board('faultline', 'p95 ' + value(a) + ' under CPU pressure');
    else if (b) P.board('faultline', 'p95 ' + value(b) + ' with the fix');
    else P.board('faultline', 'No saved run yet');
  }

  /* ── Live runs ─────────────────────────────────────────────────────── */

  function liveStatus(live) {
    var m = live.m, text;
    if (m.t0 == null) text = 'Starting the shop service';
    else if (m.phase === 'baseline') text = 'Recording the steady state';
    else if (m.phase === 'fault') text = 'Recording ' + WORDS[live.scenario].during;
    else if (m.phase === 'recovery') text = 'Recording the recovery';
    else text = 'Grading the hypotheses';
    if (live.watching) text = 'Watching another visitor’s run: ' + lower(text);
    P.setStatus(demo, 'loading', text);
  }

  function stopLive(live) {
    live.done = true;
    clearInterval(live.timer);
    try { if (live.socket) live.socket.close(); } catch (e) { /* already closed */ }
  }

  // The run did not finish here: show the saved run again and say why.
  function abandon(message, status) {
    var live = state.live;
    if (!live) return;
    stopLive(live);
    state.live = null;
    state.hover = -1;
    el.tip.hidden = true;
    render();
    notice(message);
    P.setStatus(demo, 'error', status || 'Live run failed');
  }

  function finish(live, f) {
    stopLive(live);
    if (f.error || !f.report) {
      abandon('The experiment failed on the server: ' + (f.error || 'it returned no report') + '. The saved run for this setting is unchanged.', 'Run failed');
      return;
    }
    var run = prepare({ scenario: live.scenario, mitigation: live.mitigation, finished_at: Date.now() / 1000,
      report: f.report, probe_stats: f.probe_stats, events: live.events });
    run.live = true;
    state.saved[key(run.scenario, run.mitigation)] = run;
    state.live = null;
    state.scenario = run.scenario;
    state.mitigation = run.mitigation;
    if (run.scenario === 'cpu') updateBoard();
    render();
  }

  function stuckText(running) {
    var s = running.elapsed_s, span = planned(running.scenario);
    var took = s < 120 ? Math.round(s) + NB + 's' : plural(Math.round(s / 60), 'minute');
    var name = WORDS[running.scenario] ? WORDS[running.scenario].name : 'experiment';
    return 'A ' + name + ' run has been going on the server for ' + took +
      (span ? ', though its three windows add up to ' + secs(span) : '') +
      ', so it looks stuck. A new run can start only once it ends; the saved runs are still shown.';
  }

  // What holds for the server whatever is selected: it cannot run experiments, or one will not end.
  function standing() {
    if (!state.engine) return 'The FaultLine engine is not installed on this server, so experiments cannot run live. The saved runs are still shown.';
    return state.stuck ? stuckText(state.stuck) : '';
  }

  function watch(live, running) {
    live.watching = true;
    live.scenario = running.scenario;
    live.mitigation = !!running.mitigation;
    state.scenario = live.scenario;
    state.mitigation = live.mitigation;
    if (running.elapsed_s != null && running.elapsed_s > STUCK_S) {
      state.stuck = running;
      abandon(stuckText(running), 'Server busy');
      return;
    }
    // The other setting of the watched fault is the ghost behind it.
    if (hasFix(live.scenario)) load(live.scenario, !live.mitigation).then(function () { if (state.live === live) render(); }, function () {});
    render();  // the controls, legend and readouts now describe the watched run
    liveStatus(live);
  }

  // replayed: the frame happened before this page joined, so it is drawn but not lit as new.
  function onFrame(live, f, replayed) {
    live.lastFrame = performance.now();
    if (f.type === 'replay') {
      if (f.done) return;  // the history of a finished run, not this one
      (f.frames || []).forEach(function (x) { onFrame(live, x, true); });
      return;
    }
    if (f.type === 'start') {
      if (live.runId === f.run_id && live.events.length) return;
      live.runId = f.run_id;
      live.events = [];
      live.arrivals = [];
      live.lastArrival = 0;
      live.m = model([]);
      live.headFrom = live.headTo = live.headStart = 0;
      clearLog(live);
      if (f.scenario !== live.scenario || !!f.mitigation !== live.mitigation || live.watching) watch(live, f);
      return;
    }
    if (f.type === 'event') {
      live.events.push(f);
      live.quiet = false;
      var before = live.m.last, orders = live.m.orders.length;
      live.m = model(live.events);
      if (live.m.orders.length > orders) {
        live.arrivals[live.m.orders.length - 1] = replayed ? 0 : performance.now();
        if (!replayed) live.lastArrival = performance.now();
      }
      if (live.m.last != null && (before == null || live.m.last > before)) {
        var now = performance.now();
        // What happened before this page joined is drawn at once; only new samples are travelled to.
        live.headFrom = before == null || replayed ? live.m.last : headAt(live, now);
        live.headTo = live.m.last;
        live.headStart = replayed ? 0 : now;
      }
      appendLog(f, live);
      liveStatus(live);
      renderWindows();
      updateLegend();  // the process-down key appears when the kill does
      updateMessage();
      updateAria();
      painter.redraw();
      return;
    }
    if (f.type === 'final') finish(live, f);
  }

  function checkStall() {
    var live = state.live;
    if (!live) return;
    var now = performance.now(), quiet = now - live.lastFrame;
    if (quiet > STALL_MS) {
      abandon('No data has arrived from the run for ' + Math.round(quiet / 1000) +
        NB + 's, so it looks stuck on the server. The saved run is shown instead; try again in a minute.', 'Live run stalled');
    } else if (now - live.began > GIVE_UP_MS) {
      abandon('The run had not finished after ' + Math.round((now - live.began) / 1000) + NB + 's, so this page stopped waiting for it.', 'Live run stalled');
    } else if (quiet > QUIET_MS && live.m.t0 != null && live.m.end == null) {
      // Say so when samples stop coming, instead of claiming to record.
      P.setStatus(demo, 'loading', (live.watching ? 'Watching another visitor’s run: no' : 'No') +
        ' new sample after ' + secs(live.m.last) + ', waiting for the engine');
      if (!live.quiet) { live.quiet = true; renderWindows(); }
    }
  }

  function runLive() {
    if (state.live || state.offline) return;
    var choice = { scenario: state.scenario, mitigation: state.mitigation };
    notice('');
    state.hover = -1;
    el.tip.hidden = true;
    var live = state.live = {
      scenario: choice.scenario, mitigation: choice.mitigation, live: true, watching: false,
      events: [], arrivals: [], lastArrival: 0, m: model([]), runId: null, done: false, socket: null,
      began: performance.now(), lastFrame: performance.now(), headFrom: 0, headTo: 0, headStart: 0,
    };
    live.timer = setInterval(checkStall, 1000);
    // Saved runs of the same fault give the ghost to draw behind this one.
    if (hasFix(choice.scenario)) load(choice.scenario, !choice.mitigation).then(function () { if (state.live === live) render(); }, function () {});
    clearLog(live);
    render();
    P.setStatus(demo, 'loading', 'Connecting to the live stream');
    var socket;
    try {
      socket = live.socket = new WebSocket(P.wsUrl('/ws/chaos'));
    } catch (e) {
      abandon('This browser could not open the live stream, so no run was started.');
      return;
    }
    socket.onopen = function () {
      if (state.live !== live) return;
      P.post('/api/chaos/run', choice).then(function (d) {
        if (state.live !== live) return;
        if (d.started) { live.runId = live.runId || d.run_id; liveStatus(live); return; }
        if (d.busy && d.running) { watch(live, d.running); return; }
        abandon(d.error ? 'The experiment could not start: ' + d.error : 'The experiment could not start.');
      }, function (error) {
        if (state.live !== live) return;
        abandon(error.status === 429 ? error.message
          : unreachable(error) ? 'The demo server is unreachable, so the run could not start. Try again in a minute.'
          : 'The run could not start: ' + error.message, error.status === 429 ? 'Too many runs' : unreachable(error) ? 'Server unreachable' : 'Live run failed');
      });
    };
    socket.onmessage = function (event) {
      if (state.live !== live) return;
      var f;
      try { f = JSON.parse(event.data); } catch (e) { return; }
      onFrame(live, f);
    };
    socket.onerror = function () {
      if (state.live === live) abandon('The live stream could not be opened. The saved run is shown instead; try again in a moment.');
    };
    socket.onclose = function () {
      if (state.live === live && !live.done) abandon('The live stream closed before the run finished. The saved run is shown instead.');
    };
  }

  /* ── Wiring ────────────────────────────────────────────────────────── */

  P.radioKeys(el.choice);
  el.choice.addEventListener('click', function (e) {
    var b = e.target.closest('[data-scenario]');
    if (b && !b.disabled) select(b.getAttribute('data-scenario'), state.mitigation);
  });
  el.toggle.addEventListener('change', function () { select(state.scenario, el.toggle.checked); });
  el.run.addEventListener('click', runLive);
  el.fix.addEventListener('click', function (e) {
    if (e.target.closest('[data-fl-swap]')) select(state.scenario, !state.mitigation);
  });
  el.msg.addEventListener('click', function (e) {
    if (e.target.closest('[data-fl-retry]')) start();
  });
  P.whileVisible(el.scope, function (on) {
    state.visible = on;
    if (on) painter.redraw();
  });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { painter.redraw(); });

  function start() {
    state.offline = false;
    state.failed = null;
    render();
    Promise.all([load('cpu', false), load('cpu', true)]).then(function () {
      updateBoard();
      select(state.scenario, state.mitigation);
      // The other faults, so switching to them is instant.
      ['latency', 'kill'].forEach(function (s) {
        load(s, false).catch(function () {});
        if (hasFix(s)) load(s, true).catch(function () {});
      });
    }, function (error) {
      if (!unreachable(error)) P.board('faultline', 'Could not load', 'error');
      failed(error);
    });
  }

  start();
})();
