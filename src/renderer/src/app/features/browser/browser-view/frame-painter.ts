/**
 * Paints browser frames onto the view canvas. Supports both:
 * - Zero-copy GPU `VideoFrame`s from Electron's shared-texture pipeline (`drawVideoFrame`), and
 * - Cropped CPU BGRA dirty rects over MessagePort (`paint`, WebGL2 shader swizzles BGRA).
 *
 * WebGL2 is preferred; Canvas2D is the fallback. Calling `releaseBuffers()` shrinks the backing
 * texture/canvas to 1×1 while hidden to reclaim VRAM without discarding the GL context, and
 * `dispose()` frees all GL objects and explicitly loses the context on component teardown.
 */
export interface FrameRect {
  fw: number;
  fh: number;
  x: number;
  y: number;
  w: number;
  h: number;
  data: Uint8Array;
}

export interface FramePainter {
  readonly kind: 'webgl2' | 'canvas2d';
  paint(frame: FrameRect): void;
  /** Zero-copy GPU-backed frame (Electron shared-texture pipeline). Caller closes `frame`. */
  drawVideoFrame(frame: VideoFrame): void;
  /** Whole-frame bitmap (preview polling fallback). */
  drawBitmap(bitmap: ImageBitmap): void;
  /** Free large backing texture/canvas memory while hidden (context stays reusable). */
  releaseBuffers(): void;
  dispose(): void;
}

/** BGRA → RGBA in place-copy (Canvas2D wants RGBA). */
export function bgraToRgba(src: Uint8Array): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    out[i] = src[i + 2]!;
    out[i + 1] = src[i + 1]!;
    out[i + 2] = src[i]!;
    out[i + 3] = src[i + 3]!;
  }
  return out;
}

function sizeCanvas(canvas: HTMLCanvasElement, w: number, h: number): boolean {
  if (canvas.width === w && canvas.height === h) return false;
  canvas.width = w;
  canvas.height = h;
  return true;
}

function videoFrameSize(frame: VideoFrame): { w: number; h: number } {
  const w = frame.visibleRect?.width || frame.codedWidth;
  const h = frame.visibleRect?.height || frame.codedHeight;
  return { w, h };
}

export class Canvas2dFramePainter implements FramePainter {
  readonly kind = 'canvas2d' as const;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D is unavailable.');
    this.ctx = ctx;
  }

  paint(frame: FrameRect): void {
    sizeCanvas(this.canvas, frame.fw, frame.fh);
    if (frame.data.length !== frame.w * frame.h * 4) return;
    this.ctx.putImageData(new ImageData(bgraToRgba(frame.data), frame.w, frame.h), frame.x, frame.y);
  }

  drawVideoFrame(frame: VideoFrame): void {
    const { w, h } = videoFrameSize(frame);
    if (w <= 0 || h <= 0) return;
    sizeCanvas(this.canvas, w, h);
    this.ctx.drawImage(frame, 0, 0, w, h);
  }

  drawBitmap(bitmap: ImageBitmap): void {
    sizeCanvas(this.canvas, bitmap.width, bitmap.height);
    this.ctx.drawImage(bitmap, 0, 0);
  }

  releaseBuffers(): void {
    sizeCanvas(this.canvas, 1, 1);
  }

  dispose(): void {
    this.releaseBuffers();
  }
}

const VERTEX = `#version 300 es
in vec2 pos;
out vec2 uv;
void main() {
  uv = vec2((pos.x + 1.0) * 0.5, (1.0 - pos.y) * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision mediump float;
uniform sampler2D frame;
uniform bool swizzle;
in vec2 uv;
out vec4 color;
void main() {
  vec4 texel = texture(frame, uv);
  color = swizzle ? vec4(texel.b, texel.g, texel.r, 1.0) : vec4(texel.rgb, 1.0);
}`;

export class WebGl2FramePainter implements FramePainter {
  readonly kind = 'webgl2' as const;
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly texture: WebGLTexture;
  private readonly vertexBuffer: WebGLBuffer;
  private readonly swizzleLoc: WebGLUniformLocation | null;
  private texW = 0;
  private texH = 0;
  private swizzle = true;
  private drawRafId = 0;
  private disposed = false;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly onContextLost: () => void) {
    // Keep compositor-synchronized presentation (avoid `desynchronized: true`, whose Windows
    // DirectComposition hardware overlay can drift visually relative to DOM pointer coordinates).
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 is unavailable.');
    this.gl = gl;
    this.program = this.link();
    this.texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    const buffer = gl.createBuffer()!;
    this.vertexBuffer = buffer;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const pos = gl.getAttribLocation(this.program, 'pos');
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
    this.swizzleLoc = gl.getUniformLocation(this.program, 'swizzle');
    canvas.addEventListener('webglcontextlost', this.lost);
  }

  paint(frame: FrameRect): void {
    if (this.disposed || this.gl.isContextLost() || frame.data.length !== frame.w * frame.h * 4) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    if (frame.fw !== this.texW || frame.fh !== this.texH) {
      this.texW = frame.fw;
      this.texH = frame.fh;
      sizeCanvas(this.canvas, frame.fw, frame.fh);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, frame.fw, frame.fh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, frame.x, frame.y, frame.w, frame.h, gl.RGBA, gl.UNSIGNED_BYTE, frame.data);
    this.swizzle = true;
    this.queueDraw();
  }

  drawVideoFrame(frame: VideoFrame): void {
    if (this.disposed || this.gl.isContextLost()) return;
    const { w, h } = videoFrameSize(frame);
    if (w <= 0 || h <= 0) return;
    const gl = this.gl;
    if (w !== this.texW || h !== this.texH) {
      this.texW = w;
      this.texH = h;
      sizeCanvas(this.canvas, w, h);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    // VideoFrame carries its native pixel format (BGRA/RGBA); Chromium performs GPU-to-GPU upload.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    this.swizzle = false;
    this.queueDraw();
  }

  drawBitmap(bitmap: ImageBitmap): void {
    if (this.disposed || this.gl.isContextLost()) return;
    const gl = this.gl;
    this.texW = bitmap.width;
    this.texH = bitmap.height;
    sizeCanvas(this.canvas, bitmap.width, bitmap.height);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    this.swizzle = false;
    this.queueDraw();
  }

  releaseBuffers(): void {
    if (this.disposed) return;
    if (this.drawRafId) {
      cancelAnimationFrame(this.drawRafId);
      this.drawRafId = 0;
    }
    if (this.texW === 0 && this.texH === 0) return;
    this.texW = 0;
    this.texH = 0;
    sizeCanvas(this.canvas, 1, 1);
    if (!this.gl.isContextLost()) {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.drawRafId) {
      cancelAnimationFrame(this.drawRafId);
      this.drawRafId = 0;
    }
    this.canvas.removeEventListener('webglcontextlost', this.lost);
    const gl = this.gl;
    if (!gl.isContextLost()) {
      gl.deleteTexture(this.texture);
      gl.deleteBuffer(this.vertexBuffer);
      gl.deleteProgram(this.program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }

  private readonly lost = (): void => {
    // No preventDefault: the view swaps in a new canvas instead of waiting for a restore.
    this.disposed = true;
    if (this.drawRafId) {
      cancelAnimationFrame(this.drawRafId);
      this.drawRafId = 0;
    }
    this.onContextLost();
  };

  private queueDraw(): void {
    if (this.drawRafId) return;
    this.drawRafId = requestAnimationFrame(() => {
      this.drawRafId = 0;
      if (this.disposed || this.gl.isContextLost()) return;
      const gl = this.gl;
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(this.program);
      gl.uniform1i(this.swizzleLoc, this.swizzle ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    });
  }

  private link(): WebGLProgram {
    const gl = this.gl;
    const compile = (type: number, source: string): WebGLShader => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const info = gl.getShaderInfoLog(shader) ?? 'shader error';
        gl.deleteShader(shader);
        throw new Error(info);
      }
      return shader;
    };
    const vs = compile(gl.VERTEX_SHADER, VERTEX);
    const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT);
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(program) ?? 'link error';
      gl.deleteProgram(program);
      throw new Error(info);
    }
    return program;
  }
}

/**
 * WebGL2 when available (and `webgl` is not false), else Canvas2D. Throws when neither works, e.g.
 * on a canvas that already holds a (lost or half-set-up) GL context: a lost GL context degrades to
 * Canvas2D on a new canvas, which the caller swaps in and paints with `{ webgl: false }`.
 */
export function createFramePainter(canvas: HTMLCanvasElement, onContextLost: () => void, opts: { webgl?: boolean } = {}): FramePainter {
  if (opts.webgl !== false) {
    try {
      return new WebGl2FramePainter(canvas, onContextLost);
    } catch {
      // fall through to Canvas2D
    }
  }
  return new Canvas2dFramePainter(canvas);
}
