// 録音・録画のファイルを、文字起こしに送る形（16kHz・1ch・16bit の WAV を 1 分ずつ・base64）にする。
// ブラウザの中だけで行い、ファイルはどこにも送らない・残さない（送るのは音だけ）。
import { TRANSCRIBE_CHUNK_SECONDS } from '../shared/teams';

export const TARGET_RATE = 16000;
/** 一度に読むファイルの上限。長い録画はブラウザの記憶が足りなくなるため。 */
export const MAX_FILE_BYTES = 200 * 1024 * 1024;
export const MAX_FILE_SECONDS = 60 * 60;

/** 浮動小数の音（-1〜1）を 16bit の WAV にする。 */
export function encodeWav(samples: Float32Array, rate = TARGET_RATE): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2), view = new DataView(bytes.buffer);
  const tag = (offset: number, text: string) => { for (let i = 0; i < 4; i++) bytes[offset + i] = text.charCodeAt(i); };
  tag(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); tag(8, 'WAVE');
  tag(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return bytes;
}

export function toBase64(bytes: Uint8Array): string {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(raw);
}

/** 音を chunkSeconds 秒ずつに切る。最後の 0.5 秒未満の切れ端は前に足す。 */
export function splitSamples(samples: Float32Array, rate = TARGET_RATE, chunkSeconds = TRANSCRIBE_CHUNK_SECONDS): Float32Array[] {
  const size = rate * chunkSeconds, parts: Float32Array[] = [];
  for (let start = 0; start < samples.length; start += size) {
    const end = Math.min(samples.length, start + size);
    if (parts.length && end - start < rate / 2) {
      const last = parts.pop()!, joined = new Float32Array(last.length + end - start);
      joined.set(last); joined.set(samples.subarray(start, end), last.length);
      parts.push(joined);
    } else parts.push(samples.subarray(start, end));
  }
  return parts;
}

/** ファイル（音でも動画でも）を読み、16kHz・1ch の音にする。読めない形式は例外。 */
export async function decodeToMono(file: Blob): Promise<Float32Array> {
  const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const context = new Context();
  try {
    const decoded = await context.decodeAudioData(await file.arrayBuffer());
    if (decoded.duration > MAX_FILE_SECONDS) throw new Error('too long');
    const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * TARGET_RATE)), TARGET_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    return (await offline.startRendering()).getChannelData(0);
  } finally { void context.close(); }
}

/** ファイルを 1 分ずつの WAV（base64）にする。 */
export async function fileToChunks(file: Blob): Promise<string[]> {
  return splitSamples(await decodeToMono(file)).map((part) => toBase64(encodeWav(part)));
}
