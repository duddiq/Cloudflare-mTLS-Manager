import { useState } from 'react';
import type { FormEvent } from 'react';
import { X, Lock, FileKey2, Share2, Download } from 'lucide-react';
import forge from 'node-forge';
import { readJson } from '../lib/http';

function downloadFile(binaryData: string, filename: string) {
  const buffer = new ArrayBuffer(binaryData.length);
  const view = new Uint8Array(buffer);
  for (let i = 0; i < binaryData.length; i++) {
    view[i] = binaryData.charCodeAt(i);
  }

  const blob = new Blob([buffer], { type: 'application/x-pkcs12' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();

  // Clean up
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** P12 bytes as a File, so the share sheet can carry it. */
function p12File(binaryData: string, filename: string): File {
  const bytes = new Uint8Array(binaryData.length);
  for (let i = 0; i < binaryData.length; i++) {
    bytes[i] = binaryData.charCodeAt(i);
  }
  return new File([bytes], filename, { type: 'application/x-pkcs12' });
}

/** iPadOS reports itself as a Mac, so the touch-point check is required. */
function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  return /Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1;
}

// Chrome for Android refuses to share file types outside its own allowlist and rejects the
// promise with NotAllowedError("Permission denied"); .p12 / application/x-pkcs12 is not on it
// (see components/browser_ui/webshare/android/.../ShareServiceImpl.java in Chromium).
// canShare() does not catch that, so the allowlist is mirrored here and the share button is
// simply not offered where it cannot work.
const SHAREABLE_EXTENSIONS = new Set([
  'avif', 'bmp', 'css', 'csv', 'ehtml', 'flac', 'gif', 'htm', 'html', 'ico', 'jfif', 'jpeg',
  'jpg', 'm4a', 'm4v', 'mp3', 'mp4', 'mpeg', 'mpg', 'oga', 'ogg', 'ogm', 'ogv', 'opus', 'pdf',
  'pjp', 'pjpeg', 'png', 'shtm', 'shtml', 'svg', 'svgz', 'text', 'tif', 'tiff', 'txt', 'wav',
  'weba', 'webm', 'webp', 'xbm',
]);

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

function canShareFile(file: File): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.canShare !== 'function') return false;
  if (!navigator.canShare({ files: [file] })) return false;
  // Chromium enforces its own allowlist (desktop and Android) and rejects anything else with
  // NotAllowedError after canShare() already said yes. Safari and Firefox do not, so their
  // answer stands — iOS must keep offering the sheet for .p12.
  const ua = navigator.userAgent || '';
  const isChromium = /Chrome\/|Chromium\/|Edg\//.test(ua) && !/Firefox\//.test(ua);
  if (isChromium && !SHAREABLE_EXTENSIONS.has(extensionOf(file.name))) return false;
  return true;
}

const MIN_P12_PASSWORD_LENGTH = 12;

interface CreateModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  userRole: string;
}

export function CreateCertificateModal({ isOpen, onClose, onSuccess, userRole }: CreateModalProps) {
  const [commonName, setCommonName] = useState('');
  const [password, setPassword] = useState('');
  const [validityDays, setValidityDays] = useState(365);
  const [issuedToEmail, setIssuedToEmail] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusText, setStatusText] = useState('');
  const [pendingP12, setPendingP12] = useState<{ data: string; filename: string; shareable: boolean } | null>(null);

  const handleClose = () => {
    setCommonName('');
    setPassword('');
    setIssuedToEmail('');
    setError(null);
    setPendingP12(null);
    onClose();
  };

  const handleShareP12 = async () => {
    if (!pendingP12) return;
    const file = p12File(pendingP12.data, pendingP12.filename);
    if (!canShareFile(file)) {
      setError('This browser cannot open the share sheet. Use "Install on this device", or create the certificate on a computer and transfer the file.');
      return;
    }
    try {
      // Share the file only. Passing `title`/`text` alongside `files` makes iOS add a second
      // item — a text file whose content is that title — so the share sheet would hand over
      // two files instead of the .p12. The File already carries its own filename.
      await navigator.share({ files: [file] });
    } catch (err: any) {
      // AbortError means the user dismissed the sheet — not an error, and definitely not a
      // reason to fall back to a download that iOS would route into the profile installer.
      if (err?.name === 'AbortError') return;
      if (isIosDevice()) {
        setError(err?.message || 'Sharing failed. Use "Install on this device", or create the certificate on a computer.');
        return;
      }
      // A browser that refuses this file type (Android Chrome: NotAllowedError "Permission
      // denied") still allows a plain download, so finish the job instead of dead-ending.
      downloadFile(pendingP12.data, pendingP12.filename);
      setError('This browser does not allow sharing this file type, so the file was downloaded instead.');
    }
  };

  const handleInstallP12 = () => {
    if (!pendingP12) return;
    downloadFile(pendingP12.data, pendingP12.filename);
  };

  if (!isOpen) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    // Enter-key submits bypass the disabled button; refuse before any certificate is requested.
    if (password.length < MIN_P12_PASSWORD_LENGTH) return;
    setIsLoading(true);
    setError(null);
    setStatusText('Generating RSA Key Pair (this may take a moment)...');

    // Make sure we yield to the UI thread before heavy RSA generation
    await new Promise(resolve => setTimeout(resolve, 50));

    try {
      // 1. Generate Key Pair locally
      const keys = forge.pki.rsa.generateKeyPair(2048);

      // 2. Generate CSR locally
      setStatusText('Generating Certificate Signing Request...');
      const csr = forge.pki.createCertificationRequest();
      csr.publicKey = keys.publicKey;
      csr.setSubject([{
        name: 'commonName',
        value: commonName
      }]);
      csr.sign(keys.privateKey, forge.md.sha256.create());
      const csrPem = forge.pki.certificationRequestToPem(csr);

      setStatusText('Requesting Certificate from Cloudflare API...');
      // 3. Request Certificate
      const payload: any = { commonName, validityDays, csrPem };
      if (userRole === 'admin' && issuedToEmail.trim() !== '') {
        payload.issuedTo = issuedToEmail.trim();
      }
      const res = await fetch('/api/certs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const data = await readJson<any>(res);

      if (!res.ok || !data.certificate?.certificatePem) {
        let message = data.error || 'Failed to create certificate';
        // The server may have created the certificate at Cloudflare before failing:
        // always show its id so the operator can find it in the Cloudflare dashboard.
        // Cloudflare never deletes client certificates; "revoked" is the best outcome.
        if (data.certificate?.cfCertificateId) {
          message += ` [Cloudflare certificate id: ${data.certificate.cfCertificateId}, CN: ${data.certificate.commonName}, ` +
            (data.revoked
              ? 'the certificate was revoked at Cloudflare; the revoked record remains there and cannot be removed]'
              : 'NOT revoked — it is still valid at Cloudflare and must be revoked manually using this id]');
        }
        if (data.errorId) message += ` (ref ${data.errorId})`;
        throw new Error(message);
      }

      setStatusText('Packaging .p12 file locally...');
      await new Promise(resolve => setTimeout(resolve, 50)); // Yield to UI

      let certPem = data.certificate.certificatePem;
      if (data.certificate.isMock) {
        console.log('Generating self-signed certificate for mock flow...');
        const cert = forge.pki.createCertificate();
        cert.publicKey = keys.publicKey;
        cert.serialNumber = Math.floor(Math.random() * 100000000).toString();
        cert.validity.notBefore = new Date();
        cert.validity.notAfter = new Date();
        cert.validity.notAfter.setDate(cert.validity.notBefore.getDate() + validityDays);

        const attrs = [{ name: 'commonName', value: commonName }];
        cert.setSubject(attrs);
        cert.setIssuer(attrs);

        cert.sign(keys.privateKey, forge.md.sha256.create());
        certPem = forge.pki.certificateToPem(cert);
      }

      // 4. Generate PKCS#12 (.p12) file locally
      const certForge = forge.pki.certificateFromPem(certPem);

      const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [certForge], password, {
        // 3DES on purpose, do not "modernise" this to aes256/aes128.
        // Apple's PKCS#12 importer (iOS and macOS, including the "profile downloaded" flow in
        // Settings) only understands the legacy PKCS#12 PBE schemes; a PBES2/AES container is
        // rejected with a bogus "incorrect password" error even when the passphrase is right.
        // forge's own default is AES-128, so the scheme has to be chosen explicitly.
        algorithm: '3des'
      });
      const p12Der = forge.asn1.toDer(p12Asn1).getBytes();
      const filename = `${commonName.replace(/[^a-z0-9]/gi, '_').toLowerCase()}.p12`;

      onSuccess();

      // Offer the choice wherever it means something: on iOS because a download goes to the
      // profile installer instead of Files, and on any platform whose browser can put the file
      // into the share sheet (Android, Chrome/Edge) so it can be handed to another app.
      const shareable = canShareFile(p12File(p12Der, filename));
      if (isIosDevice() || shareable) {
        setPendingP12({ data: p12Der, filename, shareable });
        return;
      }

      downloadFile(p12Der, filename);
      handleClose();
    } catch (err: any) {
      console.error(err);
      setError(err.message);
    } finally {
      setIsLoading(false);
      setStatusText('');
    }
  };

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto p-4 bg-black/50 dark:bg-black/70 backdrop-blur-sm flex justify-center items-start sm:items-center">
      <div className="bg-white dark:bg-gray-900 border border-transparent dark:border-gray-800 rounded-2xl shadow-xl w-full max-w-md my-4 sm:my-8 overflow-hidden animate-in fade-in zoom-in-95 duration-200">
        <div className="px-6 py-4 border-b border-gray-100 dark:border-gray-800 flex justify-between items-center bg-gray-50/50 dark:bg-gray-900/50">
          <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100 flex items-center gap-2">
            <FileKey2 className="w-5 h-5 text-indigo-600" />
            New Certificate
          </h2>
          <button onClick={handleClose} className="p-2 text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors">
            <X className="w-5 h-5" />
          </button>
        </div>

        {pendingP12 && (
          <div className="p-6 space-y-4">
            <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300 text-sm border border-emerald-200 dark:border-emerald-900/50">
              Certificate created. Choose how to get{' '}
              <span className="font-mono break-all">{pendingP12.filename}</span> onto this device.
            </div>

            {error && (
              <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-400 text-sm border border-red-200 dark:border-red-900/50">
                {error}
              </div>
            )}

            <p className="text-sm text-gray-600 dark:text-gray-400">
              <strong>Save the file</strong> to import it into another app (Home Assistant, a VPN client) — the
              share sheet puts it wherever that app can pick it.{' '}
              {isIosDevice()
                ? <><strong>Install</strong> adds it to the iOS keychain for Safari on this device.</>
                : <><strong>Download</strong> saves it to this device.</>}
            </p>
            {!pendingP12.shareable && (
              <p className="text-sm text-amber-700 dark:text-amber-400">
                {isIosDevice()
                  ? <>This browser cannot open the share sheet, so the file can only be downloaded here. If the
                    download opens the profile installer instead of saving the file, open this page in Safari.</>
                  : <>This browser does not allow sharing a <span className="font-mono">.p12</span> file, so download
                    it and open it from your Downloads folder in the app that needs it.</>}
              </p>
            )}

            <div className="flex flex-col gap-3 pt-2">
              {pendingP12.shareable && (
                <button
                  type="button"
                  onClick={handleShareP12}
                  className="w-full px-4 py-2 text-white font-medium bg-indigo-600 hover:bg-indigo-700 rounded-xl transition-colors flex justify-center items-center gap-2"
                >
                  <Share2 className="w-4 h-4" />
                  Save the .p12 file
                </button>
              )}
              <button
                type="button"
                onClick={handleInstallP12}
                className="w-full px-4 py-2 text-gray-700 dark:text-gray-300 font-medium bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 rounded-xl transition-colors flex justify-center items-center gap-2"
              >
                <Download className="w-4 h-4" />
                {isIosDevice() ? 'Install on this device' : 'Download the file'}
              </button>
              <button
                type="button"
                onClick={handleClose}
                className="w-full px-4 py-2 text-gray-500 dark:text-gray-400 font-medium hover:text-gray-700 dark:hover:text-gray-200 rounded-xl transition-colors"
              >
                Done
              </button>
            </div>

            <p className="text-xs text-gray-500 dark:text-gray-400">
              Remember the password you set — the other app asks for it when importing the file.
            </p>
          </div>
        )}

        <form onSubmit={handleSubmit} className={`p-6 space-y-4 ${pendingP12 ? 'hidden' : ''}`}>
          {error && (
            <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-400 text-sm border border-red-200 dark:border-red-900/50">
              {error}
            </div>
          )}

          <div className="space-y-1">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300 block">Common Name (CN)</label>
            <input
              type="text"
              required
              value={commonName}
              onChange={e => setCommonName(e.target.value)}
              placeholder="e.g. user-iphone-15"
              className="w-full px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-800 text-gray-900 dark:text-gray-100 rounded-xl focus:ring-2 focus:ring-indigo-600 focus:border-transparent transition-all outline-none"
            />
            <p className="text-xs text-gray-500 dark:text-gray-400">A unique identifier for this device or user.</p>
          </div>

          {userRole === 'admin' && (
            <div className="space-y-1">
              <label className="text-sm font-medium text-gray-700 dark:text-gray-300 block">Issued To Email</label>
              <input
                type="email"
                required
                value={issuedToEmail}
                onChange={e => setIssuedToEmail(e.target.value)}
                placeholder="e.g. employee@company.com"
                className="w-full px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-800 text-gray-900 dark:text-gray-100 rounded-xl focus:ring-2 focus:ring-indigo-600 focus:border-transparent transition-all outline-none"
              />
              <p className="text-xs text-gray-500 dark:text-gray-400">The email address of the person this certificate is issued to.</p>
            </div>
          )}

          <div className="space-y-1">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300 block">Validity (Days)</label>
            <input
              type="number"
              required
              min={1}
              max={3650}
              value={validityDays}
              onChange={e => setValidityDays(parseInt(e.target.value))}
              className="w-full px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-800 text-gray-900 dark:text-gray-100 rounded-xl focus:ring-2 focus:ring-indigo-600 focus:border-transparent transition-all outline-none"
            />
          </div>

          <div className="space-y-1">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300 block">PKCS#12 Password</label>
            <div className="relative">
              <Lock className="w-4 h-4 text-gray-400 dark:text-gray-500 absolute left-3 top-3" />
              <input
                type="password"
                required
                minLength={MIN_P12_PASSWORD_LENGTH}
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="Secure password for .p12 file"
                className="w-full pl-10 pr-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-800 text-gray-900 dark:text-gray-100 rounded-xl focus:ring-2 focus:ring-indigo-600 focus:border-transparent transition-all outline-none"
              />
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400">You will need this password to install the certificate on your device.</p>
            {password.length < MIN_P12_PASSWORD_LENGTH && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                The password protects the private key in the .p12 file and must be at least {MIN_P12_PASSWORD_LENGTH} characters ({password.length}/{MIN_P12_PASSWORD_LENGTH}).
              </p>
            )}
          </div>

          <div className="pt-4 flex flex-col gap-3">
            <div className="flex gap-3">
              <button
                type="button"
                onClick={handleClose}
                disabled={isLoading}
                className="flex-1 px-4 py-2 text-gray-700 dark:text-gray-300 font-medium bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 rounded-xl transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isLoading || password.length < MIN_P12_PASSWORD_LENGTH}
                className="flex-1 px-4 py-2 text-white font-medium bg-indigo-600 hover:bg-indigo-700 rounded-xl transition-colors disabled:opacity-50 flex justify-center items-center gap-2"
              >
                {isLoading ? 'Processing...' : 'Create & Download'}
              </button>
            </div>
            {isLoading && statusText && (
              <p className="text-center text-xs text-indigo-600 dark:text-indigo-400 font-medium animate-pulse">{statusText}</p>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
