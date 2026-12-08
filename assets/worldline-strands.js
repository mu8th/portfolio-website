/* World lines: the figure that opens the WorldLine section.

   Draws assets/hero-strands.json with P.Strands (assets/hero-art.js): one
   strand of light per simulated run of a Raft cluster, and one red strand for
   a run that a planted bug broke. The strands move while the figure is on
   screen, part around the pointer, and hold still for visitors who prefer
   reduced motion. The caption says what the strands are, from the same data. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var figure = document.querySelector('[data-strands]');
  var canvas = figure && figure.querySelector('canvas');
  var note = figure && figure.querySelector('[data-strands-note]');
  if (!P || !P.Strands || !canvas || !P.stageSupported()) {
    if (figure) figure.hidden = true;
    return;
  }

  // The data is fetched when the figure is about to come on screen.
  P.onVisible(figure, function () {
    fetch('assets/hero-strands.json').then(function (r) { return r.json(); }).then(start, function () {
      figure.hidden = true;
    });
  }, '600px 0px');

  function start(data) {
    var art = new P.Strands(canvas, data);
    if (!art.ok) { figure.hidden = true; return; }
    figure.classList.add('has-art');
    if (note) {
      note.innerHTML = 'Each of these ' + P.num(data.runs.length + 1) + ' strands of light is one simulated run of a ' +
        'five-node Raft cluster under crashes and partitions, bending wherever the cluster changed leader. ' +
        'The red one is a run with a planted bug: <em>' + P.esc(data.broken.title) + '</em>.';
    }

    // The bundle crosses the figure from edge to edge, its waist in the middle.
    function layout() {
      var wide = canvas.clientWidth >= 900;
      art.shift[0] = 0;
      art.anchor = null;
      art.view.eye[2] = wide ? 2.5 : 4.2;
      art.spot = [0.5, 0.5, 1.1, 0.55];
    }
    layout();
    if (window.ResizeObserver) new ResizeObserver(layout).observe(figure);
    else window.addEventListener('resize', layout);

    // The pointer parts the strands; its influence eases in and out.
    var target = [0, 0, 0];
    if (window.matchMedia('(pointer: fine)').matches) {
      figure.addEventListener('pointermove', function (e) {
        var rect = canvas.getBoundingClientRect();
        target[0] = e.clientX - rect.left - rect.width / 2;
        target[1] = rect.height / 2 - (e.clientY - rect.top);
        target[2] = 1;
      });
      figure.addEventListener('pointerleave', function () { target[2] = 0; });
    }

    var raf = 0, last = 0;
    function frame(time) {
      raf = requestAnimationFrame(frame);
      var dt = last ? Math.min(0.1, (time - last) / 1000) : 0.016;
      last = time;
      if (!P.reducedMotion) art.time += dt;
      var follow = Math.min(1, dt * 7);
      for (var i = 0; i < 3; i++) art.pointer[i] += (target[i] - art.pointer[i]) * follow;
      art.render();
    }

    if (P.reducedMotion) art.time = 14;
    P.whileVisible(figure, function (visible) {
      cancelAnimationFrame(raf);
      last = 0;
      if (visible) raf = requestAnimationFrame(frame);
    });
  }
})();
