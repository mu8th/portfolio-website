/* Stage: a small WebGL2 renderer for glowing line work.

   It draws two things, both as instanced quads with additive blending: line
   segments with a pixel width, and round sprites. The scene is rendered into
   a floating-point buffer, blurred twice at reduced resolution for the glow,
   and tone-mapped onto the night background. Callers fill the two batches
   (once for static geometry, every frame for animated geometry), set a
   camera, and call render().

   No library and no build step: this file is everything. */
(function () {
  'use strict';
  var P = window.Portfolio;
  if (!P) return;

  var LINE_FLOATS = 12;   // a.xyz, b.xyz, rgb, alpha at a, alpha at b, width
  var SPRITE_FLOATS = 9;  // xyz, rgba, radius, shape

  var SHARED = [
    'uniform mat4 uViewProj;',
    'uniform vec2 uViewport;',  // drawing buffer size in pixels
    'uniform vec2 uShift;',     // lens shift in NDC: moves the vanishing point
    'uniform float uAtten;',    // 0 keeps sizes constant; else size scales with uAtten / w
    'uniform float uPx;',       // device pixels per CSS pixel
    'float sizeScale(float w) { return uAtten > 0.0 ? clamp(uAtten / w, 0.25, 2.6) : 1.0; }',
  ].join('\n');

  var LINE_VS = [
    '#version 300 es',
    'precision highp float;',
    'layout(location=0) in vec2 aCorner;',  // x: 0 at a, 1 at b; y: -1 or 1 across
    'layout(location=1) in vec3 aA;',
    'layout(location=2) in vec3 aB;',
    'layout(location=3) in vec3 aRgb;',
    'layout(location=4) in vec2 aAlpha;',
    'layout(location=5) in float aWidth;',
    SHARED,
    'out vec4 vCol; out float vSide; out float vHalf;',
    'void main() {',
    '  vec4 ca = uViewProj * vec4(aA, 1.0);',
    '  vec4 cb = uViewProj * vec4(aB, 1.0);',
    '  float eps = 0.02;',
    '  vec2 alpha = aAlpha;',
    '  if (ca.w < eps && cb.w < eps) {',
    '    gl_Position = vec4(2.0, 2.0, 0.0, 1.0); vCol = vec4(0.0); vSide = 0.0; vHalf = 1.0; return;',
    '  }',
    // Clip against the camera plane by hand: the quad is built in screen space.
    '  if (ca.w < eps) { float t = (eps - ca.w) / (cb.w - ca.w); ca = mix(ca, cb, t); alpha.x = mix(aAlpha.x, aAlpha.y, t); }',
    '  else if (cb.w < eps) { float t = (eps - cb.w) / (ca.w - cb.w); cb = mix(cb, ca, t); alpha.y = mix(aAlpha.y, aAlpha.x, t); }',
    '  vec2 halfView = uViewport * 0.5;',
    '  vec2 sa = (ca.xy / ca.w + uShift) * halfView;',
    '  vec2 sb = (cb.xy / cb.w + uShift) * halfView;',
    '  vec2 d = sb - sa;',
    '  float len = length(d);',
    '  vec2 dir = len > 1e-5 ? d / len : vec2(1.0, 0.0);',
    '  vec2 nrm = vec2(-dir.y, dir.x);',
    '  float w = mix(ca.w, cb.w, aCorner.x);',
    '  float px = aWidth * uPx * sizeScale(w);',
    // A line thinner than a pixel is drawn one pixel wide and fainter instead.
    '  float fade = min(px, 1.0);',
    '  float halfW = max(px, 1.0) * 0.5;',
    '  float reach = halfW + 1.0;',
    '  vec2 s = mix(sa, sb, aCorner.x) + nrm * (aCorner.y * reach);',
    '  gl_Position = vec4(s / halfView, 0.0, 1.0);',
    '  vCol = vec4(aRgb, mix(alpha.x, alpha.y, aCorner.x) * fade);',
    '  vSide = aCorner.y * reach;',
    '  vHalf = halfW;',
    '}',
  ].join('\n');

  var LINE_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec4 vCol; in float vSide; in float vHalf;',
    'out vec4 o;',
    'void main() {',
    '  float a = 1.0 - smoothstep(vHalf - 0.5, vHalf + 0.5, abs(vSide));',
    '  o = vec4(vCol.rgb * (vCol.a * a), 1.0);',
    '}',
  ].join('\n');

  var SPRITE_VS = [
    '#version 300 es',
    'precision highp float;',
    'layout(location=0) in vec2 aCorner;',  // -1..1 in both axes
    'layout(location=1) in vec3 aPos;',
    'layout(location=2) in vec4 aCol;',
    'layout(location=3) in vec2 aSize;',    // radius in CSS px, shape id
    SHARED,
    'out vec2 vUv; out vec4 vCol; out float vR; out float vShape;',
    'void main() {',
    '  vec4 c = uViewProj * vec4(aPos, 1.0);',
    '  if (c.w < 0.02) { gl_Position = vec4(2.0, 2.0, 0.0, 1.0); vUv = vec2(0.0); vCol = vec4(0.0); vR = 1.0; vShape = 0.0; return; }',
    '  float r = max(aSize.x * uPx * sizeScale(c.w), 0.75);',
    '  vec2 halfView = uViewport * 0.5;',
    '  vec2 s = (c.xy / c.w + uShift) * halfView + aCorner * (r + 1.5);',
    '  gl_Position = vec4(s / halfView, 0.0, 1.0);',
    '  vUv = aCorner * (r + 1.5);',
    '  vCol = aCol; vR = r; vShape = aSize.y;',
    '}',
  ].join('\n');

  // Shapes: 0 soft dot, 1 ring, 2 cross, 3 disc, 4 four-point flare.
  var SPRITE_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 vUv; in vec4 vCol; in float vR; in float vShape;',
    'out vec4 o;',
    'void main() {',
    '  float d = length(vUv);',
    '  float a;',
    '  if (vShape < 0.5) { float q = d / vR; a = exp(-q * q * 3.2); }',
    '  else if (vShape < 1.5) { float t = max(1.0, vR * 0.14); a = 1.0 - smoothstep(t * 0.5, t * 0.5 + 1.0, abs(d - (vR - t))); }',
    '  else if (vShape < 2.5) { float t = max(0.9, vR * 0.16); float e = min(abs(vUv.x - vUv.y), abs(vUv.x + vUv.y)) * 0.7071;',
    '    a = (1.0 - smoothstep(t * 0.5, t * 0.5 + 1.0, e)) * (1.0 - smoothstep(vR - 1.0, vR, d)); }',
    '  else if (vShape < 3.5) { a = 1.0 - smoothstep(vR - 1.0, vR, d); }',
    '  else { float q = d / vR; a = exp(-abs(vUv.x * vUv.y) / (vR * 0.55)) * exp(-q * q * 2.4); }',
    '  o = vec4(vCol.rgb * (vCol.a * a), 1.0);',
    '}',
  ].join('\n');

  var FULL_VS = [
    '#version 300 es',
    'out vec2 vUv;',
    'void main() {',
    '  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));',
    '  vUv = p; gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);',
    '}',
  ].join('\n');

  var BLUR_FS = [
    '#version 300 es',
    'precision highp float;',
    'uniform sampler2D uTex; uniform vec2 uStep;',
    'in vec2 vUv; out vec4 o;',
    'void main() {',
    // 9-tap Gaussian folded into 5 bilinear taps.
    '  vec3 c = texture(uTex, vUv).rgb * 0.2270270270;',
    '  c += (texture(uTex, vUv + uStep * 1.3846153846).rgb + texture(uTex, vUv - uStep * 1.3846153846).rgb) * 0.3162162162;',
    '  c += (texture(uTex, vUv + uStep * 3.2307692308).rgb + texture(uTex, vUv - uStep * 3.2307692308).rgb) * 0.0702702703;',
    '  o = vec4(c, 1.0);',
    '}',
  ].join('\n');

  var COMPOSITE_FS = [
    '#version 300 es',
    'precision highp float;',
    'uniform sampler2D uScene, uGlowA, uGlowB;',
    'uniform vec3 uBg; uniform vec3 uGlow;',  // glow: near strength, far strength, exposure
    'uniform vec4 uSpot;',                     // spotlight: centre uv, radius, floor
    'uniform float uAspect;',
    'in vec2 vUv; out vec4 o;',
    'void main() {',
    '  vec3 c = texture(uScene, vUv).rgb + texture(uGlowA, vUv).rgb * uGlow.x + texture(uGlowB, vUv).rgb * uGlow.y;',
    '  c = 1.0 - exp(-c * uGlow.z);',
    '  vec2 q = (vUv - uSpot.xy) * vec2(uAspect, 1.0);',
    '  float dim = mix(1.0, uSpot.w, smoothstep(uSpot.z * 0.55, uSpot.z * 1.5, length(q)));',
    '  o = vec4(uBg + c * dim, 1.0);',
    '}',
  ].join('\n');

  function compile(gl, type, source) {
    var shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      var log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error('shader: ' + log);
    }
    return shader;
  }

  function program(gl, vs, fs, uniforms) {
    var prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, vs));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(prog));
    var u = {};
    uniforms.forEach(function (name) { u[name] = gl.getUniformLocation(prog, name); });
    return { prog: prog, u: u };
  }

  /* ── Batches ─────────────────────────────────────────────────────────── */

  function Batch(floats) {
    this.floats = floats;
    this.data = new Float32Array(floats * 1024);
    this.count = 0;
    this.dirty = true;
    this.capacityOnGpu = 0;
    this.buffer = null;
    this.vao = null;
  }
  Batch.prototype.reset = function () { this.count = 0; this.dirty = true; };
  Batch.prototype.room = function () {
    if ((this.count + 1) * this.floats > this.data.length) {
      var bigger = new Float32Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    return this.count++ * this.floats;
  };

  function Lines() { Batch.call(this, LINE_FLOATS); }
  Lines.prototype = Object.create(Batch.prototype);
  Lines.prototype.add = function (ax, ay, az, bx, by, bz, r, g, b, alphaA, alphaB, width) {
    var i = this.room(), d = this.data;
    d[i] = ax; d[i + 1] = ay; d[i + 2] = az; d[i + 3] = bx; d[i + 4] = by; d[i + 5] = bz;
    d[i + 6] = r; d[i + 7] = g; d[i + 8] = b; d[i + 9] = alphaA; d[i + 10] = alphaB; d[i + 11] = width;
  };

  function Sprites() { Batch.call(this, SPRITE_FLOATS); }
  Sprites.prototype = Object.create(Batch.prototype);
  Sprites.prototype.add = function (x, y, z, r, g, b, a, radius, shape) {
    var i = this.room(), d = this.data;
    d[i] = x; d[i + 1] = y; d[i + 2] = z; d[i + 3] = r; d[i + 4] = g; d[i + 5] = b; d[i + 6] = a;
    d[i + 7] = radius; d[i + 8] = shape || 0;
  };

  /* ── Matrices (column-major, as WebGL wants them) ────────────────────── */

  function perspective(out, fovy, aspect, near, far) {
    var f = 1 / Math.tan(fovy / 2);
    out.fill(0);
    out[0] = f / aspect; out[5] = f; out[10] = (far + near) / (near - far); out[11] = -1;
    out[14] = 2 * far * near / (near - far);
    return out;
  }
  function ortho(out, left, right, bottom, top, near, far) {
    out.fill(0);
    out[0] = 2 / (right - left); out[5] = 2 / (top - bottom); out[10] = -2 / (far - near);
    out[12] = -(right + left) / (right - left); out[13] = -(top + bottom) / (top - bottom);
    out[14] = -(far + near) / (far - near); out[15] = 1;
    return out;
  }
  function lookAt(out, eye, target, up) {
    var zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
    var l = Math.hypot(zx, zy, zz) || 1; zx /= l; zy /= l; zz /= l;
    var xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx;
    l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
    var yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
    out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
    out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
    out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
    out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
    out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
    out[15] = 1;
    return out;
  }
  function multiply(out, a, b) {
    for (var c = 0; c < 4; c++) {
      var b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
      out[c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
      out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
      out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
      out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    return out;
  }

  /* ── Stage ───────────────────────────────────────────────────────────── */

  function Stage(canvas, options) {
    options = options || {};
    this.canvas = canvas;
    this.maxDpr = options.maxDpr || 2;
    this.maxPixels = options.maxPixels || 3.2e6;
    this.glow = options.glow === false ? 0 : 2;   // blur levels in use: 0, 1 or 2
    this.bg = options.bg || [10 / 255, 14 / 255, 36 / 255];
    this.glowNear = 0.9; this.glowFar = 0.75; this.exposure = 1.25;
    this.spot = [0.5, 0.5, 10, 1];                // centre uv, radius, floor: off by default
    this.shift = [0, 0];
    this.atten = 0;
    this.lines = new Lines();
    this.sprites = new Sprites();
    // Optional: drawExtra(gl, stage) draws more geometry into the glowing
    // scene after the lines and sprites; onInit(gl, stage) creates its GL
    // objects, and runs again if the context is lost and restored.
    this.drawExtra = options.drawExtra || null;
    this.onInit = options.onInit || null;
    this.viewProj = new Float32Array(16);
    this._view = new Float32Array(16);
    this._proj = new Float32Array(16);
    this.width = 0; this.height = 0; this.dpr = 1;
    this.lost = false;
    this.ok = false;
    var self = this;
    canvas.addEventListener('webglcontextlost', function (e) { e.preventDefault(); self.lost = true; });
    canvas.addEventListener('webglcontextrestored', function () { self.lost = false; self._init(); });
    this._init();
  }

  Stage.prototype._init = function () {
    var gl = this.canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      powerPreference: 'high-performance', preserveDrawingBuffer: false,
    });
    this.gl = gl;
    this.ok = false;
    if (!gl) return;
    try {
      var shared = ['uViewProj', 'uViewport', 'uShift', 'uAtten', 'uPx'];
      this.pLine = program(gl, LINE_VS, LINE_FS, shared);
      this.pSprite = program(gl, SPRITE_VS, SPRITE_FS, shared);
      this.pBlur = program(gl, FULL_VS, BLUR_FS, ['uTex', 'uStep']);
      this.pComposite = program(gl, FULL_VS, COMPOSITE_FS,
        ['uScene', 'uGlowA', 'uGlowB', 'uBg', 'uGlow', 'uSpot', 'uAspect']);
    } catch (error) {
      if (window.console) console.warn('Stage: WebGL setup failed', error);
      return;
    }
    // Rendering to float textures is an extension even in WebGL2.
    this.float = !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
    this.corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 1, -1, 0, 1, 1, 1, -1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this._setup(this.lines, 0, [[1, 3, 0], [2, 3, 3], [3, 3, 6], [4, 2, 9], [5, 1, 11]]);
    this._setup(this.sprites, 8 * 4, [[1, 3, 0], [2, 4, 3], [3, 2, 7]]);
    this.emptyVao = gl.createVertexArray();
    this.targets = null;
    this.width = 0;
    this.ok = true;
    this.resize();
    if (this.onInit) {
      try { this.onInit(gl, this); } catch (error) {
        if (window.console) console.warn('Stage: setup of extra geometry failed', error);
        this.ok = false;
      }
    }
  };

  Stage.prototype._setup = function (batch, cornerOffset, layout) {
    var gl = this.gl;
    batch.vao = gl.createVertexArray();
    batch.buffer = gl.createBuffer();
    batch.capacityOnGpu = 0;
    batch.dirty = true;
    gl.bindVertexArray(batch.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, cornerOffset);
    gl.bindBuffer(gl.ARRAY_BUFFER, batch.buffer);
    var stride = batch.floats * 4;
    layout.forEach(function (attr) {
      gl.enableVertexAttribArray(attr[0]);
      gl.vertexAttribPointer(attr[0], attr[1], gl.FLOAT, false, stride, attr[2] * 4);
      gl.vertexAttribDivisor(attr[0], 1);
    });
    gl.bindVertexArray(null);
  };

  Stage.prototype._target = function (w, h) {
    var gl = this.gl;
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (this.float) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    var fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex: tex, fbo: fbo, w: w, h: h };
  };

  /* Match the drawing buffer to the canvas's CSS size. Returns true if it changed. */
  Stage.prototype.resize = function () {
    if (!this.ok) return false;
    var rect = this.canvas.getBoundingClientRect();
    var cssW = Math.max(1, Math.round(rect.width)), cssH = Math.max(1, Math.round(rect.height));
    var dpr = Math.min(window.devicePixelRatio || 1, this.maxDpr);
    if (cssW * cssH * dpr * dpr > this.maxPixels) dpr = Math.sqrt(this.maxPixels / (cssW * cssH));
    var w = Math.max(2, Math.round(cssW * dpr)), h = Math.max(2, Math.round(cssH * dpr));
    this.cssWidth = cssW; this.cssHeight = cssH;
    if (w === this.width && h === this.height) return false;
    this.width = w; this.height = h; this.dpr = w / cssW;
    this.canvas.width = w; this.canvas.height = h;
    var gl = this.gl;
    if (this.targets) {
      this.targets.forEach(function (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); });
    }
    var w2 = Math.max(2, w >> 1), h2 = Math.max(2, h >> 1), w4 = Math.max(2, w >> 2), h4 = Math.max(2, h >> 2);
    this.targets = [this._target(w, h), this._target(w2, h2), this._target(w2, h2), this._target(w4, h4), this._target(w4, h4)];
    return true;
  };

  /* Camera. `view` is { eye, target, up } and `lens` is either
     { fov, near, far } or { left, right, bottom, top, near, far }. */
  Stage.prototype.camera = function (view, lens) {
    var aspect = this.width / this.height;
    lookAt(this._view, view.eye, view.target, view.up || [0, 1, 0]);
    if (lens.fov) perspective(this._proj, lens.fov, aspect, lens.near || 0.05, lens.far || 500);
    else ortho(this._proj, lens.left, lens.right, lens.bottom, lens.top, lens.near || -500, lens.far || 500);
    multiply(this.viewProj, this._proj, this._view);
  };

  /* World point to CSS pixels inside the canvas. Returns [x, y, w]; w <= 0 is behind the camera. */
  Stage.prototype.project = function (x, y, z) {
    var m = this.viewProj;
    var w = m[3] * x + m[7] * y + m[11] * z + m[15];
    var cx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w + this.shift[0];
    var cy = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w + this.shift[1];
    return [(cx * 0.5 + 0.5) * this.cssWidth, (1 - (cy * 0.5 + 0.5)) * this.cssHeight, w];
  };

  Stage.prototype._upload = function (batch) {
    if (!batch.dirty) return;
    var gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, batch.buffer);
    var used = batch.count * batch.floats;
    if (batch.data.length > batch.capacityOnGpu) {
      gl.bufferData(gl.ARRAY_BUFFER, batch.data, gl.DYNAMIC_DRAW);
      batch.capacityOnGpu = batch.data.length;
    } else if (used) {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, batch.data, 0, used);
    }
    batch.dirty = false;
  };

  Stage.prototype._draw = function (p, batch) {
    if (!batch.count) return;
    var gl = this.gl;
    this._upload(batch);
    gl.useProgram(p.prog);
    gl.uniformMatrix4fv(p.u.uViewProj, false, this.viewProj);
    gl.uniform2f(p.u.uViewport, this.width, this.height);
    gl.uniform2f(p.u.uShift, this.shift[0], this.shift[1]);
    gl.uniform1f(p.u.uAtten, this.atten);
    gl.uniform1f(p.u.uPx, this.dpr);
    gl.bindVertexArray(batch.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count);
  };

  Stage.prototype._blur = function (source, via, out) {
    var gl = this.gl, p = this.pBlur;
    gl.useProgram(p.prog);
    gl.uniform1i(p.u.uTex, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, via.fbo);
    gl.viewport(0, 0, via.w, via.h);
    gl.bindTexture(gl.TEXTURE_2D, source.tex);
    gl.uniform2f(p.u.uStep, 1 / via.w, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
    gl.viewport(0, 0, out.w, out.h);
    gl.bindTexture(gl.TEXTURE_2D, via.tex);
    gl.uniform2f(p.u.uStep, 0, 1 / out.h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  Stage.prototype.render = function () {
    if (!this.ok || this.lost) return;
    var gl = this.gl, t = this.targets;
    gl.disable(gl.DEPTH_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t[0].fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    this._draw(this.pLine, this.lines);
    this._draw(this.pSprite, this.sprites);
    if (this.drawExtra) this.drawExtra(gl, this);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.emptyVao);

    // Glow: blur the scene at half and at quarter resolution.
    if (this.glow >= 1) this._blur(t[0], t[1], t[2]);
    if (this.glow >= 2) this._blur(t[2], t[3], t[4]);

    var p = this.pComposite;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(p.prog);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t[0].tex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, t[2].tex);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, t[4].tex);
    gl.uniform1i(p.u.uScene, 0); gl.uniform1i(p.u.uGlowA, 1); gl.uniform1i(p.u.uGlowB, 2);
    gl.uniform3f(p.u.uBg, this.bg[0], this.bg[1], this.bg[2]);
    gl.uniform3f(p.u.uGlow, this.glow >= 1 ? this.glowNear : 0, this.glow >= 2 ? this.glowFar : 0, this.exposure);
    gl.uniform4f(p.u.uSpot, this.spot[0], this.spot[1], this.spot[2], this.spot[3]);
    gl.uniform1f(p.u.uAspect, this.width / this.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0);
  };

  Stage.prototype.destroy = function () {
    var ext = this.gl && this.gl.getExtension('WEBGL_lose_context');
    if (ext) ext.loseContext();
    this.ok = false;
  };

  P.Stage = Stage;
  // Compile and link a shader pair: program(gl, vertexSource, fragmentSource, uniformNames).
  P.Stage.program = program;
  P.stageSupported = function () {
    try { return !!document.createElement('canvas').getContext('webgl2'); } catch (e) { return false; }
  };
})();
