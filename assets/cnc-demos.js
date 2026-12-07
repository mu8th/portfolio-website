/* CNC workflow demos: visualize, convert, optimize.

   All three draw into the same instrument: a 3D view of the machine table,
   X and Y on the table and Z up, built on P.Stage, so plunges, retracts and
   travel at safe height are visible where a flat plot would hide them. Z is
   drawn to the same scale as X and Y. Every coordinate, length and time
   comes from the Python backend; this file draws the toolpaths the API
   returns, plays them back and links them to their G-code. If WebGL 2 is
   unavailable the same scenes are drawn flat, from the top, on a 2D canvas. */
(function () {
  'use strict';
  var P = window.Portfolio;
  if (!P) return;

  /* ── Palette and formatting ────────────────────────────────────────── */

  function rgb(hex) {
    var n = parseInt(hex.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  var TRACE = rgb(P.color.trace);   // the thing being measured: cuts, the tool
  var ICE = rgb(P.color.ice);       // secondary marks and the table grid
  var DIM = rgb(P.color.dim);
  var WELL = rgb(P.color.well);
  function css(c) { return 'rgb(' + Math.round(c[0] * 255) + ',' + Math.round(c[1] * 255) + ',' + Math.round(c[2] * 255) + ')'; }

  var MINUS = '−';
  function signed(v, d) {
    var r = Number(v.toFixed(d));
    return (r < 0 ? MINUS : '') + Math.abs(r).toFixed(d);
  }
  function num(v, d) {
    var r = Number(v.toFixed(d || 0));
    return (r < 0 ? MINUS : '') + P.num(Math.abs(r), d);
  }
  function mm(v, d) { return num(v, d == null ? 1 : d) + ' mm'; }
  function seconds(v) {
    if (v == null) return '–';
    if (v < 59.95) return P.num(v, 1) + ' s';
    var m = Math.floor(v / 60), s = Math.round(v - m * 60);
    if (s === 60) { m += 1; s = 0; }
    return m + ' min ' + s + ' s';
  }
  function plural(n, word) { return P.num(n) + ' ' + word + (n === 1 ? '' : 's'); }
  var KIND = { LWPOLYLINE: 'polyline', CIRCLE: 'circle', ARC: 'arc', LINE: 'line' };
  function kindName(k) { return KIND[k] || k.toLowerCase(); }

  function stats(dl, items) {
    dl.innerHTML = items.map(function (it) {
      return '<div><dt>' + it[0] + '</dt><dd' + (it[2] ? ' class="' + it[2] + '"' : '') + '>' + it[1] + '</dd></div>';
    }).join('');
  }

  function cnc(path, body) { return P.post('/api/cnc/' + path, body, { timeout: 30000 }); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function ease(t) { return t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t); }
  function mix(a, b, t) { return a + (b - a) * t; }

  /* ── Toolpaths as timelines ────────────────────────────────────────── */

  // One move of the backend's toolpath as drawable parts in 3D. A drilling
  // cycle is three parts: the rapid down to the R plane, the feed to depth
  // and the rapid back out. dx and dy place a copy of the path on the table.
  function partsOf(seg, dx, dy) {
    var z0 = seg.z[0], z1 = seg.z[1];
    if (seg.kind === 'drill') {
      var x = seg.points[0][0] + dx, y = seg.points[0][1] + dy;
      return [part('rapid', [[x, y, z0], [x, y, seg.r]]), part('drill', [[x, y, seg.r], [x, y, seg.bottom]]),
        part('rapid', [[x, y, seg.bottom], [x, y, z1]])];
    }
    // Z changes evenly along a move (a helix on an arc).
    var n = seg.points.length - 1, pts = [];
    for (var i = 0; i <= n; i++) {
      pts.push([seg.points[i][0] + dx, seg.points[i][1] + dy, n ? z0 + (z1 - z0) * i / n : z1]);
    }
    return [part(seg.kind, pts)];
  }

  function part(kind, pts) {
    var cum = [0];
    for (var i = 1; i < pts.length; i++) {
      var a = pts[i - 1], b = pts[i];
      cum.push(cum[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
    }
    var first = pts[0], last = pts[pts.length - 1];
    return {
      kind: kind, pts: pts, cum: cum, len: cum[cum.length - 1],
      // Travel across the table: what the optimizer shortens.
      xy: kind === 'rapid' ? Math.hypot(last[0] - first[0], last[1] - first[1]) : 0,
      t0: 0, dur: 0,
    };
  }

  // pace(part, segment) is a part's duration: machine seconds for the
  // visualizer, millimetres for the optimizer's race at equal speed. When
  // span(segment, index) gives a number, the move lasts exactly that long
  // and its parts share it in proportion to their pace.
  function Path(segments, pace, dx, dy, span) {
    var t = 0, moves = [], xy = 0;
    for (var i = 0; i < segments.length; i++) {
      var seg = segments[i], parts = partsOf(seg, dx || 0, dy || 0), t0 = t, sum = 0, j;
      for (j = 0; j < parts.length; j++) {
        parts[j].dur = Math.max(0, pace(parts[j], seg) || 0);
        sum += parts[j].dur;
      }
      var total = span ? span(seg, i) : null, k = total != null && sum > 0 ? Math.max(0, total) / sum : 1;
      for (j = 0; j < parts.length; j++) {
        var p = parts[j];
        p.t0 = t;
        p.dur *= k;
        t += p.dur;
        xy += p.xy;
      }
      moves.push({ seg: seg, parts: parts, t0: t0, t1: t });
    }
    this.moves = moves;
    this.duration = t;
    this.xyTotal = xy;
  }

  // The move in progress, or just finished, at time t; -1 before the first.
  Path.prototype.moveAt = function (t) {
    var m = this.moves, lo = 0, hi = m.length - 1;
    if (!m.length || t <= 0) return -1;
    if (t >= this.duration) return m.length - 1;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (m[mid].t1 < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  };

  Path.prototype.position = function (t) {
    var m = this.moves;
    if (!m.length) return null;
    var i = this.moveAt(t);
    if (i < 0) return m[0].parts[0].pts[0];
    var parts = m[i].parts;
    for (var j = 0; j < parts.length; j++) {
      var p = parts[j];
      if (t <= p.t0 + p.dur || j === parts.length - 1) return pointAt(p, p.dur > 0 ? clamp((t - p.t0) / p.dur, 0, 1) : 1);
    }
    return null;
  };

  // Distance travelled across the table (rapids only) by time t.
  Path.prototype.travelAt = function (t) {
    var done = 0, m = this.moves;
    for (var i = 0; i < m.length; i++) {
      if (m[i].t0 >= t) break;
      for (var j = 0; j < m[i].parts.length; j++) {
        var p = m[i].parts[j];
        if (!p.xy) continue;
        done += t >= p.t0 + p.dur ? p.xy : t > p.t0 ? p.xy * (t - p.t0) / p.dur : 0;
      }
    }
    return done;
  };

  // Draw the path as done up to time t and still to come after it.
  // style(part, done, moveIndex) returns [rgb, alpha, width, dash] or null.
  Path.prototype.draw = function (pen, t, style) {
    var moves = this.moves;
    for (var i = 0; i < moves.length; i++) {
      var parts = moves[i].parts;
      for (var j = 0; j < parts.length; j++) {
        var p = parts[j], end = p.t0 + p.dur;
        if (t >= end) strokePart(pen, p, 0, p.len, style(p, true, i));
        else if (t <= p.t0) strokePart(pen, p, 0, p.len, style(p, false, i));
        else {
          var s = p.len * (t - p.t0) / p.dur;
          strokePart(pen, p, 0, s, style(p, true, i));
          strokePart(pen, p, s, p.len, style(p, false, i));
        }
      }
    }
  };

  function pointAt(p, k) {
    var s = k * p.len, cum = p.cum, pts = p.pts, i = 1;
    while (i < cum.length - 1 && cum[i] < s) i++;
    var a = pts[i - 1], b = pts[i], span = cum[i] - cum[i - 1], f = span > 0 ? (s - cum[i - 1]) / span : 1;
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  }

  // Stroke a part from length a to length b. Dashes are measured from the
  // start of the part, so they stay put while the split point moves.
  function strokePart(pen, p, a, b, st) {
    if (!st || b <= a) return;
    var pts = p.pts, cum = p.cum, c = st[0], alpha = st[1], w = st[2], dash = st[3] || 0;
    for (var i = 1; i < pts.length; i++) {
      var s0 = cum[i - 1], s1 = cum[i];
      if (s1 <= a || s0 >= b || s1 <= s0) continue;
      var A = pts[i - 1], B = pts[i], len = s1 - s0, lo = Math.max(s0, a), hi = Math.min(s1, b);
      if (!dash) { piece(pen, A, B, (lo - s0) / len, (hi - s0) / len, c, alpha, w); continue; }
      var period = dash * 1.9;
      for (var d = Math.floor(lo / period) * period; d < hi; d += period) {
        var x0 = Math.max(d, lo), x1 = Math.min(d + dash, hi);
        if (x1 > x0) piece(pen, A, B, (x0 - s0) / len, (x1 - s0) / len, c, alpha, w);
      }
    }
  }

  function piece(pen, A, B, f0, f1, c, alpha, w) {
    pen.line(A[0] + (B[0] - A[0]) * f0, A[1] + (B[1] - A[1]) * f0, A[2] + (B[2] - A[2]) * f0,
      A[0] + (B[0] - A[0]) * f1, A[1] + (B[1] - A[1]) * f1, A[2] + (B[2] - A[2]) * f1, c, alpha, alpha, w);
  }

  // The tool: a bright point at its tip with its axis rising from it, and a
  // plumb line to the work plane (Z 0) ending in a cross, so its X and Y can
  // be read on the grid and its height against the plane. No diameter is
  // drawn: the programs do not say which cutter they use.
  function drawTool(pen, p, unit, strong) {
    if (!p) return;
    if (Math.abs(p[2]) > 1e-6) pen.line(p[0], p[1], 0, p[0], p[1], p[2], ICE, 0.3, 0.3, 1);
    pen.dot(p[0], p[1], 0, ICE, 0.55, strong ? 6 : 5, 2);
    pen.line(p[0], p[1], p[2], p[0], p[1], p[2] + unit * 1.5, TRACE, 0.85, 0, 2.2);
    pen.dot(p[0], p[1], p[2], TRACE, strong ? 0.3 : 0.2, strong ? 24 : 17, 0);
    pen.dot(p[0], p[1], p[2], TRACE, 1, strong ? 4 : 3.4, 3);
  }

  /* ── Pens: the same scene drawn with WebGL or, failing that, in 2D ──── */

  function GlPen(view) { this.view = view; }
  GlPen.prototype.line = function (ax, ay, az, bx, by, bz, c, a0, a1, w) {
    var zm = this.view.zmap;
    this.view.stage.lines.add(ax, ay, zm ? zm(az) : az, bx, by, zm ? zm(bz) : bz, c[0], c[1], c[2], a0, a1, w);
  };
  GlPen.prototype.dot = function (x, y, z, c, a, r, shape) {
    var zm = this.view.zmap;
    this.view.stage.sprites.add(x, y, zm ? zm(z) : z, c[0], c[1], c[2], a, r, shape || 0);
  };

  // Top view only: Z is dropped, and colours add up as they do in WebGL.
  function FlatPen(view) { this.view = view; }
  FlatPen.prototype.line = function (ax, ay, az, bx, by, bz, c, a0, a1, w) {
    var ctx = this.view.ctx, f = this.view.flatMap;
    var x0 = f.ox + ax * f.k, y0 = f.oy - ay * f.k, x1 = f.ox + bx * f.k, y1 = f.oy - by * f.k;
    if (Math.abs(x1 - x0) + Math.abs(y1 - y0) < 0.05) return;
    ctx.globalAlpha = clamp((a0 + a1) / 2, 0, 1);
    ctx.strokeStyle = css(c);
    ctx.lineWidth = w;
    ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
  };
  FlatPen.prototype.dot = function (x, y, z, c, a, r, shape) {
    var ctx = this.view.ctx, f = this.view.flatMap, px = f.ox + x * f.k, py = f.oy - y * f.k;
    ctx.globalAlpha = clamp(shape === 0 ? a * 0.6 : a, 0, 1);
    ctx.beginPath(); ctx.arc(px, py, shape === 0 ? r * 0.45 : r, 0, Math.PI * 2);
    if (shape === 1 || shape === 2) { ctx.strokeStyle = css(c); ctx.lineWidth = 1.5; ctx.stroke(); }
    else { ctx.fillStyle = css(c); ctx.fill(); }
  };

  /* ── The table: grid, millimetre rulers and their labels ───────────── */

  function niceStep(span) {
    var steps = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000];
    for (var i = 0; i < steps.length; i++) if (span / steps[i] <= 15) return steps[i];
    return 100000;
  }

  // A table under a toolpath's bounds, with whole grid cells around it.
  function tableFor(bounds, dx, dy) {
    var x0 = bounds.x[0], x1 = bounds.x[1], y0 = bounds.y[0], y1 = bounds.y[1];
    var span = Math.max(x1 - x0, y1 - y0, 1), step = niceStep(span), pad = span * 0.02;
    return {
      x0: Math.floor((x0 - pad) / step) * step, x1: Math.ceil((x1 + pad) / step) * step,
      y0: Math.floor((y0 - pad) / step) * step, y1: Math.ceil((y1 + pad) / step) * step,
      z0: Math.min(bounds.z[0], 0), z1: Math.max(bounds.z[1], 0),
      step: step, tick: Math.max(1, step / 10), dx: dx || 0, dy: dy || 0,
    };
  }

  function zTick(range) { return range <= 14 ? 1 : range <= 70 ? 5 : 10; }

  // Grid lines every step, stronger every fifth and on the axes.
  function gridAlpha(n) { return n === 0 ? 0.28 : n % 5 === 0 ? 0.15 : 0.072; }

  function drawTable(pen, t, flat) {
    var dx = t.dx, dy = t.dy, s = t.step, v, n, len, a;
    for (v = t.x0; v <= t.x1 + 1e-6; v += s) {
      a = gridAlpha(Math.round(v / s));
      pen.line(v + dx, t.y0 + dy, 0, v + dx, t.y1 + dy, 0, ICE, a, a, 1);
    }
    for (v = t.y0; v <= t.y1 + 1e-6; v += s) {
      a = gridAlpha(Math.round(v / s));
      pen.line(t.x0 + dx, v + dy, 0, t.x1 + dx, v + dy, 0, ICE, a, a, 1);
    }
    // Millimetre rulers along the front and left edges, pointing outwards.
    if (t.tick < s) {
      for (v = t.x0; v <= t.x1 + 1e-6; v += t.tick) {
        n = Math.round(v / t.tick);
        len = n % 10 === 0 ? s * 0.3 : n % 5 === 0 ? s * 0.2 : s * 0.11;
        pen.line(v + dx, t.y0 + dy, 0, v + dx, t.y0 + dy - len, 0, ICE, 0.32, 0.32, 1);
      }
      for (v = t.y0; v <= t.y1 + 1e-6; v += t.tick) {
        n = Math.round(v / t.tick);
        len = n % 10 === 0 ? s * 0.3 : n % 5 === 0 ? s * 0.2 : s * 0.11;
        pen.line(t.x0 + dx, v + dy, 0, t.x0 + dx - len, v + dy, 0, ICE, 0.32, 0.32, 1);
      }
    }
    // The Z ruler stands at the back right corner, ticks every millimetre.
    // A view from straight above sees only its end, so it is left out there.
    if (t.zRuler === false || flat) return;
    var zx = t.x1 + dx, zy = t.y1 + dy, zt = zTick(t.z1 - t.z0);
    pen.line(zx, zy, t.z0, zx, zy, t.z1, ICE, 0.36, 0.36, 1);
    for (v = Math.ceil(t.z0 / zt - 1e-9) * zt; v <= t.z1 + 1e-6; v += zt) {
      len = Math.abs(v) < 1e-6 ? s * 0.3 : s * 0.13;
      pen.line(zx, zy, v, zx + len, zy, v, ICE, 0.34, 0.34, 1);
    }
  }

  function tableLabels(t) {
    var out = [], dx = t.dx, dy = t.dy, s = t.step, v;
    var cells = Math.max((t.x1 - t.x0) / s, (t.y1 - t.y0) / s);
    var every = s * (cells <= 7 ? 1 : cells <= 14 ? 2 : 5), lastX = t.x1, lastY = t.y1;
    if (t.xLabels !== false) {
      for (v = Math.ceil(t.x0 / every - 1e-9) * every; v <= t.x1 + 1e-6; v += every) {
        out.push({ text: num(v), x: v + dx, y: t.y0 + dy - s * 0.62, z: 0 });
        lastX = v;
      }
      // Each axis is named next to its last number: under it for X, over it for Y.
      if (t.xName !== false) out.push({ text: 'X mm', x: lastX + dx, y: t.y0 + dy - s * 0.62, z: 0, ay: 0.85, cls: 'is-axis' });
    }
    if (t.yLabels !== false) {
      for (v = Math.ceil(t.y0 / every - 1e-9) * every; v <= t.y1 + 1e-6; v += every) {
        out.push({ text: num(v), x: t.x0 + dx - s * 0.5, y: v + dy, z: 0, ax: -1 });
        lastY = v;
      }
      out.push({ text: 'Y mm', x: t.x0 + dx - s * 0.5, y: lastY + dy, z: 0, ax: -1, ay: -1.9, cls: 'is-axis' });
    }
    // Z: the top, the bottom and the work plane; overlapping ones are
    // dropped on screen (see _placeLabels), the plane first.
    if (t.zRuler === false) return out;
    var placed = [];
    [t.z1, t.z0, 0].forEach(function (z) {
      if (placed.some(function (p) { return Math.abs(p - z) < 1e-9; })) return;
      placed.push(z);
      out.push({ text: 'Z ' + num(z, 3), x: t.x1 + dx + s * 0.45, y: t.y1 + dy, z: z, ax: 0, zOnly: true, cls: z === 0 ? '' : 'is-axis' });
    });
    return out;
  }

  /* ── The machine view ──────────────────────────────────────────────── */

  var FOV = 0.55;
  var HOME = { az: -1.16, el: 0.6 };   // a three-quarter view from the front right
  var TOP = { az: -Math.PI / 2, el: Math.PI / 2 };

  function orbitBasis(az, el) {
    var ce = Math.cos(el), se = Math.sin(el), ca = Math.cos(az), sa = Math.sin(az);
    return {
      f: [ce * ca, ce * sa, se],        // from the target towards the eye
      r: [-sa, ca, 0],                  // screen right
      u: [-se * ca, -se * sa, ce],      // screen up
    };
  }
  function nearestAngle(a, ref) { var t = Math.PI * 2; return a + Math.round((ref - a) / t) * t; }

  /* options: draw(pen, view), tick(dt) -> still animating, hover([x, y] or
     null), click([x, y]), visible(bool), home {az, el}, margin(view) ->
     [top, right, bottom, left] in CSS px kept clear for the readout and the
     buttons. Labels are kept inside the rest, with their text. */
  function MachineView(root, options) {
    var self = this;
    this.root = root;
    this.options = options;
    this.layer = root.querySelector('[data-labels]');
    this.toggle = root.querySelector('[data-view-toggle]');
    this.msg = root.querySelector('[data-view-msg]');
    this.turn = root.querySelector('[data-turn]');
    this.home = options.home || HOME;
    this.cam = { az: this.home.az, el: this.home.el, w: 0, dist: 0, cx: 0, cy: 0, cz: 0, ox: 0, oy: 0 };
    this.goal = { az: this.home.az, el: this.home.el, w: 0 };
    this.top = false;
    this.tables = [];
    this.box = null;     // [x0, x1, y0, y1, z0, z1] around everything kept in view
    this.fit = [];       // [x, y, z, left, right, top, bottom (CSS px around the point), Z label]
    this.labels = [];
    this.order = [];
    this.unit = 10;
    this.zmap = null;
    this.visible = false;
    this.raf = 0;
    this.last = 0;
    this.width = 1;
    this.height = 1;
    this.margin = [0, 0, 0, 0];
    this._persp = new Float32Array(16);
    this._frame = this._frame.bind(this);
    root.classList.add('is-empty');

    var canvas = root.querySelector('[data-canvas]');
    this.stage = null;
    if (P.Stage && P.stageSupported()) {
      var stage = new P.Stage(canvas, { bg: WELL, maxDpr: 2 });
      if (stage.ok) {
        this.stage = stage;
        stage.exposure = 1.4;
        stage.glowNear = 1;
        stage.glowFar = 0.85;
      } else {
        // A canvas keeps its first context: start again with a fresh one.
        stage.destroy();
        var fresh = canvas.cloneNode(false);
        canvas.parentNode.replaceChild(fresh, canvas);
        canvas = fresh;
      }
    }
    this.canvas = canvas;
    this.flat = !this.stage;
    if (this.flat) {
      this.ctx = canvas.getContext('2d');
      canvas.classList.add('is-flat');
      this.toggle.hidden = true;
      this.turn.textContent = 'Top view only: this browser cannot draw the 3D view (WebGL 2 is unavailable).';
      canvas.removeAttribute('aria-describedby');
      this.pen = new FlatPen(this);
    } else {
      this.pen = new GlPen(this);
    }
    this._bind();
    if (window.ResizeObserver) new ResizeObserver(function () { self.invalidate(); }).observe(canvas);
    P.whileVisible(root, function (visible) {
      self.visible = visible;
      if (visible) self.invalidate();
      else { cancelAnimationFrame(self.raf); self.raf = 0; self.last = 0; }
      if (self.options.visible) self.options.visible(visible);
    });
  }

  MachineView.prototype._bind = function () {
    var self = this, c = this.canvas, drag = null;
    function local(e) { var r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
    c.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0 };
      if (!self.flat) { try { c.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ } }
    });
    c.addEventListener('pointermove', function (e) {
      if (drag && drag.id === e.pointerId) {
        var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        drag.x = e.clientX; drag.y = e.clientY;
        drag.moved += Math.abs(dx) + Math.abs(dy);
        if (!self.flat && self.box && drag.moved > 4) {
          c.classList.add('is-dragging');
          self.orbit(-dx * 0.0085, dy * 0.0065, true);
        }
        return;
      }
      if (self.options.hover && e.pointerType !== 'touch') self.options.hover(local(e));
    });
    function end(e) {
      if (!drag || drag.id !== e.pointerId) return;
      var click = drag.moved <= 4;
      drag = null;
      c.classList.remove('is-dragging');
      if (click && e.type === 'pointerup' && self.options.click) self.options.click(local(e));
    }
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', function () { if (!drag && self.options.hover) self.options.hover(null); });
    c.addEventListener('keydown', function (e) {
      if (self.flat || !self.box) return;
      var step = e.shiftKey ? 0.45 : 0.14;
      if (e.key === 'ArrowLeft') self.orbit(step, 0);
      else if (e.key === 'ArrowRight') self.orbit(-step, 0);
      else if (e.key === 'ArrowUp') self.orbit(0, step * 0.7);
      else if (e.key === 'ArrowDown') self.orbit(0, -step * 0.7);
      else return;
      e.preventDefault();
    });
    this.toggle.addEventListener('click', function () { self.setTop(!self.top); });
  };

  MachineView.prototype.orbit = function (dAz, dEl, direct) {
    if (this.flat) return;
    if (this.top) this._topFlag(false);
    this.goal.az += dAz;
    this.goal.el = clamp(this.goal.el + dEl, 0.05, Math.PI / 2);
    this.goal.w = 0;
    if (direct) { this.cam.az = this.goal.az; this.cam.el = this.goal.el; }
    this.invalidate();
  };

  // The button flips between the top view and the angled view it started from.
  MachineView.prototype.setTop = function (top) {
    if (this.flat) return;
    this._topFlag(top);
    var to = top ? TOP : this.home;
    this.goal.az = nearestAngle(to.az, this.cam.az);
    this.goal.el = to.el;
    this.goal.w = top ? 1 : 0;
    this.invalidate();
  };

  MachineView.prototype._topFlag = function (top) {
    this.top = top;
    this.toggle.textContent = top ? 'Angled view' : 'Top view';
  };

  MachineView.prototype.aspect = function () {
    var r = this.canvas.getBoundingClientRect();
    return r.height ? r.width / r.height : 1.6;
  };

  // tables: [tableFor(...)]; labels: [{text, x, y, z, ax, ay, cls, key, zOnly}]
  MachineView.prototype.setScene = function (tables, labels) {
    var all = [], fit = [], box = null;
    tables.forEach(function (t) { all = all.concat(tableLabels(t)); });
    this.tables = tables;
    this.unit = tables.length ? tables[0].step : 10;
    this.setLabels(all.concat(labels || []));
    tables.forEach(function (t) {
      for (var i = 0; i < 8; i++) {
        fit.push([(i & 1 ? t.x1 : t.x0) + t.dx, (i & 2 ? t.y1 : t.y0) + t.dy, i & 4 ? t.z1 : t.z0, 0, 0, 0, 0, false]);
      }
    });
    // The camera keeps every label in view with its text: the box of each
    // around its anchor, in pixels, from the same estimate _placeLabels uses.
    this.labels.forEach(function (l) {
      fit.push([l.x, l.y, l.z, l.ax * l.w - 4, (l.ax + 1) * l.w + 4, l.ay * l.h - 3, (l.ay + 1) * l.h + 3, l.zOnly]);
    });
    fit.forEach(function (p) {
      box = box ? [Math.min(box[0], p[0]), Math.max(box[1], p[0]), Math.min(box[2], p[1]), Math.max(box[3], p[1]),
        Math.min(box[4], p[2]), Math.max(box[5], p[2])] : [p[0], p[0], p[1], p[1], p[2], p[2]];
    });
    this.fit = fit;
    this.box = box;
    this.root.classList.remove('is-empty');
    this.message(null);
    this.invalidate();
  };

  // Nothing to show: no geometry and no rulers, only a message.
  MachineView.prototype.clear = function (text, error) {
    this.tables = [];
    this.box = null;
    this.fit = [];
    this.setLabels([]);
    this.root.classList.add('is-empty');
    this.message(text, error);
    this.invalidate();
  };

  // The message element stays in place, empty when there is nothing to say,
  // so screen readers announce what is written into it.
  MachineView.prototype.message = function (text, error) {
    this.msg.textContent = text || '';
    this.msg.classList.toggle('is-error', !!error);
  };

  MachineView.prototype.describe = function (text) { this.canvas.setAttribute('aria-label', text); };

  MachineView.prototype.setLabels = function (list) {
    var layer = this.layer;
    while (layer.children.length > list.length) layer.removeChild(layer.lastChild);
    while (layer.children.length < list.length) layer.appendChild(document.createElement('span'));
    this.labels = list.map(function (l, i) {
      var el = layer.children[i], cls = l.cls || '';
      el.className = 'cnc-label' + (cls ? ' ' + cls : '');
      el.textContent = l.text;
      el.hidden = true;
      var name = cls.indexOf('is-name') >= 0, mark = cls.indexOf('is-num') >= 0;
      return {
        el: el, x: l.x, y: l.y, z: l.z, ax: l.ax == null ? -0.5 : l.ax, ay: l.ay == null ? -0.5 : l.ay,
        zOnly: !!l.zOnly, key: l.key,
        // Names and contour numbers are always shown; rulers give way to
        // them. A number that would touch another tries the other sides of
        // its point, so two starts close together never read as one number.
        keep: name || mark, move: mark, rank: name ? 0 : mark ? 1 : cls.indexOf('is-axis') >= 0 ? 2 : 3,
        // An estimate of the box, so labels that would touch can be dropped.
        w: l.text.length * (name ? 7.8 : mark ? 7.2 : 6.4) + 2, h: name ? 14 : 11,
      };
    });
    this.order = this.labels.map(function (l, i) { return i; }).sort(function (a, b) {
      return this.labels[a].rank - this.labels[b].rank || a - b;
    }.bind(this));
  };

  // Mark one keyed label (or none) as the one in focus; the others step back.
  MachineView.prototype.focusLabel = function (key) {
    this.layer.classList.toggle('has-on', key != null);
    this.labels.forEach(function (l) { if (l.key) l.el.classList.toggle('is-on', l.key === key); });
  };

  // Z labels are hidden when the view looks (nearly) straight down.
  MachineView.prototype._hideZ = function () { return this.flat || this.cam.el > 1.3 || this.cam.w > 0.5; };

  MachineView.prototype._placeLabels = function () {
    var hideZ = this._hideZ(), w = this.width, h = this.height, boxes = [];
    function touches(b) {
      for (var k = 0; k < boxes.length; k++) {
        var o = boxes[k];
        if (b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]) return true;
      }
      return false;
    }
    function boxAt(l, p, spot) {
      var left = p[0] + spot[0] * l.w, top = p[1] + spot[1] * l.h;
      return [left - 3, top - 1, left + l.w + 3, top + l.h + 1];
    }
    for (var n = 0; n < this.order.length; n++) {
      var l = this.labels[this.order[n]], el = l.el, p = this.project(l.x, l.y, l.z);
      var off = p[2] <= 0 || (l.zOnly && hideZ) || p[0] < -60 || p[0] > w + 60 || p[1] < -30 || p[1] > h + 30;
      var spot = [l.ax, l.ay];
      if (!off) {
        // Where two labels would touch, the one placed first stays; a
        // contour number moves to the first free side of its point.
        var spots = l.move ? [spot, [l.ax, -1 - l.ay], [0.45, -0.5], [-1.45, -0.5]] : [spot], box = null;
        for (var s = 0; s < spots.length && !box; s++) {
          box = boxAt(l, p, spots[s]);
          if (touches(box)) box = null; else spot = spots[s];
        }
        if (!box && l.keep) box = boxAt(l, p, spot);
        if (box) boxes.push(box); else off = true;
      }
      if (off) { if (!el.hidden) el.hidden = true; continue; }
      if (el.hidden) el.hidden = false;
      el.style.transform = 'translate(' + p[0].toFixed(1) + 'px,' + p[1].toFixed(1) + 'px) translate(' +
        (spot[0] * 100) + '%,' + (spot[1] * 100) + '%)';
    }
  };

  // World point to CSS pixels in the canvas: [x, y, w]; w <= 0 is behind the eye.
  MachineView.prototype.project = function (x, y, z) {
    if (this.flat) {
      var f = this.flatMap;
      return f ? [f.ox + x * f.k, f.oy - y * f.k, 1] : [0, 0, -1];
    }
    return this.stage.project(x, y, this.zmap ? this.zmap(z) : z);
  };

  // Shortest distance in CSS pixels from (px, py) to a polyline of world points.
  MachineView.prototype.distanceTo = function (pts, px, py) {
    var best = Infinity, prev = null;
    for (var i = 0; i < pts.length; i++) {
      var q = this.project(pts[i][0], pts[i][1], pts[i][2]);
      if (q[2] <= 0) { prev = null; continue; }
      if (prev) {
        var vx = q[0] - prev[0], vy = q[1] - prev[1], l2 = vx * vx + vy * vy;
        var k = l2 > 0 ? clamp(((px - prev[0]) * vx + (py - prev[1]) * vy) / l2, 0, 1) : 0;
        var ex = prev[0] + vx * k - px, ey = prev[1] + vy * k - py;
        best = Math.min(best, ex * ex + ey * ey);
      }
      prev = q;
    }
    return Math.sqrt(best);
  };

  MachineView.prototype.invalidate = function () {
    if (!this.raf && this.visible) this.raf = requestAnimationFrame(this._frame);
  };

  MachineView.prototype._frame = function (time) {
    this.raf = 0;
    var dt = this.last ? Math.min(0.05, (time - this.last) / 1000) : 1 / 60;
    this.last = time;
    var busy = this._approach(dt);
    if (this.options.tick && this.options.tick(dt)) busy = true;
    if (this._paint(dt)) busy = true;
    if (busy) this.invalidate(); else this.last = 0;
  };

  MachineView.prototype._approach = function (dt) {
    var c = this.cam, g = this.goal, k = P.reducedMotion ? 1 : 1 - Math.exp(-dt * 8), busy = false;
    ['az', 'el', 'w'].forEach(function (key) {
      var d = g[key] - c[key];
      if (Math.abs(d) > 1e-4) { c[key] += d * k; busy = true; } else c[key] = g[key];
    });
    return busy;
  };

  // Fit the scene to the free area from the current direction: the nearest
  // distance at which every table corner and every label, text included,
  // fits, with a lens shift that centres the projection (in perspective the
  // near side looks bigger, so the scene's centre is not the picture's).
  // The same fit for an orthographic camera is blended in for the top view.
  MachineView.prototype._camera = function (dt) {
    var s = this.stage, c = this.cam, b = this.box, W = Math.max(1, s.cssWidth), H = Math.max(1, s.cssHeight);
    var aspect = s.width / s.height, basis = orbitBasis(c.az, c.el), m = this.margin;
    var ty = Math.tan(FOV / 2), tpp = 2 * ty / H;   // tangent units per CSS pixel
    var tyFit = ty * Math.max(0.25, (H - m[0] - m[2]) / H), txFit = ty * aspect * Math.max(0.25, (W - m[1] - m[3]) / W);
    var cx = (b[0] + b[1]) / 2, cy = (b[2] + b[3]) / 2, cz = (b[4] + b[5]) / 2;
    var hideZ = this._hideZ(), pts = [], nearest = -Infinity, radius = 1e-3;
    for (var i = 0; i < this.fit.length; i++) {
      var f = this.fit[i];
      if (f[7] && hideZ) continue;
      var px = f[0] - cx, py = f[1] - cy, pz = f[2] - cz;
      var zc = px * basis.f[0] + py * basis.f[1] + pz * basis.f[2];
      pts.push([px * basis.r[0] + py * basis.r[1] + pz * basis.r[2], px * basis.u[0] + py * basis.u[1] + pz * basis.u[2], zc,
        f[3] * tpp, f[4] * tpp, f[5] * tpp, f[6] * tpp]);
      nearest = Math.max(nearest, zc);
      radius = Math.max(radius, Math.hypot(px, py, pz));
    }
    function extent(d, ortho) {
      var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (var j = 0; j < pts.length; j++) {
        var p = pts[j], depth = ortho ? d : d - p[2], sx = p[0] / depth, sy = p[1] / depth;
        if (sx + p[3] < x0) x0 = sx + p[3];
        if (sx + p[4] > x1) x1 = sx + p[4];
        if (sy - p[6] < y0) y0 = sy - p[6];
        if (sy - p[5] > y1) y1 = sy - p[5];
      }
      return [Math.max((x1 - x0) / 2 / txFit, (y1 - y0) / 2 / tyFit), (x0 + x1) / 2, (y0 + y1) / 2];
    }
    function solve(ortho) {
      var lo = ortho ? radius * 0.05 : nearest + radius * 0.02, hi = nearest + radius * 6 + radius / Math.min(txFit, tyFit) * 4;
      for (var n = 0; n < 30; n++) {
        var mid = (lo + hi) / 2;
        if (extent(mid, ortho)[0] > 1) lo = mid; else hi = mid;
      }
      var e = extent(hi, ortho);
      return [hi, e[1], e[2]];
    }
    var persp = solve(false), flat = c.w > 1e-3 ? solve(true) : persp, k = c.w;
    var need = mix(persp[0], flat[0], k), ox = mix(persp[1], flat[1], k), oy = mix(persp[2], flat[2], k);
    var busy = false;
    if (!c.dist || P.reducedMotion) {
      c.dist = need; c.cx = cx; c.cy = cy; c.cz = cz; c.ox = ox; c.oy = oy;
    } else {
      var e = 1 - Math.exp(-dt * 7), moved = (Math.abs(need - c.dist) + Math.abs(cx - c.cx) + Math.abs(cy - c.cy) +
        Math.abs(cz - c.cz)) / need + Math.abs(ox - c.ox) + Math.abs(oy - c.oy);
      if (moved > 1e-4) {
        c.dist += (need - c.dist) * e; c.cx += (cx - c.cx) * e; c.cy += (cy - c.cy) * e; c.cz += (cz - c.cz) * e;
        c.ox += (ox - c.ox) * e; c.oy += (oy - c.oy) * e;
        busy = true;
      } else { c.dist = need; c.cx = cx; c.cy = cy; c.cz = cz; c.ox = ox; c.oy = oy; }
    }
    var d = c.dist, view = {
      eye: [c.cx + basis.f[0] * d, c.cy + basis.f[1] * d, c.cz + basis.f[2] * d],
      target: [c.cx, c.cy, c.cz], up: basis.u,
    };
    s.camera(view, { fov: FOV, near: d * 0.01, far: d * 20 });
    if (k > 1e-3) {
      this._persp.set(s.viewProj);
      var hh = d * ty, hw = hh * aspect;
      s.camera(view, { left: -hw, right: hw, bottom: -hh, top: hh, near: -d * 20, far: d * 20 });
      for (var j = 0; j < 16; j++) s.viewProj[j] = this._persp[j] + (s.viewProj[j] - this._persp[j]) * k;
    }
    // Centre the fitted picture in the free area between the margins.
    s.shift[0] = -c.ox / (ty * aspect) + (m[3] - m[1]) / W;
    s.shift[1] = -c.oy / ty - (m[0] - m[2]) / H;
    return busy;
  };

  // The flat view: the scale at which the table and every label fit.
  MachineView.prototype._flatFit = function (W, H) {
    var m = this.margin, pts = this.fit, b = this.box;
    var cx = (b[0] + b[1]) / 2, cy = (b[2] + b[3]) / 2, aw = W - m[1] - m[3], ah = H - m[0] - m[2];
    function extent(k) {
      var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (var j = 0; j < pts.length; j++) {
        var p = pts[j];
        if (p[7]) continue;   // Z labels are not shown in a flat view
        var sx = (p[0] - cx) * k, sy = -(p[1] - cy) * k;
        if (sx + p[3] < x0) x0 = sx + p[3];
        if (sx + p[4] > x1) x1 = sx + p[4];
        if (sy + p[5] < y0) y0 = sy + p[5];
        if (sy + p[6] > y1) y1 = sy + p[6];
      }
      return [x0, x1, y0, y1];
    }
    var lo = 0, hi = 1e4;
    for (var n = 0; n < 40; n++) {
      var mid = (lo + hi) / 2, e = extent(mid);
      if (e[1] - e[0] <= aw && e[3] - e[2] <= ah) lo = mid; else hi = mid;
    }
    var k = Math.max(lo, 1e-6), x = extent(k);
    var ox = m[3] + aw / 2 - (x[0] + x[1]) / 2, oy = m[0] + ah / 2 - (x[2] + x[3]) / 2;
    this.flatMap = { k: k, ox: ox - cx * k, oy: oy + cy * k };
  };

  MachineView.prototype._paint = function (dt) {
    var busy = false;
    if (this.flat) {
      var canvas = this.canvas, rect = canvas.getBoundingClientRect();
      var W = Math.max(1, Math.round(rect.width)), H = Math.max(1, Math.round(rect.height));
      var dpr = Math.min(window.devicePixelRatio || 1, 2), ctx = this.ctx;
      if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
        canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      }
      this.width = W; this.height = H;
      this.margin = this.options.margin ? this.options.margin(this) : [14, 14, 52, 14];
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.fillStyle = P.color.well;
      ctx.fillRect(0, 0, W, H);
      if (this.box) {
        this._flatFit(W, H);
        ctx.globalCompositeOperation = 'lighter';
        ctx.lineCap = 'round';
        this._drawScene();
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
      }
    } else {
      var s = this.stage;
      if (!s.ok || s.lost) return false;
      s.resize();
      this.width = s.cssWidth; this.height = s.cssHeight;
      this.margin = this.options.margin ? this.options.margin(this) : [14, 14, 52, 14];
      s.lines.reset(); s.sprites.reset();
      if (this.box) {
        busy = this._camera(dt);
        this._drawScene();
      }
      s.render();
    }
    this._placeLabels();
    return busy;
  };

  MachineView.prototype._drawScene = function () {
    for (var i = 0; i < this.tables.length; i++) drawTable(this.pen, this.tables[i], this._hideZ());
    if (this.options.draw) this.options.draw(this.pen, this);
  };

  // Margins: the readout at the top, the button row at the bottom.
  function chrome(hud) {
    return function (view) {
      var top = hud && hud.offsetHeight ? hud.offsetTop + hud.offsetHeight + 14 : 14;
      return [Math.min(top, view.height * 0.34), 12, 52, 12];
    };
  }

  /* ── 1. Visualizer ─────────────────────────────────────────────────── */

  var PROGRAMS = {
    plate: 'G21 G90 G17\nG0 Z5\nG0 X10 Y10\nG1 Z-1 F600\nG1 X100 Y10\nG1 X100 Y65\nG1 X10 Y65\nG1 X10 Y10\nG0 Z5\nG0 X30 Y30\nG1 Z-1\nG1 X80 Y30\nG1 X80 Y45\nG1 X30 Y45\nG1 X30 Y30\nG0 Z5\nM30',
    arcs: 'G21 G90 G17\nG0 Z5\nG0 X20 Y40\nG1 Z-1 F600\nG2 X60 Y40 I20 J0\nG2 X20 Y40 I-20 J0\nG0 Z5\nG0 X70 Y40\nG1 Z-1\nG3 X100 Y40 R15\nG3 X70 Y40 R15\nG0 Z5\nM30',
    drill: '(Bolt pattern, peck drilling)\nG21 G90 G17\nG0 Z5\nG0 X10 Y10\nG83 X10 Y10 Z-6 R1 Q2 F150\nX50 Y10\nX90 Y10\nX90 Y50\nX50 Y50\nX10 Y50\nG80\nG0 Z5\nM30',
    real: '%\nO1001 (Bracket, 6 mm end mill)\nG21 G90 G17 G40 G49 G54\nT1 M6\nS12000 M3 M8\nG0 X0 Y0 Z5\nG43 H1 Z5\nG1 Z-2 F300\nG1 X60 F900\nG2 X80 Y20 R20\nG1 Y60\nG3 X60 Y80 R20\nG1 X0\nG1 Y0\nG0 Z5\nG28 G91 Z0\nG90\nM5 M9\nM30\n%',
  };

  var vis = document.querySelector('[data-demo="visualizer"]');
  if (vis) (function () {
    var q = function (s) { return vis.querySelector(s); };
    var code = q('[data-code]'), gutter = q('[data-gutter]'), lineMark = q('[data-line-mark]');
    var select = q('[data-sample]'), range = q('[data-move]'), label = q('[data-move-label]'), playBtn = q('[data-play]');
    var notes = q('[data-notes]'), dl = q('[data-stats]'), hud = q('[data-hud]'), svgBtn = q('[data-download="svg"]');
    var st = {
      result: null, path: null, timed: false, time: 0, playing: false, rate: 1, current: -2, stepClock: 0,
      seq: 0, debounce: 0, dirty: false, loading: false, error: null, empty: false, view: null,
      autoplay: !P.reducedMotion, markedLine: 0, markedError: false,
      programs: {},   // what the extra menu entries hold: a handed-over program, an edited one
    };

    function invalidate() { if (st.view) st.view.invalidate(); }

    function gutterLines() {
      var n = code.value.split('\n').length, html = '';
      for (var i = 1; i <= n; i++) html += '<div>' + i + '</div>';
      gutter.innerHTML = html;
      gutter.scrollTop = code.scrollTop;
      st.markedLine = 0;
    }

    // The current line: its number in the gutter and a band behind its text.
    // A line the parser rejected gets the band in red.
    function markLine(line, reveal, error) {
      var old = gutter.querySelector('.is-current');
      if (old) old.classList.remove('is-current');
      st.markedLine = line;
      st.markedError = !!error;
      lineMark.classList.toggle('is-error', !!error);
      if (!line || st.dirty) { lineMark.hidden = true; return; }
      var el = gutter.children[line - 1];
      if (!el) { lineMark.hidden = true; return; }
      if (!error) el.classList.add('is-current');
      var lh = el.offsetHeight || 20, pad = parseFloat(getComputedStyle(code).paddingTop) || 11;
      var top = pad + (line - 1) * lh;
      if (reveal && document.activeElement !== code &&
        (top < code.scrollTop || top + lh > code.scrollTop + code.clientHeight)) {
        code.scrollTop = Math.max(0, top - code.clientHeight / 2);
        gutter.scrollTop = code.scrollTop;
      }
      lineMark.hidden = false;
      lineMark.style.height = lh + 'px';
      lineMark.style.transform = 'translateY(' + (top - code.scrollTop) + 'px)';
    }

    function dro(p) {
      return '<p class="cnc-dro">' + ['X', 'Y', 'Z'].map(function (a, k) {
        return '<span>' + a + '<b>' + signed(p[k], 3) + '</b></span>';
      }).join('') + '</p>';
    }

    function hudFor(i) {
      if (!st.result) { hud.innerHTML = ''; return; }
      if (i < 0) {
        hud.innerHTML = '<p class="cnc-hud-title">Start: the tool is assumed at X0 Y0 Z0</p>' + dro([0, 0, 0]);
        return;
      }
      var s = st.result.segments[i], end = s.points[s.points.length - 1], what;
      if (s.kind === 'drill') what = 'drilling cycle, feed from Z ' + num(s.r, 3) + ' to Z ' + num(s.bottom, 3) + ', then out to';
      else if (s.kind === 'rapid') what = s.motion + ' rapid to';
      else if (!(s.feed > 0)) what = s.motion + ' feed, with no feed rate set yet, to';
      else what = s.motion + ' feed at ' + P.num(s.feed) + ' mm/min to';
      hud.innerHTML = '<p class="cnc-hud-title">Line ' + s.line + ', ' + P.esc(what) + '</p>' + dro([end[0], end[1], s.z[1]]);
    }

    // Scrubber, label, readout and editor follow the move at the playhead.
    function sync(force) {
      if (!st.path) return;
      var i = st.path.moveAt(st.time), r = st.result, text;
      range.value = String(i + 1);
      if (i === st.current && !force) return;
      st.current = i;
      if (i < 0) {
        text = 'Start, before move 1 of ' + r.moves;
        markLine(0);
      } else {
        var s = r.segments[i];
        text = 'Move ' + (i + 1) + ' of ' + r.moves + ', line ' + s.line + (s.t != null ? ', ends at ' + seconds(s.t) : '');
        markLine(s.line, true);
      }
      label.textContent = text;
      range.setAttribute('aria-valuetext', text);
      hudFor(i);
    }

    function describe() {
      var r = st.result;
      if (!st.view || !r) return;
      var b = r.bounds, i = st.current;
      st.view.describe('Toolpath in 3D: ' + plural(r.moves, 'move') + ', ' + mm(r.cut_mm) + ' of feed moves and ' +
        mm(r.rapid_mm) + ' of rapids, within X ' + num(b.x[0], 1) + ' to ' + num(b.x[1], 1) + ', Y ' + num(b.y[0], 1) +
        ' to ' + num(b.y[1], 1) + ' and Z ' + num(b.z[0], 2) + ' to ' + num(b.z[1], 2) + ' mm. ' +
        (i < 0 ? 'The tool is at the start.' : 'The tool is at the end of move ' + (i + 1) + ', line ' + r.segments[i].line + '.'));
    }

    // Playback keeps the backend's clock: each move lasts from the end of the
    // move before it to its own estimated end, feed moves at their F and
    // rapids at the rapid rate. A program without a feed rate has no clock,
    // so its tool moves at an even speed instead.
    function pathFor(r) {
      if (r.cycle_seconds == null) return new Path(r.segments, function (p) { return p.len; });
      var rapid = r.rapid_mm_per_min;
      return new Path(r.segments, function (p, seg) {
        // A drilling cycle with no depth has a feed part of no length, and
        // possibly no feed rate either: it takes no time.
        var rate = p.kind === 'rapid' ? rapid : seg.feed;
        return p.len > 0 && rate > 0 ? p.len / rate * 60 : 0;
      }, 0, 0, function (seg, i) { return seg.t - (i ? r.segments[i - 1].t : 0); });
    }

    // Done is bright, still to come is faint; the move at the playhead is
    // the brightest, so it can be found next to its line in the editor.
    function style(p, done, i) {
      var now = i === st.current, dash = st.view.unit * 0.14;
      // Still to come stays faint but legible, so the whole program can be
      // read before Play.
      if (p.kind === 'rapid') return done ? [ICE, now ? 0.85 : 0.5, now ? 1.4 : 1.1, dash] : [DIM, 0.3, 1, dash];
      if (p.kind === 'drill') return done ? [TRACE, 1, now ? 2.8 : 2.3] : [ICE, 0.26, 1.4];
      return done ? [TRACE, now ? 1 : 0.88, now ? 2.6 : 1.8] : [ICE, 0.24, 1.1];
    }

    function draw(pen, view) {
      if (!st.path) return;
      var t = st.time;
      st.path.draw(pen, t, style);
      // Each hole: a ring at the depth it was drilled to.
      st.path.moves.forEach(function (m) {
        if (m.seg.kind !== 'drill') return;
        var p = m.parts[1], b = p.pts[1], done = t >= p.t0 + p.dur;
        pen.dot(b[0], b[1], b[2], done ? TRACE : ICE, done ? 0.95 : 0.3, done ? 5.5 : 4.5, 1);
      });
      drawTool(pen, st.path.position(t), view.unit, false);
    }

    function tick(dt) {
      if (!st.playing || !st.path) return false;
      if (P.reducedMotion) {
        // No motion: step from move to move instead.
        st.stepClock += dt;
        if (st.stepClock < 0.5) return true;
        st.stepClock = 0;
        st.time = st.path.moves[Math.min(st.path.moves.length - 1, st.path.moveAt(st.time) + 1)].t1;
      } else {
        st.time = Math.min(st.path.duration, st.time + dt * st.rate);
      }
      sync();
      if (st.time >= st.path.duration) { stop(); return false; }
      return true;
    }

    function play() {
      if (!st.path) return;
      if (st.time >= st.path.duration - 1e-9) { st.time = 0; sync(); }
      st.playing = true;
      st.stepClock = 0;
      playBtn.textContent = 'Pause';
      playBtn.setAttribute('aria-label', 'Pause the toolpath');
      invalidate();
    }

    function stop() {
      if (!st.playing) return;
      st.playing = false;
      playBtn.textContent = 'Play';
      playBtn.setAttribute('aria-label', 'Play the toolpath');
      describe();
    }

    function maybeAutoplay() {
      if (st.autoplay && !st.loading && st.path && st.view && st.view.visible) {
        st.autoplay = false;
        st.time = 0;
        sync(true);
        play();
      }
    }

    function scene() {
      if (!st.view) return;
      if (st.result) {
        st.view.setScene([tableFor(st.result.bounds)], []);
        describe();
      } else if (st.error) {
        st.view.clear(st.error, !st.empty);
        st.view.describe('Toolpath view: ' + st.error);
      }
    }

    function noteHtml(n) {
      var tag = /^([GM]\d+(\.\d+)?|[A-Z])$/.test(n.code) ? '<code>' + P.esc(n.code) + '</code>' : '';
      return '<li class="' + n.level + '"><span class="cnc-level">' + (n.level === 'warning' ? 'Warning' : 'Note') +
        '</span>' + tag + P.esc(n.message) + ' <span class="lines">(line' + (n.lines.length > 1 ? 's ' : ' ') +
        n.lines.join(', ') + ')</span></li>';
    }

    function show(r) {
      stop();
      st.result = r;
      st.error = null;
      st.timed = r.cycle_seconds != null;
      st.path = pathFor(r);
      // The whole program plays in 3 to 10 seconds, every move at the same multiple of its own time.
      st.rate = st.path.duration / clamp(st.path.duration / 6, 3, 10);
      st.time = st.path.duration;
      st.current = -2;
      range.max = String(r.moves);
      range.disabled = false;
      playBtn.disabled = false;
      svgBtn.disabled = false;
      var items = [['Moves', P.num(r.moves)], ['Feed distance', mm(r.cut_mm)], ['Rapid distance', mm(r.rapid_mm)],
        ['Cycle time (est.)', st.timed ? seconds(r.cycle_seconds) : 'Not estimated']];
      if (r.holes) items.push(['Holes drilled', P.num(r.holes)]);
      stats(dl, items);
      var extra = '';
      if (!st.timed) {
        var unfed = r.segments.filter(function (s) { return s.kind !== 'rapid' && !(s.feed > 0); })[0];
        extra = '<li class="info"><span class="cnc-level">Note</span>The cycle time is not estimated: ' +
          (unfed ? 'line ' + unfed.line + ' feeds before any F word sets a feed rate.' : 'inverse-time and per-revolution feed are not modeled.') +
          ' Play moves the tool at an even speed.</li>';
      }
      notes.innerHTML = (r.warnings || []).map(noteHtml).join('') + extra;
      sync(true);
      scene();
      invalidate();
      maybeAutoplay();
    }

    // An empty editor is not an error: nothing broke, there is just nothing
    // to draw, so it is said without the error colour.
    function fail(error) {
      stop();
      st.result = null;
      st.path = null;
      st.autoplay = false;
      st.empty = !!error.empty;
      var bad = /^Line (\d+):/.exec(error.message || '');
      st.error = error.offline ? 'The demo server is unreachable, so no toolpath is shown. Reload the page to try again.'
        : error.message + (bad ? ' The line is marked in the editor.' : '');
      if (st.empty) P.setStatus(vis, '', 'No program');
      else P.failStatus(vis, error, 'Program error');
      dl.innerHTML = '';
      hud.innerHTML = '';
      notes.innerHTML = '';
      label.textContent = '';
      range.removeAttribute('aria-valuetext');
      range.max = '0';
      range.value = '0';
      range.disabled = true;
      playBtn.disabled = true;
      svgBtn.disabled = true;   // the plot is drawn from a parsed program; the G-code itself can still be saved
      markLine(bad ? Number(bad[1]) : 0, true, true);
      scene();
    }

    function run() {
      stop();
      var mine = ++st.seq;
      if (!code.value.trim()) {
        st.dirty = false;
        st.loading = false;
        fail({ message: 'The program is empty. Choose a sample or type some G-code.', empty: true });
        return Promise.resolve(null);
      }
      st.loading = true;
      P.setStatus(vis, 'loading', 'Parsing…');
      return cnc('visualize', { code: code.value }).then(function (r) {
        if (mine !== st.seq) return r;
        st.dirty = false;
        st.loading = false;
        show(r);
        var w = (r.warnings || []).filter(function (n) { return n.level === 'warning'; }).length;
        P.setStatus(vis, 'live', plural(r.moves, 'move') + (w ? ', ' + plural(w, 'warning') : ''));
        return r;
      }).catch(function (error) {
        if (mine === st.seq) { st.dirty = false; st.loading = false; fail(error); }
        throw error;
      });
    }

    function load(program) {
      code.value = program;
      gutterLines();
      return run();
    }

    // Moving the caret to a line moves the tool to the last move on it.
    function toCaret() {
      if (!st.path || st.dirty) return;
      var line = code.value.slice(0, code.selectionStart).split('\n').length, idx = -1;
      st.result.segments.forEach(function (s, i) { if (s.line === line) idx = i; });
      if (idx < 0) return;
      stop();
      st.time = st.path.moves[idx].t1;
      sync();
      describe();
      invalidate();
    }

    // Once the text is edited the menu says so, and choosing a sample again
    // loads it again.
    function markEdited() {
      st.programs.edited = code.value;
      var option = select.querySelector('[value="edited"]');
      if (!option) {
        option = document.createElement('option');
        option.value = 'edited';
        option.textContent = 'Your edited program';
        select.appendChild(option);
      }
      select.value = 'edited';
    }

    code.addEventListener('input', function () {
      st.dirty = true;
      markEdited();
      gutterLines();
      markLine(0);
      clearTimeout(st.debounce);
      st.debounce = setTimeout(function () { run().catch(function () {}); }, 450);
    });
    code.addEventListener('scroll', function () {
      gutter.scrollTop = code.scrollTop;
      if (st.markedLine) markLine(st.markedLine, false, st.markedError);
    });
    code.addEventListener('click', toCaret);
    code.addEventListener('keyup', function (e) { if (/^(Arrow(Up|Down)|Page(Up|Down)|Home|End)$/.test(e.key)) toCaret(); });
    // Choosing a program is answered by cutting it once; typing is not.
    select.addEventListener('change', function () {
      var program = PROGRAMS[select.value] || st.programs[select.value];
      if (program == null) return;
      st.autoplay = !P.reducedMotion;
      load(program).catch(function () {});
    });
    range.addEventListener('input', function () {
      if (!st.path) return;
      stop();
      var v = Number(range.value);
      st.time = v <= 0 ? 0 : st.path.moves[v - 1].t1;
      sync();
      describe();
      invalidate();
    });
    playBtn.addEventListener('click', function () { if (st.playing) stop(); else play(); });
    vis.querySelectorAll('[data-download]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (b.dataset.download === 'gcode') { P.download(code.value, 'toolpath.nc', 'text/plain'); return; }
        cnc('visualize', { code: code.value, export: true }).then(function (r) {
          P.download(r.svg, 'toolpath.svg', 'image/svg+xml');
        }).catch(function (error) { P.failStatus(vis, error, 'Export failed'); });
      });
    });

    // The other two demos hand their programs over through this.
    P.openInVisualizer = function (program, name) {
      var option = select.querySelector('[value="handoff"]');
      if (!option) {
        option = document.createElement('option');
        option.value = 'handoff';
        select.appendChild(option);
      }
      option.textContent = name;
      select.value = 'handoff';
      st.programs.handoff = program;
      st.autoplay = !P.reducedMotion;
      document.getElementById('project-gcode-visualizer').scrollIntoView({ behavior: P.reducedMotion ? 'auto' : 'smooth' });
      load(program).catch(function () {});
    };

    P.onVisible(vis, function () {
      st.view = new MachineView(q('[data-view]'), {
        draw: draw, tick: tick, margin: chrome(hud),
        visible: function (on) { if (on) maybeAutoplay(); },
      });
      if (!st.result && !st.error) st.view.message('Loading the toolpath…');
      scene();
    });

    range.disabled = true;
    playBtn.disabled = true;
    svgBtn.disabled = true;
    code.value = PROGRAMS.plate;
    gutterLines();
    P.shared('cnc:visualize:plate', run).then(function (r) {
      P.board('visualizer', plural(r.moves, 'move') + ', ' + mm(r.cut_mm, 0) + ' of cutting');
    }).catch(function () { P.board('visualizer', 'Server unreachable', 'error'); });
  })();

  /* ── 2. Converter ──────────────────────────────────────────────────── */

  var conv = document.querySelector('[data-demo="converter"]');
  if (conv) (function () {
    var q = function (s) { return conv.querySelector(s); };
    var gcodeEl = q('[data-gcode]'), select = q('[data-sample]'), file = q('[data-file]');
    var feed = q('[data-feed]'), depth = q('[data-depth]'), safe = q('[data-safe]');
    var dl = q('[data-stats]'), hud = q('[data-hud]'), list = q('[data-contours]'), proof = q('[data-proof]');
    var contoursRow = q('[data-contours-row]'), dxfBtn = q('[data-download="dxf"]');
    var FIELDS = [[feed, 'feed', 'mm/min'], [depth, 'depth', 'mm'], [safe, 'safe Z', 'mm']];
    var st = {
      result: null, path: null, upload: null, sample: 'mounting-plate', key: 'sample:mounting-plate',
      seq: 0, debounce: 0, view: null, hl: -1, from: null, morph: null, moveContour: [], outlines: [], error: null,
    };

    function invalidate() { if (st.view) st.view.invalidate(); }
    // name() is for file names, title() for people.
    function uploaded() { return select.value === 'upload' && st.upload; }
    function name() { return uploaded() ? st.upload.name : st.sample; }
    function title() { return uploaded() ? st.upload.file : select.selectedOptions[0].textContent; }

    // Downloading or handing over the program needs one.
    function actions(on) {
      q('[data-download="gcode"]').disabled = !on;
      q('[data-send]').disabled = !on;
    }

    function contourOfLine(line) {
      var spans = st.result ? st.result.contour_lines : [];
      for (var i = 0; i < spans.length; i++) if (line >= spans[i][0] && line <= spans[i][1]) return i;
      return -1;
    }

    function codeView(text) {
      gcodeEl.innerHTML = text.replace(/\n$/, '').split('\n').map(function (line, i) {
        return '<div class="code-line" data-line="' + (i + 1) + '"><span class="ln">' + (i + 1) +
          '</span><span class="tx">' + P.esc(line) + '</span></div>';
      }).join('');
    }

    function hudFor(i) {
      var r = st.result;
      if (!r) { hud.innerHTML = ''; return; }
      if (i < 0) {
        hud.innerHTML = '<p class="cnc-hud-title">' + plural(r.contours.length, 'contour') + ' cut ' + mm(r.depth, 2) +
          ' deep</p><p>Rapids at Z ' + mm(r.safe_z, 2) + ', feed ' + P.num(r.feed) + ' mm/min</p>' +
          '<p>Cycle time ' + seconds(r.cycle_seconds) + ' (est.)</p>';
        return;
      }
      var info = r.contour_info[i], span = r.contour_lines[i];
      hud.innerHTML = '<p class="cnc-hud-title">Contour ' + (i + 1) + ' of ' + r.contours.length + ', ' + kindName(info.kind) +
        '</p><p>Lines ' + span[0] + ' to ' + span[1] + ', ' + plural(info.moves, 'cutting move') + ', ' +
        mm(info.cut_mm) + '</p><p>Cut at Z ' + num(-r.depth, 3) + ' mm' +
        (info.matches ? '' : ', and it does not match the drawing') + '</p>';
    }

    function describe() {
      if (!st.view || !st.result) return;
      var r = st.result, i = st.hl;
      st.view.describe(title() + ' in 3D: ' + plural(r.contours.length, 'contour') + ' cut ' + mm(r.depth, 2) +
        ' deep, with rapids at a safe height of ' + mm(r.safe_z, 2) + '.' + (i >= 0 ? ' Contour ' + (i + 1) +
        ' is highlighted: G-code lines ' + r.contour_lines[i][0] + ' to ' + r.contour_lines[i][1] + '.' : ''));
    }

    // Highlight one contour (or none, -1) everywhere it appears.
    function setHl(i, from) {
      if (!st.result) return;
      var prev = st.hl;
      st.hl = i;
      st.from = i < 0 ? null : from;
      if (prev !== i) {
        gcodeEl.querySelectorAll('.is-hl').forEach(function (el) { el.classList.remove('is-hl'); });
        gcodeEl.classList.toggle('has-hl', i >= 0);
        list.querySelectorAll('.is-on').forEach(function (el) { el.classList.remove('is-on'); });
        if (st.view) st.view.focusLabel(i >= 0 ? 'n' + i : null);
        if (i >= 0) {
          var span = st.result.contour_lines[i], rows = gcodeEl.children;
          for (var line = span[0]; line <= span[1]; line++) if (rows[line - 1]) rows[line - 1].classList.add('is-hl');
          var chip = list.querySelector('[data-contour="' + i + '"]');
          if (chip) chip.classList.add('is-on');
          if (from !== 'code' && rows[span[0] - 1]) gcodeEl.scrollTop = Math.max(0, rows[span[0] - 1].offsetTop - 12);
        }
        hudFor(i);
        describe();
      }
      invalidate();
    }

    function style(p, done, m) {
      var c = st.moveContour[m], on = st.hl >= 0 && c === st.hl, off = st.hl >= 0 && c !== st.hl;
      if (p.kind === 'rapid') return [ICE, off ? 0.18 : on ? 0.75 : 0.45, on ? 1.4 : 1.1, st.view.unit * 0.14];
      return [TRACE, off ? 0.28 : 1, on ? 2.8 : 1.7];
    }

    function draw(pen) {
      if (st.path) st.path.draw(pen, Infinity, style);
    }

    // Depth and safe height animate to their new values: only Z changes, so
    // the new geometry is drawn with Z scaled back from where it was.
    function tick(dt) {
      var m = st.morph;
      if (!m) return false;
      m.k += dt / 0.55;
      if (m.k >= 1 || P.reducedMotion) { st.morph = null; st.view.zmap = null; return true; }
      var e = ease(m.k), up = m.safe + (1 - m.safe) * e, down = m.depth + (1 - m.depth) * e;
      st.view.zmap = function (z) { return z >= 0 ? z * up : z * down; };
      return true;
    }

    function hover(pt) {
      if (!st.result || !st.view) return;
      if (!pt) { if (st.from === 'view') setHl(-1); return; }
      var best = -1, bestD = 11;
      for (var i = 0; i < st.outlines.length; i++) {
        var d = st.view.distanceTo(st.outlines[i], pt[0], pt[1]);
        if (d < bestD) { bestD = d; best = i; }
      }
      if (best >= 0) setHl(best, 'view');
      else if (st.from === 'view') setHl(-1);
    }

    function numberLabels(r) {
      if (r.contours.length > 30) return [];
      // Over the top of each contour's plunge, where its cut begins.
      return r.contours.map(function (c, i) {
        return { text: String(i + 1), x: c[0][0], y: c[0][1], z: r.safe_z, cls: 'is-num', key: 'n' + i, ax: -0.5, ay: -1.35 };
      });
    }

    function scene() {
      if (!st.view) return;
      if (st.result) {
        st.view.setScene([tableFor(st.result.bounds)], numberLabels(st.result));
        st.view.focusLabel(st.hl >= 0 ? 'n' + st.hl : null);
        describe();
      } else if (st.error) {
        st.view.clear(st.error, true);
        st.view.describe('Drawing view: ' + st.error);
      }
    }

    function chips(r) {
      var many = r.contours.length > 12;
      list.innerHTML = r.contours.map(function (c, i) {
        var info = r.contour_info[i], span = r.contour_lines[i];
        return '<button type="button" class="chip-btn cnc-chip" data-contour="' + i + '" aria-label="Contour ' + (i + 1) +
          ', ' + kindName(info.kind) + ', G-code lines ' + span[0] + ' to ' + span[1] + '">' + (i + 1) +
          (many ? '' : ' ' + kindName(info.kind)) + '</button>';
      }).join('');
    }

    function show(r, key) {
      var prev = st.result, same = prev && st.key === key && prev.contours.length === r.contours.length;
      st.result = r;
      st.error = null;
      st.key = key;
      st.path = new Path(r.segments, function (p) { return p.len; });
      st.moveContour = r.segments.map(function (s) {
        var spans = r.contour_lines;
        for (var i = 0; i < spans.length; i++) if (s.line >= spans[i][0] && s.line <= spans[i][1]) return i;
        return -1;
      });
      st.outlines = r.contours.map(function (c) { return c.map(function (p) { return [p[0], p[1], -r.depth]; }); });
      if (same && st.view && !P.reducedMotion && (prev.depth !== r.depth || prev.safe_z !== r.safe_z)) {
        st.morph = { k: 0, safe: prev.safe_z / r.safe_z, depth: prev.depth / r.depth };
      }
      var keep = same ? st.hl : -1;
      st.hl = -2;   // forces setHl to redraw the highlight
      codeView(r.gcode);
      chips(r);
      contoursRow.hidden = false;
      actions(true);
      var lines = r.gcode.replace(/\n$/, '').split('\n').length, rt = r.round_trip;
      stats(dl, [['Contours', P.num(r.contours.length)], ['G-code lines', P.num(lines)], ['Feed distance', mm(r.cut_mm)],
        ['Cycle time (est.)', seconds(r.cycle_seconds)],
        ['Round trip', rt.matched + ' of ' + rt.contours, rt.matched === rt.contours ? 'good' : 'bad']]);
      proof.innerHTML = rt.matched === rt.contours
        ? 'Round trip: the visualizer’s parser read the generated G-code back and <b>every vertex of all ' +
          plural(rt.contours, 'contour') + '</b> came out within ' + num(rt.tolerance_mm, 4) + ' mm of the drawing ' +
          '(largest difference ' + num(rt.max_error_mm, 6) + ' mm), at the cutting depth.'
        : 'Round trip: <b class="bad">' + (rt.contours - rt.matched) + ' of ' + plural(rt.contours, 'contour') +
          '</b> did not come back from the G-code within ' + num(rt.tolerance_mm, 4) + ' mm of the drawing.';
      scene();
      setHl(keep, keep >= 0 ? st.from : null);
      if (keep < 0) hudFor(-1);
      invalidate();
    }

    // status: the short text for the status lamp, when it should say more
    // than "Cannot convert".
    function fail(error, status) {
      st.result = null;
      st.path = null;
      st.morph = null;
      st.hl = -1;
      st.error = error.offline ? 'The demo server is unreachable, so no conversion is shown. Reload the page to try again.' : error.message;
      P.failStatus(conv, error, status || 'Cannot convert');
      gcodeEl.innerHTML = '<p class="empty">No G-code was generated.</p>';
      gcodeEl.classList.remove('has-hl');
      dl.innerHTML = '';
      proof.innerHTML = '';
      list.innerHTML = '';
      contoursRow.hidden = true;
      actions(false);
      hud.innerHTML = '';
      if (st.view) { st.view.zmap = null; scene(); }
    }

    // The fields' own limits, checked before asking the server.
    function invalid() {
      var message = null;
      FIELDS.forEach(function (f) {
        var el = f[0], v = Number(el.value), lo = Number(el.min), hi = Number(el.max);
        var bad = el.value.trim() === '' || !isFinite(v) || v < lo || v > hi;
        el.setAttribute('aria-invalid', bad ? 'true' : 'false');
        if (bad && !message) message = 'Use a ' + f[1] + ' from ' + P.num(lo, 1) + ' to ' + P.num(hi, 1) + ' ' + f[2];
      });
      return message;
    }

    // An out-of-range field is not converted, so the last conversion would no
    // longer match the controls: it is taken down, and a request still on
    // its way is ignored.
    function run() {
      var message = invalid();
      if (message) {
        st.seq += 1;
        fail({ message: message + '. The drawing is converted again once the value is in range.' }, message);
        return Promise.resolve(null);
      }
      var body = { feed: Number(feed.value), depth: Number(depth.value), safe_z: Number(safe.value), sample: st.sample };
      var upload = select.value === 'upload' && st.upload;
      if (upload) body.dxf = upload.text;
      var key = upload ? 'upload:' + upload.stamp : 'sample:' + st.sample;
      var mine = ++st.seq;
      P.setStatus(conv, 'loading', 'Converting…');
      return cnc('convert', body).then(function (r) {
        if (mine !== st.seq) return r;
        show(r, key);
        var parts = Object.keys(r.entities).map(function (k) { return plural(r.entities[k], kindName(k)); });
        var from = parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] : parts[0];
        P.setStatus(conv, 'live', plural(r.contours.length, 'contour') + ' from ' + from);
        return r;
      }).catch(function (error) {
        if (mine === st.seq) fail(error);
        throw error;
      });
    }

    function later() {
      clearTimeout(st.debounce);
      st.debounce = setTimeout(function () { run().catch(function () {}); }, 380);
    }

    select.addEventListener('change', function () {
      if (select.value !== 'upload') {
        st.sample = select.value;
        file.value = '';
      }
      dxfBtn.textContent = select.value === 'upload' ? 'Download your DXF' : 'Download sample DXF';
      run().catch(function () {});
    });
    [feed, depth, safe].forEach(function (input) { input.addEventListener('input', later); });
    file.addEventListener('change', function () {
      var f = file.files[0];
      if (!f) return;
      if (f.size > 500000) { P.setStatus(conv, 'error', 'Use a DXF under 500 KB'); file.value = ''; return; }
      f.text().then(function (text) {
        st.upload = { text: text, name: f.name.replace(/\.dxf$/i, ''), file: f.name, stamp: Date.now() };
        var option = select.querySelector('[value="upload"]');
        if (!option) {
          option = document.createElement('option');
          option.value = 'upload';
          select.appendChild(option);
        }
        option.textContent = 'Your file: ' + f.name;
        select.value = 'upload';
        dxfBtn.textContent = 'Download your DXF';
        run().catch(function () {});
      }, function () { P.setStatus(conv, 'error', 'Could not read that file'); });
    });

    list.addEventListener('mouseover', function (e) {
      var b = e.target.closest('[data-contour]');
      if (b) setHl(Number(b.dataset.contour), 'chip');
    });
    list.addEventListener('mouseleave', function () {
      if (st.from === 'chip' && !list.contains(document.activeElement)) setHl(-1);
    });
    list.addEventListener('focusin', function (e) {
      var b = e.target.closest('[data-contour]');
      if (b) setHl(Number(b.dataset.contour), 'chip');
    });
    list.addEventListener('focusout', function (e) {
      if (!list.contains(e.relatedTarget) && st.from === 'chip') setHl(-1);
    });
    list.addEventListener('click', function (e) {
      var b = e.target.closest('[data-contour]');
      if (b) setHl(Number(b.dataset.contour), 'chip');
    });
    function fromCode(e) {
      var row = e.target.closest('.code-line');
      if (!row || !st.result) return;
      var i = contourOfLine(Number(row.dataset.line));
      if (i !== st.hl || st.from !== 'code') setHl(i, 'code');
    }
    gcodeEl.addEventListener('mouseover', fromCode);
    gcodeEl.addEventListener('click', fromCode);
    gcodeEl.addEventListener('mouseleave', function () { if (st.from === 'code') setHl(-1); });

    conv.querySelectorAll('[data-download]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (b.dataset.download === 'gcode') {
          if (st.result) P.download(st.result.gcode, name() + '.nc', 'text/plain');
          return;
        }
        if (uploaded()) { P.download(st.upload.text, st.upload.name + '.dxf', 'application/dxf'); return; }
        fetch(P.api + '/api/cnc/sample/' + encodeURIComponent(st.sample), { cache: 'no-store' }).then(function (r) {
          if (!r.ok) throw new Error('status ' + r.status);
          return r.text();
        }).then(function (text) {
          P.download(text, st.sample + '.dxf', 'application/dxf');
        }).catch(function () { P.setStatus(conv, 'error', 'Download failed: the server is unreachable'); });
      });
    });
    q('[data-send]').addEventListener('click', function () {
      if (st.result && P.openInVisualizer) P.openInVisualizer(st.result.gcode, 'From the converter: ' + title());
    });

    P.onVisible(conv, function () {
      st.view = new MachineView(q('[data-view]'), { draw: draw, tick: tick, hover: hover, click: hover, margin: chrome(hud) });
      if (!st.result && !st.error) st.view.message('Loading the drawing…');
      scene();
    });

    actions(false);
    P.shared('cnc:convert:mounting-plate', run).then(function (r) {
      P.board('converter', plural(r.contours.length, 'contour') + ', ' + P.num(r.gcode.replace(/\n$/, '').split('\n').length) + ' lines of G-code');
    }).catch(function () { P.board('converter', 'Server unreachable', 'error'); });
  })();

  /* ── 3. Optimizer ──────────────────────────────────────────────────── */

  var opt = document.querySelector('[data-demo="optimizer"]');
  if (opt) (function () {
    var q = function (s) { return opt.querySelector(s); };
    var layout = q('[data-layout]'), algos = q('[data-algorithms]'), dl = q('[data-stats]'), routeEl = q('[data-route]');
    var raceRow = q('[data-race-row]'), raceBtn = q('[data-race]');
    var lane = {
      before: { name: q('[data-lane-name="before"]'), count: q('[data-count="before"]'), note: q('[data-lane-note="before"]') },
      after: { name: q('[data-lane-name="after"]'), count: q('[data-count="after"]'), note: q('[data-lane-note="after"]') },
    };
    var RACE_SECONDS = 7;   // how long the longer route takes to play
    var st = {
      result: null, chosen: null, seed: 7, seq: 0, view: null, A: null, B: null, wide: null, speed: 1,
      race: { t: 0, on: false, shown: false }, pending: !P.reducedMotion, error: null,
    };

    function invalidate() { if (st.view) st.view.invalidate(); }
    function route() { return st.result.routes[st.chosen]; }

    // The two copies of the layout stand side by side on a wide view and one
    // behind the other on a narrow one. Each scale is drawn once, on the
    // outside: the copies share it.
    function build() {
      if (!st.result || !st.view) return;
      var r = st.result, b = r.bounds, W = b.x[1] - b.x[0], H = b.y[1] - b.y[0];
      var wide = st.view.aspect() >= 1.15, gap = Math.max(W, H) * (wide ? 0.2 : 0.3), A, B;
      st.wide = wide;
      if (wide) {
        A = { dx: -gap / 2 - b.x[1], dy: -(b.y[0] + b.y[1]) / 2 };
        B = { dx: gap / 2 - b.x[0], dy: A.dy };
      } else {
        A = { dx: -(b.x[0] + b.x[1]) / 2, dy: gap / 2 - b.y[0] };
        B = { dx: A.dx, dy: -gap / 2 - b.y[1] };
      }
      var pace = function (p) { return p.len; };
      st.A = new Path(r.before, pace, A.dx, A.dy);
      st.B = new Path(route().segments, pace, B.dx, B.dy);
      var tA = tableFor(b, A.dx, A.dy), tB = tableFor(b, B.dx, B.dy);
      tA.zRuler = false;
      if (wide) { tB.yLabels = false; tA.xName = false; } else tA.xLabels = false;
      var labels = starts(st.A, null).concat(starts(st.B, route().order));
      labels.push({ text: 'Original order', x: (tA.x0 + tA.x1) / 2 + A.dx, y: tA.y1 + A.dy + tA.step * 0.95, z: 0, cls: 'is-name' });
      labels.push({ text: route().label, x: (tB.x0 + tB.x1) / 2 + B.dx, y: tB.y1 + B.dy + tB.step * 0.95, z: 0, cls: 'is-name' });
      st.view.setScene([tA, tB], labels);
    }

    // Each contour's number where its cut begins, at the top of the plunge.
    function starts(path, order) {
      var out = [], n = 0;
      if (st.result.contour_count > 30) return out;
      path.moves.forEach(function (m) {
        var s = m.seg;
        if (s.kind !== 'cut' || !(s.z[1] < s.z[0]) || s.points.length !== 2) return;
        var p = m.parts[0].pts[0];
        out.push({ text: String(order ? order[n] : n + 1), x: p[0], y: p[1], z: p[2], cls: 'is-num', ax: -0.5, ay: -1.4 });
        n += 1;
      });
      return out;
    }

    // Travel across the table is what is compared, so it is the bright
    // line; cuts and the vertical moves at each contour stay in the back.
    function style(p, done) {
      var unit = st.view.unit;
      if (p.kind === 'rapid' && p.xy > 1e-9) return done ? [TRACE, 0.95, 1.9] : [TRACE, 0.15, 1.2];
      if (p.kind === 'rapid') return done ? [DIM, 0.42, 1, unit * 0.12] : [DIM, 0.14, 1, unit * 0.12];
      return done ? [ICE, 0.42, 1.2] : [ICE, 0.13, 1];
    }

    function draw(pen, view) {
      if (!st.A) return;
      var t = st.race.on ? st.race.t : Infinity;
      st.A.draw(pen, t, style);
      st.B.draw(pen, t, style);
      if (st.race.on || st.race.shown) {
        drawTool(pen, st.A.position(Math.min(st.race.t, st.A.duration)), view.unit, true);
        drawTool(pen, st.B.position(Math.min(st.race.t, st.B.duration)), view.unit, true);
      }
    }

    // The counters show each route's travel so far, as a share of the
    // backend's total for it, so they stop exactly on the measured figure.
    function counters() {
      var r = st.result, t = st.race.on ? st.race.t : Infinity;
      var fa = st.A && st.A.xyTotal ? Math.min(1, st.A.travelAt(t) / st.A.xyTotal) : 1;
      var fb = st.B && st.B.xyTotal ? Math.min(1, st.B.travelAt(t) / st.B.xyTotal) : 1;
      lane.before.count.textContent = mm(fa >= 1 ? r.before_mm : r.before_mm * fa);
      lane.after.count.textContent = mm(fb >= 1 ? route().rapid_mm : route().rapid_mm * fb);
      var doneA = !st.race.on || st.race.t >= st.A.duration, doneB = !st.race.on || st.race.t >= st.B.duration;
      lane.before.note.textContent = note(doneA, doneB);
      lane.after.note.textContent = note(doneB, doneA);
    }

    function note(done, otherDone) {
      if (!st.race.on) return 'of rapid travel';
      return done ? (otherDone ? 'of rapid travel' : 'of rapid travel, finished first') : 'of rapid travel so far';
    }

    function tick(dt) {
      if (st.result && st.view && st.wide !== null && (st.view.aspect() >= 1.15) !== st.wide) build();
      if (!st.race.on) return false;
      st.race.t += dt * st.speed;
      var end = Math.max(st.A.duration, st.B.duration);
      if (st.race.t >= end) {
        st.race.t = end;
        finish();
        return false;
      }
      counters();
      return true;
    }

    function startRace() {
      if (!st.A) return;
      st.speed = Math.max(st.A.duration, st.B.duration) / RACE_SECONDS;
      st.race = { t: 0, on: !P.reducedMotion, shown: true };
      if (P.reducedMotion) { finish(); return; }
      raceBtn.textContent = 'Skip to the end';
      counters();
      invalidate();
    }

    function finish() {
      st.race.on = false;
      st.race.t = st.A ? Math.max(st.A.duration, st.B.duration) : 0;
      raceBtn.textContent = 'Run both routes';
      counters();
      invalidate();
    }

    function maybeRace() {
      if (st.pending && st.A && st.view && st.view.visible) {
        st.pending = false;
        startRace();
      }
    }

    function describe() {
      if (!st.view || !st.result) return;
      var r = st.result, rt = route();
      st.view.describe('Two copies of the layout in 3D. Original order: ' + mm(r.before_mm) + ' of rapid travel. ' +
        rt.label + ': ' + mm(rt.rapid_mm) + ', ' + P.num(rt.saved_pct, 1) + '% less' +
        (rt.kept_original ? ', because the original order was kept.' : '.'));
    }

    function choose(name, race) {
      st.chosen = name;
      var picked = algos.querySelector('[data-algo="' + name + '"]');
      P.pressed(algos, '[data-algo]', picked);
      // One stop in the tab order for the group; the arrow keys move within it.
      algos.querySelectorAll('[data-algo]').forEach(function (b) { b.tabIndex = b === picked ? 0 : -1; });
      var r = st.result, rt = route();
      if (st.race.on) finish();
      st.race = { t: 0, on: false, shown: false };
      raceBtn.textContent = 'Run both routes';
      build();
      lane.after.name.textContent = rt.label;
      counters();
      stats(dl, [
        ['Less rapid travel', P.num(rt.saved_pct, 1) + '%'],
        ['Travel saved', mm(rt.saved_mm)],
        ['Cycle time (est.)', seconds(rt.cycle_seconds) + '<small>from ' + seconds(r.before_seconds) + '</small>'],
        ['Cuts unchanged', rt.cuts_unchanged
          ? P.num(r.feed_moves) + ' of ' + P.num(r.feed_moves) + '<small>feed moves identical, ' + mm(r.cut_mm) + ' of cutting</small>'
          : 'No<small>a feed move changed</small>', rt.cuts_unchanged ? 'good' : 'bad'],
      ]);
      routeEl.textContent = 'Visiting order: ' + rt.order.join(', ') + '.' + (rt.kept_original
        ? ' ' + rt.label + ' would travel ' + mm(rt.tried_mm) + ', more than the original ' + mm(r.before_mm) + ', so the original order is kept.'
        : '') + ' Cycle times assume ' + P.num(r.feed) + ' mm/min cutting and ' + P.num(r.rapid_mm_per_min) + ' mm/min rapids.';
      describe();
      if (race) { st.pending = !P.reducedMotion; maybeRace(); }
      invalidate();
    }

    function show(r) {
      st.result = r;
      st.error = null;
      // Every route as short as the shortest is marked: 2-opt that finds no
      // improvement ties with nearest neighbor, and neither is longer.
      var best = r.routes[r.algorithm].rapid_mm;
      algos.innerHTML = ['nearest', 'x-sort', 'two-opt'].map(function (name) {
        var rt = r.routes[name];
        return '<button type="button" role="radio" aria-checked="false" data-algo="' + name + '">' + P.esc(rt.label) +
          '<small>' + (rt.kept_original ? 'original kept' : P.num(rt.saved_pct, 0) + '% less travel') +
          (rt.rapid_mm <= best + 1e-6 ? ', shortest' : '') + '</small></button>';
      }).join('');
      raceRow.hidden = false;
      raceBtn.disabled = false;
      actions(true);
      choose(r.algorithm, true);
    }

    // Downloading or handing over a route needs one.
    function actions(on) {
      q('[data-download]').disabled = !on;
      q('[data-send]').disabled = !on;
    }

    function fail(error) {
      st.result = null;
      st.A = st.B = null;
      st.race = { t: 0, on: false, shown: false };
      st.error = error.offline ? 'The demo server is unreachable, so no routes are shown. Reload the page to try again.' : error.message;
      P.failStatus(opt, error, 'Cannot optimize');
      raceRow.hidden = true;
      raceBtn.disabled = true;
      raceBtn.textContent = 'Run both routes';
      actions(false);
      dl.innerHTML = '';
      routeEl.textContent = '';
      algos.innerHTML = '';
      if (st.view) { st.view.clear(st.error, true); st.view.describe('Route view: ' + st.error); }
    }

    function body() {
      return layout.value === 'random'
        ? { layout: 'random', seed: st.seed, count: 14, algorithm: 'all' }
        : { sample: layout.value, algorithm: 'all' };
    }

    function run() {
      var mine = ++st.seq;
      P.setStatus(opt, 'loading', 'Optimizing…');
      return cnc('optimize', body()).then(function (r) {
        if (mine !== st.seq) return r;
        show(r);
        P.setStatus(opt, 'live', plural(r.contour_count, 'contour') + ', 3 algorithms');
        return r;
      }).catch(function (error) {
        if (mine === st.seq) fail(error);
        throw error;
      });
    }

    function currentGcode() {
      var b = body();
      b.algorithm = st.chosen || 'two-opt';
      return cnc('optimize', b).then(function (r) { return r.gcode; });
    }

    P.radioKeys(algos);
    algos.addEventListener('click', function (e) {
      var b = e.target.closest('[data-algo]');
      if (b && st.result) choose(b.getAttribute('data-algo'), false);
    });
    layout.addEventListener('change', function () { run().catch(function () {}); });
    q('[data-shuffle]').addEventListener('click', function () {
      st.seed = Math.floor(Math.random() * 1000000);
      layout.value = 'random';
      run().catch(function () {});
    });
    raceBtn.addEventListener('click', function () { if (st.race.on) finish(); else startRace(); });
    q('[data-download]').addEventListener('click', function () {
      if (!st.result) return;
      currentGcode().then(function (code) {
        P.download(code, 'optimized-' + (st.chosen || 'route') + '.nc', 'text/plain');
      }).catch(function (error) { P.failStatus(opt, error, 'Download failed'); });
    });
    q('[data-send]').addEventListener('click', function () {
      if (!st.result) return;
      var label = route().label;
      currentGcode().then(function (code) {
        if (P.openInVisualizer) P.openInVisualizer(code, 'From the optimizer: ' + label);
      }).catch(function (error) { P.failStatus(opt, error, 'Cannot open it'); });
    });

    P.onVisible(opt, function () {
      st.view = new MachineView(q('[data-view]'), {
        draw: draw, tick: tick, home: { az: -Math.PI / 2, el: 0.98 },
        margin: function () { return [12, 12, 52, 12]; },
        visible: function (on) { if (on) maybeRace(); },
      });
      if (st.result) { build(); describe(); maybeRace(); }
      else if (st.error) { st.view.clear(st.error, true); st.view.describe('Route view: ' + st.error); }
      else st.view.message('Loading the layout…');
    });

    actions(false);
    P.shared('cnc:optimize:scattered', run).then(function (r) {
      P.board('optimizer', P.num(r.routes[r.algorithm].saved_pct, 0) + '% less rapid travel');
    }).catch(function () { P.board('optimizer', 'Server unreachable', 'error'); });
  })();
})();
