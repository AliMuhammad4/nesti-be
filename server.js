import http from 'http';
import app from './app.js';
import connectDB from './config/db.js';
import logger from './utils/logger.js';
import { initWorkspaceSocket } from './services/realtime/workspaceSocket.js';
import { scheduleMonthlyRewardJob } from './jobs/rewardMonthlyJob.js';
import { scheduleNurtureFollowupJob } from './jobs/nurtureFollowupJob.js';
import { scheduleTrialNoticeJob } from './jobs/trialNoticeJob.js';
import { scheduleStripeReconcileJob } from './jobs/stripeReconcileJob.js';
import { scheduleCalendlyWebhookRetryJob } from './services/calendly/calendlyWebhookQueue.js';
import { startCallMinutesReconciliation } from './services/proChat/callMinutesService.js';
import { startRecordingIngestion } from './services/proChat/recordingIngestionService.js';
import { ensureTranscriptionWorkerRunning, ensureRaviWorkerRunning } from './services/proChat/callTranscriptionDispatchService.js';
import { assertJwtSecretConfigured } from './utils/jwtSecret.js';
import { dedupeCredentialDocuments, grandfatherExistingCredentials } from './services/credentials/credentialMigration.js';
import { resumeMissingAdminLeadInsights } from './services/admin/adminLeadGuideEmailService.js';
import { startEmailOutbox } from './jobs/emailOutboxJob.js';
import { scheduleCampaignJob } from './services/campaign/campaignRunner.js';
import { prepareBulkNurtureIndexes } from './controllers/nurtureBulkController.js';
import { releaseProcessSendLocks } from './services/nurture/nurtureSendLog.js';
import { confirmTwilioTrunk } from './services/proChat/twilioVoiceService.js';
import { ensureDefaultAdmin } from './scripts/ensureDefaultAdmin.js';
import { warmStudioReads } from './controllers/adminCampaign/studioReads.js';
import { startSnapshotRefresh } from './services/admin/adminReadSnapshot.js';
import './models/index.js';

const PORT = process.env.PORT || 5000;

const httpServer = http.createServer(app);

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', { message: reason?.message || String(reason) });
});

async function startServer() {
  assertJwtSecretConfigured();
  await connectDB();
  try {
    const admin = await ensureDefaultAdmin();
    logger.info(admin.created ? 'Default admin account created' : 'Default admin account is ready', {
      email: admin.email,
    });
  } catch (error) {
    logger.warn('Default admin account was not created', { message: error?.message });
  }
  void grandfatherExistingCredentials().catch((error) => {
    logger.warn(`Credential grandfather skipped. ${error?.message || 'migration failed'}`);
  });
  // Runs in the background so a large collection never delays startup.
  void dedupeCredentialDocuments().catch((error) => {
    logger.warn('Credential duplicate cleanup skipped', { message: error?.message });
  });
  await initWorkspaceSocket(httpServer);
  httpServer.listen(PORT, () => {
    logger.info(`Server running on port ${PORT} (HTTP + WebSocket)`);
    void confirmTwilioTrunk()
      .then((line) => (line.includes('not connected') ? logger.warn(line) : logger.info(line)))
      .catch((error) => logger.warn(`LiveKit SIP not connected. Reason: ${error?.message || 'trunk check failed'}`));
    scheduleMonthlyRewardJob();
    scheduleNurtureFollowupJob();
    void prepareBulkNurtureIndexes();
    void releaseProcessSendLocks();
    startEmailOutbox();
    scheduleCampaignJob();
    void warmStudioReads();
    void startSnapshotRefresh().catch((error) => {
      logger.warn('Admin read snapshot startup skipped', { message: error?.message });
    });
    scheduleTrialNoticeJob();
    scheduleStripeReconcileJob();
    scheduleCalendlyWebhookRetryJob();
    void resumeMissingAdminLeadInsights().catch((error) => {
      logger.warn('Missing admin lead insights were not resumed', { message: error?.message });
    });
    startCallMinutesReconciliation();
    startRecordingIngestion();
    void ensureTranscriptionWorkerRunning().catch((error) => {
      logger.warn('Transcription worker did not start with the API server', {
        message: error?.message,
      });
    });
    void ensureRaviWorkerRunning().catch((error) => {
      logger.warn('Ravi worker did not start with the API server', {
        message: error?.message,
      });
    });
  });
}


startServer().catch((error) => {
  logger.error('Server startup failed', { message: error?.message });
  process.exit(1);
});
