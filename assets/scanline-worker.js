/* ScanLine worker: draws bands of a frame with a compiled program.

   The page hands each worker a compiled WebAssembly module and then a stream
   of bands ("rows 96 to 112 of this frame"). For each band the worker writes
   the frame's inputs into the module's memory, calls its one export,
   render(y0, y1), and sends the pixels back. The module imports nothing, so
   this file is the whole of its world.

   Memory layout (the contract in scanline/host.py):
     address 0 ..... 128 slots of 4 bytes: width, height, time, pointer, params
     address 1024 .. the band's pixels, 4 bytes each (R, G, B, 255) */
'use strict';

var UNIFORM_BYTES = 512;
var FRAMEBUFFER = 1024;
var PAGE = 65536;
var KEEP = 6;            // compiled programs kept instantiated

var programs = new Map();  // key -> { memory, render }

function instantiate(key, module) {
  var instance = new WebAssembly.Instance(module, {});
  programs.delete(key);
  programs.set(key, { memory: instance.exports.memory, render: instance.exports.render });
  while (programs.size > KEEP) programs.delete(programs.keys().next().value);
}

onmessage = function (event) {
  var m = event.data;
  if (m.type === 'program') {
    try {
      instantiate(m.key, m.module);
    } catch (error) {
      postMessage({ type: 'failed', key: m.key, message: String(error && error.message || error) });
    }
    return;
  }
  if (m.type !== 'band') return;
  var program = programs.get(m.key);
  if (!program) {
    postMessage({ type: 'band', job: m.job, index: m.index, missing: true });
    return;
  }
  var bytes = m.width * (m.y1 - m.y0) * 4;
  var needed = FRAMEBUFFER + bytes;
  var have = program.memory.buffer.byteLength;
  if (needed > have) program.memory.grow(Math.ceil((needed - have) / PAGE));
  new Uint8Array(program.memory.buffer, 0, UNIFORM_BYTES).set(new Uint8Array(m.uniforms));
  var started = performance.now();
  try {
    program.render(m.y0, m.y1);
  } catch (error) {
    postMessage({ type: 'band', job: m.job, index: m.index, error: String(error && error.message || error) });
    return;
  }
  var ms = performance.now() - started;
  // Copy out of linear memory: the next band overwrites it, and this buffer
  // is handed to the page without another copy.
  var pixels = new Uint8ClampedArray(bytes);
  pixels.set(new Uint8ClampedArray(program.memory.buffer, FRAMEBUFFER, bytes));
  postMessage({ type: 'band', job: m.job, index: m.index, ms: ms, pixels: pixels.buffer }, [pixels.buffer]);
};
