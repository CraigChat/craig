import './util/env.js';

import { assertTokenEncryptionKeys, db } from '@craig/db';
import { startMetricsServer } from '@craig/metrics';
import type { DriveOptions } from '@craig/types';
import type {
  ContainerType,
  CreateJobOptions,
  FormatType,
  KitchenHealthResponse,
  KitchenJobsResponse,
  KitchenStatsResponse
} from '@craig/types/kitchen';
import fastify from 'fastify';
import path from 'path';

import JobManager from './jobs/manager.js';
import { boxPreflight } from './jobs/upload/box.js';
import { dropboxPreflight } from './jobs/upload/dropbox.js';
import { googlePreflight } from './jobs/upload/google.js';
import { onedrivePreflight } from './jobs/upload/onedrive.js';
import { BOX_CLIENT_ID, DROPBOX_CLIENT_ID, GOOGLE_CLIENT_ID, MICROSOFT_CLIENT_ID, REC_DIRECTORY } from './util/config.js';
import { installLifecycleLogging, logEmergency, logLifecycle } from './util/lifecycle.js';
import logger from './util/logger.js';
import { registerWithManager, uploadCount } from './util/metrics.js';
import { getDuration, getNotes } from './util/process.js';
import { getRecordingUsers } from './util/recording.js';

const debug = process.env.NODE_ENV !== 'production';
const app = fastify({
  logger: debug,
  routerOptions: {
    ignoreTrailingSlash: true
  }
});
const jobManager = new JobManager();
installLifecycleLogging(jobManager);

app.get('/health', async (req, reply) => {
  return reply.status(200).send({ responseTime: reply.elapsedTime } as KitchenHealthResponse);
});

app.get('/stats', async (req, reply) => {
  return reply.status(200).send({
    allowNewJobs: jobManager.allowNewJobs,
    jobCount: {
      finishedJobs: Array.from(jobManager.jobs.values()).filter((job) => job.status === 'complete').length,
      runningJobs: Array.from(jobManager.jobs.values()).filter((job) => job.status === 'running').length,
      total: jobManager.jobs.size
    }
  } as KitchenStatsResponse);
});

app.post('/settings', async (req, reply) => {
  const body = req.body as any;
  if (typeof body !== 'object') return reply.status(400).send({ error: 'Invalid body' });

  if ('allowNewJobs' in body && typeof body.allowNewJobs === 'boolean') jobManager.allowNewJobs = body.allowNewJobs;

  return reply.status(200).send({
    allowNewJobs: jobManager.allowNewJobs
  });
});

app.get('/jobs', async (req, reply) => {
  return reply.status(200).send({ jobs: Array.from(jobManager.jobs.values()).map((j) => j.toJSON()) } as KitchenJobsResponse);
});

app.get<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
  const job = jobManager.jobs.get(req.params.id);
  if (!job) return reply.status(400).send({ error: 'Job not found' });

  return reply.status(200).send(job);
});

app.post<{ Params: { id: string } }>('/jobs/:id/cancel', async (req, reply) => {
  const job = jobManager.jobs.get(req.params.id);
  if (!job) return reply.status(400).send({ error: 'Job not found' });

  const body = req.body as any;
  const reason =
    typeof body === 'string' ? body : typeof body === 'object' && 'reason' in body && typeof body.reason === 'string' ? body.reason : undefined;

  if (job.status === 'running') job.cancel(reason);

  return reply.status(200).send(job);
});

app.delete<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
  const job = jobManager.jobs.get(req.params.id);
  if (!job) return reply.status(400).send({ error: 'Job not found' });
  const success = await jobManager.deleteJob(job.id);
  if (!success) return reply.status(400).send({ error: 'Job not found' });

  return reply.status(200).send(job);
});

app.post('/jobs', async (req, reply) => {
  const opts: CreateJobOptions = req.body as any;

  // Check options
  if (typeof opts !== 'object') return reply.status(400).send({ error: 'Invalid options' });

  // Check job type
  if (!['recording', 'avatars', 'transcription'].includes(opts.jobType)) return reply.status(400).send({ error: 'Invalid job type' });

  // Check recording ID
  if (typeof opts.id !== 'string' || opts.id.includes('/') || opts.id.includes('\\') || opts.id.includes('.'))
    return reply.status(400).send({ error: 'Invalid recording ID' });
  if (!(await jobManager.recordingExists(opts.id))) return reply.status(404).send({ error: 'Non-existant recording' });

  try {
    const job = jobManager.createJob(opts);
    await job.queue();
    return reply.status(200).send(job);
  } catch (e) {
    return reply.status(400).send({ error: (e as Error).message });
  }
});

app.get<{ Params: { id: string } }>('/recordings/:id', async (req, reply) => {
  return reply.status(200).send({
    jobs: Array.from(jobManager.jobs.values())
      .filter((job) => job.recordingId === req.params.id)
      .map((job) => job.toJSON())
  } as KitchenJobsResponse);
});

app.get<{ Params: { id: string } }>('/recordings/:id/duration', async (req, reply) => {
  const { id } = req.params;

  // Check recording ID
  if (typeof id !== 'string' || id.includes('/') || id.includes('\\') || id.includes('.'))
    return reply.status(400).send({ error: 'Invalid recording ID' });
  if (!(await jobManager.recordingExists(id))) return reply.status(404).send({ error: 'Non-existant recording' });

  try {
    const recFileBase = path.join(REC_DIRECTORY, `${id}.ogg`);
    const duration = await getDuration({ recFileBase });
    return reply.status(200).send({ ok: true, duration: parseFloat(duration) });
  } catch (e) {
    return reply.status(500).send({ ok: false });
  }
});

app.get<{ Params: { id: string } }>('/recordings/:id/notes', async (req, reply) => {
  const { id } = req.params;

  // Check recording ID
  if (typeof id !== 'string' || id.includes('/') || id.includes('\\') || id.includes('.'))
    return reply.status(400).send({ error: 'Invalid recording ID' });
  if (!(await jobManager.recordingExists(id))) return reply.status(404).send({ error: 'Non-existant recording' });

  try {
    const recFileBase = path.join(REC_DIRECTORY, `${id}.ogg`);
    const notes = await getNotes({ recFileBase });
    return reply.status(200).send({ ok: true, notes });
  } catch (e) {
    return reply.status(500).send({ ok: false });
  }
});

app.post<{ Params: { id: string; userId: string }; Querystring: { locale?: string } }>('/recordings/:id/upload/:userId', async (req, reply) => {
  const { id, userId } = req.params;
  const locale = typeof req.query.locale === 'string' && req.query.locale.trim() ? req.query.locale : 'en';

  let driveService: string | undefined = undefined;
  function send(status: number, payload?: unknown) {
    uploadCount.inc({ service: driveService, status });
    return reply.status(status).send(payload);
  }

  // Check recording ID
  if (typeof id !== 'string' || id.includes('/') || id.includes('\\') || id.includes('.')) return send(400, { error: 'Invalid recording ID' });
  if (!(await jobManager.recordingExists(id))) return send(404, { error: 'Non-existant recording' });

  // Check user ID
  if (typeof userId !== 'string' || !/^\d+$/.test(userId)) return send(400, { error: 'Invalid user ID' });

  // Check if job already exists
  if (
    Array.from(jobManager.jobs.values()).find(
      (job) => job.recordingId === id && job.from === 'upload' && (job.status === 'running' || job.status === 'queued')
    )
  )
    return send(400, { error: 'Recording already being uploaded' });

  const user = await db
    .selectFrom('User')
    .select(['rewardTier', 'driveEnabled', 'driveService', 'driveFormat', 'driveContainer', 'driveOptions'])
    .where('id', '=', userId)
    .executeTakeFirst();
  driveService = user?.driveService;
  if (!user) return send(204); // Not found
  if (user.rewardTier === 0) return send(204); // Not allowed
  if (!user.driveEnabled) return send(204); // Not enabled
  if (user.rewardTier !== -1 && user.rewardTier < 20 && user.driveContainer === 'mix') return send(204); // Mix unavailable with current tier

  const postTaskOptions: CreateJobOptions['postTaskOptions'] = { userId, locale };
  switch (user.driveService) {
    case 'google': {
      const result = await googlePreflight(userId);
      if (!result) {
        logger.info(`Failed google upload preflight on recording ${id} for user ${userId}`);
        return send(400, { error: 'auth_invalidated' });
      }
      postTaskOptions.uploadFolderId = result.folderId;
      break;
    }
    case 'onedrive': {
      if (!(await onedrivePreflight(userId))) {
        logger.info(`Failed onedrive upload preflight on recording ${id} for user ${userId}`);
        return send(400, { error: 'auth_invalidated' });
      }
      break;
    }
    case 'dropbox': {
      if (!(await dropboxPreflight(userId))) {
        logger.info(`Failed dropbox upload preflight on recording ${id} for user ${userId}`);
        return send(400, { error: 'auth_invalidated' });
      }
      break;
    }
    case 'box': {
      const result = await boxPreflight(userId);
      if (!result) {
        logger.info(`Failed box upload preflight on recording ${id} for user ${userId}`);
        return send(400, { error: 'auth_invalidated' });
      }
      postTaskOptions.uploadFolderId = result.folderId;
      break;
    }
    default:
      return send(204); // unhandled service
  }

  const format: FormatType = (user.driveFormat as FormatType) || 'flac';
  const container: ContainerType = (user.driveContainer as ContainerType) || 'zip';
  const driveOptions: DriveOptions = (user.driveOptions as DriveOptions) ?? {};

  try {
    logger.info(`Creating upload on recording ${id} for user ${userId}`);

    const jobOptions: CreateJobOptions['options'] = {
      format,
      container
    };

    if (driveOptions?.excludeBots) {
      // Load recording users to determine which tracks are bots
      const recFileBase = path.join(REC_DIRECTORY, `${id}.ogg`);
      const users = await getRecordingUsers(recFileBase, false).catch(() => null);
      if (users) {
        const botTracks = users.filter((u) => u.bot).map((u) => u.track);
        if (botTracks.length > 0 && botTracks.length < users.length) jobOptions.ignoreTracks = botTracks;
        else if (botTracks.length === users.length)
          // all tracks are bots
          return send(204);
      }
    }

    if (driveOptions?.includeTranscription && (user.rewardTier === -1 || user.rewardTier >= 30) && container !== 'mix') {
      jobOptions.includeTranscription = driveOptions.includeTranscription;
    }

    if (driveOptions?.includeSoundboard) jobOptions.soundboard = true;

    const job = jobManager.createJob({
      jobType: 'recording',
      id,
      from: 'upload',
      postTask: 'upload',
      postTaskOptions,
      tags: { queueBypass: true },
      options: jobOptions
    });
    await job.run();
    return send(200, job);
  } catch (e) {
    return send(500, { error: (e as Error).message });
  }
});

const start = async () => {
  try {
    if (GOOGLE_CLIENT_ID || MICROSOFT_CLIENT_ID || DROPBOX_CLIENT_ID || BOX_CLIENT_ID) assertTokenEncryptionKeys();

    const address = await app.listen({
      port: process.env.PORT ? parseInt(process.env.PORT) : 9000,
      host: process.env.HOST || 'localhost'
    });

    logger.info(`Serving at ${address} (${process.env.NODE_ENV})`);
    await jobManager.init();
    registerWithManager(jobManager);
    startMetricsServer(logger);
    if (process.send && process.env.pm_id !== undefined) process.send('ready');
  } catch (err) {
    logEmergency('startup_failed', { error: String(err), stack: err instanceof Error ? err.stack : undefined });
    process.exit(1);
  }
};

void start();

let shuttingDown = false;
async function shutdown(signal: string) {
  logLifecycle('signal_received', { signal, queue: jobManager.getDiagnostics() });
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await jobManager.onShutdown();
    logEmergency('shutdown_finished', { signal });
    process.exit(0);
  } catch (error) {
    logEmergency('shutdown_failed', { signal, error: String(error), stack: error instanceof Error ? error.stack : undefined });
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
