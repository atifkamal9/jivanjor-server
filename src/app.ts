import express from 'express';
import { errorHandler } from './middleware/errorHandler';
import {
  apiCorsMiddleware,
  apiSecurityAndCacheMiddleware,
} from './middleware/securityHeaders';
import { createMediaStaticRouter } from './middleware/mediaStatic';
import { UploadService } from './services/upload.service';
import { AppError, HttpCode } from './utils/errors';

// Import routers
import authRouter from './routes/auth.routes';
import categoryRouter from './routes/category.routes';
import materialRouter from './routes/material.routes';
import productRouter from './routes/product.routes';
import useCaseRouter from './routes/useCase.routes';
import issueRouter from './routes/issue.routes';
import blogRouter from './routes/blog.routes';
import seoRouter from './routes/seo.routes';
import templateRouter from './routes/template.routes';
import pageRouter from './routes/page.routes';
import uploadRouter from './routes/upload.routes';
import menuRouter from './routes/menu.routes';
import settingRouter from './routes/setting.routes';
import userRouter from './routes/user.routes';
import formRouter from './modules/forms/form.routes';
import adminCrmSyncRouter from './modules/admin/crm-sync/crm-sync.routes';
import pincodeRouter from './routes/pincode.routes';

const app = express();

// Trust reverse-proxy headers (X-Forwarded-Proto, X-Forwarded-Host, X-Forwarded-For)
app.set('trust proxy', 1);

// Global Middlewares
app.disable('x-powered-by');

// Serve locally stored media files with dedicated caching & CORP headers
const mediaStaticRouter = createMediaStaticRouter();
app.use('/media', mediaStaticRouter);
app.use('/api/media', mediaStaticRouter);

app.use(apiSecurityAndCacheMiddleware);
app.use(apiCorsMiddleware);
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Health Check API
app.get('/api/health', async (_req, res) => {
  const storage = await UploadService.checkLocalStorageHealth();
  const statusCode = storage.writable ? 200 : 503;
  res.status(statusCode).json({
    status: storage.writable ? 'success' : 'error',
    message: storage.writable
      ? 'Jivanjor Backend is healthy and running'
      : 'Jivanjor Backend storage directory is not writable',
    storage,
    timestamp: new Date().toISOString(),
  });
});

// Register API Routes
app.use('/api/auth', authRouter);
app.use('/api/categories', categoryRouter);
app.use('/api/materials', materialRouter);
app.use('/api/products', productRouter);
app.use('/api/use-cases', useCaseRouter);
app.use('/api/issues', issueRouter);
app.use('/api/blogs', blogRouter);
app.use('/api/seo', seoRouter);
app.use('/api/templates', templateRouter);
app.use('/api/pages', pageRouter);
app.use('/api/upload', uploadRouter);
app.use('/api/menus', menuRouter);
app.use('/api/settings', settingRouter);
app.use('/api/users', userRouter);
app.use('/api/forms', formRouter);
app.use('/api/admin/form-submissions', adminCrmSyncRouter);
app.use('/api/pincodes', pincodeRouter);




// Fallback for unhandled routes
app.all('*', (req, _res, next) => {
  next(new AppError(`Route ${req.originalUrl} not found on this server.`, HttpCode.NOT_FOUND));
});

// Global Error Handling Middleware
app.use(errorHandler);

export default app;
