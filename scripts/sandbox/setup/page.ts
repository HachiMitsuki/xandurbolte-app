/** パソコン版の窓の中を、WebView2 の遠隔操作の口（CDP）から押す。人が見る文字で部品を探す。 */
import { writeFile } from 'node:fs/promises';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until<T>(seconds: number, what: string, test: () => Promise<T | false | null | undefined> | T | false | null | undefined): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`時間切れ: ${what}`);
    await sleep(300);
  }
}

export class Page {
  private next = 0;
  private waiting = new Map<number, { resolve: (value: any) => void; reject: (cause: Error) => void }>();
  private constructor(private socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const data = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } };
      const call = data.id === undefined ? undefined : this.waiting.get(data.id);
      if (!call) return;
      this.waiting.delete(data.id!);
      if (data.error) call.reject(new Error(data.error.message)); else call.resolve(data.result);
    });
  }
  static async open(port: number): Promise<Page> {
    const url = await until(60, 'パソコン版の窓', async () => {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
        // 開いた直後の 0.2 秒ほどは白紙（about:blank）。最初の画面へ移り終えてからつなぐ。
        return targets.find((target) => target.type === 'page' && target.url !== 'about:blank')?.webSocketDebuggerUrl;
      } catch { return null; }
    });
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => { socket.addEventListener('open', () => resolve()); socket.addEventListener('error', () => reject(new Error('窓につなげません'))); });
    return new Page(socket);
  }
  close() { this.socket.close(); }
  send(method: string, params: object = {}): Promise<any> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`返事なし: ${method}`)); }, 15_000);
      this.waiting.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (cause) => { clearTimeout(timer); reject(cause); },
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async run<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value as T;
  }
  /** 画面に見えている文字。移動の途中は空。 */
  async text(): Promise<string> {
    try { return (await this.run<string>('document.body ? document.body.innerText : ""')).replace(/\s+/g, ' '); } catch { return ''; }
  }
  async path(): Promise<string> { try { return await this.run<string>('location.pathname + location.hash'); } catch { return ''; } }
  async sees(part: string, seconds = 20) { await until(seconds, `「${part}」が出る`, async () => (await this.text()).includes(part)); }
  /** 見えていて押せるボタン（リンク・折りたたみの見出しも）を、名前で探して押す。同じ名前が 2 つ見えたら失敗にする。 */
  async press(name: string, seconds = 20, exact = true) {
    const found = `[...document.querySelectorAll('button, a, summary')].filter((b) => {
      const label = b.innerText.replace(/\\s+/g, ' ').trim();
      return b.getClientRects().length && !b.disabled && (${exact} ? label === ${JSON.stringify(name)} : label.includes(${JSON.stringify(name)}));
    })`;
    const count = await until(seconds, `ボタン「${name}」`, async () => { try { return await this.run<number>(`${found}.length`); } catch { return 0; } });
    if (count !== 1) throw new Error(`ボタン「${name}」が ${count} 個あります`);
    await this.run(`${found}[0].scrollIntoView({ block: 'center' })`);
    await this.run(`${found}[0].click()`);
  }
  async photo(file: string) {
    await sleep(400);
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(file, Buffer.from(data, 'base64'));
  }
}
