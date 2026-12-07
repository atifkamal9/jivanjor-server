import { v4 as uuidv4 } from 'uuid';
import fs from 'fs';
import path from 'path';
import { env } from '../config/env';
import { getSupabaseClient } from '../config/supabase';
import { AppError, HttpCode } from '../utils/errors';

export const DEFAULT_BUCKET = 'media';
export const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB
const STALE_TEMP_FILE_AGE_MS = 60 * 60 * 1000; // 1 hour

const ALLOWED_MIME_TYPES: Record<string, string> = {
  // Images
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  // Videos
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  // Documents & Technical Resources
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'text/plain': '.txt',
  'text/csv': '.csv',
  // Archives
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/x-rar-compressed': '.rar',
  'application/vnd.rar': '.rar',
  'application/x-7z-compressed': '.7z',
  'application/x-tar': '.tar',
  'application/gzip': '.gz',
};

const ALLOWED_EXTENSIONS = [
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg',
  '.mp4', '.webm', '.mov',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.csv',
  '.zip', '.rar', '.7z', '.tar', '.gz',
];

export interface UploadResult {
  url: string;
  path: string;
  bucket: string;
  size: number;
  mimeType: string;
}

export interface UploadInput {
  buffer?: Buffer;
  tempFilePath?: string;
  originalName: string;
  mimeType: string;
  size: number;
  bucket?: string;
  folder?: string;
  requestBaseUrl?: string;
}

function sanitizeBucket(bucket?: string): string {
  const raw = (bucket || DEFAULT_BUCKET).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-_]{0,62}$/.test(raw)) {
    throw new AppError('Invalid storage bucket name.', HttpCode.BAD_REQUEST);
  }
  return raw;
}

function sanitizeFolder(folder?: string): string {
  if (!folder) return '';
  const segments = folder
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean);

  const safeSegments: string[] = [];
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.includes('\0')) {
      throw new AppError('Invalid folder path.', HttpCode.BAD_REQUEST);
    }
    const clean = seg
      .replace(/[^a-zA-Z0-9-_]/g, '-')
      .replace(/^-+|-+$/g, '')
      .substring(0, 64);
    if (clean) {
      safeSegments.push(clean);
    }
  }
  return safeSegments.join('/');
}

function extractRelativePath(inputPathOrUrl: string, bucket: string): string {
  let raw = inputPathOrUrl.trim();
  if (!raw || raw.includes('\0')) {
    throw new AppError('Invalid file path.', HttpCode.BAD_REQUEST);
  }

  if (/^https?:\/\//i.test(raw)) {
    try {
      raw = new URL(raw).pathname;
    } catch {
      throw new AppError('Invalid file URL.', HttpCode.BAD_REQUEST);
    }
  }

  raw = raw.replace(/\\/g, '/').replace(/^\/+/, '');

  const supabasePrefix = `storage/v1/object/public/${bucket}/`;
  if (raw.startsWith(supabasePrefix)) {
    raw = raw.slice(supabasePrefix.length);
  } else if (raw.startsWith('api/media/')) {
    raw = raw.slice('api/media/'.length);
  } else if (raw.startsWith('media/')) {
    raw = raw.slice('media/'.length);
  }

  if (raw.startsWith(`${bucket}/`)) {
    raw = raw.slice(bucket.length + 1);
  }

  const segments = raw.split('/').filter(Boolean);
  if (segments.length === 0) {
    throw new AppError('File path is required.', HttpCode.BAD_REQUEST);
  }

  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.includes(':') || seg.includes('\0')) {
      throw new AppError('Invalid file path.', HttpCode.BAD_REQUEST);
    }
  }

  return segments.join('/');
}

function resolveSafeLocalPath(bucket: string, relativePath: string): string {
  const bucketRoot = path.resolve(env.UPLOAD_DIR, bucket);
  const resolved = path.resolve(bucketRoot, relativePath);
  if (resolved !== bucketRoot && !resolved.startsWith(bucketRoot + path.sep)) {
    throw new AppError('Invalid storage path.', HttpCode.BAD_REQUEST);
  }
  return resolved;
}

function buildLocalPublicUrl(
  bucket: string,
  storagePath: string,
  requestBaseUrl?: string
): string {
  const base =
    env.MEDIA_PUBLIC_BASE_URL ||
    (requestBaseUrl ? `${requestBaseUrl.replace(/\/+$/, '')}/media` : '/media');

  if (bucket === DEFAULT_BUCKET) {
    return `${base}/${storagePath}`;
  }
  return `${base}/${bucket}/${storagePath}`;
}

async function readHeadBytes(input: UploadInput, length: number): Promise<Buffer> {
  if (input.buffer) {
    return input.buffer.subarray(0, length);
  }
  if (input.tempFilePath) {
    const handle = await fs.promises.open(input.tempFilePath, 'r');
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }
  return Buffer.alloc(0);
}

async function validateFileSignature(
  input: UploadInput,
  extension: string
): Promise<void> {
  const head = await readHeadBytes(input, 16);
  if (head.length === 0) {
    throw new AppError('Uploaded file is empty.', HttpCode.BAD_REQUEST);
  }

  if (extension === '.jpg' || extension === '.jpeg') {
    if (!(head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)) {
      throw new AppError('Invalid JPEG file content.', HttpCode.BAD_REQUEST);
    }
  } else if (extension === '.png') {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (head.length < 8 || !head.subarray(0, 8).equals(pngSig)) {
      throw new AppError('Invalid PNG file content.', HttpCode.BAD_REQUEST);
    }
  } else if (extension === '.gif') {
    const ascii = head.subarray(0, 6).toString('ascii');
    if (ascii !== 'GIF87a' && ascii !== 'GIF89a') {
      throw new AppError('Invalid GIF file content.', HttpCode.BAD_REQUEST);
    }
  } else if (extension === '.webp') {
    if (
      head.length < 12 ||
      head.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      head.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      throw new AppError('Invalid WEBP file content.', HttpCode.BAD_REQUEST);
    }
  } else if (extension === '.pdf') {
    if (head.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new AppError('Invalid PDF file content.', HttpCode.BAD_REQUEST);
    }
  } else if (extension === '.svg') {
    // Reject active scripts/event handlers inside uploaded SVGs
    const rawSvg = input.buffer
      ? input.buffer.toString('utf8')
      : await fs.promises.readFile(input.tempFilePath!, 'utf8');
    if (!/<svg[\s>]/i.test(rawSvg)) {
      throw new AppError('Invalid SVG file content.', HttpCode.BAD_REQUEST);
    }
    if (/<script[\s>]/i.test(rawSvg) || /\son[a-z]+\s*=/i.test(rawSvg) || /javascript:/i.test(rawSvg)) {
      throw new AppError('SVG contains disallowed active script content.', HttpCode.BAD_REQUEST);
    }
  }
}

export class UploadService {
  /**
   * Returns the staging directory for incoming multipart uploads.
   * Kept on the same filesystem as UPLOAD_DIR so moving to final path is an atomic O(1) rename.
   */
  static getTempDir(): string {
    return path.join(env.UPLOAD_DIR, '.tmp');
  }

  /**
   * Ensure the local upload directories exist and are writable.
   */
  static ensureLocalStorageDir(): void {
    if (env.STORAGE_PROVIDER !== 'local') return;
    const defaultBucketDir = path.join(env.UPLOAD_DIR, DEFAULT_BUCKET);
    const tempDir = UploadService.getTempDir();
    fs.mkdirSync(defaultBucketDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.accessSync(env.UPLOAD_DIR, fs.constants.R_OK | fs.constants.W_OK);
  }

  /**
   * Remove abandoned temporary upload files older than 1 hour.
   */
  static async cleanupStaleTempFiles(): Promise<number> {
    if (env.STORAGE_PROVIDER !== 'local') return 0;
    const tempDir = UploadService.getTempDir();
    if (!fs.existsSync(tempDir)) return 0;

    let removed = 0;
    const now = Date.now();
    const entries = await fs.promises.readdir(tempDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(tempDir, entry.name);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (now - stat.mtimeMs > STALE_TEMP_FILE_AGE_MS) {
          await fs.promises.unlink(fullPath);
          removed++;
        }
      } catch {
        // Ignore individual cleanup errors
      }
    }
    return removed;
  }

  /**
   * Health check for local storage readability/writability.
   */
  static async checkLocalStorageHealth(): Promise<{
    provider: string;
    writable: boolean;
  }> {
    if (env.STORAGE_PROVIDER !== 'local') {
      return { provider: env.STORAGE_PROVIDER, writable: true };
    }
    try {
      await fs.promises.access(env.UPLOAD_DIR, fs.constants.R_OK | fs.constants.W_OK);
      return { provider: 'local', writable: true };
    } catch {
      return { provider: 'local', writable: false };
    }
  }

  /**
   * Upload a file (from buffer or disk-staged temp file) to configured storage
   * and return the public URL.
   */
  static async upload(input: UploadInput): Promise<UploadResult> {
    const {
      buffer,
      tempFilePath,
      originalName,
      mimeType,
      size,
      bucket: rawBucket,
      folder: rawFolder,
      requestBaseUrl,
    } = input;

    if (!buffer && !tempFilePath) {
      throw new AppError('No file payload provided.', HttpCode.BAD_REQUEST);
    }

    const bucket = sanitizeBucket(rawBucket);
    const folder = sanitizeFolder(rawFolder);

    // 1. Validate file size
    if (size > MAX_FILE_SIZE_BYTES) {
      throw new AppError(
        `File too large. Maximum allowed size is ${MAX_FILE_SIZE_BYTES / 1024 / 1024}MB.`,
        HttpCode.BAD_REQUEST
      );
    }

    // 2. Validate MIME type & Extension
    let extension = ALLOWED_MIME_TYPES[mimeType];

    if (!extension) {
      const fileExt = path.extname(originalName).toLowerCase();
      if (ALLOWED_EXTENSIONS.includes(fileExt)) {
        extension = fileExt;
      }
    }

    if (!extension) {
      throw new AppError(
        `Unsupported file type: ${mimeType}. Allowed types: images, videos, PDF, Office documents (DOC, DOCX, XLS, XLSX, PPT, PPTX), text, CSV, and archives (ZIP, RAR, 7Z).`,
        HttpCode.BAD_REQUEST
      );
    }

    // 3. Validate file signature / content integrity
    await validateFileSignature(input, extension);

    // 4. Build a unique storage path: folder/uuid-originalname.ext
    const safeOriginalName =
      path
        .parse(originalName)
        .name.replace(/[^a-zA-Z0-9-_]/g, '-')
        .toLowerCase()
        .substring(0, 40) || 'file';
    const uniqueFilename = `${uuidv4()}-${safeOriginalName}${extension}`;
    const storagePath = folder ? `${folder}/${uniqueFilename}` : uniqueFilename;

    // 5. Upload to Supabase Storage if explicitly configured as fallback
    if (env.STORAGE_PROVIDER === 'supabase') {
      const fileBuffer = buffer || (await fs.promises.readFile(tempFilePath!));
      const supabase = getSupabaseClient();
      const { error } = await supabase.storage
        .from(bucket)
        .upload(storagePath, fileBuffer, {
          contentType: mimeType,
          upsert: false,
        });

      if (tempFilePath) {
        await fs.promises.unlink(tempFilePath).catch(() => {});
      }

      if (error) {
        console.error('Supabase Storage Error Details:', error);
        throw new AppError(
          `Storage upload failed: ${error.message}`,
          HttpCode.INTERNAL_SERVER_ERROR
        );
      }

      const { data: publicUrlData } = supabase.storage
        .from(bucket)
        .getPublicUrl(storagePath);

      return {
        url: publicUrlData.publicUrl,
        path: storagePath,
        bucket,
        size,
        mimeType,
      };
    }

    // 6. Move or write atomically to local filesystem storage
    const targetPath = resolveSafeLocalPath(bucket, storagePath);
    const targetDir = path.dirname(targetPath);

    try {
      await fs.promises.mkdir(targetDir, { recursive: true });
      if (tempFilePath) {
        try {
          await fs.promises.rename(tempFilePath, targetPath);
        } catch (renameErr: any) {
          if (renameErr?.code === 'EXDEV') {
            const atomicTmp = `${targetPath}.tmp-${uuidv4()}`;
            await fs.promises.copyFile(tempFilePath, atomicTmp);
            await fs.promises.rename(atomicTmp, targetPath);
            await fs.promises.unlink(tempFilePath).catch(() => {});
          } else {
            throw renameErr;
          }
        }
      } else if (buffer) {
        const atomicTmp = `${targetPath}.tmp-${uuidv4()}`;
        try {
          await fs.promises.writeFile(atomicTmp, buffer);
          await fs.promises.rename(atomicTmp, targetPath);
        } catch (writeErr) {
          await fs.promises.unlink(atomicTmp).catch(() => {});
          throw writeErr;
        }
      }
    } catch (err: any) {
      if (tempFilePath) {
        await fs.promises.unlink(tempFilePath).catch(() => {});
      }
      console.error('Local Storage Write Error:', err);
      throw new AppError(
        `Local storage upload failed: ${err?.message || 'Unknown error'}`,
        HttpCode.INTERNAL_SERVER_ERROR
      );
    }

    return {
      url: buildLocalPublicUrl(bucket, storagePath, requestBaseUrl),
      path: storagePath,
      bucket,
      size,
      mimeType,
    };
  }

  /**
   * Delete a file from configured storage by its relative path or public URL.
   */
  static async delete(
    filePath: string,
    rawBucket: string = DEFAULT_BUCKET
  ): Promise<void> {
    const bucket = sanitizeBucket(rawBucket);
    const relativePath = extractRelativePath(filePath, bucket);

    if (env.STORAGE_PROVIDER === 'supabase') {
      const supabase = getSupabaseClient();
      const { error } = await supabase.storage.from(bucket).remove([relativePath]);
      if (error) {
        throw new AppError(
          `Failed to delete file: ${error.message}`,
          HttpCode.INTERNAL_SERVER_ERROR
        );
      }
      return;
    }

    const targetPath = resolveSafeLocalPath(bucket, relativePath);
    try {
      await fs.promises.unlink(targetPath);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        return;
      }
      throw new AppError(
        `Failed to delete file: ${err?.message || 'Unknown error'}`,
        HttpCode.INTERNAL_SERVER_ERROR
      );
    }
  }
}
