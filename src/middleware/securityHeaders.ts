import { Request, Response, NextFunction } from 'express';
import { env } from '../config/env';

const DEFAULT_PRODUCTION_ORIGINS = [
  'https://www.jivanjor.com',
  'https://jivanjor.com',
  'https://uat.jivanjor.com',
  'https://jivanjor.vercel.app',
];

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

const PUBLIC_CACHEABLE_PREFIXES = [
  '/api/seo',
  '/api/menus/header',
  '/api/menus/footer',
  '/api/use-cases',
  '/api/categories',
  '/api/templates',
  '/api/products',
  '/api/pages',
  '/api/settings',
  '/api/blogs',
  '/api/materials',
  '/api/issues',
  '/api/pincodes',
];

const PRIVATE_NO_STORE_PREFIXES = [
  '/api/auth',
  '/api/users',
  '/api/admin',
  '/api/forms',
  '/api/upload',
  '/api/health',
];

function buildAllowedOriginSet(): Set<string> {
  const configured = env.ALLOWED_ORIGINS
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const defaults =
    env.NODE_ENV === 'production'
      ? DEFAULT_PRODUCTION_ORIGINS
      : [...DEFAULT_PRODUCTION_ORIGINS, ...DEFAULT_DEV_ORIGINS];

  return new Set(configured.length > 0 ? configured : defaults);
}

const allowedOrigins = buildAllowedOriginSet();

function matchesPrefix(pathname: string, prefixes: string[]): boolean {
  return prefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

/**
 * Sets restrictive API security headers (CSP, nosniff, Referrer-Policy)
 * and route-/sensitivity-aware Cache-Control headers.
 */
export function apiSecurityAndCacheMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; frame-ancestors 'none'"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.vary('Origin');
  res.vary('Authorization');

  const pathname = req.path || '/';
  const isReadMethod = req.method === 'GET' || req.method === 'HEAD';
  const hasAuthorization = Boolean(req.headers.authorization);

  if (
    isReadMethod &&
    !hasAuthorization &&
    !matchesPrefix(pathname, PRIVATE_NO_STORE_PREFIXES) &&
    matchesPrefix(pathname, PUBLIC_CACHEABLE_PREFIXES)
  ) {
    res.setHeader('Cache-Control', env.PUBLIC_API_CACHE_CONTROL);
  } else {
    res.setHeader('Cache-Control', 'private, no-store');
  }

  next();
}

/**
 * Enforces an explicit Origin allowlist for browser CORS requests and handles
 * OPTIONS preflight without wildcard or arbitrary Origin reflection.
 */
export function apiCorsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const rawOrigin = req.headers.origin;
  const normalizedOrigin =
    typeof rawOrigin === 'string' ? rawOrigin.trim().replace(/\/+$/, '') : '';
  const isAllowedOrigin = Boolean(
    normalizedOrigin && allowedOrigins.has(normalizedOrigin)
  );

  if (isAllowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', normalizedOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET,POST,PUT,PATCH,DELETE,OPTIONS'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type,Authorization'
    );
    res.setHeader('Access-Control-Max-Age', '600');
  }

  if (req.method === 'OPTIONS') {
    if (normalizedOrigin && !isAllowedOrigin) {
      res.status(403).json({
        status: 'fail',
        message: 'Origin not allowed by CORS policy.',
      });
      return;
    }
    res.status(204).end();
    return;
  }

  next();
}
