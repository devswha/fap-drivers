// herdr-core generation 1. Only the initial hello is a plain JSON line.
// Once framed, bytes in a PTY frame must never go through a text decoder.
export const DATA = 0;
export const CREDIT = 1;
export const CLOSE = 2;
export const RESIZE = 3;
export const FOCUS = 4;
export const FACTS = 5;
export const AUTOMATIC_INPUT = 6;
const HEADER = 9;
const LIMIT = 16 * 1024 * 1024;

export type Frame = { channel: number; kind: number; bytes: Buffer };
export type Send = (channel: number, kind: number, payload: Uint8Array) => void;

const checkSize = (length: number) => {
  if (length > LIMIT) throw new Error("hc frame exceeds 16 MiB");
};

export function encode(channel: number, kind: number, payload: Uint8Array): Buffer {
  checkSize(payload.byteLength);
  const wire = Buffer.alloc(HEADER + payload.byteLength);
  wire.writeUInt32LE(channel);
  wire[4] = kind;
  wire.writeUInt32LE(payload.byteLength, 5);
  wire.set(payload, HEADER);
  return wire;
}

// A header or payload can straddle any number of socket reads. Allocate each
// payload once, after checking its length, and keep no views of the input.
export function decoder(receive: (frame: Frame) => void) {
  const header = Buffer.alloc(HEADER);
  let frame: Frame | undefined;
  let used = 0;
  return (chunk: Buffer) => {
    let at = 0;
    while (at < chunk.length) {
      const target = frame?.bytes ?? header;
      const length = Math.min(target.length - used, chunk.length - at);
      target.set(chunk.subarray(at, at + length), used);
      used += length;
      at += length;
      if (used !== target.length) continue;
      used = 0;
      if (!frame) {
        const size = header.readUInt32LE(5);
        checkSize(size);
        frame = {
          channel: header.readUInt32LE(0),
          kind: header.readUInt8(4),
          bytes: Buffer.alloc(size),
        };
        if (size > 0) continue;
      }
      const complete = frame;
      frame = undefined;
      receive(complete);
    }
  };
}
