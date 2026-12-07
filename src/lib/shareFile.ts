/**
 * Small helpers for getting a generated file off an iOS device.
 *
 * iOS Safari hands known certificate types (.p12, .crt) to the profile installer instead of
 * saving them, so the file never reaches the Files app and other apps cannot pick it. The
 * share sheet is the only route to "Save to Files". Everywhere else a classic download works.
 */

/** iPadOS reports itself as a Mac, so the touch-point check is required. */
export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  return /Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1;
}

export function canShareFile(file: File): boolean {
  return typeof navigator !== 'undefined'
    && typeof navigator.canShare === 'function'
    && navigator.canShare({ files: [file] });
}

export function downloadBlob(data: BlobPart, filename: string, mime: string): void {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.style.display = 'none';
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 300);
}

/**
 * Offers the file through the share sheet when the browser supports it, otherwise downloads it.
 * Returns 'cancelled' when the user dismisses the sheet — callers must not treat that as an
 * error and must not fall back to a download behind their back.
 */
export async function shareOrDownload(
  content: string,
  filename: string,
  mime: string,
): Promise<'shared' | 'cancelled' | 'downloaded' | 'unavailable'> {
  const file = new File([content], filename, { type: mime });
  if (!canShareFile(file)) {
    downloadBlob(content, filename, mime);
    return 'downloaded';
  }
  try {
    await navigator.share({ files: [file], title: filename });
    return 'shared';
  } catch (err: any) {
    if (err?.name === 'AbortError') return 'cancelled';
    return 'unavailable';
  }
}
