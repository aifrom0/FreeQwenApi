/**
 * Single definition of "what attachment does this OpenAI content part carry".
 *
 * Used by BOTH the uploader (fileUpload.js: what gets sent to Qwen) and the session fingerprint
 * (sessionStore.js: has an attachment of an earlier turn changed?). They must agree on every accepted
 * shape (image_url string/object, image.image|url|file, file.file_data|data|url|file_url, string file),
 * otherwise a client can edit an attachment the uploader reads but the fingerprint ignores, and the
 * session keeps continuing with the OLD upload.
 *
 * No browser/network imports: sessionStore.js must stay loadable on its own.
 */
import path from 'path';

export const MIME_EXTENSIONS = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx'
};
export const EXTENSION_MIMES = Object.fromEntries(
    Object.entries(MIME_EXTENSIONS).map(([mime, ext]) => [ext, mime])
);

/** @returns {{kind:'image'|'file', source:string, filename:string|null, mime:string|null}|null} */
export function attachmentFromPart(part) {
    if (!part || typeof part !== 'object') return null;
    if (part.type === 'image_url') {
        const source = typeof part.image_url === 'string' ? part.image_url : (part.image_url?.url || null);
        return source ? { kind: 'image', source, filename: null, mime: null } : null;
    }
    if (part.type === 'image') {
        const source = part.image || part.url || part.file;
        return typeof source === 'string' ? { kind: 'image', source, filename: null, mime: null } : null;
    }
    if (part.type === 'file' || part.type === 'input_file') {
        const fileObj = (part.file && typeof part.file === 'object') ? part.file : part;
        const rawSource = fileObj.file_data || fileObj.data || fileObj.url || fileObj.file_url
            || (typeof part.file === 'string' && (part.file.startsWith('data:') || /^https?:\/\//i.test(part.file)) ? part.file : null);
        const filename = fileObj.filename || fileObj.name || part.filename || part.name || 'document.pdf';
        const mime = fileObj.mime_type || fileObj.content_type || EXTENSION_MIMES[path.extname(filename).toLowerCase()] || 'application/pdf';
        return rawSource ? { kind: 'file', source: rawSource, filename, mime } : null;
    }
    return null;
}
