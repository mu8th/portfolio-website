/* Cluster view: the live cluster as it is right now, drawn so it can be read.

   The servers stand on a ring and the clients below it. Every message in the
   air is a point of light travelling from sender to receiver, with a short
   tail behind it: the leader's heartbeats and log entries, votes during an
   election, client requests and their replies. A crashed server is crossed
   out, a server cut off by a partition is circled with a dashed amber line,
   and a lost message ends in an amber cross where it died.

   It reads the model the space-time diagram uses (P.PrismModel), filled from
   WorldLine's encoded runs, and draws with P.Stage in screen pixels. */
(function () {
  'use strict';
  var P = window.Portfolio;
  if (!P || !P.Stage || !P.PrismModel) return;

  var ICE = [0.78, 0.83, 1.0];
  var WHITE = [0.94, 0.96, 1.0];
  var WARM = [1.0, 0.96, 0.86];
  var AMBER = [1.0, 0.647, 0.239];
  var RED = [1.0, 0.275, 0.392];
  var GREEN = [0.306, 0.902, 0.627];

  // How each kind of message is drawn: color, packet radius, brightness.
  var KIND = {
    AppendEntries: { rgb: ICE, r: 3.8, a: 1 },
    AppendReply: { rgb: ICE, r: 2.8, a: 0.6 },
    RequestVote: { rgb: AMBER, r: 4.2, a: 1 },
    Vote: { rgb: AMBER, r: 3.2, a: 0.8 },
    ClientRequest: { rgb: WHITE, r: 4.2, a: 1 },
    ClientReply: { rgb: WHITE, r: 3.6, a: 0.9 },
  };
  var OTHER = { rgb: ICE, r: 3, a: 0.7 };

  var FOLLOWER = 0, CANDIDATE = 1, LEADER = 2, DOWN = 3;
  var SENT = 0;
  var LOST_MS = 70;      // a lost message's cross stays this long (virtual ms)
  var FLASH_MS = 35;     // an arrival, a commit or an acknowledgement glows this long
  var DROP_FLIGHT = 6;   // a message dropped at send is shown dying after this much flight

  function lowerBound(items, key, t) {
    var lo = 0, hi = items.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (items[mid][key] < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  function mix(a, b, t) { return a + (b - a) * t; }

  function ClusterView(canvas, options) {
    options = options || {};
    this.stage = new P.Stage(canvas, { maxDpr: 2 });
    this.ok = this.stage.ok;
    this.stage.bg = options.bg || [16 / 255, 21 / 255, 47 / 255];
    this.stage.exposure = 1.35;
    this.stage.glowNear = 1.0;
    this.stage.glowFar = 0.8;
    this.model = new P.PrismModel();
    this.now = 0;
    this.pulse = 0;
    this.labels = options.labels || null;
    this.onNode = options.onNode || null;
    this.buttons = [];
    this.clientTags = [];
    this.xy = [];
    this.ring = { cx: 0, cy: 0, r: 1 };
  }

  ClusterView.prototype.load = function (run, fromUs) {
    this.model.load(run, fromUs);
    this._syncLabels();
  };

  /* Where everything stands, from the canvas size: the ring centred at the
     top, the clients below it. */
  ClusterView.prototype._layout = function (w, h) {
    var model = this.model, n = Math.max(1, model.nodes), clients = model.procs.length - n;
    var r = Math.max(40, Math.min((h - 76) / 2.5, (w - 120) / 2.2));
    var cx = w / 2, cy = 30 + r;
    this.ring = { cx: cx, cy: cy, r: r };
    var xy = this.xy;
    xy.length = model.procs.length;
    for (var i = 0; i < n; i++) {
      var angle = -Math.PI / 2 + i * 2 * Math.PI / n;   // n1 at the top, then clockwise
      xy[i] = [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
    }
    for (var c = 0; c < clients; c++) {
      var spread = clients === 1 ? 0 : (c / (clients - 1)) * 2 - 1;   // -1 .. 1
      xy[n + c] = [cx + spread * r * 0.98, cy + r * 1.42];
    }
  };

  ClusterView.prototype._syncLabels = function () {
    var self = this, model = this.model;
    if (!this.labels) return;
    while (this.buttons.length < model.nodes) {
      (function (index) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'node';
        button.appendChild(document.createElement('span'));
        button.addEventListener('click', function () {
          if (self.onNode) self.onNode(self.model.procs[index].id, button.getAttribute('data-state'));
        });
        self.labels.appendChild(button);
        self.buttons.push(button);
      })(this.buttons.length);
    }
    var clients = model.procs.length - model.nodes;
    while (this.clientTags.length < clients) {
      var tag = document.createElement('span');
      tag.className = 'client-tag';
      this.labels.appendChild(tag);
      this.clientTags.push(tag);
    }
  };

  ClusterView.prototype.render = function (dt) {
    var stage = this.stage;
    if (!stage.ok || stage.lost) return;
    stage.resize();
    this.pulse += dt || 0;
    var w = stage.cssWidth, h = stage.cssHeight;
    stage.camera({ eye: [0, 0, 10], target: [0, 0, 0] }, { left: 0, right: w, bottom: h, top: 0, near: -50, far: 50 });
    stage.atten = 0;
    stage.shift[0] = 0; stage.shift[1] = 0;
    stage.spot = [0.5, 0.5, 10, 1];
    this._layout(w, h);
    stage.lines.reset(); stage.sprites.reset();
    this._partitions();
    this._messages();
    this._nodes();
    this._clients();
    stage.render();
    this._placeLabels();
  };

  ClusterView.prototype._line = function (a, b, rgb, alphaA, alphaB, width) {
    this.stage.lines.add(a[0], a[1], 0, b[0], b[1], 0, rgb[0], rgb[1], rgb[2], alphaA, alphaB, width);
  };
  ClusterView.prototype._dot = function (x, y, rgb, alpha, radius, shape) {
    this.stage.sprites.add(x, y, 0, rgb[0], rgb[1], rgb[2], alpha, radius, shape);
  };

  /* Nodes cut off from the majority get a dashed amber circle. */
  ClusterView.prototype._partitions = function () {
    var model = this.model, net = model.netAt(this.now);
    if (!net.group) return;
    var size = {}, pid;
    for (pid in net.group) size[net.group[pid]] = (size[net.group[pid]] || 0) + 1;
    for (pid in net.group) {
      var slot = model.slot[pid];
      if (slot === undefined || slot >= model.nodes || size[net.group[pid]] * 2 > model.nodes) continue;
      var p = this.xy[slot], radius = 30, dashes = 22;
      for (var d = 0; d < dashes; d++) {
        var a0 = (d / dashes) * Math.PI * 2, a1 = a0 + Math.PI / dashes;
        this._line([p[0] + radius * Math.cos(a0), p[1] + radius * Math.sin(a0)],
          [p[0] + radius * Math.cos(a1), p[1] + radius * Math.sin(a1)], AMBER, 0.85, 0.85, 1.6);
      }
    }
  };

  /* Every message in the air, and the ones that just landed or died. */
  ClusterView.prototype._messages = function () {
    var model = this.model, messages = model.messages, now = this.now, xy = this.xy;
    var from = now - model.maxFlight - LOST_MS;
    for (var i = lowerBound(messages, 's', from); i < messages.length; i++) {
      var m = messages[i];
      if (m.s > now) break;
      var src = xy[m.from], dst = xy[m.to];
      if (!src || !dst) continue;
      var kind = KIND[m.label] || OTHER;
      // Stop short of the node circles, so a packet is seen leaving and arriving.
      var dx = dst[0] - src[0], dy = dst[1] - src[1], len = Math.hypot(dx, dy) || 1;
      var a = [src[0] + dx / len * 18, src[1] + dy / len * 18];
      var b = [dst[0] - dx / len * 18, dst[1] - dy / len * 18];
      if (m.a < 0) {
        // Never left the sender's side of the network: it dies a little way out.
        var died = m.s + DROP_FLIGHT * 0.4;
        if (now < died) this._packet(a, b, (now - m.s) / DROP_FLIGHT, kind, 0.35);
        else if (now < died + LOST_MS) this._lost(a, b, 0.4, 1 - (now - died) / LOST_MS);
        continue;
      }
      if (now < m.a) {
        this._line(a, b, kind.rgb, 0.06, 0.06, 1);   // the path, faintly
        this._packet(a, b, (now - m.s) / (m.a - m.s), kind, 0.42);
        continue;
      }
      var age = now - m.a;
      if (m.fate !== SENT) {
        if (age < LOST_MS) this._lost(a, b, 1, 1 - age / LOST_MS);
      } else if (age < FLASH_MS) {
        this._dot(b[0], b[1], kind.rgb, 0.5 * (1 - age / FLASH_MS) * kind.a, 5, 0);
      }
    }
  };

  ClusterView.prototype._packet = function (a, b, progress, kind, tail) {
    var t = Math.max(0, Math.min(1, progress)), back = Math.max(0, t - tail);
    var head = [mix(a[0], b[0], t), mix(a[1], b[1], t)];
    this._line([mix(a[0], b[0], back), mix(a[1], b[1], back)], head, kind.rgb, 0, 0.85 * kind.a, 2.2);
    this._dot(head[0], head[1], kind.rgb, kind.a, kind.r, 3);
    this._dot(head[0], head[1], kind.rgb, 0.35 * kind.a, kind.r * 3, 0);
  };

  ClusterView.prototype._lost = function (a, b, at, alpha) {
    this._dot(mix(a[0], b[0], at), mix(a[1], b[1], at), AMBER, Math.max(0, alpha), 6, 2);
  };

  ClusterView.prototype._recent = function (slot, kind) {
    // The most recent mark of this kind for a process, if it is still glowing.
    var marks = this.model.marks, now = this.now;
    for (var i = lowerBound(marks, 't', now + 1e-9) - 1; i >= 0 && now - marks[i].t < FLASH_MS; i--) {
      if (marks[i].slot === slot && marks[i].kind === kind) return (now - marks[i].t) / FLASH_MS;
    }
    return -1;
  };

  ClusterView.prototype._nodes = function () {
    var model = this.model, now = this.now, beat = 0.5 + 0.5 * Math.sin(this.pulse * 3.4);
    for (var i = 0; i < model.nodes; i++) {
      var p = this.xy[i], s = model.stateAt(i, now);
      if (!s) continue;
      if (s.state === DOWN) {
        this._dot(p[0], p[1], ICE, 0.22, 15, 1);
        this._dot(p[0], p[1], AMBER, 0.95, 9, 2);
      } else if (s.state === LEADER) {
        this._dot(p[0], p[1], WARM, 0.22, 48, 0);
        this._dot(p[0], p[1], WARM, 1, 17, 1);
        this._dot(p[0], p[1], WARM, 1, 9, 3);
      } else if (s.state === CANDIDATE) {
        this._dot(p[0], p[1], AMBER, 0.18 + 0.22 * beat, 38, 0);
        this._dot(p[0], p[1], AMBER, 1, 15, 1);
      } else {
        this._dot(p[0], p[1], ICE, 0.12, 18, 0);
        this._dot(p[0], p[1], ICE, 0.95, 14, 1);
      }
      if (s.state === DOWN) continue;
      var commit = this._recent(i, 'commit');
      if (commit >= 0) this._dot(p[0], p[1], WHITE, 0.6 * (1 - commit), 16 + 12 * commit, 1);
      var vote = this._recent(i, 'vote');
      if (vote >= 0) this._dot(p[0], p[1], AMBER, 0.7 * (1 - vote), 16 + 10 * vote, 1);
    }
    var v = model.violation;
    if (v && v.at_us / 1000 <= now) {
      for (var j = 0; j < model.nodes; j++) this._dot(this.xy[j][0], this.xy[j][1], RED, 0.5, 40, 4);
    }
  };

  ClusterView.prototype._clients = function () {
    var model = this.model;
    for (var c = model.nodes; c < model.procs.length; c++) {
      var p = this.xy[c], k = 7;
      var corners = [[p[0] - k, p[1] - k], [p[0] + k, p[1] - k], [p[0] + k, p[1] + k], [p[0] - k, p[1] + k]];
      for (var e = 0; e < 4; e++) this._line(corners[e], corners[(e + 1) % 4], ICE, 0.8, 0.8, 1.5);
      var ack = this._recent(c, 'ack');
      if (ack >= 0) {
        this._dot(p[0], p[1], GREEN, 0.9 * (1 - ack), 10 + 14 * ack, 1);
        this._dot(p[0], p[1], GREEN, 0.5 * (1 - ack), 24, 0);
      }
      var timeout = this._recent(c, 'timeout');
      if (timeout >= 0) this._dot(p[0], p[1], AMBER, 0.8 * (1 - timeout), 12 + 8 * timeout, 1);
    }
  };

  ClusterView.prototype._placeLabels = function () {
    var model = this.model, now = this.now;
    for (var i = 0; i < this.buttons.length; i++) {
      var button = this.buttons[i], proc = model.procs[i], s = model.stateAt(i, now), p = this.xy[i];
      if (!proc || !s || !p) continue;
      if (button._x !== p[0] || button._y !== p[1]) {
        button._x = p[0]; button._y = p[1];
        button.style.transform = 'translate(' + p[0].toFixed(1) + 'px,' + p[1].toFixed(1) + 'px)';
      }
      var name = ['follower', 'candidate', 'leader', 'down'][s.state] || 'follower';
      if (button.getAttribute('data-state') !== name || button._term !== s.term) {
        button._term = s.term;
        button.setAttribute('data-state', name);
        button.firstChild.textContent = proc.name + (name === 'follower' ? '' : ' ' + name);
        button.setAttribute('aria-label', proc.name + ', ' + name + (name === 'down' ? '. Restart it' : '. Crash it'));
        button.title = name === 'down' ? 'Restart ' + proc.name : 'Crash ' + proc.name;
      }
    }
    for (var c = 0; c < this.clientTags.length; c++) {
      var tag = this.clientTags[c], q = this.xy[model.nodes + c], cp = model.procs[model.nodes + c];
      if (!q || !cp) continue;
      tag.style.transform = 'translate(' + q[0].toFixed(1) + 'px,' + (q[1] + 13).toFixed(1) + 'px) translateX(-50%)';
      if (tag.textContent !== cp.name + ' client') tag.textContent = cp.name + ' client';
    }
  };

  /* True while any message is between its sender and its receiver. */
  ClusterView.prototype.inFlight = function () {
    var messages = this.model.messages, now = this.now;
    for (var i = lowerBound(messages, 's', now - this.model.maxFlight); i < messages.length; i++) {
      var m = messages[i];
      if (m.s > now) break;
      if (m.a > now) return true;
    }
    return false;
  };

  /* What happened most recently, newest first: [{t, text}], up to `count`. */
  ClusterView.prototype.story = function (count) {
    var model = this.model, now = this.now, items = [];
    function name(slot) { var p = model.procs[slot]; return p ? p.name : '?'; }
    var notes = model.notes;
    for (var i = notes.length - 1; i >= 0 && items.length < count * 2; i--) {
      if (notes[i].t <= now) items.push({ t: notes[i].t, text: name(notes[i].slot) + ' ' + notes[i].text });
    }
    var marks = model.marks;
    for (var j = lowerBound(marks, 't', now + 1e-9) - 1; j >= 0 && now - marks[j].t < 20000; j--) {
      if (marks[j].kind === 'crash') items.push({ t: marks[j].t, text: name(marks[j].slot) + ' crashes', fault: true });
    }
    var net = model.net;
    for (var k = net.length - 1; k > 0; k--) {
      var change = net[k], before = net[k - 1];
      if (change.t > now) continue;
      if (now - change.t > 20000) break;
      if (change.group && change.group !== before.group) {
        var groups = {};
        Object.keys(change.group).forEach(function (pid) { (groups[change.group[pid]] = groups[change.group[pid]] || []).push(name(model.slot[pid])); });
        items.push({ t: change.t, text: 'network splits: ' + Object.keys(groups).map(function (g) { return groups[g].join(' '); }).join(' | '), fault: true });
      } else if (!change.group && before.group) {
        items.push({ t: change.t, text: 'network heals' });
      }
      if (change.loss !== before.loss) {
        items.push({ t: change.t, text: change.loss ? 'network drops ' + Math.round(change.loss / 10000) + '% of messages' : 'network stops dropping messages', fault: !!change.loss });
      }
    }
    items.sort(function (x, y) { return y.t - x.t; });
    return items.slice(0, count);
  };

  ClusterView.prototype.destroy = function () { this.stage.destroy(); };

  P.ClusterView = ClusterView;
})();
