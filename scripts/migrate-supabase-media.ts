import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { prisma } from '../src/config/db';
import { env } from '../src/config/env';
import { getSupabaseClient } from '../src/config/supabase';
import { DEFAULT_BUCKET } from '../src/services/upload.service';

interface ParsedSupabaseUrl {
  originalUrl: string;
  origin: string;
  accessType: string;
  bucket: string;
  rawObjectPath: string;
  decodedObjectPath: string;
  localDiskPath: string;
  newPublicUrl: string;
}

interface RowChange {
  model: ModelName;
  id: string;
  originalData: Record<string, any>;
  updatedData: Record<string, any>;
  replacedUrls: Array<{ from: string; to: string }>;
}

interface BackupPayload {
  version: 1;
  createdAt: string;
  mediaPublicBaseUrl: string;
  uploadDir: string;
  changes: RowChange[];
  downloadedFiles: Array<{
    bucket: string;
    objectPath: string;
    localDiskPath: string;
    bytes: number;
    source: 'supabase-sdk' | 'http-fetch' | 'already-exists';
  }>;
  failedDownloads: Array<{
    originalUrl: string;
    bucket: string;
    objectPath: string;
    reason: string;
  }>;
}

type ModelName =
  | 'productCategory'
  | 'material'
  | 'product'
  | 'useCase'
  | 'issue'
  | 'blogPost'
  | 'sEOMetadata'
  | 'page'
  | 'pageTemplate'
  | 'menu'
  | 'siteSetting';

interface ModelScanConfig {
  model: ModelName;
  fields: string[];
}

const MODEL_SCAN_CONFIGS: ModelScanConfig[] = [
  { model: 'productCategory', fields: ['icon', 'description', 'tagline'] },
  { model: 'material', fields: ['description'] },
  {
    model: 'product',
    fields: ['image', 'description', 'shortDescription', 'metadata', 'rightChoice'],
  },
  { model: 'useCase', fields: ['image', 'description', 'content'] },
  { model: 'issue', fields: ['problem', 'solution'] },
  {
    model: 'blogPost',
    fields: ['image', 'headerImage', 'authorAvatar', 'content', 'tldr'],
  },
  { model: 'sEOMetadata', fields: ['image'] },
  { model: 'page', fields: ['description', 'sections'] },
  { model: 'pageTemplate', fields: ['sections'] },
  { model: 'menu', fields: ['draftItems', 'publishedItems'] },
  {
    model: 'siteSetting',
    fields: [
      'desktopLogo',
      'mobileLogo',
      'headerDesktopLogo',
      'headerMobileLogo',
      'footerDesktopLogo',
      'footerMobileLogo',
      'categoryHeroCover',
      'categoryCardBg',
      'socialLinks',
      'rightChoiceBanner',
      'contactPage',
    ],
  },
];

// Matches standard and storage-subdomain Supabase Storage URLs
const SUPABASE_STORAGE_URL_REGEX =
  /https?:\/\/[a-zA-Z0-9-]+\.(?:storage\.)?supabase\.co\/storage\/v1\/object\/(public|sign|authenticated)\/([a-zA-Z0-9][a-zA-Z0-9-_]*)\/([^\s"'<>\\`)\]]+)/g;

interface CliOptions {
  apply: boolean;
  dryRun: boolean;
  verifyOnly: boolean;
  rollbackFile?: string;
  baseUrl?: string;
  overwrite: boolean;
  allowPartial: boolean;
  includeUnreferenced: boolean;
  concurrency: number;
  backupDir: string;
}

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    apply: false,
    dryRun: true,
    verifyOnly: false,
    overwrite: false,
    allowPartial: false,
    includeUnreferenced: false,
    concurrency: 4,
    backupDir: path.resolve(process.cwd(), 'migration-backups'),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') {
      opts.apply = true;
      opts.dryRun = false;
    } else if (arg === '--dry-run') {
      opts.apply = false;
      opts.dryRun = true;
    } else if (arg === '--verify-only') {
      opts.verifyOnly = true;
      opts.dryRun = false;
    } else if (arg === '--overwrite') {
      opts.overwrite = true;
    } else if (arg === '--allow-partial') {
      opts.allowPartial = true;
    } else if (arg === '--include-unreferenced') {
      opts.includeUnreferenced = true;
    } else if (arg === '--concurrency' && argv[i + 1]) {
      const parsed = parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 16) {
        opts.concurrency = parsed;
      }
    } else if (arg.startsWith('--concurrency=')) {
      const parsed = parseInt(arg.slice('--concurrency='.length), 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 16) {
        opts.concurrency = parsed;
      }
    } else if (arg === '--rollback' && argv[i + 1]) {
      opts.rollbackFile = path.resolve(argv[++i]);
      opts.dryRun = false;
    } else if (arg.startsWith('--rollback=')) {
      opts.rollbackFile = path.resolve(arg.slice('--rollback='.length));
      opts.dryRun = false;
    } else if (arg === '--base-url' && argv[i + 1]) {
      opts.baseUrl = argv[++i];
    } else if (arg.startsWith('--base-url=')) {
      opts.baseUrl = arg.slice('--base-url='.length);
    } else if (arg === '--backup-dir' && argv[i + 1]) {
      opts.backupDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--backup-dir=')) {
      opts.backupDir = path.resolve(arg.slice('--backup-dir='.length));
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    }
  }

  return opts;
}

function printUsage(): void {
  console.log(`
Jivanjor Supabase -> Local Media Migration Tool

Usage:
  node dist/scripts/migrate-supabase-media.js [options]
  npx ts-node scripts/migrate-supabase-media.ts [options]

Modes:
  --dry-run                Preview all discovered URLs and DB changes (default)
  --apply                  Download files, verify integrity, backup DB rows, and update DB
  --verify-only            Verify local files on disk for migrated URLs & check remaining Supabase URLs
  --rollback <backup.json> Restore database rows from a migration backup file

Options:
  --base-url <url>         Override MEDIA_PUBLIC_BASE_URL (e.g. https://uat.jivanjor.com/media)
  --overwrite              Re-download files even if they already exist locally
  --include-unreferenced   Also download files present in Supabase bucket but not referenced in DB
  --allow-partial          Continue updating successfully downloaded URLs even if some downloads fail
  --concurrency <1-16>     Number of parallel downloads (default: 4)
  --backup-dir <path>      Directory for DB backup JSON files (default: ./migration-backups)
`);
}

function sanitizeDecodedObjectPath(rawPath: string): {
  decoded: string;
  segments: string[];
} {
  // Strip any query/hash (e.g. ?t=123456) and trailing punctuation
  const withoutQuery = rawPath.split(/[?#]/)[0].replace(/[.,;]+$/, '');
  const segments = withoutQuery
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });

  if (segments.length === 0) {
    throw new Error(`Empty object path in URL: ${rawPath}`);
  }

  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.includes('\0') || seg.includes(':')) {
      throw new Error(`Unsafe path segment "${seg}" in object path: ${rawPath}`);
    }
  }

  return {
    decoded: segments.join('/'),
    segments,
  };
}

function resolveLocalDiskPath(bucket: string, decodedObjectPath: string): string {
  const bucketRoot = path.resolve(env.UPLOAD_DIR, bucket);
  const resolved = path.resolve(bucketRoot, decodedObjectPath);
  if (resolved !== bucketRoot && !resolved.startsWith(bucketRoot + path.sep)) {
    throw new Error(`Path traversal detected for ${bucket}/${decodedObjectPath}`);
  }
  return resolved;
}

function buildNewPublicUrl(
  mediaPublicBaseUrl: string,
  bucket: string,
  segments: string[]
): string {
  const encodedPath = segments.map((seg) => encodeURIComponent(seg)).join('/');
  const base = mediaPublicBaseUrl.replace(/\/+$/, '');
  if (bucket === DEFAULT_BUCKET) {
    return `${base}/${encodedPath}`;
  }
  return `${base}/${encodeURIComponent(bucket)}/${encodedPath}`;
}

function parseSupabaseMediaUrl(
  rawUrl: string,
  mediaPublicBaseUrl: string
): ParsedSupabaseUrl | null {
  const regex = new RegExp(SUPABASE_STORAGE_URL_REGEX.source);
  const match = regex.exec(rawUrl);
  if (!match) return null;

  const fullMatch = match[0];
  const accessType = match[1];
  const bucket = match[2];
  const rawObjectPath = match[3];
  const urlObj = new URL(fullMatch);
  const { decoded, segments } = sanitizeDecodedObjectPath(rawObjectPath);
  const localDiskPath = resolveLocalDiskPath(bucket, decoded);
  const newPublicUrl = buildNewPublicUrl(mediaPublicBaseUrl, bucket, segments);

  return {
    originalUrl: fullMatch,
    origin: urlObj.origin,
    accessType,
    bucket,
    rawObjectPath: rawObjectPath.split(/[?#]/)[0],
    decodedObjectPath: decoded,
    localDiskPath,
    newPublicUrl,
  };
}

function collectSupabaseUrlsFromString(
  text: string,
  mediaPublicBaseUrl: string,
  collector: Map<string, ParsedSupabaseUrl>
): void {
  const regex = new RegExp(SUPABASE_STORAGE_URL_REGEX.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const rawUrl = match[0];
    if (!collector.has(rawUrl)) {
      const parsed = parseSupabaseMediaUrl(rawUrl, mediaPublicBaseUrl);
      if (parsed) {
        collector.set(rawUrl, parsed);
      }
    }
  }
}

function collectSupabaseUrlsFromValue(
  value: unknown,
  mediaPublicBaseUrl: string,
  collector: Map<string, ParsedSupabaseUrl>
): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    collectSupabaseUrlsFromString(value, mediaPublicBaseUrl, collector);
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const parsedJson = JSON.parse(trimmed);
        collectSupabaseUrlsFromValue(parsedJson, mediaPublicBaseUrl, collector);
      } catch {
        // Plain string that happens to start/end with braces
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSupabaseUrlsFromValue(item, mediaPublicBaseUrl, collector);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const val of Object.values(value as Record<string, unknown>)) {
      collectSupabaseUrlsFromValue(val, mediaPublicBaseUrl, collector);
    }
  }
}

function replaceUrlsInString(
  text: string,
  replacementMap: Map<string, string>,
  replacedLog: Array<{ from: string; to: string }>
): string {
  const regex = new RegExp(SUPABASE_STORAGE_URL_REGEX.source, 'g');
  return text.replace(regex, (matchedUrl) => {
    const nextUrl = replacementMap.get(matchedUrl);
    if (nextUrl) {
      replacedLog.push({ from: matchedUrl, to: nextUrl });
      return nextUrl;
    }
    return matchedUrl;
  });
}

function replaceUrlsInValue(
  value: unknown,
  replacementMap: Map<string, string>,
  replacedLog: Array<{ from: string; to: string }>
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const parsedJson = JSON.parse(trimmed);
        const innerLog: Array<{ from: string; to: string }> = [];
        const transformed = replaceUrlsInValue(parsedJson, replacementMap, innerLog);
        if (innerLog.length > 0) {
          replacedLog.push(...innerLog);
          return JSON.stringify(transformed);
        }
        return value;
      } catch {
        // Not valid JSON; treat as regular string
      }
    }
    return replaceUrlsInString(value, replacementMap, replacedLog);
  }

  if (Array.isArray(value)) {
    let changed = false;
    const nextArr = value.map((item) => {
      const prevLen = replacedLog.length;
      const nextItem = replaceUrlsInValue(item, replacementMap, replacedLog);
      if (replacedLog.length > prevLen) changed = true;
      return nextItem;
    });
    return changed ? nextArr : value;
  }

  if (typeof value === 'object') {
    let changed = false;
    const nextObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const prevLen = replacedLog.length;
      nextObj[k] = replaceUrlsInValue(v, replacementMap, replacedLog);
      if (replacedLog.length > prevLen) changed = true;
    }
    return changed ? nextObj : value;
  }

  return value;
}

function extractSupabaseProjectRef(urlOrOrigin: string): string | null {
  try {
    const host = new URL(urlOrOrigin).hostname.toLowerCase();
    const match = host.match(/^([a-z0-9-]+)\.(?:storage\.)?supabase\.co$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

async function withRetries<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  baseDelayMs = 1000
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  throw lastErr;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) break;
      await worker(items[current]);
    }
  });
  await Promise.all(runners);
}

async function downloadFileToLocal(
  item: ParsedSupabaseUrl,
  overwrite: boolean
): Promise<{
  bytes: number;
  source: 'supabase-sdk' | 'http-fetch' | 'already-exists';
}> {
  if (!overwrite && fs.existsSync(item.localDiskPath)) {
    const stats = await fs.promises.stat(item.localDiskPath);
    if (stats.isFile() && stats.size > 0) {
      return { bytes: stats.size, source: 'already-exists' };
    }
  }

  let buffer: Buffer | null = null;
  let source: 'supabase-sdk' | 'http-fetch' = 'http-fetch';

  // Only use authenticated Supabase SDK if the URL belongs to the configured Supabase project
  const configuredRef = env.SUPABASE_URL ? extractSupabaseProjectRef(env.SUPABASE_URL) : null;
  const itemRef = extractSupabaseProjectRef(item.origin);
  const canUseSdk =
    Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) &&
    (!configuredRef || !itemRef || configuredRef === itemRef);

  if (canUseSdk) {
    try {
      buffer = await withRetries(async () => {
        const supabase = getSupabaseClient();
        const { data, error } = await supabase.storage
          .from(item.bucket)
          .download(item.decodedObjectPath);
        if (error || !data) {
          throw new Error(error?.message || 'Empty SDK response');
        }
        const arrayBuf = await data.arrayBuffer();
        return Buffer.from(arrayBuf);
      }, 3);
      source = 'supabase-sdk';
    } catch {
      buffer = null; // Fall back to direct HTTP fetch
    }
  }

  if (!buffer) {
    buffer = await withRetries(async () => {
      const response = await fetch(item.originalUrl, {
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      const arrayBuf = await response.arrayBuffer();
      return Buffer.from(arrayBuf);
    }, 3);
    source = 'http-fetch';
  }

  if (buffer.length === 0) {
    throw new Error('Downloaded file is empty (0 bytes)');
  }

  const dir = path.dirname(item.localDiskPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tempPath = `${item.localDiskPath}.tmp-${uuidv4()}`;
  try {
    await fs.promises.writeFile(tempPath, buffer);
    await fs.promises.rename(tempPath, item.localDiskPath);
  } catch (err) {
    await fs.promises.unlink(tempPath).catch(() => {});
    throw err;
  }

  return { bytes: buffer.length, source };
}

async function listAllBucketObjects(
  bucket: string,
  prefix = ''
): Promise<string[]> {
  const supabase = getSupabaseClient();
  const results: string[] = [];
  let offset = 0;
  const limit = 100;

  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit,
      offset,
      sortBy: { column: 'name', order: 'asc' },
    });

    if (error) {
      throw new Error(`Failed listing bucket ${bucket}/${prefix}: ${error.message}`);
    }
    if (!data || data.length === 0) break;

    for (const entry of data) {
      const entryPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null) {
        // Folder entry
        const nested = await listAllBucketObjects(bucket, entryPath);
        results.push(...nested);
      } else {
        results.push(entryPath);
      }
    }

    if (data.length < limit) break;
    offset += limit;
  }

  return results;
}

async function fetchModelRows(model: ModelName): Promise<any[]> {
  return (prisma as any)[model].findMany();
}

async function runVerifyOnly(mediaPublicBaseUrl: string): Promise<void> {
  console.log('=== Verifying Media Migration State ===');
  console.log(`UPLOAD_DIR:            ${env.UPLOAD_DIR}`);
  console.log(`MEDIA_PUBLIC_BASE_URL: ${mediaPublicBaseUrl}`);

  let remainingSupabaseUrls = 0;
  let localUrlsChecked = 0;
  let missingLocalFiles = 0;

  const escapedBase = mediaPublicBaseUrl
    .replace(/\/+$/, '')
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const localUrlRegex = new RegExp(
    `(?:${escapedBase}|(?<=^|[\\s"'(=])\\/(?:api\\/)?media)\\/([^\\s"'<>\\\\\`\\)\\]]+)`,
    'g'
  );

  for (const cfg of MODEL_SCAN_CONFIGS) {
    const rows = await fetchModelRows(cfg.model);
    for (const row of rows) {
      for (const field of cfg.fields) {
        const val = row[field];
        const supaCollector = new Map<string, ParsedSupabaseUrl>();
        collectSupabaseUrlsFromValue(val, mediaPublicBaseUrl, supaCollector);
        if (supaCollector.size > 0) {
          remainingSupabaseUrls += supaCollector.size;
          for (const url of supaCollector.keys()) {
            console.warn(
              `[REMAINING SUPABASE URL] ${cfg.model}(${row.id}).${field}: ${url}`
            );
          }
        }

        const serialized =
          typeof val === 'string' ? val : val ? JSON.stringify(val) : '';
        if (serialized) {
          let match: RegExpExecArray | null;
          const regex = new RegExp(localUrlRegex.source, 'g');
          while ((match = regex.exec(serialized)) !== null) {
            const relRaw = match[1];
            try {
              const { decoded } = sanitizeDecodedObjectPath(relRaw);
              const candidateDefault = resolveLocalDiskPath(DEFAULT_BUCKET, decoded);
              const candidateDirect = path.resolve(env.UPLOAD_DIR, decoded);
              const existsDefault =
                fs.existsSync(candidateDefault) &&
                fs.statSync(candidateDefault).size > 0;
              const existsDirect =
                candidateDirect.startsWith(path.resolve(env.UPLOAD_DIR) + path.sep) &&
                fs.existsSync(candidateDirect) &&
                fs.statSync(candidateDirect).size > 0;
              localUrlsChecked++;
              if (!existsDefault && !existsDirect) {
                missingLocalFiles++;
                console.error(
                  `[MISSING LOCAL FILE] ${cfg.model}(${row.id}).${field} -> ${match[0]} (expected ${candidateDefault})`
                );
              }
            } catch (err: any) {
              missingLocalFiles++;
              console.error(
                `[INVALID LOCAL URL] ${cfg.model}(${row.id}).${field} -> ${match[0]}: ${err.message}`
              );
            }
          }
        }
      }
    }
  }

  console.log('\nVerification Summary:');
  console.log(`  Remaining Supabase storage URLs in DB: ${remainingSupabaseUrls}`);
  console.log(`  Local media URLs checked:              ${localUrlsChecked}`);
  console.log(`  Missing/empty local files on disk:     ${missingLocalFiles}`);

  if (remainingSupabaseUrls > 0 || missingLocalFiles > 0) {
    process.exitCode = 1;
  } else {
    console.log('  Status: ALL CHECKS PASSED');
  }
}

async function runRollback(backupFile: string): Promise<void> {
  if (!fs.existsSync(backupFile)) {
    throw new Error(`Backup file not found: ${backupFile}`);
  }

  const raw = await fs.promises.readFile(backupFile, 'utf-8');
  const backup = JSON.parse(raw) as BackupPayload;

  if (!backup || !Array.isArray(backup.changes)) {
    throw new Error('Invalid backup file format.');
  }

  console.log(`=== Rolling Back ${backup.changes.length} DB Row(s) ===`);
  console.log(`Backup createdAt: ${backup.createdAt}`);

  await prisma.$transaction(
    async (tx) => {
      for (const change of backup.changes) {
        await (tx as any)[change.model].update({
          where: { id: change.id },
          data: change.originalData,
        });
      }
    },
    { maxWait: 15000, timeout: 120000 }
  );

  console.log('Rollback completed successfully.');
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.rollbackFile) {
    await runRollback(opts.rollbackFile);
    return;
  }

  const mediaPublicBaseUrl = (
    opts.baseUrl ||
    env.MEDIA_PUBLIC_BASE_URL ||
    '/media'
  ).replace(/\/+$/, '');

  if (opts.verifyOnly) {
    await runVerifyOnly(mediaPublicBaseUrl);
    return;
  }

  console.log('===========================================================');
  console.log(
    `Mode: ${opts.apply ? 'APPLY (Will download files & update DB)' : 'DRY-RUN (Read-only preview)'}`
  );
  console.log(`UPLOAD_DIR:            ${env.UPLOAD_DIR}`);
  console.log(`MEDIA_PUBLIC_BASE_URL: ${mediaPublicBaseUrl}`);
  if (opts.apply && mediaPublicBaseUrl === '/media') {
    console.warn(
      'WARNING: MEDIA_PUBLIC_BASE_URL is not set; using relative "/media". Pass --base-url or set MEDIA_PUBLIC_BASE_URL for absolute URLs.'
    );
  }
  console.log('===========================================================\n');

  // 1. Scan all database models for Supabase Storage URLs
  const discoveredUrls = new Map<string, ParsedSupabaseUrl>();
  const modelRowsCache = new Map<ModelName, any[]>();

  for (const cfg of MODEL_SCAN_CONFIGS) {
    const rows = await fetchModelRows(cfg.model);
    modelRowsCache.set(cfg.model, rows);
    for (const row of rows) {
      for (const field of cfg.fields) {
        collectSupabaseUrlsFromValue(row[field], mediaPublicBaseUrl, discoveredUrls);
      }
    }
  }

  console.log(`Discovered ${discoveredUrls.size} unique Supabase Storage URL(s) in database.`);

  // Optionally also include unreferenced bucket files
  const unreferencedItems: ParsedSupabaseUrl[] = [];
  if (opts.includeUnreferenced && env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    const existingKeys = new Set(
      Array.from(discoveredUrls.values()).map((u) => `${u.bucket}/${u.decodedObjectPath}`)
    );
    const objects = await listAllBucketObjects(DEFAULT_BUCKET);
    for (const objPath of objects) {
      const key = `${DEFAULT_BUCKET}/${objPath}`;
      if (!existingKeys.has(key)) {
        const segments = objPath.split('/').filter(Boolean);
        const supabaseOrigin = env.SUPABASE_URL.replace(/\/+$/, '');
        const encodedObj = segments.map((s) => encodeURIComponent(s)).join('/');
        unreferencedItems.push({
          originalUrl: `${supabaseOrigin}/storage/v1/object/public/${DEFAULT_BUCKET}/${encodedObj}`,
          origin: supabaseOrigin,
          accessType: 'public',
          bucket: DEFAULT_BUCKET,
          rawObjectPath: encodedObj,
          decodedObjectPath: objPath,
          localDiskPath: resolveLocalDiskPath(DEFAULT_BUCKET, objPath),
          newPublicUrl: buildNewPublicUrl(mediaPublicBaseUrl, DEFAULT_BUCKET, segments),
        });
      }
    }
    console.log(
      `Discovered ${unreferencedItems.length} additional unreferenced object(s) in bucket "${DEFAULT_BUCKET}".`
    );
  }

  // Deduplicate downloads by localDiskPath
  const downloadTargets = new Map<string, ParsedSupabaseUrl>();
  for (const item of [...discoveredUrls.values(), ...unreferencedItems]) {
    if (!downloadTargets.has(item.localDiskPath)) {
      downloadTargets.set(item.localDiskPath, item);
    }
  }

  // 2. Download files (or preview in dry-run)
  const downloadedFiles: BackupPayload['downloadedFiles'] = [];
  const failedDownloads: BackupPayload['failedDownloads'] = [];
  const failedOriginalUrls = new Set<string>();

  if (opts.dryRun) {
    for (const item of discoveredUrls.values()) {
      const existsLocally =
        fs.existsSync(item.localDiskPath) && fs.statSync(item.localDiskPath).size > 0;
      console.log(
        `  [DRY-RUN FILE] ${item.bucket}/${item.decodedObjectPath} -> ${item.localDiskPath} (${existsLocally ? 'already on disk' : 'would download'})`
      );
      console.log(`                 URL: ${item.originalUrl} => ${item.newPublicUrl}`);
    }
  } else {
    await runWithConcurrency(
      Array.from(downloadTargets.values()),
      opts.concurrency,
      async (item) => {
        try {
          const res = await downloadFileToLocal(item, opts.overwrite);
          downloadedFiles.push({
            bucket: item.bucket,
            objectPath: item.decodedObjectPath,
            localDiskPath: item.localDiskPath,
            bytes: res.bytes,
            source: res.source,
          });
          console.log(
            `  [OK] ${item.bucket}/${item.decodedObjectPath} (${res.bytes} bytes, ${res.source})`
          );
        } catch (err: any) {
          const reason = err?.message || 'Unknown download error';
          failedDownloads.push({
            originalUrl: item.originalUrl,
            bucket: item.bucket,
            objectPath: item.decodedObjectPath,
            reason,
          });
          failedOriginalUrls.add(item.originalUrl);
          console.error(
            `  [FAIL] ${item.bucket}/${item.decodedObjectPath} (${item.originalUrl}): ${reason}`
          );
        }
      }
    );

    // Mark any URL sharing a failed localDiskPath as failed too
    const failedPaths = new Set(
      failedDownloads.map((f) => `${f.bucket}/${f.objectPath}`)
    );
    for (const item of discoveredUrls.values()) {
      if (failedPaths.has(`${item.bucket}/${item.decodedObjectPath}`)) {
        failedOriginalUrls.add(item.originalUrl);
      }
    }

    if (failedDownloads.length > 0 && !opts.allowPartial) {
      throw new Error(
        `Aborting DB update: ${failedDownloads.length} file download(s) failed. Fix the failures or pass --allow-partial to migrate only successful files.`
      );
    }
  }

  // 3. Build DB replacement map (only for verified/succeeded URLs)
  const replacementMap = new Map<string, string>();
  for (const [origUrl, parsed] of discoveredUrls.entries()) {
    if (!failedOriginalUrls.has(origUrl)) {
      replacementMap.set(origUrl, parsed.newPublicUrl);
    }
  }

  // 4. Compute row-level DB changes
  const rowChanges: RowChange[] = [];
  for (const cfg of MODEL_SCAN_CONFIGS) {
    const rows = modelRowsCache.get(cfg.model) || [];
    for (const row of rows) {
      const originalData: Record<string, any> = {};
      const updatedData: Record<string, any> = {};
      const replacedUrls: Array<{ from: string; to: string }> = [];

      for (const field of cfg.fields) {
        const currentVal = row[field];
        const fieldLog: Array<{ from: string; to: string }> = [];
        const nextVal = replaceUrlsInValue(currentVal, replacementMap, fieldLog);
        if (fieldLog.length > 0) {
          originalData[field] = currentVal;
          updatedData[field] = nextVal;
          replacedUrls.push(...fieldLog);
        }
      }

      if (Object.keys(updatedData).length > 0) {
        rowChanges.push({
          model: cfg.model,
          id: row.id,
          originalData,
          updatedData,
          replacedUrls,
        });
      }
    }
  }

  console.log(`\nDatabase rows needing update: ${rowChanges.length}`);
  for (const change of rowChanges) {
    console.log(
      `  [${change.model}] id=${change.id} fields=[${Object.keys(change.updatedData).join(', ')}] (${change.replacedUrls.length} URL replacement(s))`
    );
  }

  if (opts.dryRun) {
    console.log('\nDry-run complete. No files were written and no database rows were modified.');
    console.log('Run with --apply to execute the migration.');
    return;
  }

  if (rowChanges.length === 0) {
    console.log('\nNo database updates needed.');
    return;
  }

  // 5. Write pre-migration backup file BEFORE mutating DB
  await fs.promises.mkdir(opts.backupDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(opts.backupDir, `media-migration-${timestamp}.json`);
  const backupPayload: BackupPayload = {
    version: 1,
    createdAt: new Date().toISOString(),
    mediaPublicBaseUrl,
    uploadDir: env.UPLOAD_DIR,
    changes: rowChanges,
    downloadedFiles,
    failedDownloads,
  };
  await fs.promises.writeFile(
    backupFile,
    JSON.stringify(backupPayload, null, 2),
    'utf-8'
  );
  console.log(`\nSaved pre-migration backup: ${backupFile}`);

  // 6. Apply all DB updates inside a single atomic transaction
  await prisma.$transaction(
    async (tx) => {
      for (const change of rowChanges) {
        await (tx as any)[change.model].update({
          where: { id: change.id },
          data: change.updatedData,
        });
      }
    },
    { maxWait: 15000, timeout: 120000 }
  );

  console.log(`Successfully updated ${rowChanges.length} database row(s).`);
  console.log(
    `If you ever need to revert, run:\n  npx ts-node scripts/migrate-supabase-media.ts --rollback "${backupFile}"`
  );
}

main()
  .catch((err) => {
    console.error('\nMigration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
