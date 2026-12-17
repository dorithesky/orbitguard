import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';

const FILE = path.join(process.cwd(), '.keys', 'testnet.json');

export function loadKeys() {
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Keypair.fromSecret(v)]));
}
export function loadKeysPublic() {
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Keypair.fromSecret(v).publicKey()]));
}
export function saveKeys(obj) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(obj, null, 2) + '\n');
  fs.chmodSync(FILE, 0o600);
}
