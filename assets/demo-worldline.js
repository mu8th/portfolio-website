/* WorldLine demo: hunt for the timeline in which a planted Raft bug breaks the
   cluster, shrink that timeline to the few events that matter, and replay it.

   Everything drawn here comes from the simulator on the server, through
   /api/worldline/*: each row of the hunt is one real run (one seed), each step
   of the shrink is one of the shrinker's real attempts, and the replay is the
   trace of the smallest failing run it found. Rows appear at the pace the
   server computed them, one chunk behind. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var demo = document.querySelector('[data-demo="worldline"]');
  if (!P || !demo) return;

  var C = P.color;
  var $ = function (sel) { return demo.querySelector(sel); };
  var el = {
    bugs: $('[data-wl-bugs]'), rule: $('[data-wl-rule]'), go: $('[data-wl-hunt]'),
    huntSay: $('[data-wl-hunt-say]'), huntCanvas: $('[data-wl-hunt-canvas]'),
    shrink: $('[data-wl-shrink]'), shrinkSay: $('[data-wl-shrink-say]'), shrinkCanvas: $('[data-wl-shrink-canvas]'),
    plan: $('[data-wl-plan]'),
    replay: $('[data-wl-replay]'), replaySay: $('[data-wl-replay-say]'), replayCanvas: $('[data-wl-replay-canvas]'),
    lanes: $('[data-wl-lanes]'), axis: $('[data-wl-axis]'), play: $('[data-wl-play]'),
    time: $('[data-wl-time]'), timeLabel: $('[data-wl-time-label]'), zoom: $('.wl-zoom'),
    story: $('[data-wl-story]'), verdict: $('[data-wl-verdict]'),
  };
  function tally(key, text) { var d = demo.querySelector('[data-wl-t="' + key + '"]'); if (d) d.textContent = text; }
  function shrinkTally(key, text) { var d = demo.querySelector('[data-wl-s="' + key + '"]'); if (d) d.textContent = text; }

  // Bugs in the order the menu lists them; the first is hunted automatically.
  var ORDER = ['raft-ack-before-fsync', 'raft-vote-without-log-check', 'raft-truncate-on-append',
    'raft-commit-any-term', 'raft-stale-read', 'raft-no-dedup', 'raft'];
  var NO_BUG_SEEDS = 400;   // the correct implementation is hunted over this many seeds
  var MAX_SEEDS = 3000;     // a planted bug is hunted until found, or this many seeds
  var CHUNK = { count: 300, time_budget_ms: 1100 };

  var state = {
    scenarios: {}, choice: null, epoch: 0, phase: 'idle',
    rows: [], queue: [], nextSeed: 0, totals: null, found: null,
    board: null,        // what the index row shows: null, 'error', 'early' or 'final'
    firstUsed: false,   // the first hunt has taken the early request below
  };

  // The first hunt's first request is made as the page loads, so the index
  // at the top of the page can say what it found before anyone scrolls here.
  // The demo's own first hunt then takes the same answer instead of asking
  // the server twice.
  var FIRST = { scenario: ORDER[0], seed_start: 0, count: CHUNK.count, stop_after: 1, time_budget_ms: CHUNK.time_budget_ms };
  function firstChunk() {
    return P.shared('worldline:first', function () {
      return P.post('/api/worldline/explore', FIRST, { timeout: 25000 });
    });
  }
  // An error never replaces a result, and the early result never replaces
  // the demo's own.
  function report(kind, html) {
    var rank = { error: 1, early: 2, final: 3 };
    if (state.board && rank[state.board] > rank[kind]) return;
    state.board = kind;
    P.board('worldline', html, kind === 'error' ? 'error' : undefined);
  }

  /* ── Formatting ────────────────────────────────────────────────────── */

  function at(us) { return (us / 1000).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' ms'; }
  function seconds(us) {
    var s = us / 1e6;
    if (s < 120) return P.num(s, 1) + ' s';
    if (s < 7200) return P.num(s / 60, 1) + ' min';
    return P.num(s / 3600, 1) + ' h';
  }
  function nameOf(run, pid) {
    var procs = (run && run.procs) || [];
    for (var i = 0; i < procs.length; i++) if (procs[i].id === pid) return procs[i].name;
    return pid >= 100 ? 'c' + (pid - 99) : 'n' + (pid + 1);
  }

  /* ── Choosing a bug ────────────────────────────────────────────────── */

  function buildMenu() {
    el.bugs.replaceChildren();
    ORDER.forEach(function (name) {
      var s = state.scenarios[name];
      if (!s) return;
      var b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      b.setAttribute('data-scenario', name);
      b.textContent = s.bug ? s.bug.title : 'No planted bug: the correct implementation';
      b.addEventListener('click', function () { choose(name, true); });
      el.bugs.appendChild(b);
    });
    P.radioKeys(el.bugs);
  }

  function choose(name, byHand) {
    if (state.choice === name && byHand) return;
    state.choice = name;
    var s = state.scenarios[name];
    P.pressed(el.bugs, '[role="radio"]', el.bugs.querySelector('[data-scenario="' + name + '"]'));
    el.bugs.querySelectorAll('[role="radio"]').forEach(function (b) {
      b.tabIndex = b.getAttribute('data-scenario') === name ? 0 : -1;
    });
    el.rule.textContent = s.bug
      ? 'The rule it breaks: ' + s.bug.rule
      : 'With no bug planted, the same faults and the same checks must find nothing.';
    stop();
    reset();
    el.go.textContent = 'Hunt for it';
    el.go.disabled = false;
    P.setStatus(demo, '', 'Ready');
  }

  /* ── The hunt ──────────────────────────────────────────────────────── */

  // The few first runs get the whole width and tall rows; as more arrive the
  // rows get thinner and the field splits into columns that share one time axis.
  // [columns, row pitch in px], from roomiest to densest.
  var LAYOUTS = [[1, 24], [1, 16], [1, 12], [1, 9], [1, 6], [1, 4], [2, 4], [3, 4], [4, 4], [5, 3], [6, 3], [8, 3], [10, 3]];
  var hunt = { ctx: null, w: 0, h: 0, cols: 1, rows: 1, colW: 0, pitch: 4, gap: 18, page: 0 };

  function layoutFor(count) {
    var fits = LAYOUTS.filter(function (l) { return (hunt.w - hunt.gap * (l[0] - 1)) / l[0] >= 88; });
    if (!fits.length) return LAYOUTS[0];   // not laid out yet
    for (var i = 0; i < fits.length; i++) {
      if (fits[i][0] * Math.floor(hunt.h / fits[i][1]) >= count) return fits[i];
    }
    return fits[fits.length - 1];
  }

  function capacity(layout) { return layout[0] * Math.floor(hunt.h / layout[1]); }

  function useLayout(layout) {
    hunt.cols = layout[0]; hunt.pitch = layout[1];
    hunt.rows = Math.max(1, Math.floor(hunt.h / hunt.pitch));
    hunt.colW = (hunt.w - hunt.gap * (hunt.cols - 1)) / hunt.cols;
  }

  // Which page of rows is showing, and how many rows are on it.
  function pageOf(count) {
    var densest = capacity(layoutFor(Infinity));
    var page = Math.floor(Math.max(0, count - 1) / densest);
    return { page: page, first: page * densest, onPage: count - page * densest };
  }

  var huntView = P.canvas2d(el.huntCanvas, function (ctx, w, h) {
    hunt.ctx = ctx; hunt.w = w; hunt.h = h;
    var at = pageOf(state.rows.length);
    useLayout(layoutFor(Math.max(1, at.onPage)));
    hunt.page = at.page;
    for (var i = at.first; i < state.rows.length; i++) drawRow(i - at.first, state.rows[i]);
  });

  // Leaders are told apart by brightness alone: hue is kept for faults and failures.
  var TONES = ['rgba(238,242,255,0.92)', 'rgba(199,211,255,0.62)', 'rgba(238,242,255,0.48)',
    'rgba(199,211,255,0.82)', 'rgba(169,180,222,0.55)'];

  function drawRow(slot, row) {
    var ctx = hunt.ctx;
    if (!ctx) return;
    var col = Math.floor(slot / hunt.rows), r = slot % hunt.rows;
    var x0 = col * (hunt.colW + hunt.gap), y = r * hunt.pitch;
    var hgt = hunt.pitch >= 12 ? hunt.pitch - 4 : hunt.pitch > 5 ? hunt.pitch - 2 : hunt.pitch - 1;
    var scale = hunt.colW / row.duration;
    var leaders = row.leaders;
    ctx.fillStyle = 'rgba(199,211,255,0.06)';
    ctx.fillRect(x0, y, hunt.colW, hgt);
    for (var j = 0; j < leaders.length; j++) {
      var pid = leaders[j][1];
      if (pid < 0) continue;
      var t0 = leaders[j][0], t1 = j + 1 < leaders.length ? leaders[j + 1][0] : row.end;
      if (t1 <= t0) continue;
      ctx.fillStyle = row.ok ? TONES[pid % TONES.length] : 'rgba(255,70,100,0.78)';
      ctx.fillRect(x0 + t0 * scale, y, Math.max(0.6, (t1 - t0) * scale), hgt);
    }
    if (!row.ok) {
      var endX = x0 + row.end * scale;
      ctx.fillStyle = C.red;
      ctx.fillRect(endX - 1, y - 2, 3, hgt + 4);
      // Name the seed beside the row, inside its column.
      ctx.font = '700 12px Archivo, system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      var label = 'seed ' + P.num(row.seed);
      var room = x0 + hunt.colW - (endX + 8);
      var fitsRight = room > ctx.measureText(label).width;
      ctx.textAlign = fitsRight ? 'left' : 'right';
      ctx.fillText(label, fitsRight ? endX + 8 : endX - 8, Math.min(hunt.h - 7, Math.max(7, y + hgt / 2)));
      ctx.textAlign = 'left';
    }
  }

  function resetHunt() {
    state.rows = []; state.queue = []; state.nextSeed = 0; state.found = null;
    state.totals = { runs: 0, failed: 0, virtual: 0, messages: 0, computeMs: 0 };
    updateTally();
    huntView.redraw();
    el.huntCanvas.setAttribute('aria-label', 'No runs yet.');
  }

  function updateTally() {
    var t = state.totals;
    tally('runs', P.num(t.runs));
    tally('failed', P.num(t.failed));
    tally('virtual', seconds(t.virtual));
    tally('messages', P.num(t.messages));
  }

  function startHunt(fromSeed) {
    var name = state.choice;
    var scenario = state.scenarios[name];
    reset();
    var epoch = state.epoch;
    state.phase = 'hunting';
    state.nextSeed = fromSeed || 0;
    el.go.textContent = 'Stop the hunt';
    var limit = state.nextSeed + (scenario.bug ? MAX_SEEDS : NO_BUG_SEEDS);
    P.setStatus(demo, 'loading', 'Hunting');
    el.huntSay.textContent = 'Running seeds on the server, in order from seed ' + P.num(state.nextSeed) + '.';
    revealLoop(epoch);

    function step() {
      if (epoch !== state.epoch) return;
      var count = Math.min(CHUNK.count, limit - state.nextSeed);
      if (count <= 0) return;
      var early = !state.firstUsed && name === FIRST.scenario && state.nextSeed === 0 && count === FIRST.count;
      if (early) state.firstUsed = true;
      (early ? firstChunk() : P.post('/api/worldline/explore', {
        scenario: name, seed_start: state.nextSeed, count: count, stop_after: 1,
        time_budget_ms: CHUNK.time_budget_ms,
      }, { timeout: 25000 })).then(function (d) {
        if (epoch !== state.epoch) return;
        state.nextSeed += d.tried;
        d.runs.forEach(function (run) {
          state.queue.push({
            seed: run.seed, ok: run.ok, kind: run.kind, title: run.title,
            leaders: (run.summary && run.summary.leaders) || [],
            end: run.stats.virtual_us / 1000, duration: scenario.duration_us / 1000,
            virtual: run.stats.virtual_us, messages: run.stats.messages, ms: run.elapsed_ms,
          });
        });
        if (d.first_failure != null || state.nextSeed >= limit) state.queue.push({ done: true, failed: d.first_failure != null });
        else step();
      }, function (error) {
        if (epoch !== state.epoch) return;
        state.queue.push({ error: error });
      });
    }
    step();
  }

  // Rows are shown at the pace the server ran them: each waits its own run time.
  function revealLoop(epoch) {
    var credit = 0, last = 0;
    function frame(time) {
      if (epoch !== state.epoch) return;
      credit += last ? Math.min(250, time - last) : 0;
      last = time;
      // Waiting for the server is not time the next rows get to make up.
      if (!state.queue.length) credit = Math.min(credit, 50);
      var instant = P.reducedMotion;
      while (state.queue.length) {
        var next = state.queue[0];
        if (next.done || next.error) {
          state.queue.shift();
          if (next.error) return huntFailed(next.error);
          return huntDone(next.failed);
        }
        if (!instant && credit < next.ms) break;
        credit -= instant ? 0 : next.ms;
        state.queue.shift();
        addRow(next);
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  function addRow(row) {
    var t = state.totals;
    t.runs++; t.virtual += row.virtual; t.messages += row.messages; t.computeMs += row.ms;
    if (!row.ok) { t.failed++; state.found = row; }
    state.rows.push(row);
    // Draw just the new row, unless it needs a denser layout or a new page.
    var at = pageOf(state.rows.length), layout = layoutFor(at.onPage);
    if (at.page !== hunt.page || layout[0] !== hunt.cols || layout[1] !== hunt.pitch) huntView.redraw();
    else drawRow(at.onPage - 1, row);
    updateTally();
    P.setStatus(demo, 'loading', 'Hunting: seed ' + P.num(row.seed));
  }

  function huntDone(failed) {
    var t = state.totals;
    var perSecond = t.computeMs ? t.runs / (t.computeMs / 1000) : 0;
    var pace = P.num(t.runs) + ' timelines in ' + P.num(t.computeMs / 1000, 1) + ' s of server time, ' +
      P.num(perSecond) + ' per second.';
    if (!failed) {
      state.phase = 'done';
      el.go.textContent = 'Hunt for it';
      var scenario = state.scenarios[state.choice];
      el.huntSay.textContent = scenario.bug
        ? 'No run broke in the first ' + P.num(t.runs) + ' seeds. ' + pace
        : 'Not one of ' + P.num(t.runs) + ' timelines broke. The same kinds of faults that expose the planted bugs hit each of them, and every check held. ' + pace;
      el.huntCanvas.setAttribute('aria-label', P.num(t.runs) + ' runs, none broke.');
      P.setStatus(demo, 'live', P.num(t.runs) + ' timelines, none broke');
      report('final', P.num(t.runs) + ' timelines of the correct cluster: <span class="good">0 broke</span>');
      return;
    }
    var row = state.found;
    el.huntSay.textContent = 'Seed ' + P.num(row.seed) + ' broke ' + at(row.end * 1000) + ' into its run: ' + row.title + '. ' + pace;
    el.huntCanvas.setAttribute('aria-label', P.num(t.runs) + ' runs; seed ' + row.seed + ' broke: ' + row.title);
    P.setStatus(demo, 'loading', 'Found it at seed ' + P.num(row.seed) + '; shrinking');
    startShrink(row);
  }

  function huntFailed(error) {
    state.phase = 'idle';
    el.go.textContent = 'Hunt for it';
    P.failStatus(demo, error, 'The hunt stopped');
    el.huntSay.textContent = error.offline
      ? 'The demo server is unreachable right now, so there are no runs to show.'
      : error.message;
  }

  /* ── The shrink ────────────────────────────────────────────────────── */

  var shrinkData = null, shrinkKept = null, shrinkTrying = null;

  var shrinkView = P.canvas2d(el.shrinkCanvas, function (ctx, w, h) {
    if (shrinkData) drawPlan(ctx, w, h);
  });

  function startShrink(row) {
    var epoch = state.epoch;
    state.phase = 'shrinking';
    el.shrink.hidden = false;
    el.shrinkSay.textContent = 'Seed ' + P.num(row.seed) + ' fixes every message delay. The shrinker keeps it, and deletes faults and client operations one group at a time, keeping each deletion after which the run still breaks the same way.';
    ['faults', 'ops', 'runs', 'time'].forEach(function (k) { shrinkTally(k, '…'); });
    el.plan.replaceChildren();
    P.post('/api/worldline/shrink', {
      scenario: state.choice, seed: row.seed, max_runs: 400, time_budget_ms: 8000,
    }, { timeout: 40000 }).then(function (d) {
      if (epoch !== state.epoch) return;
      shrinkData = d;
      playShrink(d, epoch);
    }, function (error) {
      if (epoch !== state.epoch) return;
      state.phase = 'done';
      el.go.textContent = 'Find the next one';
      P.failStatus(demo, error, 'Shrinking failed');
      el.shrinkSay.textContent = error.offline ? 'The demo server is unreachable right now.' : error.message;
    });
  }

  function playShrink(d, epoch) {
    var original = d.original;
    shrinkKept = { faults: original.faults.map(function () { return true; }), ops: original.ops.map(function () { return true; }), duration: original.duration_us };
    var steps = d.steps, i = 0;
    var delay = Math.max(10, Math.min(90, 2600 / Math.max(1, steps.length)));
    function tick() {
      if (epoch !== state.epoch) return;
      if (i > 0) settle(steps[i - 1]);
      if (i >= steps.length || P.reducedMotion) {
        while (i < steps.length) settle(steps[i++]);
        shrinkTrying = null;
        shrinkView.redraw();
        shrinkDone(d);
        return;
      }
      shrinkTrying = steps[i++];
      shrinkTally('runs', P.num(i + 1));
      shrinkView.redraw();
      setTimeout(tick, delay);
    }
    shrinkTally('faults', P.num(original.faults.length));
    shrinkTally('ops', P.num(original.ops.length));
    tick();
  }

  function settle(step) {
    if (!step.reproduced) return;
    step.removed_faults.forEach(function (j) { shrinkKept.faults[j] = false; });
    step.removed_ops.forEach(function (j) { shrinkKept.ops[j] = false; });
    shrinkKept.duration = step.duration_us;
    shrinkTally('faults', P.num(shrinkData.original.faults.length) + ' → ' + P.num(step.faults_left));
    shrinkTally('ops', P.num(shrinkData.original.ops.length) + ' → ' + P.num(step.ops_left));
  }

  function drawPlan(ctx, w, h) {
    var original = shrinkData.original;
    var clients = 0;
    original.ops.forEach(function (op) { clients = Math.max(clients, op[1] + 1); });
    var left = 34, right = 8, top = 6;
    var faultLane = 26, laneH = Math.max(10, Math.min(18, (h - top - faultLane - 22) / Math.max(1, clients)));
    var span = original.duration_us, sx = (w - left - right) / span;
    var x = function (us) { return left + us * sx; };
    var trying = shrinkTrying, tryF = {}, tryO = {};
    if (trying) {
      trying.removed_faults.forEach(function (j) { tryF[j] = true; });
      trying.removed_ops.forEach(function (j) { tryO[j] = true; });
    }
    // Lane labels and guides.
    ctx.font = '600 11px Archivo, system-ui, sans-serif';
    ctx.fillStyle = C.dim;
    ctx.textBaseline = 'middle';
    ctx.fillText('faults', 0, top + faultLane / 2);
    for (var c = 0; c < clients; c++) {
      var ly = top + faultLane + c * laneH + laneH / 2;
      ctx.fillStyle = C.dim;
      ctx.fillText('c' + (c + 1), 0, ly);
      ctx.fillStyle = C.rule;
      ctx.fillRect(left, Math.round(ly), w - left - right, 1);
    }
    // Faults: an injected fault is amber; what the shrinker removed is a ghost.
    original.faults.forEach(function (f, j) {
      var alpha = tryF[j] ? 0.35 : shrinkKept.faults[j] ? 1 : 0.1;
      // A crash, isolation, partition or burst of loss may carry its length as its second argument.
      var fx = x(f[0]), cy = top + faultLane / 2;
      var length = f[1] === 'heal' || f[1] === 'restart' || f[1] === 'latency' ? null : f[3];
      ctx.globalAlpha = alpha;
      if (length) {
        ctx.fillStyle = 'rgba(255,165,61,0.28)';
        ctx.fillRect(fx, cy - 5, Math.max(2, length * sx), 10);
      }
      ctx.strokeStyle = C.amber; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(fx - 4, cy - 4); ctx.lineTo(fx + 4, cy + 4); ctx.moveTo(fx - 4, cy + 4); ctx.lineTo(fx + 4, cy - 4); ctx.stroke();
      if (tryF[j]) { ctx.globalAlpha = 1; ctx.strokeStyle = C.trace; ctx.lineWidth = 1; ctx.strokeRect(fx - 7, cy - 7, 14, 14); }
    });
    // Client operations: writes bright, reads dim.
    original.ops.forEach(function (op, j) {
      var alpha = tryO[j] ? 0.35 : shrinkKept.ops[j] ? 1 : 0.1;
      var ox = x(op[0]), oy = top + faultLane + op[1] * laneH + laneH / 2;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = op[2] === 'get' ? C.ice : C.trace;
      ctx.fillRect(ox - 1, oy - laneH * 0.34, op[2] === 'get' ? 1.5 : 2.5, laneH * 0.68);
      if (tryO[j]) { ctx.globalAlpha = 1; ctx.strokeStyle = C.trace; ctx.lineWidth = 1; ctx.strokeRect(ox - 4, oy - laneH * 0.45, 8, laneH * 0.9); }
    });
    ctx.globalAlpha = 1;
    // The run's end: where the shrinker cut it.
    if (shrinkKept.duration < span) {
      var cx = x(shrinkKept.duration);
      ctx.fillStyle = 'rgba(6,9,25,0.72)';
      ctx.fillRect(cx, 0, w - right - cx, h - 20);
      ctx.fillStyle = C.ice;
      ctx.fillRect(cx, 0, 1, h - 20);
    }
    // Time axis.
    ctx.fillStyle = C.dim;
    ctx.textBaseline = 'alphabetic';
    var stepMs = niceStep(span / 1000, w < 560 ? 4 : 8);
    for (var t = 0; t <= span / 1000 + 1e-9; t += stepMs) {
      var tx = x(t * 1000);
      ctx.fillRect(tx, h - 18, 1, 4);
      ctx.textAlign = t === 0 ? 'left' : 'center';
      ctx.fillText(formatMs(t), tx, h - 3);
    }
    ctx.textAlign = 'left';
  }

  function niceStep(rangeMs, count) {
    var raw = rangeMs / Math.max(1, count), mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var unit = [1, 2, 5, 10].find(function (u) { return u * mag >= raw; });
    return unit * mag;
  }
  function formatMs(ms) { return ms >= 1000 ? P.num(ms / 1000, 2) + ' s' : P.num(ms) + ' ms'; }

  function shrinkDone(d) {
    var minimal = d.minimal;
    shrinkTally('faults', P.num(d.original.faults.length) + ' → ' + P.num(minimal.faults.length));
    shrinkTally('ops', P.num(d.original.ops.length) + ' → ' + P.num(minimal.ops.length));
    shrinkTally('runs', P.num(d.runs));
    shrinkTally('time', P.num(d.elapsed_s, 1) + ' s');
    el.plan.replaceChildren();
    var items = [];
    d.kept_faults.forEach(function (j) { items.push({ t: d.original.faults[j][0], text: d.fault_text[j], fault: true }); });
    d.kept_ops.forEach(function (j) { items.push({ t: d.original.ops[j][0], text: d.op_text[j], fault: false }); });
    items.sort(function (a, b) { return a.t - b.t; });
    items.forEach(function (item) {
      var li = document.createElement('li');
      li.className = item.fault ? 'is-fault' : '';
      li.innerHTML = '<span class="wl-when">' + at(item.t) + '</span><span>' + P.esc(item.text) + '</span>';
      el.plan.appendChild(li);
    });
    if (!items.length) {
      var none = document.createElement('li');
      none.textContent = 'Nothing scheduled: timing alone breaks it.';
      el.plan.appendChild(none);
    }
    el.shrinkSay.textContent = 'What is left is all it takes. Remove any one of these and the run no longer breaks this way.';
    var original = d.original;
    report('final', 'Broke at seed ' + P.num(d.seed) + ', shrunk to <span class="bad">' +
      P.num(minimal.faults.length) + (minimal.faults.length === 1 ? ' fault' : ' faults') + ' and ' +
      P.num(minimal.ops.length) + (minimal.ops.length === 1 ? ' operation' : ' operations') + '</span>');
    showReplay(d, original);
  }

  /* ── The replay ────────────────────────────────────────────────────── */

  var replay = { prism: null, run: null, zoom: 'end', playing: false, raf: 0, last: 0, visible: false, items: [] };

  function involved(run) {
    var v = run.violation, e = (v && v.evidence) || {}, pids = [];
    ['nodes', 'leaders'].forEach(function (k) { if (Array.isArray(e[k])) pids = pids.concat(e[k]); });
    ['leader', 'committed_by'].forEach(function (k) { if (typeof e[k] === 'number') pids.push(e[k]); });
    if (Array.isArray(e.ops)) {
      run.ops.forEach(function (op) { if (e.ops.indexOf(op[0]) >= 0) pids.push(op[1]); });
    }
    return pids.filter(function (p, i) { return pids.indexOf(p) === i; });
  }

  function showReplay(d) {
    var run = d.run;
    replay.run = run;
    state.phase = 'done';
    el.go.textContent = 'Find the next one';
    el.replay.hidden = false;
    var v = run.violation;
    el.replaySay.textContent = 'The smallest failing run, message by message. Each line is one process through time; each slanted line is a message. Drag the slider to move through it.';
    if (!replay.prism) {
      replay.prism = new P.Prism(el.replayCanvas, { view: 'diagram', padLeft: 0.95 });
      replay.prism.stage.exposure = 1.3;
      P.whileVisible(el.replay, function (visible) { replay.visible = visible; kick(); });
    }
    var prism = replay.prism;
    if (prism.ok) {
      prism.load(run, 0);
      prism.focus = involved(run);
    } else {
      el.replaySay.textContent = 'This browser cannot draw the diagram (WebGL 2 is unavailable). The events are listed below.';
    }
    buildLanes(run);
    buildStory(run);
    buildVerdict(d, run);
    var end = v ? v.at_us / 1000 : run.end_us / 1000;
    el.time.max = String(Math.round(run.end_us / 1000));
    setZoom(run.end_us / 1000 > 700 ? 'end' : 'all');
    setNow(end);
    P.setStatus(demo, 'live', v ? 'Broke at seed ' + P.num(d.seed) + ', shrunk' : 'Shrunk');
  }

  function setZoom(which) {
    replay.zoom = which;
    var run = replay.run, end = run.end_us / 1000;
    var vt = run.violation ? run.violation.at_us / 1000 : end;
    var range = which === 'end' ? [Math.max(0, vt - 500), Math.min(end, vt + 40)] : [0, end];
    if (range[1] - range[0] < 50) range = [Math.max(0, range[1] - 50), range[1]];
    if (replay.prism) replay.prism.frameRange(range[0], range[1]);
    el.zoom.querySelectorAll('[data-wl-zoom]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-wl-zoom') === which ? 'true' : 'false');
    });
    el.time.min = String(Math.floor(range[0]));
    el.time.max = String(Math.ceil(range[1]));
    if (replay.prism && (replay.prism.now < range[0] || replay.prism.now > range[1])) setNow(range[1]);
    kick();
  }

  function setNow(ms) {
    if (!replay.prism) return;
    replay.prism.now = ms;
    el.time.value = String(Math.round(ms));
    el.timeLabel.textContent = at(ms * 1000);
    markStory(ms);
    kick();
  }

  function buildLanes(run) {
    el.lanes.replaceChildren();
    run.procs.forEach(function (proc) {
      var label = document.createElement('span');
      label.className = 'wl-lane';
      label.setAttribute('data-pid', proc.id);
      label.textContent = proc.name;
      el.lanes.appendChild(label);
    });
  }

  function placeOverlays() {
    var prism = replay.prism, run = replay.run;
    if (!prism || !prism.ok || !run) return;
    var w0 = prism.window[0];
    el.lanes.querySelectorAll('.wl-lane').forEach(function (label) {
      var pid = Number(label.getAttribute('data-pid'));
      var p = prism.locate(pid, w0);
      if (!p) return;
      label.style.transform = 'translate(0,' + (p[1] - 9).toFixed(1) + 'px)';
      var slot = prism.model.slot[pid], s = prism.model.stateAt(slot, prism.now);
      var role = s ? ['', 'candidate', 'leader', 'down', ''][s.state] : '';
      var text = (run.procs[slot] ? run.procs[slot].name : '') + (role ? ' ' + role : '');
      if (label.textContent !== text) label.textContent = text;
      label.className = 'wl-lane' + (role === 'leader' ? ' is-leader' : role === 'down' || role === 'candidate' ? ' is-warn' : '');
    });
    // The time axis.
    var w1 = prism.window[1], step = niceStep(w1 - w0, el.axis.clientWidth < 560 ? 4 : 8);
    var html = '';
    for (var t = Math.ceil(w0 / step) * step; t <= w1 + 1e-9; t += step) {
      html += '<span style="transform:translateX(' + prism.timeToX(t).toFixed(1) + 'px) translateX(-50%)">' + formatMs(t) + '</span>';
    }
    if (el.axis._html !== html) { el.axis._html = html; el.axis.innerHTML = html; }
  }

  function buildStory(run) {
    var items = [], told = {};
    (run.notes || []).forEach(function (n) {
      items.push({ t: n[0], who: nameOf(run, n[1]), text: n[2], cls: '' });
      told[n[1] + ':' + n[0]] = true;
    });
    (run.lifecycle || []).forEach(function (l) {
      // A node says what it found on disk when it restarts; that line says enough.
      if (l[2] && told[l[1] + ':' + l[0]]) return;
      items.push({ t: l[0], who: nameOf(run, l[1]), text: l[2] ? 'restarts' : 'crashes', cls: l[2] ? '' : 'is-fault' });
    });
    (run.network || []).forEach(function (n) {
      var text = n[1] === 'partition' ? 'split into ' + n[2].map(function (g) { return g.map(function (p) { return nameOf(run, p); }).join(' '); }).join(' | ')
        : n[1] === 'heal' ? 'healed'
        : n[1] === 'netcfg' ? (n[2] ? 'drops ' + P.num(n[2] / 10000, 1) + '% of messages' : 'stops dropping messages')
        : (n[1] === 'cut' ? 'cuts the link ' : 'restores the link ') + nameOf(run, n[2]) + ' to ' + nameOf(run, n[3]);
      items.push({ t: n[0], who: 'network', text: text, cls: n[1] === 'heal' || (n[1] === 'netcfg' && !n[2]) ? '' : 'is-fault' });
    });
    if (run.violation) items.push({ t: run.violation.at_us, who: 'checker', text: run.violation.title, cls: 'is-broke' });
    items.sort(function (a, b) { return a.t - b.t; });
    replay.items = items;
    el.story.replaceChildren();
    items.forEach(function (item) {
      var li = document.createElement('li');
      li.className = item.cls;
      var b = document.createElement('button');
      b.type = 'button';
      b.innerHTML = '<span class="wl-when">' + at(item.t) + '</span><span class="wl-who">' + P.esc(item.who) + '</span><span>' + P.esc(item.text) + '</span>';
      b.addEventListener('click', function () {
        var ms = item.t / 1000;
        var prism = replay.prism;
        if (prism && (ms < prism.window[0] || ms > prism.window[1])) setZoom('all');
        stopPlaying();
        setNow(ms);
      });
      li.appendChild(b);
      el.story.appendChild(li);
    });
  }

  function markStory(ms) {
    var lis = el.story.children, current = -1;
    for (var i = 0; i < replay.items.length; i++) {
      var past = replay.items[i].t / 1000 <= ms + 1e-6;
      lis[i].classList.toggle('is-future', !past);
      if (past) current = i;
    }
    for (var j = 0; j < lis.length; j++) lis[j].classList.toggle('is-now', j === current);
  }

  function buildVerdict(d, run) {
    var v = run.violation, bug = state.scenarios[state.choice].bug;
    var html = '';
    if (v) {
      html += '<p class="wl-broke">' + P.esc(v.title) + '</p><p>' + P.esc(v.detail) + '</p>';
    }
    if (bug) {
      html += '<h5>The planted bug</h5><p>' + P.esc(bug.title) + '. ' + P.esc(bug.rule) + '</p>' +
        '<h5>The fix</h5><p>' + P.esc(bug.fix) + '</p>';
    }
    html += '<h5>Replay it anywhere</h5><p>Seed ' + P.num(d.seed) + ' with this schedule reproduces the run exactly: its trace hashes to <code class="wl-hash">' +
      P.esc(run.fingerprint.slice(0, 16)) + '…</code> on every machine, every time.</p>';
    el.verdict.innerHTML = html;
  }

  // Draw while the replay is on screen; continuously only while something moves.
  function kick() {
    if (!replay.prism || !replay.prism.ok || replay.raf) return;
    replay.raf = requestAnimationFrame(frame);
  }
  function frame(time) {
    replay.raf = 0;
    var prism = replay.prism;
    var dt = replay.last ? Math.min(0.1, (time - replay.last) / 1000) : 0.016;
    replay.last = time;
    // Room for the lane names left of the time axis: a larger share on a narrow screen.
    prism.padLeft = el.replayCanvas.clientWidth < 600 ? 1.9 : 0.95;
    if (replay.playing) {
      var w = prism.window, speed = (w[1] - w[0]) / 7;   // the visible range in about 7 s
      var end = replay.run.violation ? replay.run.violation.at_us / 1000 : w[1];
      var next = Math.min(prism.now + dt * speed, Math.min(end, w[1]));
      setNow(next);
      if (next >= Math.min(end, w[1])) stopPlaying();
    }
    prism.render(dt);
    placeOverlays();
    var moving = replay.playing || prism.blend !== prism.view || (!P.reducedMotion && prism.model.violation);
    if (replay.visible && moving) replay.raf = requestAnimationFrame(frame);
    else replay.last = 0;
  }

  function stopPlaying() {
    replay.playing = false;
    el.play.textContent = 'Play';
  }

  el.play.addEventListener('click', function () {
    if (!replay.prism) return;
    if (replay.playing) { stopPlaying(); return; }
    var w = replay.prism.window, end = replay.run.violation ? replay.run.violation.at_us / 1000 : w[1];
    if (replay.prism.now >= Math.min(end, w[1]) - 1) setNow(w[0]);
    replay.playing = true;
    el.play.textContent = 'Pause';
    kick();
  });
  el.time.addEventListener('input', function () { stopPlaying(); setNow(Number(el.time.value)); });
  el.zoom.addEventListener('click', function (e) {
    var b = e.target.closest('[data-wl-zoom]');
    if (b && replay.run) setZoom(b.getAttribute('data-wl-zoom'));
  });
  if (window.ResizeObserver) new ResizeObserver(kick).observe(el.replayCanvas);

  /* ── Wiring ────────────────────────────────────────────────────────── */

  function reset() {
    state.epoch++;
    state.phase = 'idle';
    resetHunt();
    shrinkData = null;
    el.shrink.hidden = true;
    el.replay.hidden = true;
    stopPlaying();
    el.huntSay.textContent = 'Each row will be one complete run of the cluster: one seed, its own faults, its own timing. Light is a leader; dark is an election; red is the run that broke.';
  }

  function stop() {
    state.epoch++;
    if (state.phase === 'hunting' || state.phase === 'shrinking') {
      state.phase = 'idle';
      P.setStatus(demo, '', 'Stopped');
    }
  }

  el.go.addEventListener('click', function () {
    if (state.phase === 'hunting') {
      stop();
      el.go.textContent = 'Hunt for it';
      el.huntSay.textContent = 'Stopped after ' + P.num(state.totals.runs) + ' timelines.';
      return;
    }
    if (state.phase === 'done' && state.found) {
      // The next failing timeline: carry on from the seed after this one.
      startHunt(state.found.seed + 1);
      return;
    }
    startHunt(0);
  });

  function init() {
    P.setStatus(demo, 'loading', 'Loading');
    P.get('/api/worldline/scenarios').then(function (d) {
      (d.scenarios || []).forEach(function (s) { state.scenarios[s.name] = s; });
      buildMenu();
      var first = ORDER.filter(function (n) { return state.scenarios[n]; })[0];
      if (!first) { P.setStatus(demo, 'error', 'No scenarios'); return; }
      choose(first, false);
      // Hunt once, the first time most of the demo is on screen.
      if ('IntersectionObserver' in window) {
        var seen = new IntersectionObserver(function (entries) {
          if (entries.some(function (e) { return e.isIntersecting; })) {
            seen.disconnect();
            if (state.phase === 'idle' && state.choice === first) startHunt(0);
          }
        }, { threshold: 0.35 });
        seen.observe(demo);
      }
    }, function (error) {
      P.failStatus(demo, error, 'Could not load the scenarios');
      el.huntSay.textContent = error.offline
        ? 'The demo server is unreachable right now, so nothing can be hunted.'
        : error.message;
      report('error', error.offline ? 'Server unreachable' : 'Could not load');
    });
  }

  firstChunk().then(function (d) {
    var spent = d.runs.reduce(function (sum, run) { return sum + run.elapsed_ms; }, 0);
    report('early', d.first_failure != null
      ? 'Broke at <span class="bad">seed ' + P.num(d.first_failure) + '</span>, found in ' + P.ms(spent)
      : P.num(d.tried) + ' timelines in ' + P.ms(spent) + ', none broke yet');
  }, function (error) {
    report('error', error.offline ? 'Server unreachable' : 'Hunt failed');
  });

  P.onVisible(demo, init, '600px 0px');
})();
