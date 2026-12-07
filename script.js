/* Portfolio core: API access shared by every demo, the results index,
   navigation state and the contact actions. Each demo lives in its own file
   under assets/ and uses window.Portfolio from here. */
(function () {
  'use strict';

  var motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  var reducedMotion = motionQuery.matches;

  // Same origin whenever the backend serves the page (production, and local
  // runs on any port). Only a bare static server on :8080 has no API of its
  // own, so there the backend's default port is used.
  var SEPARATE = location.port === '8080';
  var API = SEPARATE ? location.protocol + '//' + location.hostname + ':8085' : '';

  function wsUrl(path) {
    var scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
    return scheme + (SEPARATE ? location.hostname + ':8085' : location.host) + path;
  }

  function request(path, options) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, (options && options.timeout) || 30000);
    var init = { cache: 'no-store', signal: controller.signal };
    if (options && options.body !== undefined) {
      init.method = 'POST';
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(options.body);
    }
    return fetch(API + path, init).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) {
          var detail = typeof data.detail === 'string' ? data.detail
            : response.status === 429 ? 'Too many requests. Try again in a minute.'
            : 'The server returned ' + response.status + '.';
          var error = new Error(detail);
          error.status = response.status;
          throw error;
        }
        return data;
      });
    }, function (error) {
      var e = new Error(error && error.name === 'AbortError'
        ? 'The server took too long to answer.'
        : 'The demo server is unreachable right now.');
      e.offline = true;
      throw e;
    }).finally(function () { clearTimeout(timer); });
  }

  // One request per key per page view, shared by the results index and the
  // demo that owns the data.
  var memo = {};
  function shared(key, make) {
    if (!memo[key]) {
      memo[key] = make().catch(function (error) { delete memo[key]; throw error; });
    }
    return memo[key];
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function onVisible(element, callback, margin) {
    if (!element) return;
    if (!('IntersectionObserver' in window)) { callback(); return; }
    var observer = new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting; })) {
        observer.disconnect();
        callback();
      }
    }, { rootMargin: margin || '300px 0px' });
    observer.observe(element);
  }

  // Calls back with true while any part of the element is on screen and the
  // tab is visible, false otherwise. Animations use it to stop when unseen.
  function whileVisible(element, callback) {
    var onScreen = false;
    var last = null;
    function update() {
      var now = onScreen && !document.hidden;
      if (now !== last) { last = now; callback(now); }
    }
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (entries) {
        onScreen = entries[entries.length - 1].isIntersecting;
        update();
      }, { rootMargin: '80px 0px' }).observe(element);
    } else {
      onScreen = true;
    }
    document.addEventListener('visibilitychange', update);
    update();
  }

  function setStatus(demo, state, text) {
    var el = demo.querySelector('[data-status]');
    if (!el) return;
    el.className = 'status' + (state ? ' is-' + state : '');
    el.textContent = text;
  }

  // Status for a failed request: one wording for "server down" across every
  // demo, and the caller's short label for input errors.
  function failStatus(demo, error, label) {
    setStatus(demo, 'error', error && error.offline ? 'Server unreachable' : label);
  }

  function ms(value, digits) {
    if (value == null || !isFinite(value)) return '–';
    var d = digits != null ? digits : (value < 10 ? 1 : 0);
    return Number(value).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d }) + ' ms';
  }

  function num(value, digits) {
    if (value == null || !isFinite(value)) return '–';
    return Number(value).toLocaleString('en-US', { maximumFractionDigits: digits || 0 });
  }

  function pct(value) { return Math.round(value * 100) + '%'; }

  function ago(seconds) {
    var s = Math.max(0, Date.now() / 1000 - seconds);
    if (s < 90) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' minutes ago';
    if (s < 172800) return Math.round(s / 3600) + ' hours ago';
    return Math.round(s / 86400) + ' days ago';
  }

  var SVG = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, text) {
    var el = document.createElementNS(SVG, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function download(text, filename, type) {
    var url = URL.createObjectURL(new Blob([text], { type: type }));
    var link = document.createElement('a');
    link.href = url; link.download = filename;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // Keyboard-friendly tabs: arrow keys move between tabs (WAI-ARIA pattern).
  function tabs(root, onChange) {
    var buttons = Array.prototype.slice.call(root.querySelectorAll('[role="tab"]'));
    function select(button, focus) {
      buttons.forEach(function (b) {
        var on = b === button;
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
        var panel = document.getElementById(b.getAttribute('aria-controls'));
        if (panel) panel.hidden = !on;
      });
      if (focus) button.focus();
      if (onChange) onChange(button.getAttribute('data-tab'));
    }
    buttons.forEach(function (b, i) {
      b.addEventListener('click', function () { select(b, false); });
      b.addEventListener('keydown', function (e) {
        var next = e.key === 'ArrowRight' ? buttons[(i + 1) % buttons.length]
          : e.key === 'ArrowLeft' ? buttons[(i - 1 + buttons.length) % buttons.length] : null;
        if (next) { e.preventDefault(); select(next, true); }
      });
    });
  }

  function pressed(group, selector, active) {
    group.querySelectorAll(selector).forEach(function (b) {
      b.setAttribute(b.getAttribute('role') === 'radio' ? 'aria-checked' : 'aria-pressed',
        b === active ? 'true' : 'false');
    });
  }

  // The instrument palette, for code that draws on a canvas. The same values
  // as the custom properties in styles.css.
  var COLOR = {
    night: '#0a0e24', well: '#060919',
    trace: '#eef2ff',                    // the measured thing
    ice: '#c7d3ff', dim: '#7a86b6',      // secondary lines and labels
    rule: 'rgba(199, 211, 255, 0.14)',   // grid lines
    amber: '#ffa53d',                    // an injected fault, a limit, a warning
    red: '#ff4664',                      // something broke
    green: '#4ee6a0',                    // something held
  };

  // A 2D canvas that stays sharp: its buffer is its CSS box times the pixel
  // ratio, and it is redrawn when the box changes. draw(ctx, width, height)
  // works in CSS pixels. Returns { redraw } to request a repaint.
  function canvas2d(canvas, draw) {
    var ctx = canvas.getContext('2d');
    var pending = 0;
    function paint() {
      pending = 0;
      var rect = canvas.getBoundingClientRect();
      var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      var w = Math.max(1, Math.round(rect.width)), h = Math.max(1, Math.round(rect.height));
      var bw = Math.round(w * dpr), bh = Math.round(h * dpr);
      if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      draw(ctx, w, h);
    }
    function redraw() { if (!pending) pending = requestAnimationFrame(paint); }
    if (window.ResizeObserver) new ResizeObserver(redraw).observe(canvas);
    redraw();
    return { redraw: redraw, ctx: ctx };
  }

  // Arrow keys move through a radio group and select as they go.
  function radioKeys(group) {
    group.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      var buttons = Array.prototype.slice.call(group.querySelectorAll('[role="radio"]:not([disabled])'));
      var i = buttons.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      var next = buttons[(i + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
      next.focus(); next.click();
    });
  }

  window.Portfolio = {
    reducedMotion: reducedMotion,
    api: API,
    wsUrl: wsUrl,
    get: function (path, options) { return request(path, options); },
    post: function (path, body, options) { return request(path, Object.assign({}, options, { body: body })); },
    shared: shared,
    esc: esc,
    onVisible: onVisible,
    whileVisible: whileVisible,
    setStatus: setStatus,
    failStatus: failStatus,
    ms: ms,
    num: num,
    pct: pct,
    ago: ago,
    svg: svg,
    download: download,
    tabs: tabs,
    pressed: pressed,
    radioKeys: radioKeys,
    color: COLOR,
    canvas2d: canvas2d,
    board: function (key, html, state) {
      var el = document.querySelector('[data-board="' + key + '"]');
      if (!el) return;
      el.className = 'index-value' + (state === 'error' ? ' is-error' : ' is-live');
      el.innerHTML = html;
    },
  };

  if (motionQuery.addEventListener) {
    motionQuery.addEventListener('change', function (e) { window.Portfolio.reducedMotion = e.matches; });
  }

  /* ── Index footnote: says so once every row has an answer ────────────── */
  var note = document.querySelector('[data-board-note]');
  var rows = document.querySelectorAll('[data-board]');
  if (note && rows.length) {
    var watcher = new MutationObserver(function () {
      var done = Array.prototype.every.call(rows, function (r) { return r.textContent.trim() !== '…'; });
      if (!done) return;
      var errors = document.querySelectorAll('.index-value.is-error').length;
      note.textContent = errors === rows.length
        ? 'The demo server is unreachable right now, so nothing is shown as a result.'
        : 'Each figure was measured for this page view. Select a row to see how.';
      watcher.disconnect();
    });
    rows.forEach(function (r) { watcher.observe(r, { childList: true, subtree: true, characterData: true }); });
  }

  /* ── Header: light text over the hero, ink on paper after it ─────────── */
  var header = document.querySelector('[data-header]');
  var hero = document.querySelector('[data-hero]');
  var contact = document.getElementById('contact');
  if (header && hero && 'IntersectionObserver' in window) {
    var overNight = { hero: true, contact: false };
    var paint = function () { header.classList.toggle('is-solid', !overNight.hero && !overNight.contact); };
    new IntersectionObserver(function (entries) {
      overNight.hero = entries[entries.length - 1].isIntersecting;
      paint();
    }, { rootMargin: '-64px 0px 0px 0px' }).observe(hero);
    if (contact) {
      // The header sits at the top edge: it is over the contact band only
      // when that band has reached the top of the viewport.
      new IntersectionObserver(function (entries) {
        overNight.contact = entries[entries.length - 1].isIntersecting;
        paint();
      }, { rootMargin: '0px 0px -100% 0px' }).observe(contact);
    }
  } else if (header) {
    header.classList.add('is-solid');
  }
  if (header) {
    // At the very top the bar has no background at all: the hero runs to the edge.
    var atTop = function () { header.classList.toggle('is-top', window.scrollY < 8); };
    window.addEventListener('scroll', atTop, { passive: true });
    atTop();
  }

  /* ── Current section in the nav ──────────────────────────────────────── */
  var links = document.querySelectorAll('.nav a[href^="#"]');
  if ('IntersectionObserver' in window) {
    var sectionObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        links.forEach(function (a) {
          a.setAttribute('aria-current', a.getAttribute('href') === '#' + entry.target.id ? 'true' : 'false');
        });
      });
    }, { rootMargin: '-45% 0px -50% 0px' });
    document.querySelectorAll('main section[id], footer[id]').forEach(function (s) { sectionObserver.observe(s); });
  }

  /* ── Copy email ──────────────────────────────────────────────────────── */
  var copyButton = document.querySelector('[data-copy-email]');
  var copyStatus = document.querySelector('[data-copy-status]');
  if (copyButton) {
    copyButton.addEventListener('click', function () {
      var email = 'muath.reed@gmail.com';
      var done = function () { if (copyStatus) copyStatus.textContent = 'Copied.'; };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(email).then(done, function () {
          if (copyStatus) copyStatus.textContent = 'Copy failed; select the address instead.';
        });
      } else if (copyStatus) {
        copyStatus.textContent = 'Select the address to copy it.';
      }
    });
  }
})();
