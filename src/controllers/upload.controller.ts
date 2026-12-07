import { Request, Response } from 'express';
import fs from 'fs';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { MAX_FILE_SIZE_BYTES, UploadService } from '../services/upload.service';
import { catchAsync } from '../middleware/errorHandler';
import { AppError, HttpCode } from '../utils/errors';

// Stage uploaded files directly to disk (.tmp inside UPLOAD_DIR) to avoid RAM spikes
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try {
      const tempDir = UploadService.getTempDir();
      fs.mkdirSync(tempDir, { recursive: true });
      cb(null, tempDir);
    } catch (err) {
      cb(err as Error, '');
    }
  },
  filename: (_req, _file, cb) => {
    cb(null, `upload-${uuidv4()}.tmp`);
  },
});

export const multerUpload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE_BYTES }, // 50 MB hard limit at multer level
});

function getRequestBaseUrl(req: Request): string | undefined {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto =
    (typeof forwardedProto === 'string'
      ? forwardedProto.split(',')[0].trim()
      : undefined) || req.protocol;
  const forwardedHost = req.headers['x-forwarded-host'];
  const host =
    (typeof forwardedHost === 'string'
      ? forwardedHost.split(',')[0].trim()
      : undefined) || req.get('host');

  if (!host) return undefined;
  return `${proto}://${host}`;
}

export class UploadController {
  /**
   * POST /api/upload
   * Multipart form-data: { file, bucket?, folder? }
   * Protected: ADMIN / content-permitted users
   */
  static upload = catchAsync(async (req: Request, res: Response) => {
    if (!req.file) {
      throw new AppError(
        'No file provided. Send the file as multipart/form-data with field name "file".',
        HttpCode.BAD_REQUEST
      );
    }

    const bucket = typeof req.body.bucket === 'string' ? req.body.bucket : undefined;
    const folder = typeof req.body.folder === 'string' ? req.body.folder : undefined;

    try {
      const result = await UploadService.upload({
        tempFilePath: req.file.path,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        size: req.file.size,
        bucket,
        folder,
        requestBaseUrl: getRequestBaseUrl(req),
      });

      return res.status(HttpCode.CREATED).json({
        status: 'success',
        data: result,
      });
    } catch (err) {
      if (req.file?.path) {
        await fs.promises.unlink(req.file.path).catch(() => {});
      }
      throw err;
    }
  });

  /**
   * DELETE /api/upload
   * Body: { path, bucket? }
   * Protected: ADMIN / content-permitted users
   */
  static delete = catchAsync(async (req: Request, res: Response) => {
    const { path: filePath, bucket } = req.body as { path?: string; bucket?: string };

    if (!filePath) {
      throw new AppError('File path is required.', HttpCode.BAD_REQUEST);
    }

    await UploadService.delete(filePath, bucket);

    return res.status(HttpCode.OK).json({
      status: 'success',
      message: 'File deleted successfully.',
    });
  });
}
