/* World lines: the hero's strands of light.

   Each strand is one simulated run of a five-node Raft cluster from WorldLine
   (assets/hero-strands.json, made by tools/make_hero_strands.py). Along its
   length a strand moves between five lanes, one per server, following which
   server led the cluster at that moment; so it bends wherever the cluster
   changed leader. All of the runs pass through one narrow waist and fan out
   again, and pulses of light travel along some of them. One strand is red: a
   run with a planted bug, which snaps at the moment the bug broke the cluster.

   The geometry is computed on the GPU: one instanced triangle strip per
   strand, its leader lanes read from a small texture. The pointer parts the
   strands it passes over. Drawn with P.Stage, so it gets the same glow and
   tone mapping as the other visualizations. */
(function () {
  'use strict';
  var P = window.Portfolio;
  if (!P || !P.Stage) return;

  var SAMPLES = 128;     // points along each strand
  var WAIST = 0.5;       // where along the strands they all pass closest together
  var SPAN = 1.95;       // half the strands' length, in world units

  // The bundle's half-width along its length: narrow at the waist, wide at both ends.
  // Written once for the shader and once for _redAt() below; the two must agree.
  function envelope(u) { return 0.075 + 1.2 * Math.pow(Math.abs(u - WAIST) / WAIST, 1.25); }
  var SHAPE = [
    'const float WAIST = ' + WAIST.toFixed(3) + ';',
    'const float SPAN = ' + SPAN.toFixed(3) + ';',
    'float envelope(float u) { return 0.075 + 1.2 * pow(abs(u - WAIST) / WAIST, 1.25); }',
  ].join('\n');

  var VS = [
    '#version 300 es',
    'precision highp float;',
    'layout(location=0) in vec2 aVert;     // u along the strand, side -1 or 1',
    'layout(location=1) in vec4 aShape;    // spread, depth, phase, brightness',
    'layout(location=2) in vec4 aExtra;    // texture row, break point (0: none), pulse speed, width',
    'uniform sampler2D uLanes;',
    'uniform mat4 uViewProj;',
    'uniform vec2 uViewport;               // drawing buffer, px',
    'uniform vec2 uShift;',
    'uniform float uTime, uPx, uAtten;',
    'uniform vec3 uPointer;                // px from the centre, and how present it is (0..1)',
    SHAPE,
    'out vec4 vColor; out float vSide; out float vHalf;',
    'float lane(float u) {',
    '  float x = (u * float(' + (SAMPLES - 1) + ') + 0.5) / float(' + SAMPLES + ');',
    '  return texture(uLanes, vec2(x, aExtra.x)).r * 2.0 - 1.0;',
    '}',
    'vec3 place(float u) {',
    '  float e = envelope(u);',
    '  float phase = aShape.z * 6.2832;',
    '  float y = e * (0.68 * aShape.x + 0.32 * lane(u));',
    '  float z = e * aShape.y * 1.25;',
    '  y += 0.07 * sin(u * 2.3 + uTime * 0.23) + 0.035 * sin(u * 5.1 - uTime * 0.31);',
    '  y += 0.02 * sin(u * 11.0 + phase - uTime * 0.7) * (0.35 + e);',
    '  z += 0.03 * cos(u * 6.0 + phase + uTime * 0.37);',
    '  if (aExtra.y > 0.0) {                // the broken run curls away after its break',
    '    float past = max(0.0, u - aExtra.y);',
    '    y += past * past * 38.0;',
    '    z += past * 2.5;',
    '  }',
    '  return vec3(mix(-SPAN, SPAN, u), y, z);',
    '}',
    'vec2 toScreen(vec4 clip, vec2 hv) {',
    '  vec2 s = (clip.xy / clip.w + uShift) * hv;',
    '  vec2 d = s - uPointer.xy;',
    '  float r = 150.0 * uPx;',
    '  float k = uPointer.z * exp(-dot(d, d) / (r * r));',
    '  return s + d / (length(d) + 1.0) * k * 46.0 * uPx;   // part around the pointer',
    '}',
    'void main() {',
    '  float u = aVert.x, du = 1.0 / float(' + (SAMPLES - 1) + ');',
    '  vec2 hv = uViewport * 0.5;',
    '  vec4 c = uViewProj * vec4(place(u), 1.0);',
    '  float un = u < 1.0 ? u + du : u - du;',
    '  vec4 cn = uViewProj * vec4(place(un), 1.0);',
    '  vec2 s = toScreen(c, hv), sn = toScreen(cn, hv);',
    '  vec2 dir = normalize((u < 1.0 ? sn - s : s - sn) + 1e-5);',
    '  float scale = clamp(uAtten / c.w, 0.35, 2.4);',
    '  float px = aExtra.w * uPx * scale;',
    '  float fade = min(px, 1.0);',
    '  float halfW = max(px, 1.0) * 0.5;',
    '  float reach = halfW + 1.0;',
    '  gl_Position = vec4((s + vec2(-dir.y, dir.x) * aVert.y * reach) / hv, 0.0, 1.0);',
    '  vSide = aVert.y * reach; vHalf = halfW;',
    // Light: fades in from the left, brightest near the waist; pulses travel along some strands.
    // The left end, behind the headline, stays faint; the waist is dense
    // enough on its own, so each strand there is a little dimmer.
    '  float ends = smoothstep(0.06, 0.42, u) * (1.0 - smoothstep(0.9, 1.0, u));',
    '  float near = 1.0 - smoothstep(0.0, 0.3, abs(u - WAIST));',
    '  float p = fract(uTime * aExtra.z + aShape.z);',
    '  float pulse = aExtra.z > 0.0 ? exp(-pow((u - p) / 0.018, 2.0)) : 0.0;',
    '  float a = (aShape.w * (0.12 - 0.07 * near) + pulse * 1.1) * ends * fade;',
    '  vec3 color = mix(vec3(0.33, 0.45, 1.0), vec3(0.93, 0.96, 1.0), 0.25 + 0.75 * aShape.w);',
    '  if (aExtra.y > 0.0) {',
    // The red run rises out of the bundle just before the waist, so it does not cross the copy.
    '    color = vec3(1.0, 0.275, 0.392);',
    '    a = (0.95 + pulse) * smoothstep(0.3, 0.44, u) * (1.0 - smoothstep(aExtra.y, aExtra.y + 0.085, u)) * fade;',
    '  }',
    '  vColor = vec4(color, a);',
    '}',
  ].join('\n');

  var FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec4 vColor; in float vSide; in float vHalf;',
    'out vec4 o;',
    'void main() {',
    '  float a = 1.0 - smoothstep(vHalf - 0.55, vHalf + 0.55, abs(vSide));',
    '  o = vec4(vColor.rgb * (vColor.a * a), 1.0);',
    '}',
  ].join('\n');

  /* A small seeded generator, so the strands are laid out the same on every visit. */
  function random(seed) {
    return function () {
      seed = (seed + 0x6d2b79f5) | 0;
      var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* A run's leader timeline as a lane per sample, -1..1, eased between leaders. */
  function lanes(changes, duration) {
    var raw = new Float32Array(SAMPLES), j, k = 0, leader = -1;
    for (j = 0; j < SAMPLES; j++) {
      var t = (j / (SAMPLES - 1)) * duration;
      while (k < changes.length && changes[k] <= t) { leader = changes[k + 1]; k += 2; }
      raw[j] = leader < 0 ? 0 : (leader - 2) / 2;
    }
    var out = new Float32Array(SAMPLES), radius = 5;
    for (j = 0; j < SAMPLES; j++) {
      var sum = 0, n = 0;
      for (var i = Math.max(0, j - radius); i <= Math.min(SAMPLES - 1, j + radius); i++) { sum += raw[i]; n++; }
      out[j] = sum / n;
    }
    return out;
  }

  function Strands(canvas, data, options) {
    options = options || {};
    var self = this;
    this.data = data;
    this.time = 0;
    this.pointer = [0, 0, 0];   // px from the centre, presence
    // Seen from the right and a little above: the left end recedes behind
    // the headline, the right end fans out towards the viewer.
    this.view = { eye: [0.75, 0.42, 3.05], target: [0.1, 0, 0] };
    this.shift = [0.3, 0];
    this.anchor = null;                  // if set, the height (CSS px) the waist is drawn at, in place of shift[1]
    this.spot = [0.66, 0.5, 0.9, 0.5];   // where the light is brightest: centre (uv), radius, floor
    this._build(data);
    this.stage = new P.Stage(canvas, {
      maxDpr: 2,
      onInit: function (gl) { self._upload(gl); },
      drawExtra: function (gl, stage) { self._draw(gl, stage); },
    });
    this.ok = this.stage.ok;
    var st = this.stage;
    st.bg = options.bg || [16 / 255, 21 / 255, 47 / 255];
    st.exposure = 1.3;
    st.glowNear = 1.0;
    st.glowFar = 0.95;
  }

  /* Everything that does not depend on the GL context: per-strand data. */
  Strands.prototype._build = function (data) {
    var rand = random(20261204);
    var runs = data.runs, count = runs.length + 1;
    this.count = count;
    this.lanes = new Uint8Array(SAMPLES * count);
    this.shapes = new Float32Array(count * 4);
    this.extras = new Float32Array(count * 4);
    var broken = data.broken;
    for (var i = 0; i < count; i++) {
      var red = i === count - 1;
      var lane = red ? lanes(broken.leaders, broken.duration_ms) : lanes(runs[i], data.duration_ms);
      for (var j = 0; j < SAMPLES; j++) this.lanes[i * SAMPLES + j] = Math.round((lane[j] + 1) * 127.5);
      // A bell-shaped spread gives the bundle a dense core and a soft edge.
      var spread = (rand() + rand() + rand()) / 1.5 - 1;
      var depth = rand() * 2 - 1;
      // The red run rides the upper edge of the bundle, where it can be told apart.
      this.shapes.set([red ? 0.62 : spread, red ? 0.35 : depth, rand(), red ? 1 : 0.3 + 0.7 * rand() * rand()], i * 4);
      var pulse = !red && rand() < 0.3 ? 0.05 + 0.08 * rand() : (red ? 0.12 : 0);
      var breakU = red ? Math.max(0.05, broken.end_ms / broken.duration_ms) : 0;
      this.extras.set([(i + 0.5) / count, breakU, pulse, red ? 2.8 : 0.9 + 0.7 * rand()], i * 4);
    }
    this.redLanes = lanes(broken.leaders, broken.duration_ms);
    this.breakU = Math.max(0.05, broken.end_ms / broken.duration_ms);
  };

  Strands.prototype._upload = function (gl) {
    this.program = P.Stage.program(gl, VS, FS,
      ['uLanes', 'uViewProj', 'uViewport', 'uShift', 'uTime', 'uPx', 'uAtten', 'uPointer']);
    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, SAMPLES, this.count, 0, gl.RED, gl.UNSIGNED_BYTE, this.lanes);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    var strip = new Float32Array(SAMPLES * 4);
    for (var j = 0; j < SAMPLES; j++) strip.set([j / (SAMPLES - 1), -1, j / (SAMPLES - 1), 1], j * 4);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    var buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, strip, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    [[1, this.shapes], [2, this.extras]].forEach(function (attr) {
      var b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, attr[1], gl.STATIC_DRAW);
      gl.enableVertexAttribArray(attr[0]);
      gl.vertexAttribPointer(attr[0], 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(attr[0], 1);
    });
    gl.bindVertexArray(null);
  };

  Strands.prototype._draw = function (gl, stage) {
    var p = this.program;
    gl.useProgram(p.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(p.u.uLanes, 0);
    gl.uniformMatrix4fv(p.u.uViewProj, false, stage.viewProj);
    gl.uniform2f(p.u.uViewport, stage.width, stage.height);
    gl.uniform2f(p.u.uShift, stage.shift[0], stage.shift[1]);
    gl.uniform1f(p.u.uTime, this.time);
    gl.uniform1f(p.u.uPx, stage.dpr);
    gl.uniform1f(p.u.uAtten, stage.atten);
    gl.uniform3f(p.u.uPointer, this.pointer[0] * stage.dpr, this.pointer[1] * stage.dpr, this.pointer[2]);
    gl.bindVertexArray(this.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, SAMPLES * 2, this.count);
    gl.bindVertexArray(null);
  };

  /* Where the red strand is at u: the shader's place(), for the flare at its break. */
  Strands.prototype._redAt = function (u) {
    var i = this.count - 1, shape = this.shapes, t = this.time;
    var e = envelope(u);
    var f = u * (SAMPLES - 1), j = Math.min(SAMPLES - 2, Math.floor(f));
    var lane = this.redLanes[j] + (this.redLanes[j + 1] - this.redLanes[j]) * (f - j);
    var phase = shape[i * 4 + 2] * 6.2832;
    var y = e * (0.68 * shape[i * 4] + 0.32 * lane);
    var z = e * shape[i * 4 + 1] * 1.25;
    y += 0.07 * Math.sin(u * 2.3 + t * 0.23) + 0.035 * Math.sin(u * 5.1 - t * 0.31);
    y += 0.02 * Math.sin(u * 11.0 + phase - t * 0.7) * (0.35 + e);
    z += 0.03 * Math.cos(u * 6.0 + phase + t * 0.37);
    return [-SPAN + 2 * SPAN * u, y, z];
  };

  /* Draw one frame at the current time. */
  Strands.prototype.render = function () {
    var stage = this.stage;
    if (!stage.ok || stage.lost) return;
    stage.resize();
    stage.camera(this.view, { fov: 0.78, near: 0.05, far: 50 });
    stage.atten = 3.2;
    stage.shift[0] = this.shift[0];
    stage.shift[1] = 0;
    if (this.anchor == null) stage.shift[1] = this.shift[1];
    else stage.shift[1] = 2 * (stage.project(0, 0, 0)[1] - this.anchor) / stage.cssHeight;
    stage.spot = this.spot;
    stage.lines.reset();
    stage.sprites.reset();
    // The broken run's last moment: a red flare where the strand snaps.
    var at = this._redAt(this.breakU);
    var beat = 0.8 + 0.2 * Math.sin(this.time * 2.2);
    stage.sprites.add(at[0], at[1], at[2], 1, 0.275, 0.392, 0.7 * beat, 46, 4);
    stage.sprites.add(at[0], at[1], at[2], 1, 0.275, 0.392, 0.35, 22, 0);
    stage.sprites.add(at[0], at[1], at[2], 1, 0.5, 0.56, 1, 6, 3);
    stage.render();
  };

  /* Screen position (CSS px inside the canvas) of the red strand's break. */
  Strands.prototype.breakPoint = function () {
    var at = this._redAt(this.breakU);
    return this.stage.project(at[0], at[1], at[2]);
  };

  Strands.prototype.destroy = function () { this.stage.destroy(); };

  P.Strands = Strands;
})();
