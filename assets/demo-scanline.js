/* ScanLine demo: an editor, a picture, and the compiler between them.

   The program in the editor is sent to the server, where ScanLine compiles it
   to WebAssembly (/api/scanline/compile). The module comes back and runs here,
   in this browser, on every core (assets/scanline-runtime.js). Nothing is
   drawn on the server.

   Three things can be asked of it:
     * edit the program or move its params, and see the picture change;
     * switch compiler passes on and off, and see what each is worth;
     * measure four builds of the same program on this machine, and check that
       all four drew the same bytes, and that those bytes match what the
       reference interpreter computes on the server. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var SL = window.ScanLine;
  var demo = document.querySelector('[data-demo="scanline"]');
  if (!P || !demo) return;

  var $ = function (sel) { return demo.querySelector(sel); };
  var el = {
    programs: $('[data-sl-programs]'), about: $('[data-sl-about]'),
    editor: $('[data-sl-editor]'), code: $('[data-sl-code]'), paint: $('[data-sl-paint]'),
    gutter: $('[data-sl-gutter]'), error: $('[data-sl-error]'),
    canvas: $('[data-sl-canvas]'), hud: $('[data-sl-hud]'), stage: $('[data-sl-stage]'),
    play: $('[data-sl-play]'), reset: $('[data-sl-reset]'),
    params: $('[data-sl-params]'),
    measure: $('[data-sl-measure]'), ladder: $('[data-sl-ladder]'), verdict: $('[data-sl-verdict]'),
    switches: $('[data-sl-switches]'), stages: $('[data-sl-stages]'), passes: $('[data-sl-passes]'),
    ir: $('[data-sl-ir]'), irNote: $('[data-sl-ir-note]'),
    wat: $('[data-sl-wat]'), watNote: $('[data-sl-wat-note]'),
  };

  var NONE = { inline: false, simplify: false, if_convert: false, unroll: false, licm: false,
               dce: false, trees: false, simd: false };
  var BENCH = { width: 480, height: 270 };   // the frame the four builds are timed on
  var CHECK_POINTS = 24;                     // pixels the server's interpreter recomputes
  var PASSES = 6;                            // anti-aliasing passes of a still

  var state = {
    ready: false, programs: [], notes: [], chosen: null, source: '',
    options: null,            // the compiler switches, as the server names them
    answer: null,             // the last successful compile answer
    program: null,            // that answer, loaded into the worker pool
    view: null, epoch: 0, playing: false, playScale: 0.5,
    time: 0, mouse: [0, 0], params: {},
    tab: 'passes', explain: null, explainKey: '',
    measuring: false, board: null,
  };

  var compileTimer = 0;

  /* ── Formatting ────────────────────────────────────────────────────── */

  function ms(value) {
    if (value >= 100) return P.num(value) + ' ms';
    if (value >= 10) return P.num(value, 1) + ' ms';
    return P.num(value, 2) + ' ms';
  }
  function times(value) { return (value >= 10 ? P.num(value) : P.num(value, 1)) + '×'; }
  function kb(bytes) { return bytes >= 10240 ? P.num(bytes / 1024) + ' KB' : P.num(bytes / 1024, 1) + ' KB'; }
  function plural(n, one, many) { return P.num(n) + ' ' + (n === 1 ? one : many || one + 's'); }
  function cores(n) { return n === 1 ? 'one core' : n + ' cores'; }

  // An error never replaces a result, and the page-load measurement never
  // replaces one the visitor ran.
  function report(kind, html) {
    var rank = { error: 1, early: 2, final: 3 };
    if (state.board && rank[state.board] > rank[kind]) return;
    state.board = kind;
    P.board('scanline', html, kind === 'error' ? 'error' : undefined);
  }

  /* ── The editor ────────────────────────────────────────────────────── */

  var KEYWORDS = /^(fn|let|var|if|else|while|for|in|return|break|param|const|true|false)$/;
  var TYPES = /^(f32|i32|bool|vec2|vec3)$/;
  var TOKEN = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(\b0x[0-9a-fA-F_]+\b|\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([A-Za-z_]\w*)|(\s+)|([\s\S])/g;

  // The program as HTML: comments, numbers, keywords, types and calls marked;
  // `mark` is a [start, end) range to underline (the compiler's error).
  function highlight(text, mark) {
    var out = '', at = 0, m;
    TOKEN.lastIndex = 0;
    function put(cls, piece, start) {
      var html = P.esc(piece);
      if (cls) html = '<span class="' + cls + '">' + html + '</span>';
      if (mark && start < mark[1] && start + piece.length > mark[0]) {
        html = '<span class="sl-bad">' + html + '</span>';
      }
      out += html;
    }
    while ((m = TOKEN.exec(text))) {
      var piece = m[0];
      var cls = '';
      if (m[1]) cls = 'sl-c';
      else if (m[2]) cls = 'sl-n';
      else if (m[3]) {
        if (KEYWORDS.test(piece)) cls = 'sl-k';
        else if (TYPES.test(piece)) cls = 'sl-t';
        else if (text.charAt(TOKEN.lastIndex) === '(') cls = 'sl-f';
      }
      put(cls, piece, at);
      at += piece.length;
    }
    return out + '\n';
  }

  function paint(mark) {
    var text = el.code.value;
    el.paint.innerHTML = highlight(text, mark);
    var lines = text.split('\n').length;
    if (el.gutter.childElementCount !== lines) {
      var html = '';
      for (var i = 1; i <= lines; i++) html += '<div>' + i + '</div>';
      el.gutter.innerHTML = html;
    }
    syncScroll();
  }

  function syncScroll() {
    el.paint.scrollTop = el.code.scrollTop;
    el.paint.scrollLeft = el.code.scrollLeft;
    el.gutter.scrollTop = el.code.scrollTop;
  }

  function showError(error) {
    if (!error) {
      el.error.hidden = true;
      el.editor.classList.remove('has-error');
      paint(null);
      return;
    }
    el.error.hidden = false;
    el.editor.classList.add('has-error');
    var sentence = function (text) {
      text = text.charAt(0).toUpperCase() + text.slice(1);
      return /[.?!]$/.test(text) ? text : text + '.';
    };
    el.error.innerHTML = '<strong>Line ' + P.num(error.line) + '.</strong> ' + P.esc(sentence(error.message)) +
      (error.hint ? ' <span>' + P.esc(sentence(error.hint)) + '</span>' : '');
    paint([error.start, error.end]);
  }

  el.code.addEventListener('input', function () {
    paint(null);
    state.source = el.code.value;
    clearTimeout(compileTimer);
    compileTimer = setTimeout(compile, 380);
  });
  el.code.addEventListener('scroll', syncScroll);
  el.code.addEventListener('keydown', function (e) {
    if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    // Tab indents. Escape, then Tab, leaves the editor as usual.
    if (el.code.dataset.escape === '1') { el.code.dataset.escape = ''; return; }
    e.preventDefault();
    var start = el.code.selectionStart, end = el.code.selectionEnd;
    el.code.setRangeText('    ', start, end, 'end');
    el.code.dispatchEvent(new Event('input'));
  });
  el.code.addEventListener('keyup', function (e) {
    if (e.key === 'Escape') el.code.dataset.escape = '1';
  });

  /* ── Drawing ───────────────────────────────────────────────────────── */

  function frameSize(scale) {
    var rect = el.canvas.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 1.5) * (scale || 1);
    return [SL.evenWidth(rect.width * dpr), Math.max(2, Math.round(rect.height * dpr))];
  }

  function lanes() { return state.program && state.program.simd ? ', four pixels per instruction' : ''; }

  // One sharp frame, then smoothing passes. `quick` shows a small stretched
  // frame first, for changes that should feel immediate.
  function still(quick) {
    if (!state.program || state.measuring) return;
    dragPending = false;   // whatever rough frame was on its way is now out of date
    var size = frameSize(1);
    state.view.state.time = state.time;
    state.view.state.mouse = state.mouse;
    state.view.state.params = state.params;
    var best = Infinity;
    state.view.still({
      width: size[0], height: size[1], passes: PASSES, preview: quick ? 0.3 : 0,
      onPass: function (pass, stats) {
        // Report the fastest pass: the first ones run before the browser has
        // swapped in its optimized code for a program it has just received.
        if (stats.ms >= best) return;
        best = stats.ms;
        el.hud.textContent = P.num(stats.width) + ' × ' + P.num(stats.height) + ' in ' + ms(stats.ms) +
          ' on ' + cores(SL.cores) + lanes();
        el.stage.classList.add('is-drawn');
      },
      onError: drawFailed,
    });
  }

  // While a control is being dragged: small frames only, as fast as they come.
  var dragging = false, dragPending = false;
  function sketch() {
    if (!state.program || state.measuring || state.playing) return;
    if (dragPending) return;
    dragPending = true;
    var size = frameSize(1);
    state.view.state.time = state.time;
    state.view.state.mouse = state.mouse;
    state.view.state.params = state.params;
    state.view.still({
      width: size[0], height: size[1], preview: 0.34, previewOnly: true,
      onPreview: function () {
        dragPending = false;
        if (!dragging) still(false);
      },
      onError: function (error) { dragPending = false; drawFailed(error); },
    });
  }

  function play() {
    if (!state.program || state.measuring) return;
    dragPending = false;
    var size = frameSize(state.playScale);
    state.view.state.time = state.time;
    state.view.state.mouse = state.mouse;
    state.view.state.params = state.params;
    var slow = 0;
    state.view.play({
      width: size[0], height: size[1],
      onFrame: function (f) {
        state.time = state.view.state.time;
        el.hud.textContent = P.num(f.fps) + ' frames per second at ' + P.num(f.width) + ' × ' + P.num(f.height) +
          ' on ' + cores(SL.cores) + lanes();
        // Hold a watchable frame rate: draw smaller frames if these are slow,
        // larger ones if there is time to spare.
        if (f.ms > 45 && state.playScale > 0.2) slow++;
        else if (f.ms < 11 && state.playScale < 1) slow--;
        else slow = 0;
        if (Math.abs(slow) >= 8) {
          state.playScale = Math.min(1, Math.max(0.2, state.playScale * (slow > 0 ? 0.75 : 1.25)));
          play();
        }
      },
      onError: drawFailed,
    });
  }

  function draw(quick) {
    if (state.playing) play(); else still(quick);
  }

  function drawFailed(error) {
    setPlaying(false);
    el.hud.textContent = error.message + ' Check the program for a loop that never ends.';
    P.setStatus(demo, 'error', 'Stopped');
  }

  function setPlaying(on) {
    state.playing = on;
    el.play.textContent = on ? 'Pause' : 'Play';
    el.play.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (!on && state.view) state.view.stop();
  }

  el.play.addEventListener('click', function () {
    if (!state.program) return;
    setPlaying(!state.playing);
    draw(false);
  });

  el.reset.addEventListener('click', function () {
    var chosen = state.programs.filter(function (p) { return p.id === state.chosen; })[0];
    if (chosen) choose(chosen.id);
  });

  // Drag on the picture to move the program's `mouse`.
  function pointerTo(e) {
    var rect = el.canvas.getBoundingClientRect();
    var aspect = rect.width / Math.max(1, rect.height);
    state.mouse = [
      ((e.clientX - rect.left) / rect.width * 2 - 1) * aspect,
      1 - (e.clientY - rect.top) / rect.height * 2,
    ];
  }
  el.canvas.addEventListener('pointerdown', function (e) {
    if (!state.program) return;
    dragging = true;
    el.canvas.setPointerCapture(e.pointerId);
    pointerTo(e);
    if (!state.playing) sketch();
  });
  el.canvas.addEventListener('pointermove', function (e) {
    if (!dragging) return;
    pointerTo(e);
    if (!state.playing) sketch();
  });
  function release() {
    if (!dragging) return;
    dragging = false;
    if (!state.playing && !dragPending) still(false);
  }
  el.canvas.addEventListener('pointerup', release);
  el.canvas.addEventListener('pointercancel', release);
  el.canvas.addEventListener('keydown', function (e) {
    var step = { ArrowLeft: [-0.08, 0], ArrowRight: [0.08, 0], ArrowUp: [0, 0.08], ArrowDown: [0, -0.08] }[e.key];
    if (!step || !state.program) return;
    e.preventDefault();
    state.mouse = [state.mouse[0] + step[0], state.mouse[1] + step[1]];
    draw(true);
  });

  /* ── Params: the controls a program declares ───────────────────────── */

  function hex(color) {
    return '#' + color.map(function (c) {
      return ('0' + Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16)).slice(-2);
    }).join('');
  }
  function unhex(text) {
    return [1, 3, 5].map(function (i) { return parseInt(text.slice(i, i + 2), 16) / 255; });
  }

  function buildParams(uniforms) {
    el.params.replaceChildren();
    // A program's framing params are for whoever embeds it, not for a slider.
    var shown = uniforms.filter(function (u) { return !/^(center_[xy]|sky)$/.test(u.name); });
    el.params.hidden = !shown.length;
    shown.forEach(function (u) {
      var label = document.createElement('label');
      label.className = 'sl-param';
      var name = document.createElement('span');
      name.textContent = u.name.replace(/_/g, ' ');
      label.appendChild(name);
      var current = Object.prototype.hasOwnProperty.call(state.params, u.name) ? state.params[u.name]
        : (u.type === 'vec3' ? u.default : u.default[0]);
      var input = document.createElement('input');
      var out = document.createElement('output');
      if (u.type === 'vec3') {
        input.type = 'color';
        input.value = hex(current);
        input.addEventListener('input', function () { state.params[u.name] = unhex(input.value); nudge(); });
      } else if (u.type === 'bool') {
        input.type = 'checkbox';
        input.checked = !!current;
        input.addEventListener('change', function () { state.params[u.name] = input.checked; draw(true); });
      } else {
        var lo = u.min == null ? (u.type === 'i32' ? 0 : Math.min(0, current * 2)) : u.min;
        var hi = u.max == null ? (u.type === 'i32' ? Math.max(16, current * 2) : Math.max(1, current * 2)) : u.max;
        input.type = 'range';
        input.min = lo; input.max = hi;
        input.step = u.type === 'i32' ? 1 : (hi - lo) / 400;
        input.value = current;
        var show = function () {
          var v = Number(input.value);
          out.textContent = u.type === 'i32' ? P.num(v) : v.toFixed(Math.abs(hi - lo) >= 20 ? 1 : Math.abs(hi - lo) >= 2 ? 2 : 3);
        };
        show();
        input.addEventListener('input', function () {
          state.params[u.name] = Number(input.value);
          show();
          nudge();
        });
        input.addEventListener('change', function () { dragging = false; if (!state.playing) still(false); });
        label.appendChild(out);
      }
      label.insertBefore(input, out.parentNode === label ? out : null);
      el.params.appendChild(label);
    });
  }

  // A control moved: redraw right away, roughly; sharpen when it settles.
  var settle = 0;
  function nudge() {
    if (state.playing) return;
    dragging = true;
    sketch();
    clearTimeout(settle);
    settle = setTimeout(function () { dragging = false; if (!dragPending) still(false); }, 220);
  }

  /* ── Compiling ─────────────────────────────────────────────────────── */

  function currentOptions() {
    var options = Object.assign({}, state.options);
    if (!SL.simd) options.simd = false;
    if (options.simd) options.inline = true;   // the vectorizer needs one function
    return options;
  }

  function compile() {
    clearTimeout(compileTimer);
    var epoch = ++state.epoch;
    var source = el.code.value;
    var options = currentOptions();
    P.setStatus(demo, 'loading', 'Compiling on the server…');
    P.post('/api/scanline/compile', { source: source, options: options }, { timeout: 25000 })
      .then(function (answer) {
        if (epoch !== state.epoch) return null;
        if (!answer.ok) {
          showError(answer.error);
          P.setStatus(demo, 'error', 'Line ' + answer.error.line + ' does not compile');
          return null;
        }
        return SL.load(answer).then(function (program) {
          if (epoch !== state.epoch) return;
          showError(null);
          state.answer = answer;
          state.program = program;
          state.source = source;
          state.view.use(program);
          buildParams(answer.uniforms);
          showPipeline(answer);
          if (state.tab !== 'passes') loadListing();
          P.setStatus(demo, 'live', 'Compiled in ' + ms(answer.ms) + ' on the server, ' + kb(answer.bytes) +
            ' of WebAssembly');
          draw(false);
        });
      })
      .catch(function (error) {
        if (epoch !== state.epoch) return;
        P.failStatus(demo, error, error.status === 429 ? 'Too many edits; wait a moment' : 'Could not compile');
        if (!state.program) report('error', error.offline ? 'Server unreachable' : 'Could not compile');
      });
  }

  function choose(id) {
    var program = state.programs.filter(function (p) { return p.id === id; })[0];
    if (!program) return;
    state.chosen = id;
    state.params = {};
    state.mouse = [0, 0];
    state.time = 0;
    state.playScale = 0.5;
    setPlaying(false);
    Array.prototype.forEach.call(el.programs.children, function (b) {
      b.setAttribute('aria-checked', b.dataset.program === id ? 'true' : 'false');
      b.tabIndex = b.dataset.program === id ? 0 : -1;
    });
    el.about.textContent = program.about;
    el.code.value = program.source;
    el.code.scrollTop = 0;
    paint(null);
    clearLadder();
    compile();
  }

  /* ── What the compiler did ─────────────────────────────────────────── */

  function buildSwitches() {
    el.switches.replaceChildren();
    state.notes.forEach(function (note) {
      var label = document.createElement('label');
      label.className = 'switch sl-switch';
      label.title = note.about;
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!state.options[note.key];
      if (note.key === 'simd' && !SL.simd) {
        input.checked = false; input.disabled = true;
        label.classList.add('is-disabled');
        label.title = 'This browser has no WebAssembly SIMD.';
      }
      input.addEventListener('change', function () {
        state.options[note.key] = input.checked;
        // SIMD works on one function, so it brings inlining along.
        if (note.key === 'simd' && input.checked) setSwitch('inline', true);
        if (note.key === 'inline' && !input.checked) setSwitch('simd', false);
        clearLadder();
        compile();
      });
      input.dataset.option = note.key;
      var track = document.createElement('span');
      track.className = 'switch-track';
      var text = document.createElement('span');
      text.textContent = note.label;
      label.appendChild(input); label.appendChild(track); label.appendChild(text);
      el.switches.appendChild(label);
    });
  }
  function setSwitch(key, on) {
    state.options[key] = on;
    var input = el.switches.querySelector('[data-option="' + key + '"]');
    if (input && !input.disabled) input.checked = on;
  }

  function showPipeline(answer) {
    var s = answer.stages;
    el.stages.innerHTML = [
      [P.num(s.characters), 'characters'], [P.num(s.tokens), 'tokens'],
      [P.num(s.instructions_lowered), 'instructions as written'],
      [P.num(s.instructions_final), 'after the passes'],
      [P.num(s.wasm_bytes), 'bytes of WebAssembly'],
    ].map(function (pair) {
      return '<li><b class="num">' + pair[0] + '</b> ' + pair[1] + '</li>';
    }).join('');

    // One row per pass that changed something; the rest are counted.
    var top = 1, quiet = 0;
    answer.passes.forEach(function (p) { top = Math.max(top, p.before, p.after); });
    var rows = answer.passes.filter(function (p) {
      if (p.before === p.after && p.name !== 'vectorize') { quiet++; return false; }
      return true;
    }).map(function (p) {
      var grew = p.after > p.before;
      return '<tr><th scope="row">' + P.esc(p.name) + '</th>' +
        '<td class="num">' + P.num(p.before) + ' → ' + P.num(p.after) + '</td>' +
        '<td><span class="sl-bar"><i style="width:' + (100 * p.before / top).toFixed(1) + '%"></i>' +
        '<i class="' + (grew ? 'is-more' : 'is-less') + '" style="width:' + (100 * p.after / top).toFixed(1) + '%"></i></span></td>' +
        '<td class="num">' + ms(p.ms) + '</td></tr>';
    }).join('');
    el.passes.innerHTML = rows
      ? '<table><caption class="sr-only">What each pass did to the instruction count</caption>' +
        '<thead><tr><th scope="col">Pass</th><th scope="col">Instructions</th><th scope="col"><span class="sr-only">Before and after</span></th><th scope="col">Time</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table>' +
        (quiet ? '<p class="field-note">' + plural(quiet, 'more pass', 'more passes') + ' ran and found nothing left to do.</p>' : '')
      : '<p class="empty">Every pass is off: this is the program translated as written.</p>';
  }

  function loadListing() {
    if (state.tab === 'passes' || !state.answer) return;
    var key = JSON.stringify([state.source, currentOptions()]);
    var tab = state.tab;
    var pane = tab === 'ir' ? el.ir : el.wat;
    var note = tab === 'ir' ? el.irNote : el.watNote;
    var show = function (data) {
      var text = tab === 'ir' ? data.ir : data.wat;
      pane.textContent = text;
      var lines = text.split('\n').length;
      note.textContent = tab === 'ir'
        ? 'The program after the passes, in the compiler\'s own form: ' + plural(lines, 'line') +
          '. Every value is defined exactly once, so v12 always means the result of one operation.'
        : 'The module this page is running, as WebAssembly text: ' + plural(lines, 'line') + '.';
    };
    if (state.explainKey === key && state.explain) { show(state.explain); return; }
    pane.textContent = 'Loading…';
    note.textContent = '';
    P.post('/api/scanline/compile', { source: state.source, options: currentOptions(), explain: true }, { timeout: 25000 })
      .then(function (data) {
        if (!data.ok) return;
        state.explain = data; state.explainKey = key;
        if (state.tab === tab) show(data);
      })
      .catch(function () { pane.textContent = 'The listing could not be loaded.'; });
  }

  P.tabs(demo.querySelector('[data-sl-tabs]'), function (tab) {
    state.tab = tab;
    loadListing();
  });

  /* ── Measure this machine ──────────────────────────────────────────── */

  var BUILDS = [
    { id: 'plain', label: 'As written', note: 'no optimization, one core', options: NONE, workers: 1 },
    { id: 'optimized', label: 'Optimized', note: 'every pass, one core', options: {}, workers: 1 },
    { id: 'simd', label: 'Four pixels at a time', note: 'SIMD, one core', options: { simd: true }, workers: 1, simd: true },
    { id: 'cores', label: 'On every core', note: 'SIMD, ' + (SL ? SL.cores : 1) + ' cores', options: { simd: true }, workers: 0, simd: true },
  ];

  function clearLadder() {
    el.ladder.replaceChildren();
    el.verdict.textContent = '';
    el.verdict.className = 'sl-verdict';
  }

  function ladderRow(build) {
    var li = document.createElement('li');
    li.innerHTML = '<span class="sl-rung-name"><b>' + P.esc(build.label) + '</b> <small>' + P.esc(build.note) + '</small></span>' +
      '<span class="sl-rung-bar"><i></i></span>' +
      '<span class="sl-rung-ms num">…</span><span class="sl-rung-x num"></span><span class="sl-rung-same"></span>';
    el.ladder.appendChild(li);
    return li;
  }

  function checkPoints(width, height) {
    var points = [];
    for (var i = 0; i < CHECK_POINTS; i++) {
      // A fixed scatter (the golden ratio keeps it even) across the frame.
      var x = Math.floor(((i * 0.618034 + 0.31) % 1) * width);
      var y = Math.floor(((i + 0.5) / CHECK_POINTS) * height);
      points.push([Math.min(width - 1, x), Math.min(height - 1, y)]);
    }
    return points;
  }

  // Time each build on the same frame; compare every build's bytes with the
  // first; then ask the server's interpreter for a few of the same pixels.
  function measureAll(options) {
    options = options || {};
    var source = state.source;
    var builds = BUILDS.filter(function (b) { return !b.simd || SL.simd; });
    if (options.quick) builds = [builds[0], builds[builds.length - 1]];
    var frameState = {
      time: Math.fround(state.time), params: Object.assign({}, state.params),
      mouse: [Math.fround(state.mouse[0]), Math.fround(state.mouse[1])],
    };
    var size = options.quick ? { width: 320, height: 180 } : BENCH;
    var results = [];
    var rows = options.quick ? [] : builds.map(ladderRow);

    function one(i) {
      if (i >= builds.length) return Promise.resolve();
      var build = builds[i];
      if (rows[i]) rows[i].classList.add('is-running');
      return P.post('/api/scanline/compile', { source: source, options: build.options }, { timeout: 25000 })
        .then(function (answer) {
          if (!answer.ok) throw new Error('The program does not compile.');
          return SL.load(answer);
        })
        .then(function (program) {
          var row = rows[i];
          return SL.measure(program, {
            width: size.width, height: size.height, workers: build.workers || SL.cores,
            minTime: options.quick ? 350 : 1300, budget: options.quick ? 900 : 3600,
            minFrames: options.quick ? 2 : 3,
            time: frameState.time, mouse: frameState.mouse, params: frameState.params, rows: 6,
            onFrame: function (best) {
              if (row) row.querySelector('.sl-rung-ms').textContent = ms(best);
            },
          });
        })
        .then(function (result) {
          result.build = build;
          result.same = !results.length || SL.sameBytes(result.pixels, results[0].pixels);
          results.push(result);
          if (rows[i]) fillRow(rows[i], result, results);
          return one(i + 1);
        });
    }

    return one(0).then(function () { return { results: results, frame: frameState, size: size, source: source }; });
  }

  function fillRow(row, result, results) {
    row.classList.remove('is-running');
    var slowest = results[0].ms;
    row.querySelector('.sl-rung-ms').textContent = ms(result.ms);
    row.querySelector('.sl-rung-x').textContent = results.length > 1 ? times(slowest / result.ms) + ' faster' : 'the baseline';
    var same = row.querySelector('.sl-rung-same');
    if (results.length > 1) {
      same.textContent = result.same ? 'same bytes' : 'different bytes';
      same.className = 'sl-rung-same ' + (result.same ? 'is-same' : 'is-different');
    }
    // One linear scale for every row, set by the slowest build.
    Array.prototype.forEach.call(el.ladder.children, function (li, index) {
      if (results[index]) li.querySelector('.sl-rung-bar i').style.width = Math.max(0.6, 100 * results[index].ms / slowest).toFixed(2) + '%';
    });
  }

  function verify(run) {
    var first = run.results[0];
    var points = checkPoints(first.width, first.height);
    return P.post('/api/scanline/check', {
      source: run.source, width: first.width, height: first.height, time: run.frame.time,
      mouse: run.frame.mouse, params: run.frame.params, pixels: points,
    }, { timeout: 25000 }).then(function (answer) {
      if (!answer.ok) return null;
      var matched = 0;
      answer.pixels.forEach(function (want, i) {
        var at = (points[i][1] * first.width + points[i][0]) * 4;
        if (want[0] === first.pixels[at] && want[1] === first.pixels[at + 1] &&
            want[2] === first.pixels[at + 2] && want[3] === first.pixels[at + 3]) matched++;
      });
      return { checked: answer.pixels.length, matched: matched, complete: answer.complete };
    });
  }

  function summary(run) {
    var first = run.results[0], last = run.results[run.results.length - 1];
    return { speedup: first.ms / last.ms, from: first.ms, to: last.ms,
             same: run.results.every(function (r) { return r.same; }), bytes: first.pixels.length };
  }

  el.measure.addEventListener('click', function () {
    if (state.measuring || !state.program) return;
    var wasPlaying = state.playing;
    setPlaying(false);
    state.view.stop();
    state.measuring = true;
    el.measure.setAttribute('aria-busy', 'true');
    clearLadder();
    el.verdict.textContent = 'Measuring ' + P.num(BENCH.width) + ' × ' + P.num(BENCH.height) + ' frames. The first build is the slow one.';
    var done = function () {
      state.measuring = false;
      el.measure.removeAttribute('aria-busy');
      el.measure.textContent = 'Measure again';
      // The pool now holds the benchmark's builds; put the editor's back.
      SL.load(state.answer).then(function (program) {
        state.program = program;
        state.view.use(program);
        if (wasPlaying) setPlaying(true);
        draw(false);
      });
    };
    measureAll().then(function (run) {
      var s = summary(run);
      var last = run.results[run.results.length - 1].build;
      var text = 'On this machine the ' + (last.simd ? 'SIMD build on ' + cores(SL.cores) : 'optimized build') +
        ' draws the frame ' + times(s.speedup) + ' faster than the program as written: ' + ms(s.from) + ' down to ' + ms(s.to) + '. ';
      text += s.same
        ? 'All ' + run.results.length + ' builds produced the same ' + P.num(s.bytes) + ' bytes.'
        : 'The builds did not produce the same bytes: that is a compiler bug.';
      el.verdict.textContent = text;
      el.verdict.className = 'sl-verdict ' + (s.same ? 'is-pass' : 'is-fail');
      report('final', times(s.speedup) + ' faster than unoptimized, <span class="' + (s.same ? 'good">same' : 'bad">different') + ' pixels</span>');
      return verify(run).then(function (check) {
        if (!check) return;
        var all = check.matched === check.checked;
        el.verdict.textContent = text + ' The server\'s reference interpreter then computed ' +
          plural(check.checked, 'of those pixels', 'of those pixels') + ' on its own: ' +
          (all ? (check.checked === 1 ? 'it matches' : 'all ' + check.checked + ' match') + ' exactly.'
               : check.matched + ' match. That is a compiler bug.');
        if (!all) el.verdict.className = 'sl-verdict is-fail';
      }, function () { /* the comparison between builds already stands on its own */ });
    }).catch(function (error) {
      el.verdict.textContent = error && error.offline ? 'The server is unreachable, so the other builds could not be compiled.'
        : (error && error.message) || 'The measurement failed.';
      el.verdict.className = 'sl-verdict is-fail';
    }).then(done);
  });

  /* ── Start ─────────────────────────────────────────────────────────── */

  function unsupported(reason) {
    P.setStatus(demo, 'error', 'Cannot run here');
    el.hud.textContent = reason;
    report('error', 'Needs WebAssembly');
    el.play.disabled = true; el.measure.disabled = true;
  }

  function gallery() {
    return P.shared('scanline:gallery', function () { return P.get('/api/scanline/gallery'); });
  }

  function start() {
    if (state.ready) return;
    state.ready = true;
    if (!SL || !SL.supported) {
      unsupported('This browser cannot run WebAssembly in workers, which is how this page draws.');
      return;
    }
    state.view = SL.view(el.canvas);
    gallery().then(function (data) {
      state.programs = data.programs;
      state.notes = data.options;
      state.options = Object.assign({}, data.defaults, { simd: SL.simd });
      el.programs.replaceChildren();
      data.programs.forEach(function (p) {
        var b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('role', 'radio');
        b.dataset.program = p.id;
        b.textContent = p.title;
        b.addEventListener('click', function () { choose(p.id); });
        el.programs.appendChild(b);
      });
      P.radioKeys(el.programs);
      buildSwitches();
      choose(data.programs[0].id);
    }).catch(function (error) {
      P.failStatus(demo, error, 'Could not load');
      report('error', error && error.offline ? 'Server unreachable' : 'Could not load');
    });
    if (window.ResizeObserver) {
      var width = 0;
      new ResizeObserver(function () {
        var now = Math.round(el.canvas.getBoundingClientRect().width);
        if (width && now !== width && state.program && !state.measuring) draw(false);
        width = now;
      }).observe(el.canvas);
    }
  }

  // The picture stops being redrawn when it is off screen or the tab is hidden.
  P.whileVisible(demo, function (visible) {
    if (!state.view || !state.playing) return;
    if (visible) play(); else state.view.stop();
  });
  P.onVisible(demo, start, '500px 0px');

  // For the index at the top of the page: a short measurement soon after
  // load, two builds of the first program on a small frame.
  function early() {
    if (state.board || !SL || !SL.supported) { if (SL && !SL.supported) report('error', 'Needs WebAssembly'); return; }
    gallery().then(function (data) {
      var saved = state.source;
      state.source = data.programs[0].source;
      var run = measureAll({ quick: true });
      state.source = saved;
      return run;
    }).then(function (run) {
      var s = summary(run);
      report('early', times(s.speedup) + ' faster than unoptimized, <span class="' + (s.same ? 'good">same' : 'bad">different') + ' pixels</span>');
    }).catch(function (error) {
      report('error', error && error.offline ? 'Server unreachable' : 'Could not measure');
    });
  }
  window.addEventListener('scanline:idle', early, { once: true });
  // If the hero never reports (no canvas, an old browser), measure anyway.
  setTimeout(function () { if (!state.board) early(); }, 6000);
})();
