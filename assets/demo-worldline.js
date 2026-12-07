/* WorldLine demo: hunt for a timeline in which a planted Raft bug breaks the
   cluster, then show that timeline cut down to what causes it.

   Everything drawn here comes from the simulator on the server, through
   /api/worldline/*. Each row of the hunt is one real run (one seed), shown at
   the pace the server computed it. The timeline under it is the smallest
   failing run the shrinker found: the servers over time, the faults that hit
   them, and the two moments that make it a failure, numbered and said in
   words. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var demo = document.querySelector('[data-demo="worldline"]');
  if (!P || !demo) return;

  var C = P.color;
  var $ = function (sel) { return demo.querySelector(sel); };
  var el = {
    bug: $('[data-wl-bug]'), go: $('[data-wl-go]'), plain: $('[data-wl-plain]'),
    huntCanvas: $('[data-wl-hunt-canvas]'), sum: $('[data-wl-sum]'),
    result: $('[data-wl-result]'), verdict: $('[data-wl-verdict]'),
    timeCanvas: $('[data-wl-time-canvas]'), moments: $('[data-wl-moments]'),
    proof: $('[data-wl-proof]'), whyBox: $('[data-wl-why-box]'), why: $('[data-wl-why]'),
    legendDown: $('.lg-down'), legendNet: $('.lg-net'),
  };

  // The menu, in order; the first is hunted when the demo comes into view.
  var ORDER = ['raft-ack-before-fsync', 'raft-stale-read', 'raft-no-dedup', 'raft-vote-without-log-check',
    'raft-truncate-on-append', 'raft-commit-any-term', 'raft'];
  // What each bug does, in plain words, under the bug's own title.
  var PLAIN = {
    'raft-ack-before-fsync': 'A server tells the leader an entry is saved before the entry has reached its disk.',
    'raft-stale-read': 'A leader answers reads from its own copy of the data, without checking that it is still the leader.',
    'raft-no-dedup': 'When a client retries a request, the cluster can carry it out twice.',
    'raft-vote-without-log-check': 'A server votes for any candidate, even one whose log is missing entries the voter holds.',
    'raft-truncate-on-append': 'A follower cuts its log back to fit every message from the leader, even a late, outdated one.',
    'raft-commit-any-term': 'A new leader treats an old entry as committed as soon as most servers hold a copy.',
    raft: 'The correct implementation, under the same crashes and network faults. Nothing should break.',
  };
  var NO_BUG_SEEDS = 400;   // the correct implementation is hunted this many seeds at a time
  var MAX_SEEDS = 3000;     // a planted bug is hunted until found, or this many seeds
  var CHUNK = { count: 300, time_budget_ms: 1100 };
  var SWEEP_MS = 1800;      // how long the failing timeline takes to draw itself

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

  // A moment in a run: "870 ms" or "1.31 s".
  function moment(us) { return us >= 1e6 ? P.num(us / 1e6, 2) + ' s' : P.num(us / 1000) + ' ms'; }
  // An amount of simulated time.
  function seconds(us) {
    var s = us / 1e6;
    if (s < 120) return P.num(s, 1) + ' s';
    if (s < 7200) return P.num(s / 60, 1) + ' min';
    return P.num(s / 3600, 1) + ' h';
  }
  function ordinal(n) {
    var tens = n % 100, ones = n % 10;
    var suffix = tens > 10 && tens < 14 ? 'th' : ones === 1 ? 'st' : ones === 2 ? 'nd' : ones === 3 ? 'rd' : 'th';
    return P.num(n) + suffix;
  }
  function plural(n, one, many) { return P.num(n) + ' ' + (n === 1 ? one : many || one + 's'); }
  function nameOf(run, pid) {
    var procs = (run && run.procs) || [];
    for (var i = 0; i < procs.length; i++) if (procs[i].id === pid) return procs[i].name;
    return pid >= 100 ? 'c' + (pid - 99) : 'n' + (pid + 1);
  }

  /* ── Choosing a bug ────────────────────────────────────────────────── */

  function buildMenu() {
    el.bug.replaceChildren();
    ORDER.forEach(function (name) {
      var s = state.scenarios[name];
      if (!s) return;
      var option = document.createElement('option');
      option.value = name;
      option.textContent = s.bug ? s.bug.title : 'No planted bug: the correct implementation';
      el.bug.appendChild(option);
    });
    el.bug.disabled = false;
  }

  function choose(name) {
    state.choice = name;
    el.bug.value = name;
    el.plain.textContent = PLAIN[name] || (state.scenarios[name].bug ? state.scenarios[name].bug.rule : '');
    stop();
    resetHunt();
    hideResult();
    state.phase = 'idle';
    el.sum.textContent = 'Each row will be one simulated timeline of the cluster, with its own crashes and network faults.';
    setButton();
    P.setStatus(demo, '', 'Ready');
  }

  el.bug.addEventListener('change', function () {
    choose(el.bug.value);
    startHunt(false);
  });

  /* ── The button: one action for each state ─────────────────────────── */

  function setButton() {
    var label = { idle: 'Find it', hunting: 'Stop', shrinking: 'Stop', stopped: 'Keep looking', done: 'Keep looking' }[state.phase];
    if (state.phase === 'done' && state.found) label = 'Find another';
    el.go.textContent = label;
    el.go.disabled = !state.choice;
  }

  el.go.addEventListener('click', function () {
    if (state.phase === 'hunting' || state.phase === 'shrinking') {
      stop();
      // Runs received but not yet shown are dropped: carry on after the last one shown.
      if (state.rows.length) state.nextSeed = state.rows[state.rows.length - 1].seed + 1;
      state.phase = 'stopped';
      setButton();
      P.setStatus(demo, '', 'Stopped');
      el.sum.textContent = 'Stopped after ' + plural(state.totals.runs, 'timeline') + '.';
      return;
    }
    startHunt(state.phase !== 'idle');
  });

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

  // The box is as tall as its first rows need, up to a limit; past that the rows get thinner.
  function fitHunt() {
    var height = Math.max(3, Math.min(6, state.rows.length)) * LAYOUTS[0][1];
    var css = height + 'px';
    if (el.huntCanvas.style.height !== css) el.huntCanvas.style.height = css;
  }

  function resetHunt() {
    state.rows = []; state.queue = []; state.nextSeed = 0; state.found = null;
    state.totals = { runs: 0, failed: 0, virtual: 0, computeMs: 0 };
    fitHunt();
    huntView.redraw();
    el.huntCanvas.setAttribute('aria-label', 'No timelines yet.');
  }

  function tally() {
    var t = state.totals;
    return plural(t.runs, 'timeline') + ' tried, ' + seconds(t.virtual) + ' of cluster time simulated in ' +
      P.num(t.computeMs / 1000, 1) + ' s on the server.';
  }

  // keep: carry on from the seed after the last one tried, adding rows to
  // the ones shown; otherwise start again from seed 0.
  function startHunt(keep) {
    var name = state.choice;
    var scenario = state.scenarios[name];
    if (!scenario) return;
    stop();
    if (!keep) resetHunt();
    hideResult();
    state.found = null;
    state.queue = [];
    var epoch = state.epoch;
    state.phase = 'hunting';
    setButton();
    var limit = state.nextSeed + (scenario.bug ? MAX_SEEDS : NO_BUG_SEEDS);
    P.setStatus(demo, 'loading', 'Hunting');
    el.sum.textContent = 'Running timelines on the server, from seed ' + P.num(state.nextSeed) + '.';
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
            seed: run.seed, ok: run.ok, title: run.title,
            leaders: (run.summary && run.summary.leaders) || [],
            end: run.stats.virtual_us / 1000, duration: scenario.duration_us / 1000,
            virtual: run.stats.virtual_us, ms: run.elapsed_ms,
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
    t.runs++; t.virtual += row.virtual; t.computeMs += row.ms;
    if (!row.ok) { t.failed++; state.found = row; }
    state.rows.push(row);
    fitHunt();
    // Draw just the new row, unless it needs a denser layout or a new page.
    var at = pageOf(state.rows.length), layout = layoutFor(at.onPage);
    if (at.page !== hunt.page || layout[0] !== hunt.cols || layout[1] !== hunt.pitch) huntView.redraw();
    else drawRow(at.onPage - 1, row);
    el.sum.textContent = tally();
    P.setStatus(demo, 'loading', 'Hunting: seed ' + P.num(row.seed));
  }

  function huntDone(failed) {
    var t = state.totals;
    if (!failed) {
      state.phase = 'done';
      setButton();
      var scenario = state.scenarios[state.choice];
      el.sum.textContent = scenario.bug
        ? 'No timeline broke in ' + plural(t.runs, 'try', 'tries') + '. ' + tally()
        : 'Not one of ' + plural(t.runs, 'timeline') + ' broke. The same kinds of crashes and network faults ' +
          'that expose the planted bugs hit every one, and every check held. ' + tally();
      el.huntCanvas.setAttribute('aria-label', plural(t.runs, 'timeline') + ', none broke.');
      P.setStatus(demo, 'live', plural(t.runs, 'timeline') + ', none broke');
      if (!scenario.bug) report('final', plural(t.runs, 'timeline') + ' of the correct cluster: <span class="good">0 broke</span>');
      return;
    }
    var row = state.found;
    el.huntCanvas.setAttribute('aria-label', plural(t.runs, 'timeline') + '; seed ' + row.seed + ' broke.');
    el.sum.textContent = 'Found it on the ' + ordinal(row.seed + 1) + ' timeline. Cutting it down to what causes it…';
    P.setStatus(demo, 'loading', 'Found it; cutting it down');
    startShrink(row);
  }

  function huntFailed(error) {
    state.phase = state.rows.length ? 'stopped' : 'idle';
    setButton();
    P.failStatus(demo, error, 'The hunt stopped');
    el.sum.textContent = error.offline
      ? 'The demo server is unreachable right now, so there are no timelines to show.'
      : error.message;
  }

  function stop() {
    state.epoch++;
    state.queue = [];
  }

  /* ── The shrink, and what it leaves ────────────────────────────────── */

  function startShrink(row) {
    var epoch = state.epoch;
    state.phase = 'shrinking';
    setButton();
    P.post('/api/worldline/shrink', {
      scenario: state.choice, seed: row.seed, max_runs: 400, time_budget_ms: 8000,
    }, { timeout: 40000 }).then(function (d) {
      if (epoch !== state.epoch) return;
      showResult(d, row);
    }, function (error) {
      if (epoch !== state.epoch) return;
      state.phase = 'done';
      setButton();
      P.failStatus(demo, error, 'Shrinking failed');
      el.sum.textContent = 'Found it on the ' + ordinal(row.seed + 1) + ' timeline, but it could not be cut down: ' +
        (error.offline ? 'the demo server is unreachable right now.' : error.message);
    });
  }

  function hideResult() {
    el.result.hidden = true;
    chart.run = null;
  }

  function showResult(d, row) {
    var run = d.run;
    var told = tell(run);
    state.phase = 'done';
    setButton();
    el.sum.textContent = tally();
    el.verdict.textContent = 'Found it on the ' + ordinal(row.seed + 1) + ' timeline: ' + told.verdict;

    el.moments.replaceChildren();
    told.moments.forEach(function (m, i) {
      var li = document.createElement('li');
      if (m.broke) li.className = 'is-broke';
      li.innerHTML = '<span class="wl-badge" aria-hidden="true">' + (i + 1) + '</span>' +
        '<span class="wl-when">' + moment(m.t) + '</span><span>' + P.esc(m.text) + '</span>';
      el.moments.appendChild(li);
    });

    var original = d.original, minimal = d.minimal;
    el.proof.innerHTML = 'WorldLine cut this timeline down from ' + plural(original.faults.length, 'fault') + ' and ' +
      plural(original.ops.length, 'client request') + ' to ' + P.num(minimal.faults.length) + ' and ' +
      P.num(minimal.ops.length) + ', in ' + plural(d.runs, 'rerun') + '. It is seed ' + P.num(d.seed) +
      ': replaying it gives the same trace, down to its hash <code class="wl-hash">' +
      P.esc(run.fingerprint.slice(0, 12)) + '…</code>, on any machine.';

    var bug = state.scenarios[state.choice].bug;
    el.whyBox.hidden = !bug;
    el.whyBox.open = false;
    if (bug) {
      el.why.innerHTML = '<p>The usual sequence, step by step. Servers and entry numbers vary from run to run.</p>' +
        '<ol>' + bug.story.map(function (s) { return '<li>' + P.esc(s) + '</li>'; }).join('') + '</ol>' +
        '<p><strong>The rule it breaks.</strong> ' + P.esc(bug.rule) + '</p>' +
        '<p><strong>The fix.</strong> ' + P.esc(bug.fix) + '</p>';
    }

    el.result.hidden = false;
    el.timeCanvas.setAttribute('aria-label', 'The failing timeline: ' + told.moments.map(function (m, i) {
      return (i + 1) + ', at ' + moment(m.t) + ': ' + m.text;
    }).join(' '));
    drawTimeline(run, told.moments);

    P.setStatus(demo, 'live', 'Broke at seed ' + P.num(d.seed));
    report('final', 'Broke at seed ' + P.num(d.seed) + ', shrunk to <span class="bad">' +
      plural(minimal.faults.length, 'fault') + ' and ' + plural(minimal.ops.length, 'operation') + '</span>');
  }

  /* ── Saying what broke ─────────────────────────────────────────────── */

  // The verdict, and the moments that make the run a failure, from the
  // check's own evidence.
  function tell(run) {
    var v = run.violation, e = v.evidence || {};
    if (v.kind === 'leader-completeness') {
      var entry = e.entry ? e.entry.replace('->', '→') : 'entry ' + e.index;
      return {
        verdict: 'the cluster lost an entry it had committed.',
        moments: [
          { t: e.committed_us, lane: e.committed_by,
            text: nameOf(run, e.committed_by) + ' commits ' + entry + '. Raft promises that every later leader holds it.' },
          { t: e.elected_us, lane: e.leader, broke: true,
            text: nameOf(run, e.leader) + ' is elected leader without it.' +
              (e.held_term != null ? ' Its log holds a different entry in that place.' : '') },
        ],
      };
    }
    if (v.kind === 'linearizability') {
      var ops = (e.ops || []).map(function (id) { return opById(run, id); }).filter(Boolean);
      ops.sort(function (a, b) { return doneAt(a) - doneAt(b); });
      return {
        verdict: 'clients were told things that cannot all be true.',
        moments: ops.map(function (op, i) {
          // Placed on the server that answered, when it answered.
          var reply = replyTo(run, op);
          return { t: reply ? reply[1] : doneAt(op), lane: reply ? reply[3] : null,
            broke: i === ops.length - 1, text: opText(run, op, reply) };
        }),
      };
    }
    return { verdict: v.title + '.', moments: [{ t: v.at_us, lane: null, broke: true, text: v.detail || v.title }] };
  }

  // A client operation: [id, client, kind, key, arg, invoke_us, complete_us, outcome, result].
  function opById(run, id) {
    for (var i = 0; i < run.ops.length; i++) if (run.ops[i][0] === id) return run.ops[i];
    return null;
  }
  function doneAt(op) { return op[6] >= 0 ? op[6] : op[5]; }
  // The reply that completed an operation: the message, of
  // [id, send_us, arrive_us, src, dst, label, tag, fate], that reached the
  // client when the operation completed.
  function replyTo(run, op) {
    var label = (run.labels || []).indexOf('ClientReply');
    if (label < 0 || op[6] < 0) return null;
    for (var i = 0; i < run.messages.length; i++) {
      var m = run.messages[i];
      if (m[5] === label && m[4] === op[1] && m[2] === op[6]) return m;
    }
    return null;
  }
  function opText(run, op, reply) {
    var who = nameOf(run, op[1]), kind = op[2], key = op[3], arg = op[4], result = op[8];
    var by = reply ? nameOf(run, reply[3]) : null;
    var what = kind === 'put' ? 'put ' + key + '=' + arg
      : kind === 'cas' ? 'cas ' + key + ' ' + arg[0] + '→' + arg[1]
      : kind + ' ' + key;
    if (op[7] !== 'ok') return who + "'s " + what + ' gets no answer.';
    if (kind === 'get') {
      var value = result == null ? 'unset' : result;
      return by ? by + ' tells ' + who + ' that ' + key + ' is ' + value + '.' : who + ' reads ' + key + ': it is ' + value + '.';
    }
    if (kind === 'cas') {
      var how = result ? 'succeeded' : 'failed';
      return by ? by + ' tells ' + who + ' its ' + what + ' ' + how + '.' : who + "'s " + what + ' ' + how + '.';
    }
    return by ? by + ' confirms ' + who + "'s " + what + '.' : who + "'s " + what + ' is confirmed.';
  }

  /* ── The failing timeline ──────────────────────────────────────────── */

  var chart = { run: null, model: null, moments: [], start: 0 };
  var LANE = 30, TOP = 30, BOTTOM = 22, LEFT = 30, RIGHT = 10;

  var timeView = P.canvas2d(el.timeCanvas, function (ctx, w, h) {
    if (chart.run) paintTimeline(ctx, w, h);
  });

  // Start the drawing once the timeline is on screen, so it is seen.
  var seen = 'IntersectionObserver' in window ? new IntersectionObserver(function (entries) {
    if (entries[entries.length - 1].isIntersecting && chart.run && !chart.start) {
      chart.start = performance.now();
      timeView.redraw();
    }
  }, { threshold: 0.6 }) : null;
  if (seen) seen.observe(el.timeCanvas);

  function drawTimeline(run, moments) {
    chart.run = run;
    chart.model = model(run);
    chart.moments = moments;
    chart.start = 0;
    el.timeCanvas.style.height = (TOP + chart.model.nodes.length * LANE + BOTTOM) + 'px';
    var crashes = chart.model.nodes.some(function (p) { return chart.model.down[p.id].length; });
    el.legendDown.hidden = !crashes;
    el.legendNet.hidden = !(chart.model.cuts.length || chart.model.loss.length);
    var box = el.timeCanvas.getBoundingClientRect();
    if (!seen || P.reducedMotion || (box.top < window.innerHeight * 0.8 && box.bottom > 0)) chart.start = performance.now();
    timeView.redraw();
  }

  // Each server's time down, time as leader, and the network faults, as intervals.
  function model(run) {
    var nodes = run.procs.filter(function (p) { return p.kind === 'node'; });
    var end = run.end_us, tail = end + Math.max(end * 0.04, 20000);
    var m = { nodes: nodes, end: tail, down: {}, leader: {}, cuts: [], loss: [] };
    nodes.forEach(function (p) { m.down[p.id] = []; m.leader[p.id] = []; });
    var crashed = {};
    (run.lifecycle || []).forEach(function (l) {
      if (!(l[1] in m.down)) return;
      if (!l[2]) crashed[l[1]] = l[0];
      else if (crashed[l[1]] != null) { m.down[l[1]].push([crashed[l[1]], l[0]]); delete crashed[l[1]]; }
    });
    Object.keys(crashed).forEach(function (pid) { m.down[pid].push([crashed[pid], tail]); });

    var LEADER = (run.role_names || []).indexOf('leader'), since = {};
    (run.roles || []).forEach(function (r) {
      var pid = r[1];
      if (!(pid in m.leader)) return;
      if (r[2] === LEADER) { if (since[pid] == null) since[pid] = r[0]; }
      else if (since[pid] != null) { m.leader[pid].push([since[pid], r[0]]); since[pid] = null; }
    });
    Object.keys(since).forEach(function (pid) { if (since[pid] != null) m.leader[pid].push([since[pid], tail]); });
    // A crash ends a leadership even where the roles do not say so.
    nodes.forEach(function (p) {
      m.leader[p.id] = m.leader[p.id].map(function (iv) {
        m.down[p.id].forEach(function (d) { if (d[0] >= iv[0] && d[0] < iv[1]) iv = [iv[0], d[0]]; });
        return iv;
      }).filter(function (iv) { return iv[1] > iv[0]; });
    });

    // A partition lasts until the next partition or heal; its smaller side is cut off.
    var cut = null, loss = null;
    (run.network || []).forEach(function (n) {
      if (n[1] === 'partition' || n[1] === 'heal') {
        if (cut) m.cuts.push([cut.t, n[0], cut.pids]);
        cut = null;
        if (n[1] === 'partition') {
          var groups = n[2].slice().sort(function (a, b) { return a.length - b.length; });
          cut = { t: n[0], pids: groups[0] };
        }
      } else if (n[1] === 'netcfg') {
        if (loss) m.loss.push([loss.t, n[0], loss.rate]);
        loss = n[2] > 0 ? { t: n[0], rate: n[2] / 1e6 } : null;
      }
    });
    if (cut) m.cuts.push([cut.t, tail, cut.pids]);
    if (loss) m.loss.push([loss.t, tail, loss.rate]);
    return m;
  }

  function paintTimeline(ctx, w, h) {
    var m = chart.model, nodes = m.nodes;
    var span = w - LEFT - RIGHT;
    var x = function (us) { return LEFT + (us / m.end) * span; };
    var laneY = {};
    nodes.forEach(function (p, i) { laneY[p.id] = TOP + LANE * (i + 0.5); });
    var bottomY = TOP + LANE * nodes.length;
    var p = chart.start ? Math.min(1, (performance.now() - chart.start) / SWEEP_MS) : 0;
    if (P.reducedMotion) p = 1;
    var now = (1 - Math.pow(1 - p, 3)) * m.end;

    // Lane names and the time axis are there from the start.
    ctx.font = '700 11px Archivo, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    nodes.forEach(function (node) {
      ctx.fillStyle = C.dim;
      ctx.fillText(node.name, 0, laneY[node.id]);
    });
    axis(ctx, x, m.end, w, h);

    // Everything else is revealed left to right.
    ctx.save();
    ctx.beginPath();
    ctx.rect(LEFT - 8, 0, x(now) - LEFT + 8, h);
    ctx.clip();

    // Network faults, behind the lanes: lost messages across all of them,
    // a partition on the side it cut off.
    m.loss.forEach(function (iv) {
      ctx.fillStyle = 'rgba(255,165,61,0.08)';
      ctx.fillRect(x(iv[0]), TOP - 4, x(iv[1]) - x(iv[0]), bottomY - TOP + 8);
    });
    m.cuts.forEach(function (iv) {
      ctx.fillStyle = 'rgba(255,165,61,0.17)';
      iv[2].forEach(function (pid) {
        if (laneY[pid] == null) return;
        ctx.fillRect(x(iv[0]), laneY[pid] - LANE / 2 + 2, x(iv[1]) - x(iv[0]), LANE - 4);
      });
    });

    nodes.forEach(function (node) {
      var y = laneY[node.id], downs = m.down[node.id];
      // The lane: a line while the server is up, dashes while it is down.
      var t = 0;
      ctx.lineWidth = 1;
      downs.concat([[m.end, m.end]]).forEach(function (d) {
        ctx.strokeStyle = 'rgba(199,211,255,0.34)';
        ctx.setLineDash([]);
        line(ctx, x(t), y, x(d[0]), y);
        if (d[1] > d[0]) {
          ctx.strokeStyle = 'rgba(199,211,255,0.16)';
          ctx.setLineDash([2, 4]);
          line(ctx, x(d[0]), y, x(d[1]), y);
        }
        t = d[1];
      });
      ctx.setLineDash([]);
      // Time as leader: a bright bar, red for the leader that broke the rules.
      m.leader[node.id].forEach(function (iv) {
        var bad = chart.moments.some(function (mo) { return mo.broke && mo.lane === node.id && mo.t <= iv[0] + 1; });
        ctx.shadowColor = bad ? 'rgba(255,70,100,0.8)' : 'rgba(199,211,255,0.7)';
        ctx.shadowBlur = 8;
        ctx.fillStyle = bad ? C.red : C.trace;
        bar(ctx, x(iv[0]), y - 3, Math.max(2, x(iv[1]) - x(iv[0])), 6);
        ctx.shadowBlur = 0;
      });
      // Crashes.
      downs.forEach(function (d) { cross(ctx, x(d[0]), y, 4.5, C.amber); });
    });
    ctx.restore();

    // The two moments, once the drawing reaches them.
    var placed = [];
    chart.moments.forEach(function (mo, i) {
      if (mo.t > now) return;
      var mx = x(mo.t), color = mo.broke ? C.red : C.trace;
      var bx = Math.min(w - 10, Math.max(LEFT + 2, mx));
      if (placed.length && bx - placed[placed.length - 1] < 22) bx = placed[placed.length - 1] + 22;
      placed.push(bx);
      ctx.strokeStyle = mo.broke ? 'rgba(255,70,100,0.75)' : 'rgba(238,242,255,0.5)';
      ctx.setLineDash([3, 3]);
      line(ctx, mx, 22, mx, bottomY + 2);
      ctx.setLineDash([]);
      if (bx !== mx) line(ctx, bx, 20, mx, 24);
      if (mo.lane != null && laneY[mo.lane] != null) {
        ctx.shadowColor = color; ctx.shadowBlur = 12;
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(mx, laneY[mo.lane], 4.5, 0, Math.PI * 2); ctx.fill();
        ctx.shadowBlur = 0;
      }
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(bx, 11, 9, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = mo.broke ? '#fff' : C.night;
      ctx.font = '800 11px Archivo, system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      ctx.fillText(String(i + 1), bx, 11.5);
      ctx.textAlign = 'left';
    });

    if (chart.start && p < 1) timeView.redraw();
  }

  function axis(ctx, x, end, w, h) {
    var rangeMs = end / 1000, step = niceStep(rangeMs, w < 560 ? 4 : 8);
    ctx.font = '500 11px Archivo, system-ui, sans-serif';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = C.dim;
    for (var t = 0; t <= rangeMs + 1e-9; t += step) {
      var tx = x(t * 1000);
      ctx.fillRect(tx, h - 18, 1, 4);
      ctx.textAlign = t === 0 ? 'left' : 'center';
      ctx.fillText(t >= 1000 ? P.num(t / 1000, 2) + ' s' : P.num(t) + ' ms', tx, h - 3);
    }
    ctx.textAlign = 'left';
  }

  function niceStep(range, count) {
    var raw = range / Math.max(1, count), mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var unit = [1, 2, 5, 10].find(function (u) { return u * mag >= raw; });
    return unit * mag;
  }
  function line(ctx, x0, y0, x1, y1) { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); }
  function bar(ctx, x0, y0, bw, bh) {
    var r = Math.min(3, bw / 2, bh / 2);
    ctx.beginPath();
    ctx.moveTo(x0 + r, y0); ctx.arcTo(x0 + bw, y0, x0 + bw, y0 + bh, r); ctx.arcTo(x0 + bw, y0 + bh, x0, y0 + bh, r);
    ctx.arcTo(x0, y0 + bh, x0, y0, r); ctx.arcTo(x0, y0, x0 + bw, y0, r);
    ctx.fill();
  }
  function cross(ctx, cx, cy, r, color) {
    ctx.strokeStyle = color; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(cx - r, cy - r); ctx.lineTo(cx + r, cy + r); ctx.moveTo(cx - r, cy + r); ctx.lineTo(cx + r, cy - r); ctx.stroke();
    ctx.lineWidth = 1;
  }

  /* ── Start ─────────────────────────────────────────────────────────── */

  function init() {
    P.setStatus(demo, 'loading', 'Loading');
    P.get('/api/worldline/scenarios').then(function (d) {
      (d.scenarios || []).forEach(function (s) { state.scenarios[s.name] = s; });
      buildMenu();
      var first = ORDER.filter(function (n) { return state.scenarios[n]; })[0];
      if (!first) { P.setStatus(demo, 'error', 'No scenarios'); return; }
      choose(first);
      // Hunt once, the first time most of the demo is on screen.
      if ('IntersectionObserver' in window) {
        var look = new IntersectionObserver(function (entries) {
          if (entries.some(function (e) { return e.isIntersecting; })) {
            look.disconnect();
            if (state.phase === 'idle' && state.choice === first) startHunt(false);
          }
        }, { threshold: 0.35 });
        look.observe(demo);
      }
    }, function (error) {
      P.failStatus(demo, error, 'Could not load the scenarios');
      el.sum.textContent = error.offline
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
