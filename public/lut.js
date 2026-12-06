// Viewing LUTs: parse a .cube 3D LUT and draw a <video> through it with WebGL2.
// This only changes what the operator sees in the panel, never the camera output.

// Parse Adobe/Resolve .cube text. Red changes fastest in the data.
export function parseCube(text) {
  let size = 0, min = [0, 0, 0], max = [1, 1, 1], title = '';
  const data = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const keyword = parts[0].toUpperCase();
    if (keyword === 'TITLE') title = line.slice(5).trim().replace(/^"|"$/g, '');
    else if (keyword === 'LUT_3D_SIZE') size = parseInt(parts[1], 10);
    else if (keyword === 'LUT_1D_SIZE') throw new Error('1D LUTs are not supported, use a 3D .cube');
    else if (keyword === 'DOMAIN_MIN') min = parts.slice(1, 4).map(Number);
    else if (keyword === 'DOMAIN_MAX') max = parts.slice(1, 4).map(Number);
    else if (/^[-+.\d]/.test(parts[0])) {
      if (parts.length < 3) throw new Error(`Bad data line: ${line}`);
      data.push(+parts[0], +parts[1], +parts[2]);
    }
  }
  if (!size || size < 2 || size > 129) throw new Error('Missing or invalid LUT_3D_SIZE');
  if (data.length !== size * size * size * 3) throw new Error(`Expected ${size ** 3} entries, found ${data.length / 3}`);
  if (data.some((v) => !Number.isFinite(v))) throw new Error('LUT contains invalid numbers');
  return { title, size, min, max, data: new Float32Array(data) };
}

const VERT = `#version 300 es
in vec2 pos; out vec2 uv;
void main() { uv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5); gl_Position = vec4(pos, 0.0, 1.0); }`;
// Up to two LUTs in series: A (the camera's own LUT), then B (the global/master LUT).
const FRAG = `#version 300 es
precision highp float; precision highp sampler3D;
in vec2 uv; out vec4 color;
uniform sampler2D video;
uniform sampler3D lutA; uniform float sizeA; uniform vec3 minA; uniform vec3 maxA; uniform bool useA;
uniform sampler3D lutB; uniform float sizeB; uniform vec3 minB; uniform vec3 maxB; uniform bool useB;
uniform float split;
vec3 apply(sampler3D l, float size, vec3 lo, vec3 hi, vec3 c) {
  vec3 n = clamp((c - lo) / (hi - lo), 0.0, 1.0);
  return texture(l, n * ((size - 1.0) / size) + 0.5 / size).rgb;
}
void main() {
  vec3 c = texture(video, uv).rgb;
  vec3 g = c;
  if (useA) g = apply(lutA, sizeA, minA, maxA, g);
  if (useB) g = apply(lutB, sizeB, minB, maxB, g);
  color = vec4(uv.x < split ? c : g, 1.0);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

// Draw `video` into `canvas` through `lut` (one LUT, or [cameraLut, globalLut]) until the canvas leaves the page or stop() is called.
// options.split: 0…1, show the ungraded image left of this point (for A/B comparison).
export function attachLut(video, canvas, lut, options = {}) {
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: false });
  if (!gl) throw new Error('WebGL2 not available in this browser');
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
  gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  gl.useProgram(prog);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); // one big triangle
  const loc = gl.getAttribLocation(prog, 'pos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

  const videoTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, videoTex);
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);

  // luts: [cameraLut, globalLut]; either may be null.
  const list = Array.isArray(lut) ? lut : [lut, null];
  list.forEach((l, i) => {
    const suffix = i === 0 ? 'A' : 'B';
    gl.uniform1i(gl.getUniformLocation(prog, 'use' + suffix), l ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'lut' + suffix), i + 1);
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1 + i);
    gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const size = l?.size || 2, data = l?.data || new Float32Array([0,0,0, 1,0,0, 0,1,0, 1,1,0, 0,0,1, 1,0,1, 0,1,1, 1,1,1]);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, size, size, size, 0, gl.RGB, gl.FLOAT, data);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, k, v);
    gl.uniform1f(gl.getUniformLocation(prog, 'size' + suffix), size);
    gl.uniform3fv(gl.getUniformLocation(prog, 'min' + suffix), l?.min || [0, 0, 0]);
    gl.uniform3fv(gl.getUniformLocation(prog, 'max' + suffix), l?.max || [1, 1, 1]);
  });
  gl.uniform1i(gl.getUniformLocation(prog, 'video'), 0);
  const splitLoc = gl.getUniformLocation(prog, 'split');

  let stopped = false, frame = 0, seen = false;
  const draw = () => {
    // Stop once the canvas has been on the page and is removed (strip redrawn).
    if (canvas.isConnected) seen = true;
    if (stopped || (seen && !canvas.isConnected)) return;
    if (video.readyState >= 2 && video.videoWidth) {
      if (canvas.width !== video.videoWidth) { canvas.width = video.videoWidth; canvas.height = video.videoHeight; }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, videoTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      gl.uniform1f(splitLoc, options.split ?? 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    frame = requestAnimationFrame(draw);
  };
  draw();
  return {
    setSplit: (s) => { options.split = s; },
    stop: () => { stopped = true; cancelAnimationFrame(frame); gl.getExtension('WEBGL_lose_context')?.loseContext(); },
  };
}
