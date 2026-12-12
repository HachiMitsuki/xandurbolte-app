// 録音・録画の音を、Cloudflare の Workers AI（Whisper）で文字にする。
// 画面が 16kHz・1ch・16bit の WAV に切ってから送る。ファイルはどこにも保存しない。
import { TRANSCRIBE_CHUNK_MAX_SECONDS } from '../shared/teams';

export const TRANSCRIBE_MODEL = '@cf/openai/whisper-large-v3-turbo';
/** Workers AI のつなぎ。wrangler.toml の [ai] binding = "AI"。 */
export interface AiBinding { run(model: string, input: Record<string, unknown>): Promise<unknown> }
const SAMPLE_RATE = 16000, BYTES_PER_SECOND = SAMPLE_RATE * 2;
// 120 秒分の WAV を base64 にした長さ（少し余裕を持たせる）。
export const TRANSCRIBE_MAX_BASE64 = Math.ceil(((TRANSCRIBE_CHUNK_MAX_SECONDS * BYTES_PER_SECOND + 1024) * 4) / 3);

function decodeBase64(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  try {
    const raw = atob(value), bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  } catch { return null; }
}

/** 16kHz・1ch・16bit の PCM の WAV だけを受け付け、音の長さ（秒・切り上げ）を返す。形が違えば null。 */
export function wavSeconds(base64: unknown): number | null {
  if (typeof base64 !== 'string' || base64.length > TRANSCRIBE_MAX_BASE64) return null;
  const bytes = decodeBase64(base64);
  if (!bytes || bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let offset = 12, format = false, dataBytes = -1;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset), size = view.getUint32(offset + 4, true), body = offset + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) return null;
      format = view.getUint16(body, true) === 1 && view.getUint16(body + 2, true) === 1
        && view.getUint32(body + 4, true) === SAMPLE_RATE && view.getUint16(body + 14, true) === 16;
    } else if (id === 'data') { dataBytes = Math.min(size, bytes.length - body); break; }
    offset = body + size + (size % 2);
  }
  if (!format || dataBytes <= 0) return null;
  const seconds = Math.ceil(dataBytes / BYTES_PER_SECOND);
  return seconds <= TRANSCRIBE_CHUNK_MAX_SECONDS ? seconds : null;
}

/** 文字だけを返す。Workers AI が失敗したら例外。 */
export async function runTranscription(ai: AiBinding, base64: string): Promise<string> {
  const result = await ai.run(TRANSCRIBE_MODEL, { audio: base64, language: 'ja', vad_filter: true });
  const text = result && typeof result === 'object' && typeof (result as { text?: unknown }).text === 'string' ? (result as { text: string }).text : null;
  if (text === null) throw new Error('Unexpected transcription result');
  return text.trim();
}

/** 日本時間の日付（YYYY-MM-DD）。使った秒数を日ごとに数える。 */
export const japanDay = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
