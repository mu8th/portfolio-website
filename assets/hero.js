/* Hero: a live Raft cluster the visitor can break.

   The cluster is the project's real Raft implementation running inside the
   WorldLine simulator on the server. The page plays the simulation's trace at
   a fraction of real speed and asks for more a little ahead of the playhead.
   Injecting a fault sends the complete fault list back; because a run is a
   pure function of its seed and its faults, the server can recompute the
   future from that instant and the picture simply continues.

   If the server cannot be reached the hero plays a recording made by the same
   code, and says so. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var hero = document.querySelector('[data-hero]');
  var canvas = hero && hero.querySelector('[data-hero-canvas]');
  if (!P || !P.Prism || !hero || !canvas) return;

  var panel = hero.querySelector('[data-cluster]');
  var el = {
    leader: panel.querySelector('[data-cluster-leader]'),
    acked: panel.querySelector('[data-cluster-acked]'),
    linear: panel.querySelector('[data-cluster-linear]'),
    safety: panel.querySelector('[data-cluster-safety]'),
    status: panel.querySelector('[data-cluster-status]'),
    pause: panel.querySelector('[data-cluster-pause]'),
    actions: panel.querySelectorAll('[data-cluster-act]'),
  };

  var SPEED = 0.16;            // virtual ms per real ms: the cluster runs about six times slower than life
  var START_MS = 1600;         // open on a cluster that already has a leader and a past
  var CHUNK_MS = 3000;         // how much future to ask for at a time
  var LEAD_MS = 1300;          // ask again when this little future is left
  var REACT_MS = 12;           // a fault lands this far ahead of the playhead

  var state = {
    seed: 7,
    faults: [],                // every fault injected so far, as the API's JSON
    horizon: 0,                // virtual ms up to which the trace is known
    known: 0,                  // virtual ms up to which the trace is still valid after an injection
    duration: 60000,
    loading: false,
    live: false,               // true once the server has answered
    recording: false,          // true when playing the bundled recording
    paused: P.reducedMotion,
    visible: false,
    acked: 0,
    checked: 0,
    linearizable: true,
    violation: null,
    epoch: 0,                  // bumps on every injection so stale answers are dropped
  };

  var prism = new P.Prism(canvas, {
    labels: hero.querySelector('[data-hero-labels]'),
    axis: [0.7, 0.42],
    onNode: function (pid, nodeState) {
      inject(nodeState === 'down' ? ['restart', pid] : ['crash', pid], nodeState === 'down' ? 'Restarting' : 'Crashing');
    },
  });
  if (!prism.ok) {
    hero.classList.add('no-webgl');
    el.status.textContent = 'This browser cannot draw the live view (WebGL 2 is unavailable).';
    disable(true);
    return;
  }
  prism.spotRadius = 0.62;
  prism.spotFloor = 0.32;
  prism.now = START_MS;

  function disable(off) {
    el.actions.forEach(function (b) { b.disabled = off; });
  }

  function layout() {
    // On narrow screens the canvas is a band above the text, so centre the ring in it.
    var narrow = window.matchMedia('(max-width: 979px)').matches;
    var rect = canvas.getBoundingClientRect();
    prism.axis = narrow ? [0.5, 0.47] : [0.725, 0.44];
    // Keep the ring clear of the headline: it may reach at most to just past the middle of the page.
    var ringPx = 0.29 * rect.height;
    prism.baseScale = narrow ? 1 : Math.min(1, (0.19 * rect.width) / Math.max(1, ringPx));
    prism.spotRadius = narrow ? 2 : 0.66;
    prism.spotFloor = narrow ? 1 : 0.3;
  }
  layout();
  window.addEventListener('resize', layout);

  /* ── Data ──────────────────────────────────────────────────────────── */

  function request(fromMs, untilMs) {
    return P.post('/api/worldline/live', {
      seed: state.seed,
      faults: state.faults,
      from_us: Math.round(fromMs * 1000),
      until_us: Math.round(untilMs * 1000),
    }, { timeout: 15000 });
  }

  function accept(run, fromMs) {
    prism.load(run, Math.round(fromMs * 1000));
    state.horizon = run.end_us / 1000;
    state.known = state.horizon;
    state.duration = run.duration_us / 1000;
    state.violation = run.violation;
    if (run.live) {
      state.checked = run.live.checked_ops;
      state.linearizable = run.live.linearizable;
    }
  }

  function extend() {
    if (state.loading || state.recording || state.horizon >= state.duration) return;
    state.loading = true;
    var epoch = state.epoch, from = state.horizon;
    request(from, Math.min(state.duration, from + CHUNK_MS)).then(function (run) {
      state.loading = false;
      if (epoch !== state.epoch) return;
      accept(run, from);
    }, function () {
      state.loading = false;
      if (epoch === state.epoch && !state.live) useRecording();
    });
  }

  function start() {
    state.loading = true;
    request(0, START_MS + CHUNK_MS).then(function (run) {
      state.loading = false;
      state.live = true;
      accept(run, 0);
      disable(false);
      say('Running on the server, seed ' + state.seed + '.');
    }, function () {
      state.loading = false;
      useRecording();
    });
  }

  function useRecording() {
    if (state.recording) return;
    state.recording = true;
    disable(true);
    fetch('assets/worldline-hero.json').then(function (r) { return r.json(); }).then(function (run) {
      prism.load(run, 0);
      state.horizon = state.known = run.end_us / 1000;
      state.duration = state.horizon;
      say('The demo server is unreachable. This is a recording of the same simulation.');
    }, function () {
      say('The demo server is unreachable, so the cluster cannot be shown.');
    });
    if (!P.worldlineHunted) P.board('worldline', 'Server unreachable', 'error');
  }

  function say(text) { el.status.textContent = text; }

  /* ── Injecting faults ──────────────────────────────────────────────── */

  /* Add faults just ahead of the playhead (each a WorldLine fault without its
     time: ['crash', 'leader', 2500000]) and recompute the future once. */
  function inject(faults, verb) {
    if (!state.live || state.recording) return;
    if (typeof faults[0] === 'string') faults = [faults];
    var last = state.faults.length ? state.faults[state.faults.length - 1][0] / 1000 : -1;
    var atMs = Math.max(prism.now + REACT_MS, last + 0.001);
    if (atMs >= state.duration - 100) return;
    if (state.faults.length + faults.length > 60) { restart('Starting a fresh cluster.'); return; }
    // Faults at the same instant fire in the order given.
    faults.forEach(function (fault) { state.faults.push([Math.round(atMs * 1000)].concat(fault)); });
    // Everything after the fault is now unknown: hold the playhead there until the answer arrives.
    state.epoch++;
    state.known = atMs;
    state.loading = true;
    var epoch = state.epoch;
    say(verb + '…');
    request(atMs, Math.min(state.duration, atMs + CHUNK_MS)).then(function (run) {
      if (epoch !== state.epoch) return;
      state.loading = false;
      accept(run, atMs);
      say('Running on the server, seed ' + state.seed + ', ' + state.faults.length + (state.faults.length === 1 ? ' fault' : ' faults') + ' injected.');
    }, function (error) {
      if (epoch !== state.epoch) return;
      state.loading = false;
      state.faults.length -= faults.length;
      state.known = state.horizon;
      say(error && error.status === 429 ? error.message : 'The server did not answer, so the fault was not applied.');
    });
  }

  function restart(message) {
    state.seed += 1;
    state.faults = [];
    state.epoch++;
    state.horizon = state.known = 0;
    prism.now = START_MS;
    say(message);
    start();
  }

  function act(name) {
    var model = prism.model;
    if (name === 'crash-leader') inject(['crash', 'leader', 2500000], 'Crashing the leader');
    else if (name === 'isolate-leader') inject(['isolate', 'leader', 3500000], 'Isolating the leader');
    else if (name === 'loss') inject(['loss', 300000, 4000000], 'Dropping messages');
    else if (name === 'heal') {
      var faults = [['heal'], ['loss', 0]];
      for (var i = 0; i < model.nodes; i++) {
        var s = model.stateAt(i, prism.now);
        if (s && s.state === 3) faults.push(['restart', model.procs[i].id]);
      }
      inject(faults, 'Healing');
    }
  }
  el.actions.forEach(function (button) {
    button.addEventListener('click', function () { act(button.getAttribute('data-cluster-act')); });
  });

  el.pause.addEventListener('click', function () {
    state.paused = !state.paused;
    el.pause.setAttribute('aria-pressed', state.paused ? 'true' : 'false');
    el.pause.textContent = state.paused ? 'Play' : 'Pause';
  });
  if (state.paused) { el.pause.setAttribute('aria-pressed', 'true'); el.pause.textContent = 'Play'; }

  /* ── Readout ───────────────────────────────────────────────────────── */

  var shown = {};
  function show(key, text, tone) {
    if (shown[key] === text + tone) return;
    shown[key] = text + tone;
    el[key].textContent = text;
    el[key].className = tone ? 'is-' + tone : '';
  }

  function readout() {
    var model = prism.model, now = prism.now;
    if (!model.nodes) return;
    var leader = model.leaderAt(now);
    var leaderText = leader < 0 ? 'none, electing' : model.procs[leader].name + ', term ' + model.stateAt(leader, now).term;
    show('leader', leaderText, leader < 0 ? 'warn' : '');
    var acked = 0, marks = model.marks;
    for (var i = 0; i < marks.length && marks[i].t <= now; i++) if (marks[i].kind === 'ack' && marks[i].write) acked++;
    show('acked', P.num(acked), '');
    // The project index's WorldLine row reports this cluster until the hunt below has a result.
    if (!state.recording && !P.worldlineHunted) {
      P.board('worldline', leader < 0
        ? 'Live cluster: electing a leader'
        : 'Live cluster: ' + P.esc(leaderText) + ', ' + P.num(acked) + ' writes acknowledged');
    }
    if (state.violation) {
      show('safety', 'broken', 'bad');
      show('linear', 'see below', 'bad');
    } else {
      show('safety', '4 of 4 hold', 'good');
      show('linear', state.recording ? 'recorded' : state.linearizable ? 'linearizable' : 'not linearizable',
        state.recording ? '' : state.linearizable ? 'good' : 'bad');
    }
  }

  /* ── Frame loop ────────────────────────────────────────────────────── */

  var last = 0, raf = 0, pointer = [0, 0], frames = 0, slow = 0;
  function frame(time) {
    raf = requestAnimationFrame(frame);
    var dt = last ? Math.min(0.1, (time - last) / 1000) : 0.016;
    last = time;
    if (!state.paused) {
      var next = prism.now + dt * 1000 * SPEED;
      // Never play past what is known to be true.
      prism.now = Math.min(next, Math.max(prism.now, state.known));
      if (state.recording && prism.now >= state.duration - 50) prism.now = START_MS;
      if (!state.recording && state.live) {
        if (state.horizon - prism.now < LEAD_MS) extend();
        if (prism.now >= state.duration - 200) restart('Starting a fresh cluster.');
      }
    }
    prism.parallax[0] += (pointer[0] - prism.parallax[0]) * Math.min(1, dt * 3);
    prism.parallax[1] += (pointer[1] - prism.parallax[1]) * Math.min(1, dt * 3);
    prism.render(dt);
    if (++frames % 6 === 0) readout();
    // A machine that cannot keep up gets the cheaper picture: less glow, then fewer pixels.
    if (dt > 0.034) slow++; else slow = Math.max(0, slow - 1);
    if (slow > 50) {
      slow = 0;
      if (prism.stage.glow > 1) prism.stage.glow = 1;
      else if (prism.stage.maxDpr > 1) prism.stage.maxDpr = 1;
      else prism.stage.glow = 0;
    }
  }

  P.whileVisible(hero, function (visible) {
    state.visible = visible;
    cancelAnimationFrame(raf);
    last = 0;
    if (visible) raf = requestAnimationFrame(frame);
  });

  if (!P.reducedMotion && window.matchMedia('(pointer: fine)').matches) {
    hero.addEventListener('pointermove', function (e) {
      var rect = hero.getBoundingClientRect();
      pointer[0] = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
      pointer[1] = -((e.clientY - rect.top) / rect.height - 0.5) * 2;
    });
    hero.addEventListener('pointerleave', function () { pointer[0] = 0; pointer[1] = 0; });
  }

  disable(true);
  start();
})();
