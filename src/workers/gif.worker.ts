/// <reference lib="webworker" />

import { GIFEncoder, applyPalette, quantize } from "gifenc";

type StartMessage = {
  type: "start";
  width: number;
  height: number;
  colors: number;
  transparent: boolean;
};

type FrameMessage = {
  type: "frame";
  requestId: number;
  rgba: ArrayBuffer;
  delay: number;
};

type FinishMessage = {
  type: "finish";
  requestId: number;
};

type WorkerMessage = StartMessage | FrameMessage | FinishMessage;

let encoder: ReturnType<typeof GIFEncoder> | null = null;
let width = 0;
let height = 0;
let colors = 128;
let transparent = true;
let frameIndex = 0;

self.onmessage = (event: MessageEvent<WorkerMessage>) => {
  const message = event.data;

  try {
    if (message.type === "start") {
      encoder = GIFEncoder();
      width = message.width;
      height = message.height;
      colors = message.colors;
      transparent = message.transparent;
      frameIndex = 0;
      return;
    }

    if (!encoder) {
      throw new Error("编码器尚未初始化");
    }

    if (message.type === "frame") {
      const pixels = new Uint8ClampedArray(message.rgba);
      const format = transparent ? "rgba4444" : "rgb565";
      const palette = quantize(pixels, colors, transparent
        ? { format, oneBitAlpha: 127, clearAlpha: true, clearAlphaThreshold: 127 }
        : { format });
      const indexed = applyPalette(pixels, palette, format);
      const transparentIndex = transparent
        ? palette.findIndex((color) => color.length === 4 && color[3] === 0)
        : -1;

      encoder.writeFrame(indexed, width, height, {
        palette,
        delay: message.delay,
        repeat: 0,
        transparent: transparentIndex >= 0,
        transparentIndex: Math.max(0, transparentIndex),
        dispose: transparentIndex >= 0 ? 2 : 1,
      });
      frameIndex += 1;
      self.postMessage({ type: "frame-done", requestId: message.requestId, frameIndex });
      return;
    }

    encoder.finish();
    const bytes = encoder.bytes();
    encoder = null;
    self.postMessage(
      { type: "finished", requestId: message.requestId, bytes: bytes.buffer },
      [bytes.buffer],
    );
  } catch (error) {
    const requestId = "requestId" in message ? message.requestId : -1;
    self.postMessage({
      type: "error",
      requestId,
      message: error instanceof Error ? error.message : "GIF 编码失败",
    });
  }
};

export {};
