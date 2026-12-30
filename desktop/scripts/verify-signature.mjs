// Checks the signature of an installer the way the installed apps do (minisign, version bound to the signature),
// and the public key that goes into an app. Needs only the public key, which is not a secret.
//   (the key of the handed-out apps: desktop/updater.key.pub)
//   node verify-signature.mjs <public key file> <installer> <signature file> <version>
//   node verify-signature.mjs --key <public key file>          is this file exactly one public key?
//   node verify-signature.mjs --key-in <installed app .exe>    prints the public key that app trusts
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const lines = (text) => Buffer.from(text.trim(), 'base64').toString('utf8').split(/\r?\n/);

/** The text must be the key and nothing else: an app built with one extra character could never update itself. */
export function readPublicKey(text) {
  const [comment = '', line = ''] = lines(text);
  const key = Buffer.from(line, 'base64');
  const exact = ['\n', ''].some((end) => Buffer.from(`${comment}\n${line}${end}`).toString('base64') === text.trim());
  if (!exact || !comment.startsWith('untrusted comment: ') || line.length !== 56 || key.length !== 42 || key.toString('latin1', 0, 2) !== 'Ed') {
    throw new Error('not exactly one public key');
  }
  return key;
}

/** `program` is the text of the .exe (latin1). Other text follows the key directly, so its end comes from its known shape. */
export function findPublicKey(program) {
  const found = new Set();
  for (const [match] of program.matchAll(/dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6[A-Za-z0-9+/]+/g)) {
    const [comment, line = ''] = lines(match.slice(0, match.length - (match.length % 4)));
    const text = Buffer.from(`${comment}\n${line.slice(0, 56)}\n`).toString('base64');
    if (match.startsWith(text)) { readPublicKey(text); found.add(text); }
  }
  if (found.size !== 1) throw new Error(`${found.size} public keys in the app`);
  return [...found][0];
}

/** @returns {string} the id of the key; throws when anything does not match */
export function verifySignature(publicKeyText, file, signatureText, version) {
  const key = readPublicKey(publicKeyText);
  const [, signatureLine = '', commentLine = '', globalLine = ''] = lines(signatureText);
  const signature = Buffer.from(signatureLine, 'base64');
  const prefix = 'trusted comment: ';
  if (signature.length !== 74 || !commentLine.startsWith(prefix)) throw new Error('not a signature');
  if (!signature.subarray(2, 10).equals(key.subarray(2, 10))) throw new Error('signed with another key');
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.subarray(10).toString('base64url') }, format: 'jwk' });
  // "ED" = the BLAKE2b-512 hash of the file is signed (what Tauri writes).
  if (signature.toString('latin1', 0, 2) !== 'ED') throw new Error('unknown kind of signature');
  if (!verify(null, createHash('blake2b512').update(file).digest(), publicKey, signature.subarray(10))) throw new Error('the file does not match the signature');
  const comment = commentLine.slice(prefix.length);
  if (!verify(null, Buffer.concat([signature.subarray(10), Buffer.from(comment, 'utf8')]), publicKey, Buffer.from(globalLine, 'base64'))) throw new Error('the comment does not match the signature');
  if (!comment.split('\t').includes(`version:${version}`)) throw new Error('signed for another version');
  return keyId(key);
}
const keyId = (key) => Buffer.from(key.subarray(2, 10)).reverse().toString('hex').toUpperCase();

// realpath: started through a linked folder, the two would differ and nothing would be checked.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [first, second, signature, version] = process.argv.slice(2);
  try {
    if (first === '--key') console.log(`OK public key ${keyId(readPublicKey(readFileSync(second, 'utf8')))}`);
    else if (first === '--key-in') process.stdout.write(findPublicKey(readFileSync(second, 'latin1')));
    else console.log(`OK signature version=${version} key=${verifySignature(readFileSync(first, 'utf8'), readFileSync(second), readFileSync(signature, 'utf8'), version)}`);
  } catch (cause) {
    console.error(`ERROR: ${first.startsWith('--') ? 'the public key' : 'the signature'} is not usable: ${cause instanceof Error ? cause.message : cause}`);
    process.exit(1);
  }
}
