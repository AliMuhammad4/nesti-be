import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import cors from 'cors';
import { Resend } from 'resend';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import morgan from 'morgan';
import logger from './utils/logger.js';
import { planQuotaErrorResponse } from './services/billing/planQuota.js';
import authRoutes from './routes/authRoutes.js';
import { protect, ensureAdmin } from './middleware/authMiddleware.js';
import { authUserLimiter } from './middleware/rateLimit.js';
import embedRoutes from './routes/embedRoutes.js';
import chatRoutes from './routes/chatRoutes.js';
import referralRoutes from './routes/referralRoutes.js';
import inviteRoutes from './routes/inviteRoutes.js';
import leadRoutes from './routes/leadRoutes.js';
import supportRequestRoutes from './routes/supportRequestRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import aiRoutes from './routes/aiRoutes.js';
import billingRoutes from './routes/billingRoutes.js';
import featuredRoutes from './routes/featuredRoutes.js';
import clientRoutes from './routes/clientRoutes.js';
import professionalRoutes from './routes/professionalRoutes.js';
import calendarRoutes from './routes/calendarRoutes.js';
import webhookRoutes from './routes/webhookRoutes.js';
import stripeWebhookRoutes from './routes/stripeWebhookRoutes.js';
import calendlyWebhookRoutes from './routes/calendlyWebhookRoutes.js';
import resendWebhookRoutes from './routes/resendWebhookRoutes.js';
import propertyMatchScoringRoutes from './routes/agent/propertyMatchScoringRoutes.js';
import propertyRoutes from './routes/propertyRoutes.js';
import proChatRoutes from './routes/proChatRoutes.js';
import publicProfileRoutes from './routes/publicProfileRoutes.js';
import professionalDashboardRoutes from './routes/professionalDashboardRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import { configureR2 } from './services/media/r2Client.js';

configureR2();

const app = express();
const morganFormat = process.env.NODE_ENV === "production" ? "combined" : "dev";
app.use(
  morgan(morganFormat, {
    stream: {
      write: (message) => logger.info(message.trim()),
    },
  })
);
const corsOptions = {
  origin: true,
  methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
  optionsSuccessStatus: 204,
  maxAge: 60 * 60 * 24,
};
app.use(cors(corsOptions));
app.use(
  '/api/billing/stripe/webhook',
  express.raw({ type: 'application/json' }),
  stripeWebhookRoutes
);

app.use(
  '/api/webhooks/calendly',
  express.raw({ type: 'application/json' }),
  calendlyWebhookRoutes
);

app.use(
  '/api/webhooks/resend',
  express.raw({ type: 'application/json' }),
  resendWebhookRoutes
);

app.use('/api/webhooks/twilio', express.urlencoded({ extended: false }), (_req, res) => {
  res.status(410).json({ success: false, message: 'The old Twilio voice webhook is turned off.' });
});

app.use(express.json());

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});
app.get('/mortgage-broker', (req, res) => {
  res.sendFile(path.join(__dirname, 'mortgage-broker.html'));
});
app.get('/lawyer', (req, res) => {
  res.sendFile(path.join(__dirname, 'lawyer.html'));
});

// Email delivery check for admins only: answers ok / not ok, with no addresses or provider errors.
app.get('/api/health/smtp', protect, ensureAdmin, authUserLimiter, async (req, res) => {
  try {
    if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) {
      return res.status(503).json({ success: false, message: 'Email is not configured' });
    }

    const resend = new Resend(process.env.RESEND_API_KEY);
    const { data, error } = await resend.domains.list();
    if (error) {
      throw new Error(error.message || 'Resend API check failed');
    }

    const fromDomain = String(process.env.RESEND_FROM_EMAIL).split('@')[1] || '';
    const domainVerified = (data?.data || []).some(
      (domain) => domain.name === fromDomain && domain.status === 'verified',
    );

    return res.json({ success: true, fromDomainVerified: domainVerified });
  } catch (error) {
    logger.error(`Resend health check failed: ${error.message}`);
    return res.status(503).json({ success: false, message: 'Email check failed' });
  }
});

// Routes
app.use('/auth', authRoutes);
app.use('/api/embed', embedRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/referrals', referralRoutes);
app.use('/api/invites', inviteRoutes);
app.use('/api/leads', leadRoutes);
app.use('/api/support-requests', supportRequestRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/billing', billingRoutes);
app.use('/api/featured', featuredRoutes);
app.use('/api/client', clientRoutes);
app.use('/api/professionals', professionalRoutes);
app.use('/api/properties', propertyRoutes);
app.use('/api/property-match-scoring', propertyMatchScoringRoutes);
app.use('/api/calendar', calendarRoutes);
app.use('/api/pro-chat', proChatRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/public', publicProfileRoutes);
app.use('/api/professional-dashboard', professionalDashboardRoutes);
app.use('/api/admin', adminRoutes);
app.use((err, req, res, next) => {
  if (err?.code === 'PLAN_LIMIT_REACHED') {
    const payload = planQuotaErrorResponse(err);
    if (payload) return res.status(403).json(payload);
  }
  const declared = Number(err?.status ?? err?.statusCode);
  const status = Number.isInteger(declared) && declared >= 400 && declared < 600 ? declared : 500;
  logger.error(`${status} - ${err?.message} - ${req.originalUrl} - ${req.method} - ${req.ip}`);
  logger.error(err?.stack);
  // Body parser errors (bad JSON, too large) carry a `type` like "entity.parse.failed".
  const bodyError = typeof err?.type === 'string' && err.type.startsWith('entity.');
  let message;
  let code;
  if (bodyError) {
    message = status === 413 ? 'This request is too large.' : 'Invalid request body.';
    code = 'INVALID_BODY';
  } else if (status === 502 || status === 503 || status === 504) {
    message = 'This service is temporarily unavailable. Please try again in a moment.';
    code = 'SERVICE_UNAVAILABLE';
  } else if (status >= 500) {
    // Unexpected errors (database, library) are logged above and shown as a neutral message.
    message = 'Something went wrong on our side. Please try again in a moment.';
    code = 'SERVER_ERROR';
  } else {
    // Errors raised on purpose with a 4xx status keep their message.
    message = err?.message || 'Request failed';
  }
  res.status(status).json({ success: false, message, ...(code ? { code } : {}) });
});

export default app;
