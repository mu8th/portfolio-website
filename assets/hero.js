/* Hero: a black hole, drawn here.

   The sky behind the headline is not an image and not a GPU shader. It is a
   program in the ScanLine language (scanline/gallery/blackhole.sl), compiled
   on the server to WebAssembly by the ScanLine compiler, and run in this
   browser on every core. For each pixel it follows one ray of light as the
   hole's gravity bends it.

   The frame is drawn in bands from the top down, and a thin line of light
   marks how far it has got: the page draws itself in front of the visitor
   once, on arrival. After that it is still, and costs nothing, until the sky
   is dragged, which turns the camera around the hole.

   If WebAssembly, workers or the server are missing, the hero keeps the
   picture it started with (assets/hero-still.jpg, a frame of the same
   program rendered ahead of time). */
(function () {
  'use strict';
  var P = window.Portfolio;
  var SL = window.ScanLine;
  var hero = document.querySelector('[data-hero]');
  var canvas = hero && hero.querySelector('[data-hero-canvas]');
  var note = hero && hero.querySelector('[data-hero-note]');
  var beam = hero && hero.querySelector('[data-hero-beam]');
  var sky = hero && hero.querySelector('[data-hero-sky]');

  // Tell the page the cores are free again (the ScanLine demo measures then).
  var announced = false;
  function idle() {
    if (announced) return;
    announced = true;
    window.dispatchEvent(new Event('scanline:idle'));
  }
  // Without a live frame, the still picture is shown as it is.
  function settle() {
    if (hero) hero.classList.add('is-static');
    idle();
  }

  if (!P || !hero || !canvas) { idle(); return; }
  if (!SL || !SL.supported) { settle(); return; }

  var PAGE = [0.063, 0.082, 0.184];          // --page, as the program's sky color
  var MAX_PIXELS = 2600000;                  // a frame larger than this is drawn smaller and scaled
  var view = SL.view(canvas);
  var program = null;
  var lines = 0;
  var mouse = [0, 0];
  var first = true;
  var fine = window.matchMedia('(pointer: fine)').matches;

  // Where the hole sits. Beside the headline on wide screens; on narrow ones,
  // in the space the text leaves between the buttons and the caption.
  function composition(rect) {
    var aspect = rect.width / Math.max(1, rect.height);
    if (rect.width >= 900) {
      return { center_x: Math.min(0.86, Math.max(0.36, 0.42 * aspect)), center_y: 0.05,
               distance: aspect > 1.3 ? 18 : 21 };
    }
    var actions = hero.querySelector('.hero-actions');
    var above = actions ? actions.getBoundingClientRect().bottom - rect.top : rect.height * 0.55;
    var below = note ? note.getBoundingClientRect().top - rect.top : rect.height * 0.9;
    var middle = (above + Math.max(above + 120, below)) / 2;
    return { center_x: 0, center_y: 1 - 2 * Math.min(0.86, middle / rect.height), distance: 25 };
  }

  function frameSize(rect) {
    var dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    var w = rect.width * dpr, h = rect.height * dpr;
    var over = Math.sqrt(w * h / MAX_PIXELS);
    if (over > 1) { w /= over; h /= over; }
    return [SL.evenWidth(w), Math.round(h)];
  }

  function count(n) { return n >= 1e6 ? P.num(n / 1e6, 1) + ' million' : P.num(n); }

  function caption(stats) {
    if (!note) return;
    var time = stats.ms >= 1000 ? P.num(stats.ms / 1000, 1) + ' s' : P.num(stats.ms) + ' ms';
    note.innerHTML = 'This sky is a ' + P.num(lines) + '-line program in a language I designed. ' +
      'A compiler I wrote turned it into WebAssembly, and your browser has just run it: ' +
      count(stats.width * stats.height) + ' pixels in ' + time + ' on ' +
      (SL.cores === 1 ? 'one core' : SL.cores + ' cores') +
      (program.simd ? ', four pixels per instruction' : '') + '. ' +
      (fine ? 'Drag the sky to move around the hole. ' : '') +
      '<a href="#project-scanline">See the program</a>';
  }

  function state(rect) {
    var c = composition(rect);
    view.state.time = 0;
    view.state.mouse = mouse;
    view.state.params = { sky: PAGE, center_x: c.center_x, center_y: c.center_y, distance: c.distance };
  }

  // The whole frame, sharp: once on arrival (with the beam), and again after
  // every change.
  function draw() {
    var rect = canvas.getBoundingClientRect();
    if (!program || rect.width < 2 || rect.height < 2) return;
    var size = frameSize(rect);
    state(rect);
    var sweep = first && !P.reducedMotion;
    var front = 0;
    if (sweep && beam) { beam.style.transform = 'translateY(0)'; beam.classList.add('is-on'); }
    view.still({
      width: size[0], height: size[1], rows: 6, passes: SL.cores >= 8 ? 5 : 3,
      onBand: function (band, worker, pass) {
        if (pass || !sweep || !beam) return;
        if (band.y1 > front) {
          front = band.y1;
          beam.style.transform = 'translateY(' + (front / size[1] * rect.height).toFixed(1) + 'px)';
        }
      },
      onPass: function (pass, stats) {
        if (pass) return;
        if (beam) beam.classList.remove('is-on');
        hero.classList.add('is-live');
        caption(stats);
        first = false;
      },
      onDone: idle,
      onError: settle,
    });
  }

  // While the sky is being dragged: small frames, stretched, as fast as they come.
  var dragging = false, pending = false;
  function sketch() {
    if (pending || !program) return;
    var rect = canvas.getBoundingClientRect();
    var size = frameSize(rect);
    state(rect);
    pending = true;
    view.still({
      width: size[0], height: size[1], preview: 0.28, previewOnly: true,
      onPreview: function () { pending = false; if (!dragging) draw(); },
      onError: function () { pending = false; },
    });
  }

  // Before the first frame: the still picture, out of focus, so the beam has
  // something to bring into focus.
  function prefill(done) {
    var rect = canvas.getBoundingClientRect();
    var size = frameSize(rect);
    view.size(size[0], size[1]);
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgb(16, 21, 47)';
    ctx.fillRect(0, 0, size[0], size[1]);
    var wide = rect.width >= 900;
    var url = sky && wide ? sky.getAttribute('data-still') : null;
    if (!url) { done(); return; }
    var image = new Image();
    var finished = false;
    var finish = function () { if (!finished) { finished = true; done(); } };
    image.onload = function () {
      if (finished) return;
      // Cover the canvas the way the CSS background does (background-size: cover).
      var scale = Math.max(size[0] / image.width, size[1] / image.height);
      var w = image.width * scale, h = image.height * scale;
      try {
        ctx.filter = 'blur(' + Math.round(size[1] / 60) + 'px) brightness(0.55)';
        ctx.drawImage(image, (size[0] - w) * 0.5, (size[1] - h) * 0.5, w, h);
        ctx.filter = 'none';
      } catch (e) { /* no canvas filters: the plain color is fine */ }
      finish();
    };
    image.onerror = finish;
    setTimeout(finish, 1200);
    image.src = url;
  }

  P.get('/api/scanline/built/blackhole?simd=' + (SL.simd ? 'true' : 'false'), { timeout: 20000 })
    .then(function (answer) {
      if (!answer.ok) throw new Error('The hero program did not compile.');
      lines = answer.source.replace(/\s+$/, '').split('\n').length;
      return SL.load(answer);
    })
    .then(function (loaded) {
      program = loaded;
      view.use(program);
      prefill(function () {
        hero.classList.add('has-canvas');
        draw();
      });
    })
    .catch(settle);

  // If nothing has been drawn after a while, stop waiting and show the still.
  setTimeout(function () { if (first && !hero.classList.contains('is-live')) settle(); }, 9000);

  /* ── Dragging the sky turns the camera ─────────────────────────────── */

  if (fine && sky) {
    var from = null;
    sky.addEventListener('pointerdown', function (e) {
      if (!program || e.button !== 0) return;
      dragging = true;
      from = [e.clientX, e.clientY, mouse[0], mouse[1]];
      sky.setPointerCapture(e.pointerId);
      hero.classList.add('is-dragging');
    });
    sky.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var rect = canvas.getBoundingClientRect();
      mouse = [
        Math.max(-2.2, Math.min(2.2, from[2] - (e.clientX - from[0]) / rect.height * 2.4)),
        Math.max(-1.2, Math.min(1.2, from[3] + (e.clientY - from[1]) / rect.height * 2.4)),
      ];
      sketch();
    });
    var release = function () {
      if (!dragging) return;
      dragging = false;
      hero.classList.remove('is-dragging');
      if (!pending) draw();
    };
    sky.addEventListener('pointerup', release);
    sky.addEventListener('pointercancel', release);
  }

  /* ── Keep it fitting the window ────────────────────────────────────── */

  var resizeTimer = 0, lastWidth = 0, lastHeight = 0;
  function resized() {
    var rect = canvas.getBoundingClientRect();
    // Mobile browsers change the height as their toolbars slide; ignore that.
    if (Math.abs(rect.width - lastWidth) < 2 && Math.abs(rect.height - lastHeight) < 120) return;
    lastWidth = rect.width; lastHeight = rect.height;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { if (program && !first) draw(); }, 260);
  }
  if (window.ResizeObserver) new ResizeObserver(resized).observe(canvas);
  else window.addEventListener('resize', resized);
})();
