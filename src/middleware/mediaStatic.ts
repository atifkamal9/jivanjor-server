import express, { Request, Response, NextFunction, Router } from 'express';
import path from 'path';
import { env } from '../config/env';
import { DEFAULT_BUCKET } from '../services/upload.service';

/**
 * Creates a hardened static media router for serving locally stored files.
 * Checks the default bucket directory (`<UPLOAD_DIR>/media`) first so clean
 * URLs like `/media/products/foo.png` work directly, then falls back to
 * `<UPLOAD_DIR>` for custom buckets (`/media/<bucket>/...`).
 */
export function createMediaStaticRouter(): Router {
  const router = Router();
  const defaultBucketRoot = path.join(env.UPLOAD_DIR, DEFAULT_BUCKET);

  const staticOptions = {
    index: false,
    dotfiles: 'ignore' as const,
    fallthrough: true,
    acceptRanges: true,
    maxAge: '365d',
    immutable: true,
    setHeaders: (res: Response, filePath: string) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.svg' || ext === '.html' || ext === '.htm') {
        res.setHeader(
          'Content-Security-Policy',
          "sandbox; default-src 'none'; style-src 'unsafe-inline'"
        );
      }
    },
  };

  router.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS');
      res.setHeader('Access-Control-Max-Age', '86400');
      res.status(204).end();
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).json({
        status: 'fail',
        message: 'Method not allowed for media assets.',
      });
      return;
    }

    // Explicitly block hidden files / internal staging folders (e.g. .tmp)
    if (req.path.split('/').some((seg) => seg.startsWith('.'))) {
      res.status(404).json({
        status: 'fail',
        message: 'Media file not found.',
      });
      return;
    }

    next();
  });

  router.use(express.static(defaultBucketRoot, staticOptions));
  router.use(express.static(env.UPLOAD_DIR, staticOptions));

  router.use((_req: Request, res: Response) => {
    res.status(404).json({
      status: 'fail',
      message: 'Media file not found.',
    });
  });

  return router;
}
