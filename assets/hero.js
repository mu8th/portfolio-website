/* Hero: world lines.

   Draws assets/hero-strands.json with P.Strands: one strand of light per
   simulated run of a Raft cluster, and one red strand for a run that a
   planted bug broke. The strands move while the hero is on screen, part
   around the pointer, and hold still for visitors who prefer reduced motion.
   The caption says what the strands are, from the same data. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var hero = document.querySelector('[data-hero]');
  var canvas = hero && hero.querySelector('[data-hero-art]');
  var note = hero && hero.querySelector('[data-hero-note]');
  if (!P || !P.Strands || !canvas || !P.stageSupported()) return;

  fetch('assets/hero-strands.json').then(function (r) { return r.json(); }).then(start, function () {});

  function start(data) {
    var art = new P.Strands(canvas, data);
    if (!art.ok) return;
    hero.classList.add('has-art');
    if (note) {
      note.innerHTML = 'Each of these ' + P.num(data.runs.length + 1) + ' strands of light is one simulated run of a ' +
        'five-node Raft cluster under crashes and partitions, bending wherever the cluster changed leader. ' +
        'The red one is a run with a planted bug: <em>' + P.esc(data.broken.title) + '</em>. ' +
        '<a href="#project-worldline">How WorldLine found it</a>';
    }

    // Composition: the bundle sits to the right of the headline on wide
    // screens. On narrow ones its waist is centred in the space between the
    // buttons and the caption, wherever the text leaves that space.
    var actions = hero.querySelector('.hero-actions');
    function layout() {
      var wide = canvas.clientWidth >= 900;
      art.shift[0] = wide ? 0.38 : 0;
      art.view.eye[2] = wide ? 2.95 : 4.6;
      if (wide || !actions || !note) {
        art.anchor = null;
        art.spot = [0.66, 0.5, 0.9, 0.5];
        return;
      }
      var box = canvas.getBoundingClientRect();
      var above = actions.getBoundingClientRect().bottom, below = note.getBoundingClientRect().top;
      art.anchor = (above + below) / 2 - box.top;
      art.spot = [0.5, 1 - art.anchor / Math.max(1, box.height), 1.2, 0.6];
    }
    layout();
    if (window.ResizeObserver) {
      var watch = new ResizeObserver(layout);
      watch.observe(hero);
      watch.observe(hero.querySelector('.hero-copy') || hero);
    } else {
      window.addEventListener('resize', layout);
    }

    // The pointer parts the strands; its influence eases in and out.
    var target = [0, 0, 0];
    if (window.matchMedia('(pointer: fine)').matches) {
      hero.addEventListener('pointermove', function (e) {
        var rect = canvas.getBoundingClientRect();
        target[0] = e.clientX - rect.left - rect.width / 2;
        target[1] = rect.height / 2 - (e.clientY - rect.top);
        target[2] = 1;
      });
      hero.addEventListener('pointerleave', function () { target[2] = 0; });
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
    P.whileVisible(hero, function (visible) {
      cancelAnimationFrame(raf);
      last = 0;
      if (visible) raf = requestAnimationFrame(frame);
    });
  }
})();
