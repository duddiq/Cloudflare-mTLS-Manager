const ENCRYPTION_ALGORITHM = 'AES-GCM';

// Format of newly written values: "v2:<iterations>:<base64(salt || iv || ciphertext)>".
// Values without this prefix are the legacy format: base64(iv || ciphertext), key = SHA-256(secret).
const VERSION_PREFIX = 'v2:';
// Cloudflare Workers rejects PBKDF2 iteration counts above 100000.
const PBKDF2_ITERATIONS = 100000;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;

// Legacy key derivation (single SHA-256). Kept only so existing values stay readable.
async function getLegacyKey(secret: string): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return await crypto.subtle.importKey('raw', hash, { name: ENCRYPTION_ALGORITHM }, false, [
    'encrypt',
    'decrypt',
  ]);
}

// Derives a 256-bit AES-GCM key with PBKDF2-SHA256 using a per-value random salt.
async function getPbkdf2Key(secret: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return await crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: ENCRYPTION_ALGORITHM, length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypts cleartext using AES-GCM with a random IV and a PBKDF2-derived key.
 * Returns "v2:<iterations>:<base64(salt || iv || ciphertext)>".
 */
export async function encryptText(text: string, secret: string): Promise<string> {
  if (!text) return '';
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const key = await getPbkdf2Key(secret, salt, PBKDF2_ITERATIONS);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const encrypted = await crypto.subtle.encrypt(
    { name: ENCRYPTION_ALGORITHM, iv },
    key,
    new TextEncoder().encode(text)
  );

  const combined = new Uint8Array(salt.length + iv.length + encrypted.byteLength);
  combined.set(salt);
  combined.set(iv, salt.length);
  combined.set(new Uint8Array(encrypted), salt.length + iv.length);

  return VERSION_PREFIX + PBKDF2_ITERATIONS + ':' + arrayBufferToBase64(combined.buffer);
}

/**
 * Decrypts a value produced by encryptText (v2) or by the legacy unprefixed scheme.
 */
export async function decryptText(encrypted: string, secret: string): Promise<string> {
  if (!encrypted) return '';

  let key: CryptoKey;
  let combined: Uint8Array;
  let ivStart: number;

  if (encrypted.startsWith(VERSION_PREFIX)) {
    const rest = encrypted.slice(VERSION_PREFIX.length);
    const sep = rest.indexOf(':');
    const iterations = Number(rest.slice(0, sep));
    if (sep < 1 || !Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) {
      throw new Error('Invalid encrypted content header');
    }
    combined = new Uint8Array(base64ToArrayBuffer(rest.slice(sep + 1)));
    if (combined.length < SALT_LENGTH + IV_LENGTH + 1) {
      throw new Error('Invalid encrypted content length');
    }
    key = await getPbkdf2Key(secret, combined.slice(0, SALT_LENGTH), iterations);
    ivStart = SALT_LENGTH;
  } else {
    combined = new Uint8Array(base64ToArrayBuffer(encrypted));
    if (combined.length < IV_LENGTH + 1) {
      throw new Error('Invalid encrypted content length');
    }
    key = await getLegacyKey(secret);
    ivStart = 0;
  }

  const iv = combined.slice(ivStart, ivStart + IV_LENGTH);
  const ciphertext = combined.slice(ivStart + IV_LENGTH);

  const decrypted = await crypto.subtle.decrypt(
    { name: ENCRYPTION_ALGORITHM, iv },
    key,
    ciphertext
  );

  return new TextDecoder().decode(decrypted);
}

// Base64 helpers for Cloudflare Workers/Browser environment
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const binary = String.fromCharCode(...new Uint8Array(buffer));
  return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}
