import { invoke } from '@tauri-apps/api/core';
import { apiResponse, isTauriRuntime } from '../api/client';

interface SaveExportResult {
  saved: boolean;
  path?: string | null;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function atobToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function browserDownloadBlob(filename: string, blob: Blob): boolean {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return true;
}

async function saveBytesNative(filename: string, bytes: Uint8Array, mime: string): Promise<boolean> {
  if (!isTauriRuntime()) {
    return browserDownloadBlob(filename, new Blob([bytes as unknown as BlobPart], { type: mime }));
  }
  const res = await invoke<SaveExportResult>('save_export_file', {
    input: {
      filename,
      contentBase64: toBase64(bytes),
      mime,
    },
  });
  return Boolean(res?.saved);
}

export async function downloadBlob(
  filename: string,
  content: BlobPart,
  mime = 'text/plain;charset=utf-8',
): Promise<boolean> {
  if (typeof content === 'string' && /^data:[^,]*;base64,/i.test(content)) {
    const base64Part = content.slice(content.indexOf(',') + 1);
    return saveBytesNative(filename, atobToBytes(base64Part), mime || 'application/octet-stream');
  }
  if (typeof content === 'string') {
    if (!isTauriRuntime()) {
      return browserDownloadBlob(filename, new Blob([content], { type: mime }));
    }
    return saveBytesNative(filename, new TextEncoder().encode(content), mime);
  }
  if (content instanceof Blob) {
    if (!isTauriRuntime()) return browserDownloadBlob(filename, content);
    const buf = await content.arrayBuffer();
    return saveBytesNative(filename, new Uint8Array(buf), mime || content.type || 'application/octet-stream');
  }
  if (content instanceof ArrayBuffer) {
    return saveBytesNative(filename, new Uint8Array(content), mime);
  }
  if (ArrayBuffer.isView(content)) {
    const view = content as ArrayBufferView;
    return saveBytesNative(filename, new Uint8Array(view.buffer, view.byteOffset, view.byteLength), mime);
  }
  return saveBytesNative(filename, new TextEncoder().encode(String(content)), mime);
}

export function parseDownloadFilename(disposition?: string): string | undefined {
  if (!disposition) return undefined;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      // fall through
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
  return plain?.[1]?.trim() || undefined;
}

export async function downloadApiFile(
  path: string,
  query?: Record<string, string | number | boolean | null | undefined>,
  fallbackFilename = 'export.txt',
): Promise<{ saved: boolean; filename: string }> {
  if (!isTauriRuntime()) {
    const qs = new URLSearchParams();
    Object.entries(query || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    });
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await fetch(`/api/v1${path.startsWith('/') ? path : `/${path}`}${suffix}`, { credentials: 'include' });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const data = (await res.json()) as { error?: unknown };
        if (data && typeof data.error === 'string' && data.error) msg = data.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const filename = parseDownloadFilename(res.headers.get('Content-Disposition') || '') || fallbackFilename;
    browserDownloadBlob(filename, blob);
    return { saved: true, filename };
  }

  const res = await apiResponse<unknown>(path, { method: 'GET', query });
  const cd = res.headers['content-disposition'] || res.headers['Content-Disposition'] || '';
  const filename = parseDownloadFilename(cd) || fallbackFilename;
  const contentType = res.headers['content-type'] || 'text/plain; charset=utf-8';
  const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '', null, 2);
  const saved = await saveBytesNative(filename, new TextEncoder().encode(text), contentType);
  return { saved, filename };
}
