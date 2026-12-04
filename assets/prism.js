/* Prism: a WorldLine run drawn as a space-time diagram.

   Every process is a line through time (its world line). A message is a
   straight segment from the sender at the moment it was sent to the receiver
   at the moment it arrived, so causality is something you can see: nothing
   can influence a process except along those segments.

   Two views of the same geometry:
   - "tunnel": the nodes sit on a ring in the plane of the present and the past
     recedes behind them. Looking down the time axis shows the cluster as it is
     now, with its history as depth.
   - "diagram": the ring unrolls into parallel lanes with time running left to
     right, the way these diagrams are drawn in papers. The whole run is
     visible at once and a cursor marks the present.

   The input is the JSON produced by worldline.api.encode_run. */
(function () {
  'use strict';
  var P = window.Portfolio;
  if (!P || !P.Stage) return;

  var ICE = [0.78, 0.83, 1.0];
  var WARM = [1.0, 0.95, 0.84];
  var WHITE = [0.94, 0.96, 1.0];
  var AMBER = [1.0, 0.647, 0.239];
  var RED = [1.0, 0.275, 0.392];
  var GREEN = [0.306, 0.902, 0.627];

  // How each kind of message is drawn: color, opacity, width in CSS pixels.
  var MESSAGE_STYLE = {
    AppendEntries: [ICE, 0.36, 1.15],
    AppendReply: [ICE, 0.15, 0.9],
    RequestVote: [AMBER, 0.95, 1.5],
    Vote: [AMBER, 0.6, 1.3],
    ClientRequest: [WHITE, 0.55, 1.1],
    ClientReply: [WHITE, 0.4, 1.0],
  };
  var OTHER_MESSAGE = [ICE, 0.3, 1.0];

  var FOLLOWER = 0, CANDIDATE = 1, LEADER = 2, DOWN = 3, CLIENT = 4;
  var LINE_STYLE = [
    [ICE, 0.46, 1.5],     // follower
    [AMBER, 0.95, 2.1],   // candidate
    [WARM, 1.0, 2.8],     // leader
    [ICE, 0.13, 1.0],     // down
    [ICE, 0.16, 1.0],     // client
  ];
  var STATE_NAME = ['follower', 'candidate', 'leader', 'down', 'client'];

  var SENT = 0, DROPPED = 1, CUT = 2, DEAD = 3;

  function lowerBound(items, key, t) {
    var lo = 0, hi = items.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (items[mid][key] < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  function mix(a, b, t) { return a + (b - a) * t; }
  function ease(t) { return t < 0 ? 0 : t > 1 ? 1 : t * t * (3 - 2 * t); }

  /* ── Model: one run, in the shape the renderer wants ─────────────────── */

  function Model() { this.clear(); }

  Model.prototype.clear = function () {
    this.procs = [];
    this.slot = {};        // process id -> index among nodes then clients
    this.nodes = 0;
    this.labels = [];
    this.roleNames = [];
    this.messages = [];    // {id, s, a, from, to, style, fate}; times in ms, sorted by s
    this.states = [];      // per slot: [{t, state, term}], sorted by t
    this.net = [{ t: -1e9, group: null, cuts: {}, loss: 0 }];
    this.marks = [];       // {t, slot, kind}, sorted by t
    this.notes = [];       // {t, slot, text}
    this.acks = {};        // "client slot:arrival in us" of every reply that acknowledged an operation
    this.violation = null;
    this.endMs = 0;
    this.durationMs = 0;
    this.maxFlight = 1;
    this.stats = {};
    this.summary = {};
  };

  Model.prototype._procs = function (procs) {
    var self = this;
    var nodes = procs.filter(function (p) { return p.kind === 'node'; });
    var clients = procs.filter(function (p) { return p.kind !== 'node'; });
    this.procs = nodes.concat(clients);
    this.nodes = nodes.length;
    this.slot = {};
    this.procs.forEach(function (p, i) {
      self.slot[p.id] = i;
      if (!self.states[i]) self.states[i] = [{ t: -1e9, state: p.kind === 'node' ? FOLLOWER : CLIENT, term: 0 }];
    });
  };

  /* Load an encoded run. With fromUs > 0 the run is a continuation: everything
     at or after that time replaces what was held before. */
  Model.prototype.load = function (run, fromUs) {
    var self = this;
    var from = (fromUs || 0) / 1000;
    if (!fromUs) this.clear();
    this._procs(run.procs || []);
    this.labels = run.labels || this.labels;
    this.roleNames = run.role_names || this.roleNames;
    this.endMs = run.end_us / 1000;
    this.durationMs = run.duration_us / 1000;
    this.violation = run.violation || null;
    this.stats = run.stats || {};
    this.summary = run.summary || {};

    function cut(list, key) { list.length = lowerBound(list, key, from); }
    if (fromUs) {
      var incoming = {};
      (run.messages || []).forEach(function (m) { incoming[m[0]] = true; });
      this.messages = this.messages.filter(function (m) { return m.s < from && !incoming[m.id]; });
      this.states.forEach(function (list) { cut(list, 't'); });
      cut(this.net, 't'); cut(this.marks, 't'); cut(this.notes, 't');
    }

    (run.messages || []).forEach(function (m) {
      var s = m[1] / 1000, a = m[2] < 0 ? -1 : m[2] / 1000;
      if (a >= 0 && a - s > self.maxFlight) self.maxFlight = a - s;
      var label = self.labels[m[5]];
      self.messages.push({
        id: m[0], s: s, a: a, from: self.slot[m[3]], to: self.slot[m[4]],
        style: MESSAGE_STYLE[label] || OTHER_MESSAGE, fate: m[7], au: m[2], label: label,
      });
    });
    this.messages.sort(function (x, y) { return x.s - y.s || x.id - y.id; });

    // Role changes and crashes together decide how each world line is drawn.
    var changes = [];
    (run.roles || []).forEach(function (r) {
      var name = self.roleNames[r[2]];
      var state = name === 'leader' ? LEADER : name === 'candidate' ? CANDIDATE : FOLLOWER;
      changes.push({ t: r[0] / 1000, slot: self.slot[r[1]], state: state, term: r[3], order: 1 });
    });
    (run.lifecycle || []).forEach(function (l) {
      var t = l[0] / 1000, slot = self.slot[l[1]];
      changes.push({ t: t, slot: slot, state: l[2] ? FOLLOWER : DOWN, term: -1, order: 0 });
      self.marks.push({ t: t, slot: slot, kind: l[2] ? 'restart' : 'crash' });
    });
    changes.sort(function (x, y) { return x.t - y.t || x.order - y.order; });
    changes.forEach(function (c) {
      var list = self.states[c.slot];
      if (!list) return;
      var last = list[list.length - 1];
      var term = c.term < 0 ? last.term : c.term;
      // A client's line never changes; a role reported for it is ignored.
      if (last.state === CLIENT) return;
      list.push({ t: c.t, state: c.state, term: term });
    });

    (run.network || []).forEach(function (n) {
      var prev = self.net[self.net.length - 1];
      var next = { t: n[0] / 1000, group: prev.group, cuts: prev.cuts, loss: prev.loss };
      if (n[1] === 'partition') {
        next.group = {};
        n[2].forEach(function (members, g) { members.forEach(function (pid) { next.group[pid] = g; }); });
      } else if (n[1] === 'heal') { next.group = null; next.cuts = {}; }
      else if (n[1] === 'cut' || n[1] === 'mend') {
        next.cuts = Object.assign({}, prev.cuts);
        var key = Math.min(n[2], n[3]) + ':' + Math.max(n[2], n[3]);
        if (n[1] === 'cut') next.cuts[key] = true; else delete next.cuts[key];
      } else if (n[1] === 'netcfg') { next.loss = n[2]; }
      self.net.push(next);
    });

    (run.commits || []).forEach(function (c) { self.marks.push({ t: c[0] / 1000, slot: self.slot[c[1]], kind: 'commit' }); });
    (run.votes || []).forEach(function (v) { self.marks.push({ t: v[0] / 1000, slot: self.slot[v[1]], kind: 'vote' }); });
    (run.ops || []).forEach(function (op) {
      if (op[6] < 0 || op[6] / 1000 < from) return;
      var slot = self.slot[op[1]];
      self.marks.push({ t: op[6] / 1000, slot: slot, kind: op[7] === 'ok' ? 'ack' : 'timeout', write: op[2] !== 'get' });
      // The reply that completed an operation arrives at exactly this instant.
      if (op[7] === 'ok') self.acks[slot + ':' + op[6]] = true;
    });
    this.marks.sort(function (x, y) { return x.t - y.t; });
    (run.notes || []).forEach(function (n) { self.notes.push({ t: n[0] / 1000, slot: self.slot[n[1]], text: n[2] }); });
  };

  Model.prototype.stateAt = function (slot, t) {
    var list = this.states[slot];
    if (!list) return null;
    var i = lowerBound(list, 't', t + 1e-9) - 1;
    return list[i < 0 ? 0 : i];
  };

  Model.prototype.netAt = function (t) {
    var i = lowerBound(this.net, 't', t + 1e-9) - 1;
    return this.net[i < 0 ? 0 : i];
  };

  Model.prototype.blocked = function (net, a, b) {
    var pa = this.procs[a].id, pb = this.procs[b].id;
    if (net.cuts[Math.min(pa, pb) + ':' + Math.max(pa, pb)]) return true;
    if (net.group) {
      var ga = net.group[pa], gb = net.group[pb];
      return ga !== undefined && gb !== undefined && ga !== gb;
    }
    return false;
  };

  /* Who leads at time t: the running leader with the highest term, or -1. */
  Model.prototype.leaderAt = function (t) {
    var best = -1, bestTerm = -1;
    for (var i = 0; i < this.nodes; i++) {
      var s = this.stateAt(i, t);
      if (s && s.state === LEADER && s.term > bestTerm) { best = i; bestTerm = s.term; }
    }
    return best;
  };

  /* ── Prism ───────────────────────────────────────────────────────────── */

  function Prism(canvas, options) {
    options = options || {};
    this.stage = new P.Stage(canvas, { maxDpr: options.maxDpr || 2, maxPixels: options.maxPixels });
    this.ok = this.stage.ok;
    this.model = new Model();
    this.now = 0;                         // the present, in virtual ms
    this.view = options.view === 'diagram' ? 1 : 0;   // 0 tunnel, 1 diagram
    this.blend = this.view;               // animated towards this.view
    this.zPerMs = options.zPerMs || 0.0085;
    this.historyMs = options.historyMs || 3600;
    this.axis = options.axis || [0.5, 0.5];   // where the time axis meets the screen (fractions)
    this.ringScale = options.ringScale || 1;
    this.parallax = [0, 0];
    this.window = [0, 3000];              // the diagram's time range, ms
    this.padLeft = options.padLeft || 0.25;   // room left of the diagram's time range, in world units (the range is 6)
    this.focus = null;                    // process ids the failure flare marks; defaults to evidence.nodes
    this.labels = options.labels || null; // element that receives one button per node
    this.onNode = options.onNode || null;
    this.buttons = [];
    this.pulse = 0;
    this.stage.exposure = 1.45;
    this.stage.glowNear = 1.15;
    this.stage.glowFar = 1.05;
    this._nodeXY = [];
  }

  Prism.prototype.load = function (run, fromUs) {
    this.model.load(run, fromUs);
    this._syncButtons();
  };

  Prism.prototype.setView = function (name) { this.view = name === 'diagram' ? 1 : 0; };

  /* Fit the diagram to a time range (ms). */
  Prism.prototype.frameRange = function (t0, t1) { this.window = [t0, Math.max(t0 + 1, t1)]; };

  Prism.prototype._syncButtons = function () {
    var self = this, model = this.model;
    if (!this.labels) return;
    while (this.buttons.length < model.nodes) {
      (function (index) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'node';
        button.appendChild(document.createElement('span'));
        button.addEventListener('click', function () {
          if (self.onNode) self.onNode(self.model.procs[index].id, self.buttons[index].getAttribute('data-state'));
        });
        self.labels.appendChild(button);
        self.buttons.push(button);
      })(this.buttons.length);
    }
    while (this.buttons.length > model.nodes) this.labels.removeChild(this.buttons.pop());
  };

  /* Position of a slot in the plane across time, blended between the two layouts. */
  Prism.prototype._layout = function () {
    var model = this.model, n = Math.max(1, model.nodes), total = model.procs.length || n;
    var k = ease(this.blend), out = this._nodeXY;
    var ring = this._ring || (this._ring = []), laneY = this._laneY || (this._laneY = []);
    out.length = ring.length = laneY.length = total;
    var clients = total - n;
    var lanes = n + clients;
    for (var i = 0; i < total; i++) {
      // Ring: n1 at the top, then clockwise. A client has no place of its own
      // on the ring; in the tunnel it is drawn just outside whichever node it
      // is talking to (see _clientEnd).
      var angle = Math.PI / 2 - i * 2 * Math.PI / n;
      ring[i] = i < n ? [Math.cos(angle) * this.ringScale, Math.sin(angle) * this.ringScale] : [0, 0];
      // Lanes: clients on the outside, nodes in the middle, top to bottom.
      var lane = i < n ? i + Math.ceil(clients / 2) : (i - n) % 2 === 0 ? Math.floor((i - n) / 2) : lanes - 1 - Math.floor((i - n) / 2);
      laneY[i] = (lanes - 1) / 2 - lane;
      out[i] = [mix(ring[i][0], 0, k), mix(ring[i][1], laneY[i], k)];
    }
    this._lanes = lanes;
    return out;
  };

  /* Where a client's end of a message is drawn, given the node at the other end. */
  Prism.prototype._clientEnd = function (client, node, k, into) {
    var r = this._ring[node];
    into[0] = mix(r[0] * 1.3, 0, k);
    into[1] = mix(r[1] * 1.3, this._laneY[client], k);
    return into;
  };

  Prism.prototype._camera = function () {
    var stage = this.stage, k = ease(this.blend);
    var aspect = stage.width / stage.height;
    var tunnel = this._vpTunnel || (this._vpTunnel = new Float32Array(16));
    var diagram = this._vpDiagram || (this._vpDiagram = new Float32Array(16));
    var distance = 3.57;
    if (k < 1) {
      // The eye drifts a little on its own so depth reads without a mouse.
      var sway = P.reducedMotion ? 0 : 1;
      var ex = this.parallax[0] * 0.24 + sway * 0.11 * Math.sin(this.pulse * 0.23);
      var ey = this.parallax[1] * 0.17 + sway * 0.07 * Math.sin(this.pulse * 0.17 + 1.3);
      stage.camera({ eye: [ex, ey, distance], target: [0, 0, -9] }, { fov: 0.9, near: 0.05, far: 400 });
      tunnel.set(stage.viewProj);
    }
    if (k > 0) {
      var halfY = (this._lanes - 1) / 2 + 0.9;
      stage.camera(
        { eye: [-50, 0, 0], target: [0, 0, 0] },
        { left: -3 - this.padLeft, right: 3.25, bottom: -halfY, top: halfY, near: 0.1, far: 200 }
      );
      diagram.set(stage.viewProj);
    }
    for (var i = 0; i < 16; i++) stage.viewProj[i] = k <= 0 ? tunnel[i] : k >= 1 ? diagram[i] : mix(tunnel[i], diagram[i], k);
    stage.atten = mix(distance, 1, k);
    stage.shift[0] = mix(this.axis[0] * 2 - 1, 0, k);
    stage.shift[1] = mix(1 - this.axis[1] * 2, 0, k);
    stage.spot = [mix(this.axis[0], 0.5, k), mix(1 - this.axis[1], 0.5, k), mix(this.spotRadius || 10, 10, k), this.spotFloor == null ? 1 : this.spotFloor];
    // Narrow canvases get a smaller ring so the clients stay in view.
    this.ringScale = Math.min(1, aspect / 0.84) * (this.baseScale || 1);
  };

  /* Build this frame's geometry and draw it. dt is real seconds since the last frame. */
  Prism.prototype.render = function (dt) {
    var stage = this.stage;
    if (!stage.ok || stage.lost) return;
    stage.resize();
    this.pulse += dt || 0;
    var speed = P.reducedMotion ? 1000 : 2.6;
    if (this.blend !== this.view) {
      var step = (dt || 0.016) * speed;
      this.blend = this.view > this.blend ? Math.min(this.view, this.blend + step) : Math.max(this.view, this.blend - step);
    }
    this._camera();
    var xy = this._layout();
    var model = this.model, lines = stage.lines, sprites = stage.sprites;
    lines.reset(); sprites.reset();

    var now = this.now, k = ease(this.blend), tunnel = this.blend < 0.5;
    var zT = this.zPerMs, history = this.historyMs;
    var w0 = this.window[0], w1 = this.window[1], mid = (w0 + w1) / 2, zD = 6 / (w1 - w0);
    var tau = history * 0.36;
    // Visible time range and what happens to the future.
    var from = tunnel ? now - history : w0 - (w1 - w0) * 0.05;
    var to = tunnel ? now : w1 + (w1 - w0) * 0.05;
    var ghost = 0.2;

    function z(t) { return mix((t - now) * zT, (t - mid) * zD, k); }
    function fade(t) {
      if (tunnel) { var age = now - t; return age <= 0 ? 1 : Math.exp(-age / tau); }
      return t <= now ? 1 : ghost;
    }

    var procs = model.procs.length, i, j;

    // World lines, cut where the role changes and into short pieces so the
    // fade with age is smooth in perspective.
    var piece = tunnel ? history / 14 : (w1 - w0);
    var nodes = model.nodes, endA = [0, 0], endB = [0, 0];
    for (i = 0; i < procs; i++) {
      if (tunnel && i >= nodes) continue;   // clients have lanes in the diagram only
      var list = model.states[i], p = xy[i];
      var index = Math.max(0, lowerBound(list, 't', from) - 1);
      for (; index < list.length; index++) {
        var start = Math.max(list[index].t, from);
        var end = Math.min(index + 1 < list.length ? list[index + 1].t : 1e12, to);
        if (start >= to) break;
        if (end <= start) continue;
        var style = LINE_STYLE[list[index].state], rgb = style[0];
        var dashed = list[index].state === DOWN;
        for (var a = start; a < end; a += piece) {
          var b = Math.min(end, a + piece);
          if (!tunnel && a < now && b > now) {   // split at the cursor so the future is ghosted
            lines.add(p[0], p[1], z(a), p[0], p[1], z(now), rgb[0], rgb[1], rgb[2], style[1], style[1], style[2]);
            a = now + 1e-6;
          }
          if (dashed && tunnel) {
            for (var da = a; da < b; da += 70) {
              var db = Math.min(b, da + 34);
              lines.add(p[0], p[1], z(da), p[0], p[1], z(db), rgb[0], rgb[1], rgb[2], style[1] * fade(da), style[1] * fade(db), style[2]);
            }
          } else {
            lines.add(p[0], p[1], z(a), p[0], p[1], z(b), rgb[0], rgb[1], rgb[2], style[1] * fade(a), style[1] * fade(b), style[2]);
          }
        }
      }
    }

    // Time ribs: the outline of the ring every quarter second of simulated
    // time, a little stronger on the whole second. They are the tunnel's ruler.
    if (tunnel && model.nodes > 2) {
      var ribEvery = 250;
      for (var rt = Math.ceil(from / ribEvery) * ribEvery; rt <= now; rt += ribEvery) {
        var whole = Math.round(rt / ribEvery) % 4 === 0;
        var ra = (whole ? 0.2 : 0.085) * fade(rt) * (1 - k), rz = z(rt);
        for (i = 0; i < model.nodes; i++) {
          var r0 = xy[i], r1 = xy[(i + 1) % model.nodes];
          lines.add(r0[0], r0[1], rz, r1[0], r1[1], rz, ICE[0], ICE[1], ICE[2], ra, ra, 1);
        }
      }
    }

    // Messages.
    var messages = model.messages;
    var first = lowerBound(messages, 's', from - model.maxFlight);
    for (i = first; i < messages.length; i++) {
      var m = messages[i];
      if (m.s > to) break;
      if (m.from === undefined || m.to === undefined) continue;
      var ms = m.style, c = ms[0];
      var pa = m.from < nodes ? xy[m.from] : this._clientEnd(m.from, m.to, k, endA);
      var pb = m.to < nodes ? xy[m.to] : this._clientEnd(m.to, m.from, k, endB);
      if (m.a < 0) {
        // Never left: a short stub towards the receiver, ending in an amber mark.
        if (tunnel && m.s > now) continue;
        var f0 = fade(m.s), sx = mix(pa[0], pb[0], 0.16), sy = mix(pa[1], pb[1], 0.16);
        lines.add(pa[0], pa[1], z(m.s), sx, sy, z(m.s), c[0], c[1], c[2], ms[1] * f0, ms[1] * f0 * 0.5, ms[2]);
        sprites.add(sx, sy, z(m.s), AMBER[0], AMBER[1], AMBER[2], 0.9 * f0, 3.4, 2);
        continue;
      }
      if (m.a < from) continue;
      var endT = m.a, ex = pb[0], ey = pb[1], flying = false;
      if (tunnel && now < m.a) {
        if (now <= m.s) continue;
        var part = (now - m.s) / (m.a - m.s);
        endT = now; ex = mix(pa[0], pb[0], part); ey = mix(pa[1], pb[1], part); flying = true;
      }
      var fa = fade(m.s), fb = fade(endT), alpha = ms[1];
      if (m.fate !== SENT) alpha *= 0.55;
      lines.add(pa[0], pa[1], z(m.s), ex, ey, z(endT), c[0], c[1], c[2], alpha * fa, alpha * fb, ms[2]);
      if (flying) {
        // A message in flight: a bright head with a short tail behind it.
        var tail = Math.max(0, part - 0.3);
        lines.add(mix(pa[0], pb[0], tail), mix(pa[1], pb[1], tail), z(mix(m.s, m.a, tail)), ex, ey, z(endT),
          c[0], c[1], c[2], 0, Math.min(1, ms[1] * 2.2), ms[2] * 1.7);
        sprites.add(ex, ey, z(endT), c[0], c[1], c[2], Math.min(1, ms[1] * 2.8), 3.8, 0);
      } else if (m.fate === SENT && tunnel) {
        // Its arrival is an event on the receiver's world line. A reply that
        // acknowledged a client's operation ends in green.
        if (m.to >= nodes && model.acks[m.to + ':' + m.au]) sprites.add(ex, ey, z(endT), GREEN[0], GREEN[1], GREEN[2], fb, 3.4, 0);
        else sprites.add(ex, ey, z(endT), c[0], c[1], c[2], Math.min(1, ms[1] * 1.5) * fb, 1.7, 0);
      } else if (m.fate !== SENT) {
        sprites.add(ex, ey, z(endT), AMBER[0], AMBER[1], AMBER[2], 0.9 * fb, 3.4, 2);
      } else if (!tunnel && m.s <= now && now < m.a) {
        var part2 = (now - m.s) / (m.a - m.s);
        sprites.add(mix(pa[0], pb[0], part2), mix(pa[1], pb[1], part2), z(now), c[0], c[1], c[2], 1, 3.6, 0);
      }
    }

    // Marks: things that happened at one process at one instant.
    var marks = model.marks;
    for (i = lowerBound(marks, 't', from); i < marks.length; i++) {
      var mark = marks[i];
      if (mark.t > to) break;
      if (mark.slot === undefined || (tunnel && mark.slot >= nodes) || (tunnel && mark.t > now)) continue;
      var q = xy[mark.slot], f = fade(mark.t), mz = z(mark.t);
      if (mark.kind === 'commit') sprites.add(q[0], q[1], mz, WHITE[0], WHITE[1], WHITE[2], 0.75 * f, 1.9, 0);
      else if (mark.kind === 'vote') sprites.add(q[0], q[1], mz, AMBER[0], AMBER[1], AMBER[2], 0.9 * f, 2.6, 0);
      else if (mark.kind === 'ack') sprites.add(q[0], q[1], mz, GREEN[0], GREEN[1], GREEN[2], 0.95 * f, 3.2, 0);
      else if (mark.kind === 'timeout') sprites.add(q[0], q[1], mz, AMBER[0], AMBER[1], AMBER[2], 0.7 * f, 2.6, 1);
      else if (mark.kind === 'crash') {
        sprites.add(q[0], q[1], mz, AMBER[0], AMBER[1], AMBER[2], f, 8, 2);
        sprites.add(q[0], q[1], mz, AMBER[0], AMBER[1], AMBER[2], 0.5 * f, 20, 0);
      } else if (mark.kind === 'restart') sprites.add(q[0], q[1], mz, ICE[0], ICE[1], ICE[2], 0.9 * f, 6, 1);
    }

    // A partition is drawn as an amber rail beside every node it cut off from the majority.
    this._partitions(xy, from, to, z, fade, tunnel);

    if (model.violation) {
      var vt = model.violation.at_us / 1000;
      if (vt >= from && (!tunnel || vt <= now)) {
        var involved = this.focus || (model.violation.evidence && model.violation.evidence.nodes) || [];
        var slots = involved.map(function (pid) { return model.slot[pid]; }).filter(function (s) { return s !== undefined; });
        if (!slots.length) for (j = 0; j < model.nodes; j++) slots.push(j);
        var vf = fade(vt), vz = z(vt), beat = 0.75 + 0.25 * Math.sin(this.pulse * 5);
        slots.forEach(function (s) {
          sprites.add(xy[s][0], xy[s][1], vz, RED[0], RED[1], RED[2], vf * beat, 30, 4);
          sprites.add(xy[s][0], xy[s][1], vz, RED[0], RED[1], RED[2], vf, 11, 1);
        });
      }
    }

    this._present(xy, z, tunnel, k);
    stage.render();
    this._placeButtons(xy, z, tunnel);
  };

  Prism.prototype._partitions = function (xy, from, to, z, fade, tunnel) {
    var model = this.model, lines = this.stage.lines, net = model.net;
    var start = Math.max(0, lowerBound(net, 't', from) - 1);
    for (var i = start; i < net.length; i++) {
      var state = net[i];
      var a = Math.max(state.t, from), b = Math.min(i + 1 < net.length ? net[i + 1].t : 1e12, to);
      if (a >= to) break;
      if (b <= a || !state.group) continue;
      // The minority side: any node whose group is smaller than half the cluster.
      var size = {}, pid;
      for (pid in state.group) size[state.group[pid]] = (size[state.group[pid]] || 0) + 1;
      for (pid in state.group) {
        var slot = model.slot[pid];
        if (slot === undefined || slot >= model.nodes || size[state.group[pid]] * 2 > model.nodes) continue;
        var p = xy[slot], ox = p[0] * 1.07, oy = tunnel ? p[1] * 1.07 : p[1] + 0.16;
        var steps = tunnel ? Math.max(1, Math.ceil((b - a) / (this.historyMs / 14))) : 1;
        for (var s = 0; s < steps; s++) {
          var t0 = mix(a, b, s / steps), t1 = mix(a, b, (s + 1) / steps);
          lines.add(ox, oy, z(t0), ox, oy, z(t1), AMBER[0], AMBER[1], AMBER[2], 0.8 * fade(t0), 0.8 * fade(t1), 1.3);
        }
      }
    }
  };

  /* The plane of the present: the nodes themselves and the links between them. */
  Prism.prototype._present = function (xy, z, tunnel, k) {
    var model = this.model, lines = this.stage.lines, sprites = this.stage.sprites;
    var now = this.now, zn = z(now), i, j;
    var net = model.netAt(now);
    if (tunnel) {
      var linkAlpha = 0.09 * (1 - k);
      for (i = 0; i < model.nodes; i++) {
        for (j = i + 1; j < model.nodes; j++) {
          var a = xy[i], b = xy[j];
          if (model.blocked(net, i, j)) {
            // A cut link: amber, with the middle missing.
            lines.add(a[0], a[1], zn, mix(a[0], b[0], 0.36), mix(a[1], b[1], 0.36), zn, AMBER[0], AMBER[1], AMBER[2], 0.7, 0.15, 1.2);
            lines.add(b[0], b[1], zn, mix(b[0], a[0], 0.36), mix(b[1], a[1], 0.36), zn, AMBER[0], AMBER[1], AMBER[2], 0.7, 0.15, 1.2);
          } else {
            var lossy = net.loss > 0;
            var c = lossy ? AMBER : ICE;
            lines.add(a[0], a[1], zn, b[0], b[1], zn, c[0], c[1], c[2], lossy ? 0.22 : linkAlpha, lossy ? 0.22 : linkAlpha, 1);
          }
        }
      }
    } else {
      // The cursor: a vertical line at the present.
      var half = (this._lanes - 1) / 2 + 0.7;
      lines.add(0, -half, zn, 0, half, zn, WHITE[0], WHITE[1], WHITE[2], 0.55, 0.55, 1);
    }
    var beat = 0.5 + 0.5 * Math.sin(this.pulse * 3.2);
    for (i = 0; i < model.procs.length; i++) {
      var p = xy[i], state = model.stateAt(i, now);
      if (!state) continue;
      if (state.state === CLIENT) {
        if (!tunnel) sprites.add(p[0], p[1], zn, ICE[0], ICE[1], ICE[2], 0.55, 4.5, 1);
        continue;
      }
      if (state.state === LEADER) {
        sprites.add(p[0], p[1], zn, WARM[0], WARM[1], WARM[2], 0.3, 34, 0);
        sprites.add(p[0], p[1], zn, WARM[0], WARM[1], WARM[2], 1, 13, 1);
        sprites.add(p[0], p[1], zn, WARM[0], WARM[1], WARM[2], 1, 4.6, 3);
      } else if (state.state === CANDIDATE) {
        sprites.add(p[0], p[1], zn, AMBER[0], AMBER[1], AMBER[2], 0.25 + 0.3 * beat, 26, 0);
        sprites.add(p[0], p[1], zn, AMBER[0], AMBER[1], AMBER[2], 1, 11, 1);
      } else if (state.state === DOWN) {
        sprites.add(p[0], p[1], zn, AMBER[0], AMBER[1], AMBER[2], 0.55, 10, 1);
        sprites.add(p[0], p[1], zn, AMBER[0], AMBER[1], AMBER[2], 0.9, 6.5, 2);
      } else {
        sprites.add(p[0], p[1], zn, ICE[0], ICE[1], ICE[2], 0.16, 20, 0);
        sprites.add(p[0], p[1], zn, ICE[0], ICE[1], ICE[2], 0.95, 10, 1);
      }
    }
  };

  Prism.prototype._placeButtons = function (xy, z, tunnel) {
    if (!this.buttons.length) return;
    var model = this.model, stage = this.stage;
    for (var i = 0; i < this.buttons.length; i++) {
      var button = this.buttons[i], proc = model.procs[i], state = model.stateAt(i, this.now);
      if (!proc || !state) continue;
      var at = tunnel
        ? stage.project(xy[i][0], xy[i][1], z(this.now))
        : stage.project(0, xy[i][1], z(this.window[0]));
      var name = STATE_NAME[state.state];
      if (button._x !== at[0] || button._y !== at[1]) {
        button._x = at[0]; button._y = at[1];
        button.style.transform = 'translate(' + at[0].toFixed(1) + 'px,' + at[1].toFixed(1) + 'px)';
      }
      if (button.getAttribute('data-state') !== name || button._term !== state.term) {
        button._term = state.term;
        button.setAttribute('data-state', name);
        button.firstChild.textContent = proc.name + (name === 'leader' ? ' leader' : name === 'down' ? ' down' : name === 'candidate' ? ' candidate' : '');
        button.setAttribute('aria-label', proc.name + ', ' + name + (name === 'down' ? '. Restart it' : '. Crash it'));
        button.title = name === 'down' ? 'Restart ' + proc.name : 'Crash ' + proc.name;
      }
    }
  };

  /* Screen x (CSS px inside the canvas) of a time on the diagram's axis. */
  Prism.prototype.timeToX = function (tMs) {
    var w0 = this.window[0], w1 = this.window[1];
    return this.stage.project(0, 0, (tMs - (w0 + w1) / 2) * (6 / (w1 - w0)))[0];
  };

  /* Screen position (CSS px inside the canvas) of a process at a time. */
  Prism.prototype.locate = function (pid, tMs) {
    var slot = this.model.slot[pid];
    if (slot === undefined || !this._nodeXY[slot]) return null;
    var k = ease(this.blend), w0 = this.window[0], w1 = this.window[1];
    var zz = mix((tMs - this.now) * this.zPerMs, (tMs - (w0 + w1) / 2) * (6 / (w1 - w0)), k);
    return this.stage.project(this._nodeXY[slot][0], this._nodeXY[slot][1], zz);
  };

  Prism.prototype.destroy = function () { this.stage.destroy(); };

  P.Prism = Prism;
  P.PrismModel = Model;
})();
