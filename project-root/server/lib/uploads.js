import multer from 'multer';
import { config } from '../config.js';
import { HttpError } from './auth.js';

// Returns parse(req, res): reads a multipart form whose file fields are `fieldNames`
// (max one file each, up to config.maxFileBytes) into req.body and req.files.
export function fileUpload(fieldNames) {
    const upload = multer({
        storage: multer.memoryStorage(),
        limits: {
            fileSize: config.maxFileBytes,
            files: fieldNames.length,
            fields: 40,
            fieldSize: 10 * 1024
        }
    }).fields(fieldNames.map((name) => ({ name, maxCount: 1 })));

    return (req, res) => new Promise((resolve, reject) => {
        upload(req, res, (error) => {
            if (!error) {
                return resolve();
            }
            if (error instanceof multer.MulterError) {
                return reject(error.code === 'LIMIT_FILE_SIZE'
                    ? new HttpError(400, 'validation.fileTooLarge')
                    : new HttpError(400, 'validation.uploadRejected', { reason: error.message }));
            }
            reject(error);
        });
    });
}

// ---------------------------------------------------------------------------
// Checking what a file really is (from its bytes, never its name or the type the
// browser claims), and cleaning images.
// ---------------------------------------------------------------------------

export const FILE_KINDS = {
    pdf: { extension: 'pdf', contentType: 'application/pdf' },
    png: { extension: 'png', contentType: 'image/png' },
    jpeg: { extension: 'jpg', contentType: 'image/jpeg' }
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function detectKind(buffer) {
    if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
    if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
    return null;
}

// PNG: keep only the chunks needed to draw the picture (and its colours). Text chunks
// (where links and notes hide), EXIF, unknown chunks and anything after IEND are dropped.
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs', 'bKGD']);

function cleanPng(buffer) {
    const parts = [PNG_SIGNATURE];
    let offset = 8;
    let sawIdat = false;
    let first = true;
    while (offset + 12 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.subarray(offset + 4, offset + 8).toString('latin1');
        const end = offset + 12 + length;
        if (end > buffer.length || (first && type !== 'IHDR')) {
            return null;
        }
        first = false;
        if (PNG_KEEP.has(type)) {
            parts.push(buffer.subarray(offset, end));
        }
        if (type === 'IDAT') sawIdat = true;
        if (type === 'IEND') {
            return sawIdat ? Buffer.concat(parts) : null;
        }
        offset = end;
    }
    return null; // never reached IEND: broken or truncated
}

// JPEG: keep the picture segments. Comments (COM), EXIF/XMP and other APPn blocks
// (where links and notes hide) and anything after the end marker are dropped.
// APP0 (JFIF) and APP14 (Adobe colour info) are kept so colours stay correct.
function cleanJpeg(buffer) {
    const parts = [Buffer.from([0xff, 0xd8])];
    let offset = 2;
    let sawScan = false;
    while (offset < buffer.length) {
        if (buffer[offset] !== 0xff) return null;
        while (buffer[offset] === 0xff) offset += 1; // fill bytes
        const marker = buffer[offset];
        offset += 1;
        if (marker === undefined) return null;

        if (marker === 0xd9) { // EOI: end of image
            parts.push(Buffer.from([0xff, 0xd9]));
            return sawScan ? Buffer.concat(parts) : null;
        }
        if (offset + 2 > buffer.length) return null;
        const length = buffer.readUInt16BE(offset);
        const segmentEnd = offset + length;
        if (length < 2 || segmentEnd > buffer.length) return null;
        const segment = buffer.subarray(offset - 2, segmentEnd); // includes FF + marker

        const isApp = marker >= 0xe0 && marker <= 0xef;
        const keepApp = (marker === 0xe0 && buffer.subarray(offset + 2, offset + 7).toString('latin1') === 'JFIF\0')
            || marker === 0xee;
        if (marker === 0xfe || (isApp && !keepApp)) {
            offset = segmentEnd; // drop it
            continue;
        }
        parts.push(segment);
        offset = segmentEnd;

        if (marker === 0xda) { // SOS: compressed picture data follows until the next real marker
            sawScan = true;
            let scanEnd = offset;
            while (scanEnd + 1 < buffer.length) {
                const next = buffer[scanEnd + 1];
                if (buffer[scanEnd] === 0xff && next !== 0x00 && !(next >= 0xd0 && next <= 0xd7) && next !== 0xff) {
                    break;
                }
                scanEnd += 1;
            }
            if (scanEnd + 1 >= buffer.length) return null; // no end marker
            parts.push(buffer.subarray(offset, scanEnd));
            offset = scanEnd;
        }
    }
    return null;
}

// PDF actions that run something when the file is opened. Ordinary links are allowed
// (invoices often contain an email or website link). This only sees uncompressed
// parts of the file, so it is a filter, not a guarantee.
const PDF_ACTIVE_CONTENT = /\/(JavaScript|JS|Launch)(?![A-Za-z0-9])/;

// The uploaded file for `field`, checked and cleaned, or null if none was sent.
// allowed: which kinds are accepted, e.g. ['pdf'] or ['pdf', 'png', 'jpeg'].
// Returns { originalname, buffer, size, kind } where buffer is the cleaned bytes.
export function checkedFile(files, field, allowed = ['pdf']) {
    const file = files?.[field]?.[0];
    if (!file) {
        return null;
    }
    const name = file.originalname;
    const kind = detectKind(file.buffer);
    if (!kind || !allowed.includes(kind)) {
        throw new HttpError(400, allowed.length === 1 ? 'validation.notPdf' : 'validation.badFileType', { name });
    }

    let buffer = file.buffer;
    if (kind === 'pdf') {
        if (PDF_ACTIVE_CONTENT.test(buffer.toString('latin1'))) {
            throw new HttpError(400, 'validation.unsafePdf', { name });
        }
    } else {
        buffer = kind === 'png' ? cleanPng(buffer) : cleanJpeg(buffer);
        if (!buffer) {
            throw new HttpError(400, 'validation.brokenImage', { name });
        }
    }
    return { originalname: name, buffer, size: buffer.length, kind };
}
