/**
 * Minimal WebGL2 renderer for the GPU graph layer: one instanced draw for
 * rounded rectangles (anti-aliased SDF, inner stroke) and one for line
 * segments. Geometry stays in flow coordinates on the GPU, so pan and zoom
 * only change three uniforms; nothing is re-uploaded per frame.
 *
 * Instance layouts are defined in `gpu-scene.ts` (RECT_STRIDE / SEG_STRIDE).
 */
import { RECT_STRIDE, SEG_STRIDE } from "./gpu-scene";

export interface ViewState {
  /** React Flow transform: translate x/y (CSS px) and zoom. */
  tx: number;
  ty: number;
  zoom: number;
  /** Canvas size in CSS px. */
  width: number;
  height: number;
  dpr: number;
}

export interface GpuRenderer {
  setScene(rects: Float32Array, containerCount: number, segments: Float32Array): void;
  draw(view: ViewState): void;
  dispose(): void;
}

const RECT_VS = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_rect;
layout(location=2) in vec4 a_fill;
layout(location=3) in vec4 a_stroke;
layout(location=4) in vec3 a_params;
uniform vec3 u_view;
uniform vec2 u_size;
uniform float u_dpr;
out vec2 v_p;
out vec2 v_half;
out float v_r;
out float v_sw;
out vec4 v_fill;
out vec4 v_stroke;
void main() {
  float z = u_view.z;
  // Never thinner than ~1.5 device px, so distant nodes stay visible.
  vec2 halfSize = max(a_rect.zw * z * 0.5, vec2(0.75));
  vec2 center = (a_rect.xy + a_rect.zw * 0.5) * z + u_view.xy;
  vec2 local = (a_corner * 2.0 - 1.0) * (halfSize + 1.0);
  vec2 s = center + local;
  gl_Position = vec4(s.x / u_size.x * 2.0 - 1.0, 1.0 - s.y / u_size.y * 2.0, 0.0, 1.0);
  float m = min(halfSize.x, halfSize.y);
  v_p = local;
  v_half = halfSize;
  v_r = min(a_params.x * z, m);
  v_sw = min(max(a_params.y * z, a_params.z * u_dpr), m);
  v_fill = a_fill;
  v_stroke = a_stroke;
}`;

const RECT_FS = `#version 300 es
precision highp float;
in vec2 v_p;
in vec2 v_half;
in float v_r;
in float v_sw;
in vec4 v_fill;
in vec4 v_stroke;
out vec4 o;
float sdRound(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
void main() {
  float d = sdRound(v_p, v_half, v_r);
  float outer = clamp(0.5 - d, 0.0, 1.0);
  if (outer <= 0.0) discard;
  float inner = clamp(0.5 - (d + v_sw), 0.0, 1.0);
  // Thin strokes fade rather than snapping to a full pixel.
  vec4 stroke = vec4(v_stroke.rgb, v_stroke.a * min(v_sw, 1.0));
  vec4 c = mix(stroke, v_fill, inner);
  o = vec4(c.rgb * c.a, c.a) * outer;
}`;

const SEG_VS = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_seg;
layout(location=2) in vec4 a_color;
layout(location=3) in vec2 a_w;
uniform vec3 u_view;
uniform vec2 u_size;
uniform float u_dpr;
out float v_d;
out float v_hw;
out vec4 v_color;
void main() {
  float z = u_view.z;
  vec2 p0 = a_seg.xy * z + u_view.xy;
  vec2 p1 = a_seg.zw * z + u_view.xy;
  vec2 d = p1 - p0;
  float len = length(d);
  vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  vec2 n = vec2(-dir.y, dir.x);
  float w = max(a_w.x * z, a_w.y * u_dpr);
  float drawW = max(w, 1.0);
  float hw = drawW * 0.5 + 0.5;
  float side = a_corner.y * 2.0 - 1.0;
  vec2 s = mix(p0, p1, a_corner.x) + n * side * hw;
  gl_Position = vec4(s.x / u_size.x * 2.0 - 1.0, 1.0 - s.y / u_size.y * 2.0, 0.0, 1.0);
  v_d = side * hw;
  v_hw = drawW * 0.5;
  // Hairlines thinner than a pixel are drawn 1px wide and faded instead.
  v_color = vec4(a_color.rgb, a_color.a * min(w, 1.0));
}`;

const SEG_FS = `#version 300 es
precision highp float;
in float v_d;
in float v_hw;
in vec4 v_color;
out vec4 o;
void main() {
  float a = clamp(v_hw + 0.5 - abs(v_d), 0.0, 1.0) * v_color.a;
  o = vec4(v_color.rgb * a, a);
}`;

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const prog = gl.createProgram();
  for (const [type, src] of [
    [gl.VERTEX_SHADER, vs],
    [gl.FRAGMENT_SHADER, fs],
  ] as const) {
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(`shader compile failed: ${gl.getShaderInfoLog(sh)}`);
    }
    gl.attachShader(prog, sh);
    gl.deleteShader(sh);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(prog)}`);
  }
  return prog;
}

interface ProgramInfo {
  prog: WebGLProgram;
  view: WebGLUniformLocation | null;
  size: WebGLUniformLocation | null;
  dpr: WebGLUniformLocation | null;
}

function programInfo(gl: WebGL2RenderingContext, prog: WebGLProgram): ProgramInfo {
  return {
    prog,
    view: gl.getUniformLocation(prog, "u_view"),
    size: gl.getUniformLocation(prog, "u_size"),
    dpr: gl.getUniformLocation(prog, "u_dpr"),
  };
}

/** Returns null when WebGL2 is unavailable; the caller keeps the DOM renderer. */
export function createGpuRenderer(canvas: HTMLCanvasElement): GpuRenderer | null {
  const gl = canvas.getContext("webgl2", {
    antialias: false,
    premultipliedAlpha: true,
    alpha: true,
    preserveDrawingBuffer: false,
  });
  if (!gl) return null;

  let rectProg: ProgramInfo;
  let segProg: ProgramInfo;
  try {
    rectProg = programInfo(gl, compile(gl, RECT_VS, RECT_FS));
    segProg = programInfo(gl, compile(gl, SEG_VS, SEG_FS));
  } catch (err) {
    console.error("[gpu layer]", err);
    return null;
  }

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  const rectBuf = gl.createBuffer();
  const segBuf = gl.createBuffer();

  const rectVao = gl.createVertexArray();
  const segVao = gl.createVertexArray();
  for (const vao of [rectVao, segVao]) {
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  }
  gl.bindVertexArray(null);

  let rectCount = 0;
  let containerCount = 0;
  let segCount = 0;

  /** Point the rect instance attributes at instance `base` (WebGL2 has no baseInstance). */
  function bindRects(base: number) {
    const stride = RECT_STRIDE * 4;
    const off = base * stride;
    gl!.bindBuffer(gl!.ARRAY_BUFFER, rectBuf);
    const attrs: [number, number, number][] = [
      [1, 4, 0],
      [2, 4, 16],
      [3, 4, 32],
      [4, 3, 48],
    ];
    for (const [loc, size, o] of attrs) {
      gl!.enableVertexAttribArray(loc);
      gl!.vertexAttribPointer(loc, size, gl!.FLOAT, false, stride, off + o);
      gl!.vertexAttribDivisor(loc, 1);
    }
  }

  function bindSegs() {
    const stride = SEG_STRIDE * 4;
    gl!.bindBuffer(gl!.ARRAY_BUFFER, segBuf);
    const attrs: [number, number, number][] = [
      [1, 4, 0],
      [2, 4, 16],
      [3, 2, 32],
    ];
    for (const [loc, size, o] of attrs) {
      gl!.enableVertexAttribArray(loc);
      gl!.vertexAttribPointer(loc, size, gl!.FLOAT, false, stride, o);
      gl!.vertexAttribDivisor(loc, 1);
    }
  }

  function setUniforms(p: ProgramInfo, v: ViewState) {
    gl!.useProgram(p.prog);
    gl!.uniform3f(p.view, v.tx * v.dpr, v.ty * v.dpr, v.zoom * v.dpr);
    gl!.uniform2f(p.size, canvas.width, canvas.height);
    gl!.uniform1f(p.dpr, v.dpr);
  }

  return {
    setScene(rects, containers, segments) {
      gl.bindBuffer(gl.ARRAY_BUFFER, rectBuf);
      gl.bufferData(gl.ARRAY_BUFFER, rects, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, segBuf);
      gl.bufferData(gl.ARRAY_BUFFER, segments, gl.DYNAMIC_DRAW);
      rectCount = rects.length / RECT_STRIDE;
      containerCount = containers;
      segCount = segments.length / SEG_STRIDE;
    },
    draw(v) {
      const w = Math.max(1, Math.round(v.width * v.dpr));
      const h = Math.max(1, Math.round(v.height * v.dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      // Containers, then edges, then nodes: the same stacking as the DOM.
      if (containerCount > 0) {
        setUniforms(rectProg, v);
        gl.bindVertexArray(rectVao);
        bindRects(0);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, containerCount);
      }
      if (segCount > 0) {
        setUniforms(segProg, v);
        gl.bindVertexArray(segVao);
        bindSegs();
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segCount);
      }
      if (rectCount > containerCount) {
        setUniforms(rectProg, v);
        gl.bindVertexArray(rectVao);
        bindRects(containerCount);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, rectCount - containerCount);
      }
      gl.bindVertexArray(null);
    },
    dispose() {
      gl.deleteBuffer(quad);
      gl.deleteBuffer(rectBuf);
      gl.deleteBuffer(segBuf);
      gl.deleteVertexArray(rectVao);
      gl.deleteVertexArray(segVao);
      gl.deleteProgram(rectProg.prog);
      gl.deleteProgram(segProg.prog);
    },
  };
}
