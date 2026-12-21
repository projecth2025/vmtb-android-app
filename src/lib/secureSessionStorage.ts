import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import CryptoJS from 'crypto-js';

/**
 * Encrypted Supabase session storage (issue #3).
 *
 * `auth.storage` used to be AsyncStorage, which anyone with the device can
 * read, so the access/refresh tokens sat there in clear text. SecureStore
 * cannot hold the session either -- its per-value limit (2 KB) is smaller than
 * a Supabase session -- so the usual split is used instead:
 *
 *   - the AES-256 key lives in expo-secure-store (Keychain / Keystore),
 *   - the AES-256-CBC ciphertext lives in AsyncStorage under `enc:<key>`,
 *   - a session written before this change is migrated on first read and its
 *     plaintext entry deleted, so no plain token survives the update.
 *
 * The IV is random per write and travels with the ciphertext (`iv:ct`, both
 * base64). Decryption is validated: the plaintext has to be the JSON session
 * we stored, otherwise the entry is discarded and the user signs in again --
 * a wrong or lost key must never hand garbage to the auth client.
 *
 * If the key cannot be read or written (device with no lock screen, keychain
 * unavailable) nothing is persisted rather than falling back to plaintext; the
 * user is simply asked to sign in again on the next launch.
 */

const KEY_ITEM = 'vmtb.session.key';
const ENC_PREFIX = 'enc:';
const KEY_BYTES = 32;
const IV_BYTES = 16;

let keyPromise: Promise<CryptoJS.lib.WordArray | null> | null = null;

function toHex(bytes: Uint8Array) {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

/** Read the stored key, or create and store one. Never throws. */
async function loadKey(): Promise<CryptoJS.lib.WordArray | null> {
  try {
    let hex = await SecureStore.getItemAsync(KEY_ITEM);
    if (!hex) {
      hex = toHex(await Crypto.getRandomBytesAsync(KEY_BYTES));
      await SecureStore.setItemAsync(KEY_ITEM, hex);
    }
    return CryptoJS.enc.Hex.parse(hex);
  } catch (error) {
    console.warn('[auth-storage] session key unavailable; not persisting a session', error);
    return null;
  }
}

/**
 * The 32-byte AES key, generated once and kept in SecureStore as hex.
 *
 * The in-flight *promise* is cached, not the resolved key: on a cold start two
 * reads can run at the same time (getSession alongside a token refresh), and
 * caching only the result would let each caller generate its own key. The one
 * that loses the SecureStore write would then encrypt with a key the device no
 * longer holds, and the session it wrote could never be decrypted again -- a
 * one-off forced sign-out on first launch. A failed attempt clears the cache
 * so the next call retries.
 */
function encryptionKey(): Promise<CryptoJS.lib.WordArray | null> {
  if (!keyPromise) {
    keyPromise = loadKey().then((key) => {
      if (key === null) keyPromise = null;
      return key;
    });
  }
  return keyPromise;
}

async function encrypt(plaintext: string, key: CryptoJS.lib.WordArray) {
  const iv = CryptoJS.enc.Hex.parse(toHex(await Crypto.getRandomBytesAsync(IV_BYTES)));
  const ciphertext = CryptoJS.AES.encrypt(plaintext, key, { iv }).ciphertext.toString(CryptoJS.enc.Base64);
  return `${iv.toString(CryptoJS.enc.Base64)}:${ciphertext}`;
}

function decrypt(payload: string, key: CryptoJS.lib.WordArray): string | null {
  const separator = payload.indexOf(':');
  if (separator < 0) return null;
  try {
    const params = CryptoJS.lib.CipherParams.create({
      ciphertext: CryptoJS.enc.Base64.parse(payload.slice(separator + 1)),
    });
    const plaintext = CryptoJS.AES.decrypt(params, key, {
      iv: CryptoJS.enc.Base64.parse(payload.slice(0, separator)),
    }).toString(CryptoJS.enc.Utf8);
    // Only a real session JSON counts; a wrong key or a truncated payload
    // either throws here or parses to nothing usable.
    JSON.parse(plaintext);
    return plaintext;
  } catch {
    return null;
  }
}

/**
 * Read the session for `key`, transparently migrating a plaintext entry left
 * behind by an older build.
 */
async function readSession(key: string): Promise<string | null> {
  const stored = await AsyncStorage.getItem(ENC_PREFIX + key);
  if (stored !== null) {
    const aesKey = await encryptionKey();
    if (aesKey) {
      const plaintext = decrypt(stored, aesKey);
      if (plaintext !== null) return plaintext;
      // Unreadable with the current key: drop it instead of failing forever.
      await AsyncStorage.removeItem(ENC_PREFIX + key);
    }
  }

  const legacy = await AsyncStorage.getItem(key);
  if (legacy === null) return null;

  // Pre-update install: re-encrypt and delete the plaintext copy. Returning
  // the value keeps the user signed in across the upgrade; if the key is
  // unavailable the plaintext is dropped anyway -- a token in clear text is
  // never allowed to stay behind (the issue accepts a one-off re-login).
  const aesKey = await encryptionKey();
  if (aesKey) {
    await AsyncStorage.setItem(ENC_PREFIX + key, await encrypt(legacy, aesKey));
  }
  await AsyncStorage.removeItem(key);
  return legacy;
}

export const secureSessionStorage = {
  getItem(key: string): Promise<string | null> {
    return readSession(key);
  },

  async setItem(key: string, value: string): Promise<void> {
    const aesKey = await encryptionKey();
    if (!aesKey) return;
    await AsyncStorage.setItem(ENC_PREFIX + key, await encrypt(value, aesKey));
    // Never leave a plaintext copy next to the ciphertext.
    await AsyncStorage.removeItem(key);
  },

  async removeItem(key: string): Promise<void> {
    await AsyncStorage.removeItem(ENC_PREFIX + key);
    await AsyncStorage.removeItem(key);
  },
};
