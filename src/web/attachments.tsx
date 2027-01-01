import React, { useRef, useState, useSyncExternalStore } from 'react';
import { Paperclip, FileText, X } from 'lucide-react';

export type ImageAttachment = {
 type: 'image';
 data: string;
 mimeType: string;
 name: string;
 url: string;
};

export type FileAttachment = {
 name: string;
 size: number;
 type?: string;
 data: string;
};

const SAFE_RASTER_MIME = /^image\/(png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)$/i;
const SAFE_RASTER_DATA_URL = /^data:image\/(png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=\s]+$/i;

/**
 * Validate image attachment URLs, allowing safe raster base64 data URLs, blob:,
 * http(s):, and single-slash relative paths while blocking active schemes and SVG data URLs.
 */
export function safeImageUrl(url?: string): string | undefined {
 if (!url || typeof url !== 'string') return undefined;
 const trimmed = url.trim();
 if (
  !trimmed ||
  /[\x00-\x1f\x7f]/.test(trimmed) ||
  trimmed.startsWith('//') ||
  trimmed.startsWith('/\\')
 ) {
  return undefined;
 }
 if (/^data:/i.test(trimmed)) {
  return SAFE_RASTER_DATA_URL.test(trimmed) ? trimmed : undefined;
 }
 if (/^(https?:|blob:|\/)/i.test(trimmed)) {
  return trimmed;
 }
 return undefined;
}

function resolveSafeAttachmentImageSrc(img: any): string | undefined {
 if (!img) return undefined;
 if (typeof img.url === 'string' && img.url.trim()) {
  return safeImageUrl(img.url);
 }
 if (typeof img.data === 'string' && img.data) {
  const mime = String(img.mimeType || 'image/png').split(';')[0].trim();
  if (!SAFE_RASTER_MIME.test(mime)) return undefined;
  return safeImageUrl(`data:${mime};base64,${img.data}`);
 }
 return undefined;
}

const RESIZE_KEY = 'orchestra.resizeImages';
const MAX_EDGE = 1920;
let sessionPreference: boolean | undefined;
const listeners = new Set<() => void>();

// A single preference for every mounted composer and every input method.
function resizeEnabled() {
 if (sessionPreference !== undefined) return sessionPreference;
 try { return window.localStorage.getItem(RESIZE_KEY) === 'true'; }
 catch { return false; }
}

function setResizeEnabled(enabled: boolean) {
 try {
  window.localStorage.setItem(RESIZE_KEY, String(enabled));
  sessionPreference = undefined;
 }
 catch { sessionPreference = enabled; }
 listeners.forEach(notify => notify());
}

function subscribeResize(notify: () => void) {
 listeners.add(notify);
 window.addEventListener('storage', notify);
 return () => {
  listeners.delete(notify);
  window.removeEventListener('storage', notify);
 };
}

function readDataUrl(blob: Blob) {
 return new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as string);
  reader.onerror = reject;
  reader.readAsDataURL(blob);
 });
}

async function smallerWebP(url: string, originalBytes: number) {
 try {
  const image = new Image();
  image.src = url;
  await image.decode();
  const { naturalWidth: width, naturalHeight: height } = image;
  const scale = MAX_EDGE / Math.max(width, height);
  if (!width || !height || scale >= 1) return;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  // WebP retains alpha. Browsers without WebP encoding may return PNG instead.
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', 0.9));
  if (blob?.type !== 'image/webp' || !blob.size || blob.size >= originalBytes) return;
  return safeImageUrl(await readDataUrl(blob));
 } catch {
  // Decoding, canvas or encoding unavailable: keep the validated original.
  return;
 }
}

export async function processFiles(files: FileList | File[], resize = resizeEnabled()): Promise<{ images: ImageAttachment[]; attachments: FileAttachment[] }> {
 const images: ImageAttachment[] = [];
 const attachments: FileAttachment[] = [];

 for (const file of Array.from(files)) {
  const mime = (file.type || '').split(';')[0].trim().toLowerCase();
  if (SAFE_RASTER_MIME.test(mime)) {
   const original = safeImageUrl(await readDataUrl(file));
   if (!original) continue;
   const resized = resize && mime !== 'image/gif' ? await smallerWebP(original, file.size) : undefined;
   const url = resized || original;
   images.push({
    type: 'image',
    data: url.split(',')[1] || '',
    mimeType: resized ? 'image/webp' : mime,
    name: resized ? file.name.replace(/\.[^.]+$/, '') + '.webp' : file.name,
    url
   });
  } else {
   const text = await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string) || '');
    reader.onerror = () => resolve('');
    reader.readAsText(file);
   });
   attachments.push({
    name: file.name,
    size: file.size,
    type: file.type,
    data: text.slice(0, 500000)
   });
  }
 }

 return { images, attachments };
}

export function useAttachmentState() {
 const [images, setImages] = useState<ImageAttachment[]>([]);
 const [attachments, setAttachments] = useState<FileAttachment[]>([]);

 const addFiles = (newImages: ImageAttachment[], newAttachments: FileAttachment[]) => {
  setImages(prev => [...prev, ...newImages]);
  setAttachments(prev => [...prev, ...newAttachments]);
 };

 const removeImage = (index: number) => {
  setImages(prev => prev.filter((_, i) => i !== index));
 };

 const removeAttachment = (index: number) => {
  setAttachments(prev => prev.filter((_, i) => i !== index));
 };

 const clear = () => {
  setImages([]);
  setAttachments([]);
 };

 const handlePaste = async (e: React.ClipboardEvent) => {
  const files = Array.from(e.clipboardData.files);
  if (files.length > 0) {
   e.preventDefault();
   const { images: newImgs, attachments: newAtts } = await processFiles(files);
   addFiles(newImgs, newAtts);
  }
 };

 const handleDrop = async (e: React.DragEvent) => {
  e.preventDefault();
  if (e.dataTransfer.files?.length) {
   const { images: newImgs, attachments: newAtts } = await processFiles(e.dataTransfer.files);
   addFiles(newImgs, newAtts);
  }
 };

 return {
  images,
  attachments,
  setImages,
  setAttachments,
  addFiles,
  removeImage,
  removeAttachment,
  clear,
  handlePaste,
  handleDrop
 };
}

export function useResizeImagesPreference() {
 return [useSyncExternalStore(subscribeResize, resizeEnabled, resizeEnabled), setResizeEnabled] as const;
}

export function AttachmentInput({
 composerInputRef,
 images,
 attachments,
 onAdd,
 onRemoveImage,
 onRemoveAttachment,
 disabled = false
}: {
 composerInputRef?: React.RefObject<HTMLInputElement | null>;
 images: ImageAttachment[];
 attachments: FileAttachment[];
 onAdd: (newImages: ImageAttachment[], newAttachments: FileAttachment[]) => void;
 onRemoveImage: (index: number) => void;
 onRemoveAttachment: (index: number) => void;
 disabled?: boolean;
}) {
 const [resize] = useResizeImagesPreference();
 const defaultRef = useRef<HTMLInputElement>(null);
 const fileInputRef = composerInputRef ?? defaultRef;

 const onFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
  if (!e.target.files?.length) return;
  const { images: newImgs, attachments: newAtts } = await processFiles(e.target.files);
  onAdd(newImgs, newAtts);
  if (fileInputRef.current) fileInputRef.current.value = '';
 };

 return (
  <div className="attachment-controls">
   {(images.length > 0 || attachments.length > 0) && (
    <div className="attachment-previews">
     {images.map((img, i) => {
      const safeSrc = safeImageUrl(img.url);
      return (
       <span key={i} className="attachment-chip">
        {safeSrc ? <img src={safeSrc} alt={img.name} className="thumb" /> : <FileText size={14} />}
        <span className="name" title={img.name}>{img.name}</span>
        <button type="button" onClick={() => onRemoveImage(i)} title="Remove image">
         <X size={13} />
        </button>
       </span>
      );
     })}
     {attachments.map((att, i) => (
      <span key={i} className="attachment-chip">
       <FileText size={14} />
       <span className="name" title={att.name}>{att.name}</span>
       <button type="button" onClick={() => onRemoveAttachment(i)} title="Remove file">
        <X size={13} />
       </button>
      </span>
     ))}
    </div>
   )}
   <input
    ref={fileInputRef}
    type="file"
    multiple
    style={{ display: 'none' }}
    onChange={onFileChange}
    disabled={disabled}
   />
   {!composerInputRef && <>
   <button
    type="button"
    className="attach-btn"
    disabled={disabled}
    onClick={() => fileInputRef.current?.click()}
    title="Attach images or files (you can also paste or drop)"
   >
    <Paperclip size={14} />
    <span>Attach</span>
   </button>
   <label className="attach-btn" title="Scale newly added images to at most 1920 px on the long edge when smaller. GIFs stay original.">
    <input type="checkbox" checked={resize} disabled={disabled} onChange={e => setResizeEnabled(e.target.checked)} />
    Resize images
   </label>
   </>}
  </div>
 );
}

export function MessageAttachments({
 images,
 attachments
}: {
 images?: any[];
 attachments?: any[];
}) {
 if (!images?.length && !attachments?.length) return null;

 return (
  <div className="chat-attachment-grid">
   {images?.map((img, i) => {
    const src = resolveSafeAttachmentImageSrc(img);
    if (!src) return null;
    return (
     <img
      key={i}
      src={src}
      alt={img.name || 'Attached image'}
      className="chat-attachment-img"
      onClick={() => window.open(src, '_blank', 'noopener,noreferrer')}
      title="Click to view full size"
     />
    );
   })}
   {attachments?.map((att, i) => (
    <div key={i} className="chat-attachment-file" title={`${att.name} (${Math.round((att.size || 0) / 1024)} KB)`}>
     <FileText size={15} />
     <span>{att.name}</span>
    </div>
   ))}
  </div>
 );
}
