/* ScanLine runtime: runs compiled ScanLine programs in the browser.

   A ScanLine program is a WebAssembly module with one export, render(y0, y1),
   which draws rows y0..y1 of a frame into its own memory (see
   assets/scanline-worker.js for the layout). This file turns that into
   pictures:

   * a pool of workers, one per processor core, each holding an instance of
     the module. A frame is cut into bands of a few rows; workers take the
     next band as they finish one, so the expensive parts of a picture are
     shared out instead of landing on one unlucky core;
   * a View over a <canvas>, which can draw a still (one sharp frame, then
     more passes shifted by fractions of a pixel and averaged, which is
     anti-aliasing) or play (frame after frame, as fast as they come);
   * measure(), which times whole frames for the benchmark and returns their
     bytes, so two builds of a program can be compared exactly.

   Nothing here knows what a program draws. window.ScanLine is the API. */
(function () {
  'use strict';

  var UNIFORM_SLOTS = 128;
  var SLOT = { width: 0, height: 1, time: 2, mouseX: 3, mouseY: 4, jitterX: 5, jitterY: 6 };

  // A module that uses one SIMD instruction. If the browser validates it,
  // the four-pixels-at-a-time builds will run.
  var SIMD_PROBE = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 22, 1, 20, 0,
    253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11,
  ]);
  var supported = typeof WebAssembly === 'object' && typeof Worker === 'function';
  var simd = false;
  try { simd = supported && WebAssembly.validate(SIMD_PROBE); } catch (e) { simd = false; }

  var cores = Math.max(1, Math.min(navigator.hardwareConcurrency || 4, 16));

  function bytesFromBase64(text) {
    var binary = atob(text);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  // The n-th point of a low-discrepancy sequence in [0, 1): sub-pixel offsets
  // that cover the pixel evenly however many passes are drawn.
  function halton(index, base) {
    var result = 0, fraction = 1;
    while (index > 0) {
      fraction /= base;
      result += fraction * (index % base);
      index = Math.floor(index / base);
    }
    return result;
  }

  /* ── The worker pool ───────────────────────────────────────────────── */

  var pool = {
    workers: [],
    idle: [],
    queue: [],          // bands waiting for a worker, in order
    jobs: new Map(),    // job id -> job
    nextJob: 1,
    nextKey: 1,
    failed: null,

    start: function () {
      if (this.workers.length || !supported) return;
      for (var i = 0; i < cores; i++) {
        var worker;
        try {
          worker = new Worker('assets/scanline-worker.js?v=20261207');
        } catch (error) {
          this.failed = error;
          break;
        }
        worker.index = i;
        worker.onmessage = this.receive.bind(this, worker);
        worker.onerror = this.broken.bind(this, worker);
        this.workers.push(worker);
        this.idle.push(worker);
      }
    },

    // Give every worker a compiled module. Messages to a worker arrive in
    // order, so bands sent after this find the program in place.
    install: function (module) {
      this.start();
      var key = this.nextKey++;
      this.workers.forEach(function (w) { w.postMessage({ type: 'program', key: key, module: module }); });
      return key;
    },

    // Draw bands [{ y0, y1 }] of a frame. `limit` caps how many workers this
    // job may occupy at once (the benchmark's "one core" runs use 1).
    submit: function (key, width, uniforms, bands, limit, onBand, onDone) {
      this.start();
      var job = {
        id: this.nextJob++, key: key, width: width, uniforms: uniforms, bands: bands,
        left: bands.length, running: 0, limit: Math.max(1, limit || cores),
        onBand: onBand, onDone: onDone, cancelled: false, cpu: 0, started: performance.now(),
      };
      this.jobs.set(job.id, job);
      for (var i = 0; i < bands.length; i++) this.queue.push({ job: job, index: i });
      if (!this.workers.length) { this.finish(job, new Error('This browser cannot start workers.')); return job; }
      this.pump();
      return job;
    },

    cancel: function (job) {
      if (!job || job.cancelled) return;
      job.cancelled = true;
      this.queue = this.queue.filter(function (item) { return item.job !== job; });
      if (!job.running) this.jobs.delete(job.id);
    },

    pump: function () {
      // Hand out bands in order, skipping jobs that are at their worker limit.
      for (var q = 0; q < this.queue.length && this.idle.length; q++) {
        var item = this.queue[q];
        var job = item.job;
        if (job.running >= job.limit) continue;
        this.queue.splice(q--, 1);
        var worker = this.idle.pop();
        var band = job.bands[item.index];
        job.running++;
        worker.job = job;
        worker.postMessage({
          type: 'band', job: job.id, index: item.index, key: job.key, width: job.width,
          y0: band.y0, y1: band.y1, uniforms: job.uniforms,
        });
      }
    },

    receive: function (worker, event) {
      var m = event.data;
      if (m.type === 'failed') { this.failed = new Error(m.message); return; }
      if (m.type !== 'band') return;
      var job = this.jobs.get(m.job);
      worker.job = null;
      this.idle.push(worker);
      if (job) {
        job.running--;
        if (job.cancelled) {
          if (!job.running) this.jobs.delete(job.id);
        } else if (m.error || m.missing) {
          this.finish(job, new Error(m.error || 'The program was not loaded in time.'));
        } else {
          job.cpu += m.ms;
          job.left--;
          if (job.onBand) job.onBand(job.bands[m.index], new Uint8ClampedArray(m.pixels), m.index, worker.index);
          if (!job.left) this.finish(job, null);
        }
      }
      this.pump();
    },

    finish: function (job, error) {
      this.cancel(job);
      this.jobs.delete(job.id);
      if (job.onDone) job.onDone(error, { ms: performance.now() - job.started, cpu: job.cpu });
    },

    // A worker died (an out-of-memory frame, most likely). Replace it so the
    // pool keeps its size, and fail the job it was working on.
    broken: function (worker, event) {
      if (event && event.preventDefault) event.preventDefault();
      var at = this.workers.indexOf(worker);
      var job = worker.job;
      try { worker.terminate(); } catch (e) { /* already gone */ }
      this.idle = this.idle.filter(function (w) { return w !== worker; });
      if (at >= 0) {
        try {
          var fresh = new Worker('assets/scanline-worker.js?v=20261207');
          fresh.index = worker.index;
          fresh.onmessage = this.receive.bind(this, fresh);
          fresh.onerror = this.broken.bind(this, fresh);
          this.workers[at] = fresh;
          this.idle.push(fresh);
          this.reinstall(fresh);
        } catch (e) {
          this.workers.splice(at, 1);
        }
      }
      if (job && !job.cancelled) { job.running--; this.finish(job, new Error('A worker stopped while drawing.')); }
      this.pump();
    },

    installed: new Map(),   // key -> module, for workers that join late
    reinstall: function (worker) {
      this.installed.forEach(function (module, key) {
        worker.postMessage({ type: 'program', key: key, module: module });
      });
    },

    // Stop every worker at once: the only way to interrupt a program that is
    // stuck in a loop. The next job starts a fresh pool.
    reset: function () {
      var self = this;
      this.workers.forEach(function (w) { try { w.terminate(); } catch (e) { /* gone */ } });
      this.workers = []; this.idle = []; this.queue = [];
      var jobs = Array.from(this.jobs.values());
      this.jobs.clear();
      jobs.forEach(function (job) {
        if (!job.cancelled && job.onDone) {
          job.cancelled = true;
          job.onDone(new Error('The frame took too long and was stopped.'), { ms: 0, cpu: 0 });
        }
      });
      this.start();
      this.workers.forEach(function (w) { self.reinstall(w); });
    },
  };

  /* ── Programs ──────────────────────────────────────────────────────── */

  // Compile a server answer ({ wasm: base64, simd, uniforms }) for this page.
  function load(answer) {
    if (!supported) return Promise.reject(new Error('This browser has no WebAssembly.'));
    if (answer.simd && !simd) return Promise.reject(new Error('This browser has no WebAssembly SIMD.'));
    var bytes = answer.wasm instanceof Uint8Array ? answer.wasm : bytesFromBase64(answer.wasm);
    return WebAssembly.compile(bytes).then(function (module) {
      var key = pool.install(module);
      pool.installed.set(key, module);
      // Keep the last few programs for late-joining workers; drop older ones.
      while (pool.installed.size > 6) pool.installed.delete(pool.installed.keys().next().value);
      var defaults = {};
      (answer.uniforms || []).forEach(function (u) {
        defaults[u.name] = u.type === 'vec3' ? u.default.slice() : u.default[0];
      });
      return {
        key: key, simd: !!answer.simd, bytes: bytes.length,
        uniforms: answer.uniforms || [], defaults: defaults,
      };
    });
  }

  // The 512 bytes a program reads its frame from.
  function uniformBlock(program, width, height, state, jitter) {
    var buffer = new ArrayBuffer(UNIFORM_SLOTS * 4);
    var ints = new Int32Array(buffer), floats = new Float32Array(buffer);
    ints[SLOT.width] = width;
    ints[SLOT.height] = height;
    floats[SLOT.time] = state.time || 0;
    floats[SLOT.mouseX] = state.mouse ? state.mouse[0] : 0;
    floats[SLOT.mouseY] = state.mouse ? state.mouse[1] : 0;
    floats[SLOT.jitterX] = jitter ? jitter[0] : 0;
    floats[SLOT.jitterY] = jitter ? jitter[1] : 0;
    var params = state.params || {};
    program.uniforms.forEach(function (u) {
      var value = Object.prototype.hasOwnProperty.call(params, u.name) ? params[u.name] : program.defaults[u.name];
      if (u.type === 'vec3') {
        floats[u.slot] = value[0]; floats[u.slot + 1] = value[1]; floats[u.slot + 2] = value[2];
      } else if (u.type === 'f32') {
        floats[u.slot] = value;
      } else {
        ints[u.slot] = u.type === 'bool' ? (value ? 1 : 0) : Math.round(value);
      }
    });
    return buffer;
  }

  function bandsOf(height, rows) {
    var bands = [];
    for (var y = 0; y < height; y += rows) bands.push({ y0: y, y1: Math.min(height, y + rows) });
    return bands;
  }

  // SIMD builds draw four columns at a time, so frames are a multiple of 4 wide.
  function evenWidth(width) { return Math.max(4, Math.round(width / 4) * 4); }

  /* ── Whole frames, for measuring and comparing ─────────────────────── */

  // Draw one frame and return { ms, cpu, pixels }. `workers` caps the cores used.
  function frame(program, options) {
    var width = evenWidth(options.width), height = Math.max(1, Math.round(options.height));
    var pixels = new Uint8ClampedArray(width * height * 4);
    var block = uniformBlock(program, width, height, options, options.jitter);
    return new Promise(function (resolve, reject) {
      pool.submit(program.key, width, block, bandsOf(height, options.rows || 8), options.workers,
        function (band, data) { pixels.set(data, band.y0 * width * 4); },
        function (error, stats) {
          if (error) reject(error);
          else resolve({ ms: stats.ms, cpu: stats.cpu, pixels: pixels, width: width, height: height });
        });
    });
  }

  /* Time a build: draw the same frame over and over until its time settles,
     and return the best one, with that frame's pixels.

     Two things make a single timing meaningless. A browser first runs new
     WebAssembly through a quick compiler and swaps in optimized code a second
     or so later, between calls, so early frames are slow. And a thread's speed
     is not steady: the system moves it between cores, a core slows when its
     twin is busy or when the chip is warm, and some processors mix fast cores
     with slow ones. One build can take 30 ms on one frame and 60 on the next.
     The fastest frame is the one where none of that got in the way, which is
     the number that describes the build.

     options: minTime and budget (ms; keep going at least / at most this
     long), minFrames, onFrame(best, frames). */
  function measure(program, options) {
    var minTime = options.minTime == null ? 1200 : options.minTime;
    var budget = options.budget || 3500;
    var minFrames = options.minFrames || 3;
    var started = performance.now();
    var best = Infinity, steady = 0, frames = 0;
    function next() {
      return frame(program, options).then(function (result) {
        frames++;
        if (result.ms < best * 0.97) steady = 0; else steady++;
        best = Math.min(best, result.ms);
        if (options.onFrame) options.onFrame(best, frames);
        var elapsed = performance.now() - started;
        var settled = steady >= 6 && elapsed >= minTime;
        if (frames >= minFrames && (settled || elapsed >= budget)) {
          return { ms: best, frames: frames, pixels: result.pixels, width: result.width, height: result.height };
        }
        return next();
      });
    }
    return next();
  }

  function sameBytes(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // A short fingerprint of a frame's bytes (FNV-1a), for showing that two are equal.
  function fingerprint(bytes) {
    var h = 0x811c9dc5;
    for (var i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 0x01000193); }
    return ('0000000' + (h >>> 0).toString(16)).slice(-8);
  }

  /* ── A view over a canvas ──────────────────────────────────────────── */

  function View(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.program = null;
    this.state = { time: 0, mouse: [0, 0], params: {} };
    this.job = null;
    this.serial = 0;          // bumps whenever what is being drawn changes
    this.playing = false;
    this.watchdog = 0;
    this.scratch = document.createElement('canvas');
  }

  View.prototype.use = function (program) {
    this.stop();
    this.program = program;
    this.state.params = {};
  };

  // Abandon whatever is being drawn.
  View.prototype.stop = function () {
    this.serial++;
    this.playing = false;
    if (this.job) { pool.cancel(this.job); this.job = null; }
    clearTimeout(this.watchdog);
  };

  View.prototype.size = function (width, height) {
    width = evenWidth(width); height = Math.max(1, Math.round(height));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      // Keep what is on screen while the buffer changes size.
      var keep = null;
      if (this.canvas.width && this.canvas.height) {
        keep = this.scratch;
        keep.width = this.canvas.width; keep.height = this.canvas.height;
        keep.getContext('2d').drawImage(this.canvas, 0, 0);
      }
      this.canvas.width = width; this.canvas.height = height;
      if (keep) this.ctx.drawImage(keep, 0, 0, width, height);
    }
    return [width, height];
  };

  View.prototype.guard = function (seconds, onError) {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(function () {
      pool.reset();   // the pending job's onDone reports the error
      if (onError) onError(new Error('The frame took too long and was stopped.'));
    }, seconds * 1000);
  };

  /* A still: one frame drawn band by band onto the canvas, then `passes - 1`
     more, each shifted by a sub-pixel offset and averaged in.

     options: width, height (canvas pixels), passes, rows (band height),
     preview (draw a quick small frame first, scaled up, so something shows at
     once), onBand(band, worker), onPass(pass, stats), onDone(stats), onError. */
  View.prototype.still = function (options) {
    var self = this;
    var program = this.program;
    if (!program) return;
    this.stop();
    var serial = this.serial;
    var dims = this.size(options.width, options.height);
    var width = dims[0], height = dims[1];
    var passes = Math.max(1, options.passes || 1);
    var bands = bandsOf(height, options.rows || 8);
    var sum = passes > 1 ? new Uint16Array(width * height * 4) : null;
    var counts = new Uint16Array(bands.length);
    var total = { ms: 0, cpu: 0, passes: 0, first: 0 };
    var fail = function (error) { if (serial === self.serial && options.onError) options.onError(error); };

    function draw(pass) {
      var jitter = pass ? [halton(pass, 2) - 0.5, halton(pass, 3) - 0.5] : [0, 0];
      var block = uniformBlock(program, width, height, self.state, jitter);
      self.guard(options.timeout || 20, null);
      self.job = pool.submit(program.key, width, block, bands, options.workers,
        function (band, data, index, worker) {
          if (serial !== self.serial) return;
          var image;
          if (sum) {
            var offset = band.y0 * width * 4;
            var n = ++counts[index];
            var half = n >> 1;
            for (var i = 0; i < data.length; i++) {
              var s = sum[offset + i] + data[i];
              sum[offset + i] = s;
              data[i] = (s + half) / n;
            }
          }
          image = new ImageData(data, width, band.y1 - band.y0);
          self.ctx.putImageData(image, 0, band.y0);
          if (options.onBand) options.onBand(band, worker, pass);
        },
        function (error, stats) {
          clearTimeout(self.watchdog);
          if (serial !== self.serial) return;
          self.job = null;
          if (error) { fail(error); return; }
          total.ms += stats.ms; total.cpu += stats.cpu; total.passes = pass + 1;
          if (!pass) total.first = stats.ms;
          if (options.onPass) options.onPass(pass, { ms: stats.ms, cpu: stats.cpu, width: width, height: height });
          if (pass + 1 < passes) draw(pass + 1);
          else if (options.onDone) options.onDone({ ms: total.ms, cpu: total.cpu, first: total.first,
                                                    passes: passes, width: width, height: height });
        });
    }

    if (options.preview) {
      // A frame at a fraction of the size, stretched over the canvas, so the
      // picture responds at once while the sharp one is on its way.
      var scale = options.preview;
      frame(program, {
        width: width * scale, height: height * scale, time: this.state.time,
        mouse: this.state.mouse, params: this.state.params, rows: 8,
      }).then(function (small) {
        if (serial !== self.serial) return;
        self.scratch.width = small.width; self.scratch.height = small.height;
        self.scratch.getContext('2d').putImageData(new ImageData(small.pixels, small.width, small.height), 0, 0);
        self.ctx.imageSmoothingEnabled = true;
        self.ctx.imageSmoothingQuality = 'high';
        self.ctx.drawImage(self.scratch, 0, 0, width, height);
        if (options.onPreview) options.onPreview(small);
        if (!options.previewOnly) draw(0);
      }, fail);
    } else {
      draw(0);
    }
  };

  /* Play: draw whole frames one after another and show each when it is
     complete. options: width, height, speed (seconds of program time per
     second), onFrame({ ms, cpu, fps, width, height }), onError. */
  View.prototype.play = function (options) {
    var self = this;
    var program = this.program;
    if (!program) return;
    this.stop();
    var serial = this.serial;
    var dims = this.size(options.width, options.height);
    var width = dims[0], height = dims[1];
    this.playing = true;
    var clock = performance.now();
    var recent = [];
    var pixels = new Uint8ClampedArray(width * height * 4);
    var image = new ImageData(pixels, width, height);
    var bands = bandsOf(height, options.rows || 8);

    function tick() {
      if (serial !== self.serial) return;
      var now = performance.now();
      self.state.time += Math.min(0.1, (now - clock) / 1000) * (options.speed == null ? 1 : options.speed);
      clock = now;
      var block = uniformBlock(program, width, height, self.state, null);
      self.guard(options.timeout || 20, null);
      self.job = pool.submit(program.key, width, block, bands, options.workers,
        function (band, data) { pixels.set(data, band.y0 * width * 4); },
        function (error, stats) {
          clearTimeout(self.watchdog);
          if (serial !== self.serial) return;
          self.job = null;
          if (error) { self.playing = false; if (options.onError) options.onError(error); return; }
          self.ctx.putImageData(image, 0, 0);
          recent.push(performance.now());
          while (recent.length > 30) recent.shift();
          var fps = recent.length > 1 ? (recent.length - 1) * 1000 / (recent[recent.length - 1] - recent[0]) : 0;
          if (options.onFrame) options.onFrame({ ms: stats.ms, cpu: stats.cpu, fps: fps, width: width, height: height });
          // The next frame starts on the next animation frame: no faster than
          // the display, and not at all while the tab is hidden.
          requestAnimationFrame(tick);
        });
    }
    tick();
  };

  window.ScanLine = {
    supported: supported,
    simd: simd,
    cores: cores,
    load: load,
    frame: frame,
    measure: measure,
    sameBytes: sameBytes,
    fingerprint: fingerprint,
    evenWidth: evenWidth,
    reset: function () { pool.reset(); },
    view: function (canvas) { return new View(canvas); },
  };
})();
