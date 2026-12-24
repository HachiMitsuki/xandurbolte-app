// 配る物（画面・受け取り役・Windows のパソコン版）に入っている、ほかの人が作った部品の著作権表示と使用条件を 1 つの文書にまとめる。
// なぜ: MIT・BSD・Apache-2.0 などの部品は「写しを配るときに著作権表示と条件の文を付ける」ことが条件のため（MPL-2.0 は元のコードの場所も）。
// 使い方: node scripts/third-party-notices.mjs            … public/third-party-licenses.txt を作り直す
//         node scripts/third-party-notices.mjs --check    … 書かずに、今の文書と同じになるかだけを確かめる（違えば 1 で終わる）
// 材料は手元にある物だけ: cargo が取ってきた部品（cargo metadata --offline --locked）と node_modules。通信はしない。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const outputPath = 'public/third-party-licenses.txt';
/** この 3 つのどれかが変わったら、文書を作り直す（tests/third-party-notices.test.ts が見張る）。 */
export const lockFiles = ['package-lock.json', 'receiver-rs/Cargo.lock', 'desktop/src-tauri/Cargo.lock'];

const text = (file) => readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
/** ロックファイルに書いてある、外から取ってくる部品の「名前 版」。Yuirelay 自身の版は入れない（版を出すたびに作り直さなくて済むように）。 */
export function lockedParts(file, content) {
  if (file.endsWith('.json')) {
    return Object.entries(JSON.parse(content).packages).filter(([where, info]) => where && !info.link)
      .map(([where, info]) => `${where} ${info.version}`).sort();
  }
  return content.split('[[package]]').slice(1).filter((block) => /^source = /m.test(block))
    .map((block) => `${/^name = "(.+)"$/m.exec(block)[1]} ${/^version = "(.+)"$/m.exec(block)[1]}`).sort();
}
/** 部品の顔ぶれと版の指紋。改行の違い（Windows と Mac）では変わらない。 */
export const lockFingerprint = (base = root) =>
  createHash('sha256').update(lockFiles.map((file) => lockedParts(file, text(path.join(base, file))).join('\n')).join('\n--\n')).digest('hex');

/**
 * 作者のメールアドレスを省く。なぜ: この文書はだれでも読める所に出る。公開前の「個人情報の検索」（RELEASING.md）は、
 * ほかの人の物でもメールアドレスを通さない決まりなので、決まりを緩めずに中身の方を合わせる。名前・年・条件の文は変えない。
 */
export const withoutEmails = (body) => body
  .replace(/[ \t]*(?:<(?:mailto:)?[\w.+-]+@[\w-]+(?:\.[\w-]+)+>|\((?:mailto:)?[\w.+-]+@[\w-]+(?:\.[\w-]+)+\))/g, '')
  .replace(/(?:mailto:)?[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email omitted]');

const licenseFile = /^(licen[cs]e|copying|notice|unlicense|copyright)/i;
function licenseTexts(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && licenseFile.test(entry.name)).map((entry) => entry.name).sort()
    .map((name) => withoutEmails(text(path.join(dir, name))).trim()).filter(Boolean);
}

const mit = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
const bsd3 = (holder) => `BSD 3-Clause License

Copyright (c) ${holder}

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;

/** 部品に条件の文のファイルが入っていないとき。条件の名前から決まった文を付ける。分からない条件なら止める（黙って抜かさない）。 */
function fallbackText(part, all) {
  const holder = part.authors.length ? withoutEmails(part.authors.join(', ')) : `the authors of ${part.name}`;
  if (part.license === 'MIT') return mit(holder);
  if (part.license === 'BSD-3-Clause') return bsd3(holder);
  // MPL-2.0 の文は部品ごとに同じなので、文を持っている別の MPL-2.0 の部品の物を使う。
  const same = part.license === 'MPL-2.0' ? all.find((other) => other.license === 'MPL-2.0' && other.texts.length) : undefined;
  if (same) return same.texts[0];
  throw new Error(`条件の文が見つかりません: ${part.name} ${part.version}（${part.license}）`);
}

/** 実行ファイルに入る部品だけ（組み立てのときだけ使う物・テスト用は除く）。 */
function cargoParts(manifest, used, target) {
  const args = ['metadata', '--format-version', '1', '--locked', '--offline', '--manifest-path', path.join(root, manifest)];
  if (target) args.push('--filter-platform', target);
  const data = JSON.parse(execFileSync('cargo', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }));
  const nodes = new Map(data.resolve.nodes.map((node) => [node.id, node]));
  const reached = new Set(), queue = [data.resolve.root];
  while (queue.length) {
    const id = queue.pop();
    if (reached.has(id)) continue;
    reached.add(id);
    for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some((kind) => kind.kind === null)) queue.push(dep.pkg);
  }
  return data.packages.filter((pkg) => pkg.source && reached.has(pkg.id)).map((pkg) => ({
    kind: 'crate', name: pkg.name, version: pkg.version, license: pkg.license ?? '', authors: pkg.authors, used: [used],
    source: pkg.repository || `https://crates.io/crates/${pkg.name}/${pkg.version}`, texts: licenseTexts(path.dirname(pkg.manifest_path)),
  }));
}

/** 画面とサーバーに入る npm の部品（package-lock.json の dev でない物）。置き場は、上のフォルダへさかのぼって同じ版を探す。 */
function npmParts(used) {
  const lock = JSON.parse(text(path.join(root, 'package-lock.json')));
  return Object.entries(lock.packages).filter(([where, info]) => where && !info.dev && !info.devOptional && !info.optional).map(([where, info]) => {
    const name = where.slice(where.lastIndexOf('node_modules/') + 'node_modules/'.length);
    for (let base = root; ; base = path.dirname(base)) {
      const manifest = path.join(base, where, 'package.json');
      if (existsSync(manifest)) {
        const pkg = JSON.parse(text(manifest));
        if (pkg.version === info.version) {
          const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
          const repository = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
          return { kind: 'npm', name, version: info.version, license: pkg.license ?? info.license ?? '', authors: author ? [author] : [], used: [used],
            source: (repository ?? `https://www.npmjs.com/package/${name}`).replace(/^git\+/, ''), texts: licenseTexts(path.dirname(manifest)) };
        }
      }
      if (path.dirname(base) === base) throw new Error(`node_modules に ${name} ${info.version} がありません。npm ci をしてからもう一度。`);
    }
  });
}

export function buildNotices() {
  const merged = new Map();
  for (const part of [
    ...npmParts('画面とサーバー'),
    ...cargoParts('receiver-rs/Cargo.toml', '受け取り役（Windows・Mac）'),
    ...cargoParts('desktop/src-tauri/Cargo.toml', 'Windows のパソコン版', 'x86_64-pc-windows-msvc'),
  ]) {
    const key = `${part.kind} ${part.name} ${part.version}`, seen = merged.get(key);
    if (seen) seen.used = [...new Set([...seen.used, ...part.used])];
    else merged.set(key, part);
  }
  const parts = [...merged.values()].sort((a, b) => a.kind.localeCompare(b.kind) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.version < b.version ? -1 : 1));
  // 同じ文は 1 回だけ載せて、番号で指す。
  const numbers = new Map(), bodies = [];
  const numberOf = (body) => {
    const key = body.replace(/\s+/g, ' ');
    if (!numbers.has(key)) { bodies.push(body); numbers.set(key, bodies.length); }
    return numbers.get(key);
  };
  const list = parts.map((part) => {
    const texts = part.texts.length ? part.texts : [fallbackText(part, parts)];
    return `${part.name} ${part.version}\n  条件: ${part.license || '（文を見る）'}\n  入っている物: ${part.used.join('・')}\n  元のコード: ${part.source}\n  文: ${texts.map((body) => `[${numberOf(body)}]`).join(' ')}`;
  });
  const line = '='.repeat(78);
  // 頭の印（BOM）は、文字の種類を知らせずに返すサーバーでも日本語が化けないように付ける。
  return { count: parts.length, output: String.fromCharCode(0xfeff) + `Yuirelay に入っている、ほかの人が作った部品の著作権表示と使用条件
Third-party software notices

Yuirelay 自身の使用条件は GNU Affero General Public License 第 3 版（AGPL-3.0-only）です。条件の全文は、
公開用リポジトリ https://github.com/HachiMitsuki/xandurbolte-app の LICENSE にあります。
この文書は、Yuirelay の画面とサーバー・受け取り役・Windows のパソコン版に入っている ${parts.length} 個の部品について、
部品ごとの使用条件と、その文の番号をまとめたものです。文は後ろの「使用条件の文」に、番号の順に載せています。
「A OR B」と書いてある部品は、どちらかの条件を選べます。
MPL-2.0 の部品は手を加えずに使っています。元のコードは、それぞれの「元のコード」の場所から手に入ります。
作者のメールアドレスは省きました（名前・年・条件の文は元のままです）。元の文は「元のコード」の場所にあります。

この文書は scripts/third-party-notices.mjs が作ります。手で書き換えないでください。
lock: ${lockFingerprint()}

${line}
部品の一覧
${line}

${list.join('\n\n')}

${line}
使用条件の文
${line}

${bodies.map((body, i) => `[${i + 1}]\n\n${body}`).join(`\n\n${'-'.repeat(78)}\n\n`)}
` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { count, output } = buildNotices();
  const file = path.join(root, outputPath);
  if (process.argv.includes('--check')) {
    const same = existsSync(file) && text(file) === output.slice(1);
    console.log(same ? `OK 部品 ${count} 個・今の文書と同じ` : `NG 部品 ${count} 個・文書が古い。node scripts/third-party-notices.mjs で作り直す`);
    process.exitCode = same ? 0 : 1;
  } else {
    writeFileSync(file, output);
    console.log(`OK 部品 ${count} 個を ${outputPath} に書いた（${Math.round(Buffer.byteLength(output) / 1024)} KB）`);
  }
}
