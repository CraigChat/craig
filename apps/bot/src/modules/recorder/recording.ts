import { convertToTimemark, UserExtraType, WebappOpCloseReason } from '@craig/common';
import { db } from '@craig/db';
import DiscordJsOpus from '@discordjs/opus';
import type Dysnomia from '@projectdysnomia/dysnomia';
import { DiscordRESTError } from '@projectdysnomia/dysnomia';
import type { DAVESession } from '@snazzah/davey';
import { stripIndents } from 'common-tags';
import { access, writeFile } from 'fs/promises';
import { customAlphabet, nanoid } from 'nanoid';
import path from 'path';
import { ButtonStyle, ComponentType, EditMessageOptions, MenuActionItemStyle, MessageFlags, SeparatorSpacingSize } from 'slash-create';

import type { CraigBot } from '../../bot.js';
import type { TFunction } from '../../i18n.js';
import { getCraigStatus, getSelfMember, ParsedRewards, wait } from '../../util.js';
import type RecorderModule from './index.js';
import { WebappClient } from './webapp.js';
import RecordingWriter from './writer.js';

const opus = new DiscordJsOpus.OpusEncoder(48000, 2);
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const recNanoid = customAlphabet(alphabet, 12);
const recIndicator = / *!?\[RECORDING\] */;

export const NOTE_TRACK_NUMBER = 65536;
const MAX_SOUNDBOARD_EVENTS = 10000;
const USER_HARD_LIMIT = 10000;
const MAX_ACTIVITY_LOGS = 15;
const MAX_LATENCY_WARNING = 500;
const opusSilenceFrame = Buffer.from([0xf8, 0xff, 0xfe]);
const ENCRYPTION_RECOVERY_STOP_THRESHOLD = 5;
const WS_OPEN = 1;

// Only pass through Node-style error codes (e.g. ENOTFOUND), HTTP statuses and WebSocket close codes to keep metric label cardinality bounded
function getErrorCode(err: unknown) {
  const code = (err as any)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9_]{1,40}$/.test(code)) return code;

  const message = (err as any)?.message;
  if (typeof message !== 'string') return 'unknown';

  // e.g. "Unexpected server response: 522" from ws during the handshake
  const httpStatus = message.match(/^Unexpected server response: (\d{3})\b/);
  if (httpStatus) return `HTTP_${httpStatus[1]}`;

  // e.g. "1006: " from a voice websocket close
  const closeCode = message.match(/^(\d{4}):/);
  if (closeCode) return `WS_${closeCode[1]}`;

  return 'unknown';
}
const BAD_MESSAGE_CODES = [
  404,
  10003, // Unknown channel
  10008, //	Unknown message
  20009, // Explicit content cannot be sent to the desired recipient(s)
  40004, // Send messages has been temporarily disabled
  50001, // Missing access
  50005, // Cannot edit a message authored by another user
  50006, // Cannot send an empty message
  50008, // Cannot send messages in a non-text channel
  50013, // You lack permissions to perform that action
  50014, // Invalid authentication token provided
  50021 // Cannot execute action on a system message
];

export enum RecordingState {
  IDLE,
  CONNECTING,
  RECONNECTING,
  RECORDING,
  ERROR,
  ENDED
}

export enum WarningState {
  DEAFENED,
  MOVED,
  SILENT
}

export interface RecordingUser {
  id: string;
  username: string;
  discriminator: string;
  globalName?: string | null;
  bot: boolean;
  avatar?: string;
  avatarUrl?: string;
  unknown: boolean;
  track: number;
  packet: number;
}

export interface Chunk {
  data: Buffer;
  timestamp: number;
  time: number;
}

export interface RecordingStartOptions {
  webapp?: boolean;
  includeBots?: boolean;
}

export default class Recording {
  recorder: RecorderModule;
  id = recNanoid();
  accessKey = nanoid(6);
  deleteKey = nanoid(6);
  ennuiKey = nanoid(6);
  channel: Dysnomia.StageChannel | Dysnomia.VoiceChannel;
  user: Dysnomia.User;
  t: TFunction;
  locale: string;
  active = false;
  started = false;
  closing = false;
  autorecorded = false;
  state: RecordingState = RecordingState.IDLE;
  warningState: WarningState | null = null;
  stateDescription?: string;
  connection: Dysnomia.VoiceConnection | null = null;
  receiver: Dysnomia.VoiceDataStream | null = null;
  webapp?: WebappClient;

  messageChannelID: string | null = null;
  messageID: string | null = null;
  startTime: [number, number] | null = null;
  startedAt: Date | null = null;
  createdAt = new Date();
  logs: string[] = [];
  lastMessageError: Error | null = null;
  rewards: ParsedRewards | null = null;
  options?: RecordingStartOptions;
  voiceVersion?: string;
  rtcWorkerVersion?: string;

  users: { [key: string]: RecordingUser } = {};
  userPackets: { [key: string]: Chunk[] } = {};
  usersWarned = new Set<string>();
  usersIgnored = new Set<string>();
  usersFetching = new Set<string>();
  /** Ignored SSRCs last sent to the voice server this session */
  #sentIgnoredSSRCs = new Set<number>();
  trackNo = 1;
  notePacketNo = 0;
  soundboardEventCount = 0;
  bytesWritten = 0;
  hardLimitHit = false;
  writer: RecordingWriter | null = null;

  timeout: any;
  usageInterval: any;
  sizeLimit = 0;
  lastSize = 0;
  usedMinutes = 0;
  unusedMinutes = 0;
  latency: number | null = null;
  silenceWarned = false;
  maintenceWarned = false;
  latencyWarned = false;
  zeroPacketWarned = false;
  encryptionRecoveryAttempts = 0;
  encryptionStopIssued = false;

  constructor(
    recorder: RecorderModule,
    channel: Dysnomia.StageChannel | Dysnomia.VoiceChannel,
    user: Dysnomia.User,
    t: TFunction,
    locale: string,
    auto = false
  ) {
    this.recorder = recorder;
    this.channel = channel;
    this.user = user;
    this.t = t;
    this.locale = locale;
    this.autorecorded = auto;
    this.sizeLimit = this.recorder.client.config.craig.sizeLimit;
  }

  async sanityCheckIdClashing() {
    // Realistically, this should never happen, but just in case
    if (await db.selectFrom('Recording').select('id').where('id', '=', this.id).executeTakeFirst()) {
      this.id = recNanoid();
      await this.sanityCheckIdClashing();
    }
  }

  async sendWarning(text: string, pushToActivity = true) {
    if (pushToActivity) this.pushToActivity(`⚠️ ${text}`);

    if (this.messageChannelID && this.messageID) {
      const okay = await this.recorder.client.bot
        .createMessage(this.messageChannelID, {
          messageReference: {
            channelID: this.messageChannelID,
            messageID: this.messageID
          },
          content: `⚠️ <@${this.user.id}>: ${text}`,
          allowedMentions: {
            users: [this.user.id],
            roles: false,
            everyone: false
          }
        })
        .then(() => true)
        .catch(() => false);

      if (okay) return;
    }

    const dmChannel = await this.user.getDMChannel().catch(() => null);
    if (dmChannel) await dmChannel.createMessage(`⚠️ \`${this.id}\`: ${text}`).catch(() => null);
  }

  async start(parsedRewards: ParsedRewards, options: RecordingStartOptions = {}) {
    await this.sanityCheckIdClashing();

    this.recorder.logger.info(`Starting recording ${this.id} by ${this.user.username}#${this.user.discriminator} (${this.user.id})`);
    this.state = RecordingState.CONNECTING;

    try {
      await this.connect();
    } catch (e) {
      this.recorder.traceVoiceTimeout(this.connection);
      this.recorder.metrics.onRecordingError('connect_failed', getErrorCode(e));
      this.recorder.logger.error(
        `Failed to connect to ${this.channel.name} (${this.channel.id}) in ${this.channel.guild.name} (${this.channel.guild.id}) by ${this.user.username}#${this.user.discriminator} (${this.user.id})`,
        e
      );
      this.state = RecordingState.ERROR;
      this.stateDescription = this.t('recording.failed_to_connect');
      await this.stop(true);
      await this.pushToActivity(this.t('recording.panel.connect_fail'));

      // If the last message update errored & we can still use the message, retry once
      if (this.lastMessageError && this.messageID) await this.updateMessage();
      return;
    }

    this.startTime = process.hrtime();
    this.startedAt = new Date();

    const fileBase = path.join(this.recorder.recordingPath, `${this.id}.ogg`);
    const { tier, rewards } = parsedRewards;
    this.rewards = { tier, rewards };
    this.options = options;
    if (rewards.sizeLimitMult) this.sizeLimit *= rewards.sizeLimitMult;
    await writeFile(
      fileBase + '.info',
      JSON.stringify({
        format: 1,
        key: this.accessKey,
        delete: this.deleteKey,
        guild: this.channel.guild.name,
        autorecorded: this.autorecorded,
        guildExtra: {
          name: this.channel.guild.name,
          id: this.channel.guild.id,
          icon: this.channel.guild.dynamicIconURL('png', 256)
        },
        channel: this.channel.name,
        channelExtra: {
          name: this.channel.name,
          id: this.channel.id,
          type: this.channel.type
        },
        requester: this.user.discriminator === '0' ? this.user.username : this.user.username + '#' + this.user.discriminator,
        requesterExtra: {
          username: this.user.username,
          globalName: this.user.globalName,
          discriminator: this.user.discriminator,
          avatar: this.user.dynamicAvatarURL('png', 256)
        },
        requesterId: this.user.id,
        clientId: this.recorder.client.bot.user.id,
        startTime: this.startedAt.toISOString(),
        expiresAfter: rewards.downloadExpiryHours,
        features: rewards.features.reduce((acc, cur) => ({ ...acc, [cur]: true }), {} as { [key: string]: boolean })
      }),
      { encoding: 'utf8' }
    );
    this.writer = new RecordingWriter(this, fileBase);
    this.writeToLog(`Connected to channel ${this.connection?.channelID} at ${this.connection?.endpoint}`);

    this.timeout = setTimeout(
      async () => {
        if (this.state !== RecordingState.RECORDING) return;
        this.writeToLog('Timeout reached, stopping recording');
        const timeLimitReached = this.t('recording.time_limit_reached', { hours: rewards.recordHours });
        this.stateDescription = `⚠️ ${timeLimitReached}`;
        this.sendWarning(timeLimitReached, false);
        await this.stop();
      },
      rewards.recordHours * 60 * 60 * 1000
    );

    this.usageInterval = setInterval(async () => {
      if (this.state !== RecordingState.RECORDING) return;
      if (this.bytesWritten !== this.lastSize) {
        this.lastSize = this.bytesWritten;
        this.usedMinutes++;
        this.unusedMinutes = 0;
        return;
      }

      this.unusedMinutes++;
      if (this.usedMinutes === 0) {
        this.stateDescription = `⚠️ ${this.t('recording.panel.no_audio')}`;
        this.sendWarning(this.t('recording.no_audio_stop'), false);
        await this.stop();
      } else if (this.unusedMinutes === 5 && !this.silenceWarned) {
        this.silenceWarned = true;
        this.sendWarning(this.t('recording.no_audio_warn'));
      }
    }, 60000);

    this.active = true;
    this.started = true;
    await this.playNowRecording();
    this.updateMessage();

    await db
      .insertInto('Recording')
      .values({
        id: this.id,
        accessKey: this.accessKey,
        deleteKey: this.deleteKey,
        userId: this.user.id,
        channelId: this.channel.id,
        guildId: this.channel.guild.id,
        clientId: this.recorder.client.bot.user.id,
        shardId: (this.recorder.client as unknown as CraigBot).shard!.id ?? -1,
        rewardTier: tier,
        autorecorded: this.autorecorded,
        expiresAt: new Date(this.startedAt.valueOf() + rewards.downloadExpiryHours * 60 * 60 * 1000),
        createdAt: this.startedAt
      })
      .execute();

    if (options?.webapp && this.recorder.client.config.craig.webapp.on) this.webapp = new WebappClient(this, parsedRewards);

    this.recorder.metrics.onRecordingStart(this.autorecorded);
    this.#logCraigStatus();
  }

  async #logCraigStatus() {
    const [incident, ...otherIncidents] = await getCraigStatus();
    if (!incident) return;

    const additionalCount = otherIncidents.length ? ` (+${otherIncidents.length})` : '';
    const startedAt = Date.parse(incident.startedAt);
    const upcoming = incident.status === 'maintenance' && startedAt > Date.now();
    const label =
      incident.status !== 'maintenance'
        ? this.t('recording.panel.ongoing_incident')
        : upcoming
          ? this.t('recording.panel.upcoming_maintenance')
          : this.t('recording.panel.ongoing_maintenance');
    const timestamp = upcoming ? ` <t:${Math.floor(startedAt / 1000)}:R>` : '';
    await this.pushToActivity(`🚧 ${label}: [${incident.title}](https://status.craig.chat/incidents/${incident.id})${additionalCount}${timestamp}`);
  }

  async stop(internal = false, userID?: string) {
    clearTimeout(this.timeout);
    clearInterval(this.usageInterval);
    this.active = false;
    const recordingTag = `${this.id} by ${this.user.username}#${this.user.discriminator} (${this.user.id})`;
    this.recorder.logger.info(`Stopping recording ${recordingTag}${internal ? ' internally' : ''}${userID ? ` by ${userID}` : ''}`);

    // End this recording visually and leave
    try {
      if (!internal) {
        this.state = RecordingState.ENDED;
        if (userID) this.pushToActivity(this.t('recording.panel.stopped', { user: `<@${userID}>` }));
        else this.updateMessage();
      }

      this.channel.leave();
    } catch (e) {
      this.recorder.logger.error(`Failed to update message while stopping recording ${recordingTag}`, e);
    }

    // Flush packets
    for (const userID in this.userPackets) {
      const user = this.users[userID];
      if (!user) continue;
      try {
        this.flush(user, this.userPackets[userID].length);
      } catch (e) {
        this.recorder.logger.error(`Failed to flush packets for user ${userID} while stopping recording ${recordingTag}`, e);
      }
    }

    // Close the output files and connection
    this.closing = true;
    try {
      this.webapp?.close(WebappOpCloseReason.RECORDING_ENDED);
    } catch (e) {
      this.recorder.logger.error(`Failed to close webapp connection while stopping recording ${recordingTag}`, e);
    }
    await wait(200);
    try {
      await this.writer?.end();
    } catch (e) {
      this.recorder.logger.error(`Failed to close files while stopping recording ${recordingTag}`, e);
    }

    this.recorder.recordings.delete(this.channel.guild.id);

    // Update DB
    if (this.rewards && this.startedAt && this.started)
      await db
        .insertInto('Recording')
        .values({
          id: this.id,
          accessKey: this.accessKey,
          deleteKey: this.deleteKey,
          userId: this.user.id,
          channelId: this.channel.id,
          guildId: this.channel.guild.id,
          clientId: this.recorder.client.bot.user.id,
          shardId: (this.recorder.client as unknown as CraigBot).shard!.id ?? -1,
          rewardTier: this.rewards.tier,
          autorecorded: this.autorecorded,
          expiresAt: new Date(this.startedAt.valueOf() + this.rewards.rewards.downloadExpiryHours * 60 * 60 * 1000),
          createdAt: this.startedAt,
          endedAt: new Date()
        })
        .onConflict((oc) => oc.column('id').doUpdateSet({ endedAt: new Date() }))
        .execute()
        .catch((e) => this.recorder.logger.error(`Error writing end date to recording ${this.id}`, e));

    // Reset nickname
    try {
      const selfUser = await getSelfMember(this.channel.guild, this.recorder.client.bot);
      if (selfUser && selfUser.nick && recIndicator.test(selfUser.nick))
        await this.recorder.client.bot.editGuildMember(
          this.channel.guild.id,
          '@me',
          { nick: selfUser.nick.replace(recIndicator, '').trim() || null },
          'Removing recording status'
        );
    } catch (e) {
      this.recorder.logger.error('Failed to change nickname', e);
    }

    if (this.started)
      await this.uploadToDrive().catch((e) => this.recorder.logger.error(`Failed to upload recording ${this.id} to ${this.user.id}`, e));
  }

  async uploadToDrive() {
    const user = await db.selectFrom('User').select(['driveEnabled', 'driveService']).where('id', '=', this.user.id).executeTakeFirst();
    if (!user || !user.driveEnabled) return;

    await this.recorder.uploader.upload(this, user.driveService);
  }

  async connect() {
    const alreadyConnected = this.recorder.client.bot.voiceConnections.has(this.channel.guild.id);

    if (alreadyConnected)
      this.recorder.logger.warn(`Recording ${this.id} (channel: ${this.channel.id}, server: ${this.channel.guild.id}) was already connected`);

    if (!alreadyConnected) {
      this.connection?.removeAllListeners('connect');
      this.connection?.removeAllListeners('disconnect');
      this.connection?.removeAllListeners('resumed');
      this.connection?.removeAllListeners('error');
      this.connection?.removeAllListeners('warn');
      this.connection?.removeAllListeners('debug');
      this.connection?.removeAllListeners('pong');
      this.connection?.removeAllListeners('ready');
      this.connection?.removeAllListeners('userDisconnect');
      this.connection?.removeAllListeners('speakingStart');
      this.connection?.removeAllListeners('transitioned');
      this.connection?.removeAllListeners('unknown');
      this.receiver?.removeAllListeners('data');
    }

    const connection = await this.channel.join({ opusOnly: true });
    // If we've already connected, Eris will use the same connection, so we don't need to re-add listeners
    if (!alreadyConnected) {
      connection.on('ready', this.onConnectionReady.bind(this));
      connection.on('connect', this.onConnectionConnect.bind(this));
      connection.on('disconnect', this.onConnectionDisconnect.bind(this));
      connection.on('pong', this.onConnectionPong.bind(this));
      connection.on('userDisconnect', this.onUserDisconnect.bind(this));
      connection.on('speakingStart', this.onSpeakingStart.bind(this));
      connection.on('resumed', this.onConnectionResumed.bind(this));
      connection.on('unknown', this.onConnectionUnknown.bind(this));
      connection.on('transitioned', (transitionId: number) => {
        const session: DAVESession = this.connection?.daveSession as any;
        this.writeToLog(
          `DAVE session transitioned to ${transitionId} (v${this.connection?.daveProtocolVersion}, users: ${session?.getUserIds().join(', ')})`,
          'connection'
        );
      });
      connection.on('error', this.onConnectionError.bind(this));
      connection.on('warn', this.onConnectionWarn.bind(this));
      connection.on('debug', (m) => {
        this.writeToLog(`Debug: ${m}`, 'connection');
        this.recorder.logger.debug(`Recording ${this.id}`, m);
      });
    }

    const newConnection = this.connection !== connection;
    if (!alreadyConnected || !this.connection || !this.receiver) {
      const receiver = connection.receive('opus');
      receiver.on('data', this.onData.bind(this));
      this.receiver = receiver;
      this.connection = connection;
    }

    // Get voice & rtc worker versions
    connection.sendWS(16, {});

    const reconnected = this.state === RecordingState.RECONNECTING;
    this.state = RecordingState.RECORDING;
    if (reconnected) this.pushToActivity(this.t('recording.panel.reconnected'));
    if (newConnection) this.#updateMediaSinkWants(true);
  }

  async retryConnect() {
    for (let i = 1; i < 4; i++) {
      this.writeToLog(`Trying to reconnect (attempt ${i})`, 'connection');
      try {
        await wait(500);
        await this.connect();
        break;
      } catch (e) {
        this.writeToLog(`Reconnection attempt ${i} failed: ${e}`, 'connection');
      }
    }
    if (this.state !== RecordingState.RECORDING) {
      this.pushToActivity(this.t('recording.panel.reconnect_fail'), false);
      this.recorder.metrics.onRecordingError('reconnect_failed');
      this.sendWarning(this.t('recording.failed_to_reconnect'), false);
      this.recorder.logger.warn(`Recording ${this.id} could not properly reconnect`);
      try {
        await this.stop();
      } catch (e) {
        this.recorder.logger.debug(`Recording ${this.id} failed to stop after failed reconnect`, e);
      }
    }
  }

  async playNowRecording() {
    const filePath = this.recorder.client.config.assets.nowRecordingOpus;

    try {
      await access(filePath);
      this.connection!.play(filePath, { format: 'ogg' });
    } catch (e) {}
  }

  // Event handlers //

  async onVoiceStateUpdate(member: Dysnomia.Member, oldState: Dysnomia.OldVoiceState) {
    if (member.id === this.recorder.client.bot.user.id) {
      if (member.voiceState.deaf && !oldState.deaf) {
        this.warningState = WarningState.DEAFENED;
        this.stateDescription = this.t('recording.deafened');
        this.pushToActivity(this.t('recording.panel.deafened'));
      } else if (!member.voiceState.deaf && oldState.deaf && this.warningState === WarningState.DEAFENED) {
        this.warningState = null;
        delete this.stateDescription;
        this.pushToActivity(this.t('recording.panel.undeafened'));
      }
      this.logWrite(`${new Date().toISOString()}: Bot's voice state updated ${JSON.stringify(member.voiceState)} -> ${JSON.stringify(oldState)}\n`);
    }
  }

  async onConnectionConnect() {
    if (!this.active) return;
    this.writeToLog(
      `Connected to channel ${this.connection!.channelID} at ${this.connection!.endpoint} (state=${this.connection?.ws?.readyState})`,
      'connection'
    );
    this.recorder.logger.debug(`Recording ${this.id} connected`);
    if (this.connection!.channelID !== this.channel.id) {
      this.stateDescription = `⚠️ ${this.t('recording.moved')}`;
      return await this.stop();
    } else if (this.state === RecordingState.RECONNECTING) {
      this.state = RecordingState.RECORDING;
      this.pushToActivity(this.t('recording.panel.reconnected'));
    }
  }

  async onConnectionReady() {
    if (!this.active) return;
    this.writeToLog(
      `Voice connection ready (state=${this.connection?.ws?.readyState}, mode=${this.connection?.mode}, dave=${this.connection?.daveProtocolVersion})`,
      'connection'
    );
    this.recorder.logger.debug(`Recording ${this.id} ready (mode=${this.connection?.mode}, dave=${this.connection?.daveProtocolVersion})`);
    this.pushToActivity(this.t('recording.panel.auto_reconnected'));

    // Get voice & rtc worker versions
    this.connection?.sendWS(16, {});

    this.#updateMediaSinkWants(true);
  }

  async onConnectionResumed() {
    if (!this.active) return;
    this.writeToLog(`Voice connection resumed (seq=${this.connection?.wsSequence})`, 'connection');
    this.recorder.logger.debug(`Recording ${this.id} resumed`);
  }

  async onConnectionPong(latency: number) {
    this.latency = latency;
    this.writeToLog(`Voice server latency: ${latency}ms`, 'connection');
    if (latency && latency > MAX_LATENCY_WARNING && !this.latencyWarned) {
      this.latencyWarned = true;
      this.pushToActivity(`⚠️ ${this.t('recording.panel.high_latency', { latency })}`, true);
    } else await this.updateMessage();
  }

  async onConnectionWarn(message: string) {
    this.writeToLog(`Warning: ${message}`, 'connection');
    this.recorder.logger.debug(`Warning in connection for recording ${this.id}`, message);

    if (!this.active || this.encryptionStopIssued || !message.startsWith('Invalidating transition ')) return;

    this.encryptionRecoveryAttempts++;
    this.recorder.metrics.onRecordingError('decryption_tolerance_exceeded');

    const endpoint = this.connection?.endpoint;
    const context = {
      consecutiveDecryptionFailures: this.connection?.consecutiveDecryptionFailures,
      failureTolerance: this.connection?.failureTolerance,
      lastTransitionID: this.connection?.lastTransitionID,
      reinitializing: this.connection?.reinitializing,
      channelID: this.connection?.channelID,
      endpoint: endpoint?.hostname,
      daveProtocolVersion: this.connection?.daveProtocolVersion
    };

    this.writeToLog(`Encryption recovery warning ${this.encryptionRecoveryAttempts}: ${JSON.stringify(context)}`, 'connection');
    this.recorder.logger.debug(`Encryption recovery warning for recording ${this.id}`, context);

    if (this.encryptionRecoveryAttempts < ENCRYPTION_RECOVERY_STOP_THRESHOLD) return;

    this.encryptionStopIssued = true;
    this.recorder.metrics.onRecordingError('e2ee_stopped');
    const stopWarning = this.t('recording.e2ee_error');
    this.stateDescription = `⚠️ ${stopWarning}`;
    await this.sendWarning(stopWarning, false);
    await this.stop();
  }

  async onConnectionError(err: any) {
    this.writeToLog(`Error: ${err}`, 'connection');
    this.recorder.logger.error(`Error in connection for recording ${this.id}`, err);
    this.recorder.metrics.onRecordingError('connection', getErrorCode(err));

    // The voice server's hostname couldn't be resolved
    if (err?.code === 'ENOTFOUND' && this.active && this.state === RecordingState.RECORDING) {
      this.state = RecordingState.ERROR;
      this.stateDescription = `⚠️ ${this.t('recording.connection_error')}`;
      try {
        await this.stop(true);
      } catch (e) {
        this.recorder.logger.debug(`Recording ${this.id} failed to stop after connection error`, e);
      }
      await this.updateMessage();
    }
  }

  async onConnectionDisconnect(err?: Error) {
    if (!this.active) return;
    this.writeToLog(`Got disconnected, ${err}`);
    this.recorder.logger.debug(`Recording ${this.id} disconnected`, err);
    this.recorder.traceVoiceError({
      connection: this.connection,
      code: err ? this.recorder.parseVoiceDisconnectCode(err) : undefined,
      voiceVersion: this.voiceVersion,
      rtcWorkerVersion: this.rtcWorkerVersion
    });
    if (err) {
      this.recorder.metrics.onRecordingError('disconnect', String(this.recorder.parseVoiceDisconnectCode(err) ?? 'unknown'));
      this.state = RecordingState.RECONNECTING;
      if (err.message.startsWith('4006')) this.pushToActivity(this.t('recording.panel.discord_requested_reconnect'));
      else this.pushToActivity(this.t('recording.panel.disconnected_from_error'));
      this.channel.leave();
      await this.retryConnect();
    } else if (this.state !== RecordingState.RECONNECTING) {
      this.pushToActivity(this.t('recording.panel.vc_closed'), false);
      try {
        await this.stop();
      } catch (e) {
        this.recorder.logger.debug(`Recording ${this.id} failed to stop after disconnect`, e);
      }
    }
  }

  async onConnectionUnknown(packet: any) {
    if (
      typeof packet === 'object' &&
      'op' in packet &&
      packet.op === 16 &&
      typeof packet.d === 'object' &&
      typeof packet.d.voice === 'string' &&
      typeof packet.d.rtc_worker === 'string'
    ) {
      const { voice: voiceVersion, rtc_worker: rtcWorkerVersion } = packet.d;
      this.voiceVersion = voiceVersion;
      this.rtcWorkerVersion = rtcWorkerVersion;
      const voiceEndpoint = this.connection?.endpoint?.hostname;
      this.writeToLog(`Voice version ${voiceVersion} / RTC worker version ${rtcWorkerVersion}`, 'connection');
      this.recorder.traceVoiceConnection({
        connection: this.connection,
        voiceVersion: this.voiceVersion,
        rtcWorkerVersion: this.rtcWorkerVersion
      });

      if (!voiceEndpoint || !voiceEndpoint.endsWith('.discord.media'))
        return this.recorder.logger.warn(
          `Encountered an unknown voice region endpoint: ${voiceEndpoint} (voice: ${voiceVersion}, rtc worker: ${rtcWorkerVersion})`
        );

      if (this.recorder.client.config.craig.systemNotificationURL)
        await this.recorder.pushVoiceVersions(voiceEndpoint, voiceVersion, rtcWorkerVersion);
    }
  }

  onUserDisconnect(userId: string) {
    if (this.usersIgnored.has(userId)) this.#updateMediaSinkWants();
  }

  onSpeakingStart(userId: string) {
    if (this.usersIgnored.has(userId)) this.#updateMediaSinkWants();
  }

  // Data streaming //

  flush(user: RecordingUser, ct: number) {
    let packetNo = user.packet;
    for (let i = 0; i < ct; i++) {
      const chunk = this.userPackets[user.id].shift();
      try {
        this.encodeChunk(user, user.track, packetNo, chunk!);
        packetNo += 2;
      } catch (ex) {
        this.recorder.metrics.onRecordingError('encode_failed');
        this.recorder.logger.error(`Failed to encode packet ${packetNo} for user ${user.id}`, ex);
      }
    }
    user.packet = packetNo;
  }

  increaseBytesWritten(size: number) {
    this.bytesWritten += size;
    if (this.sizeLimit && this.bytesWritten >= this.sizeLimit) {
      if (!this.hardLimitHit) {
        this.hardLimitHit = true;
        const sizeLimitReached = this.t('recording.size_limit_reached');
        this.stateDescription = `⚠️ ${sizeLimitReached}`;
        this.sendWarning(sizeLimitReached, false);
        this.stop();
      }
      return true;
    }
    return false;
  }

  private logWrite(message: string) {
    if (this.closing) return void this.recorder.logger.error(`Tried to write log stream while closing! (message: ${message}, recording: ${this.id})`);
    this.writer?.writeLog(message);
  }

  // Using this to tell Discord to stop sending us packets for users we aren't recording
  // https://github.com/discord/discord-api-docs/pull/8712
  #updateMediaSinkWants(force = false) {
    const ignoredSSRCs = new Set<number>();
    for (const [ssrc, userId] of Object.entries(this.connection?.ssrcUserMap ?? {}))
      if (this.usersIgnored.has(userId)) ignoredSSRCs.add(Number(ssrc));

    if (ignoredSSRCs.size === this.#sentIgnoredSSRCs.size && [...ignoredSSRCs].every((ssrc) => this.#sentIgnoredSSRCs.has(ssrc)) && !force) return;

    if (this.connection?.ws?.readyState !== WS_OPEN) return;

    const wants: Record<string, number> = { any: 100 };
    for (const ssrc of ignoredSSRCs) wants[ssrc] = 0;
    this.connection.sendWS(15, wants);
    this.#sentIgnoredSSRCs = ignoredSSRCs;
  }

  encodeChunk(user: RecordingUser, streamNo: number, packetNo: number, chunk: Chunk) {
    let buffer = chunk.data;

    if (buffer.length > 4 && buffer[0] === 0xbe && buffer[1] === 0xde) {
      // There's an RTP header extension here. Strip it.
      const rtpHLen = buffer.readUInt16BE(2);
      let off = 4;

      for (let rhs = 0; rhs < rtpHLen && off < buffer.length; rhs++) {
        const subLen = (buffer[off] & 0xf) + 2;
        off += subLen;
      }
      while (off < buffer.length && buffer[off] === 0) off++;
      if (off >= buffer.length) off = buffer.length;

      buffer = buffer.slice(off);
    }

    // Occasionally check that it's valid Opus data
    if (packetNo % 50 === 49) {
      try {
        opus.decode(chunk.data);
      } catch (ex) {
        if (!this.usersWarned.has(user.id)) {
          this.pushToActivity(`⚠️ ${this.t('recording.panel.corrupt_data', { user: `<@${user.id}>` })}`);
          this.usersWarned.add(user.id);
        }
      }
    }

    // Write out the chunk itself
    this.writer?.writeChunk(streamNo, packetNo, chunk, buffer);
  }

  async getOrCreateRecordingUser(userID: string) {
    if (this.usersIgnored.has(userID)) return;
    if (this.users[userID]) return this.users[userID];
    if (Object.keys(this.users).length >= USER_HARD_LIMIT) return;

    // Prevent multiple inits while fetching this user, and this WILL forget packets in the meantime
    // This shouldn't take long, and usually dysnomia cache has the user anyways, but in worse cases, packets will drop before we know who this is
    if (this.usersFetching.has(userID)) return;
    this.usersFetching.add(userID);
    try {
      const user =
        this.recorder.client.bot.users.get(userID) ||
        this.channel.voiceMembers.get(userID)?.user ||
        (
          await this.channel.guild.fetchMembers({ userIDs: [userID] }).catch((e) => {
            this.recorder.logger.warn(`Failed to fetch member ${userID} for recording ${this.id}`, e);
            return [];
          })
        )?.[0]?.user;

      if (user?.bot && !(this.options?.includeBots ?? true)) {
        this.usersIgnored.add(userID);
        this.#updateMediaSinkWants();
        this.pushToActivity(`<@${userID}> was excluded from the recording.`);
        return;
      }

      this.users[userID] = {
        id: userID,
        username: user?.username ?? 'Unknown',
        discriminator: user?.discriminator ?? '0000',
        globalName: user?.globalName,
        bot: user?.bot ?? false,
        unknown: !user,
        track: this.trackNo++,
        packet: 2
      };
      this.userPackets[userID] = [];
      const recordingUser = this.users[userID];

      this.webapp?.monitorSetConnected(recordingUser.track, `${recordingUser.username}#${recordingUser.discriminator}`, true);

      try {
        this.writeToLog(
          `Writing headers on track ${recordingUser.track} (${recordingUser.username}#${recordingUser.discriminator}, ${recordingUser.id})`,
          'recording'
        );
        this.writer?.writeUserHeader(recordingUser);
      } catch (e) {
        this.recorder.logger.error(`Failed to write headers for recording ${this.id}`, e);
        this.writeToLog(`Failed to write headers on track ${recordingUser.track} (${recordingUser.username}#${recordingUser.discriminator}): ${e}`);
      }

      if (user) {
        try {
          const response = await fetch(user.dynamicAvatarURL('png', 2048));
          if (!response.ok) throw new Error(`Failed to fetch avatar: ${response.status} ${response.statusText}`);
          const data = await response.arrayBuffer();
          recordingUser.avatar = 'data:image/png;base64,' + Buffer.from(data).toString('base64');
        } catch (e) {
          this.recorder.logger.warn(`Failed to fetch avatar for recording ${this.id}`, e);
          this.writeToLog(`Failed to fetch avatar for recording ${this.id}: ${e}`);
        }

        recordingUser.avatarUrl = user.dynamicAvatarURL('png', 256);
        if (recordingUser.avatarUrl) this.webapp?.monitorSetUserExtra(recordingUser.track, UserExtraType.AVATAR, recordingUser.avatarUrl);
      }

      if (this.writer) {
        this.writer.writeUser(recordingUser);
        delete recordingUser.avatar;
      }

      this.writeToLog(
        `New user ${recordingUser.username}#${recordingUser.discriminator} (${recordingUser.id}, track=${recordingUser.track})`,
        'recording'
      );
      this.pushToActivity(this.t('recording.panel.joined', { user: `<@${userID}>` }));
      this.recorder.logger.debug(`User ${recordingUser.username}#${recordingUser.discriminator} (${userID}) joined recording ${this.id}`);
      return recordingUser;
    } finally {
      this.usersFetching.delete(userID);
    }
  }

  async onData(data: Buffer, userID: string, timestamp: number) {
    if (!this.active) return;
    if (!userID) return;

    // Check if the packet is mostly zeros (all but one byte are zero)
    // Cloudflare voice servers (prefixed with `c-`) tend to do this for no reason at all
    if (data[0] === 0) {
      const zeroCount = data.reduce((acc, byte) => acc + (byte === 0 ? 1 : 0), 0);
      if (zeroCount >= data.length - 1) {
        if (!this.zeroPacketWarned) {
          this.zeroPacketWarned = true;
          this.writeToLog(`Received mostly zero audio packet from user ${userID}`, 'recording');
        }
        return;
      }
    }

    if (data.length > 0 && !data.equals(opusSilenceFrame)) this.encryptionRecoveryAttempts = 0;

    const chunkTime = process.hrtime(this.startTime!);
    const time = chunkTime[0] * 48000 + ~~(chunkTime[1] / 20833.333);
    const recordingUser = await this.getOrCreateRecordingUser(userID);
    if (!recordingUser) return;

    // Add packet to list
    if (this.userPackets[userID].length > 0) {
      const lastPacket = this.userPackets[userID][this.userPackets[userID].length - 1];
      this.userPackets[userID].push({ data, timestamp, time });
      // Reorder packets
      if (lastPacket.timestamp > timestamp) this.userPackets[userID].sort((a, b) => a.timestamp - b.timestamp);
    } else this.userPackets[userID].push({ data, timestamp, time });

    // Flush packets if its getting long
    if (this.userPackets[userID].length >= 16) this.flush(recordingUser, 1);

    // Set speaking thru webapp
    this.webapp?.userSpeaking(recordingUser.track);
  }

  note(note: string) {
    if (this.notePacketNo === 0) {
      this.writer?.writeNoteHeader();
      this.notePacketNo++;
    }
    const chunkTime = process.hrtime(this.startTime!);
    const chunkGranule = chunkTime[0] * 48000 + ~~(chunkTime[1] / 20833.333);
    this.writer?.writeNote(chunkGranule, this.notePacketNo++, Buffer.from('NOTE' + note));
    this.writer?.writeEvent({ type: 'note', time: chunkGranule, note });
  }

  onVoiceChannelEffect(effect: Dysnomia.VoiceChannelEffect) {
    if (!this.active || !this.startTime || !this.writer || effect.soundID == null) return;
    if (this.soundboardEventCount >= MAX_SOUNDBOARD_EVENTS) return;
    if (++this.soundboardEventCount === MAX_SOUNDBOARD_EVENTS) this.writeToLog('Soundboard event limit reached', 'recording');

    const chunkTime = process.hrtime(this.startTime);
    const time = chunkTime[0] * 48000 + ~~(chunkTime[1] / 20833.333);
    const userId = effect.user.id;
    const username =
      this.users[userId]?.username ??
      this.recorder.client.bot.users.get(userId)?.username ??
      this.channel.voiceMembers.get(userId)?.user.username ??
      null;
    this.writer.writeEvent({ type: 'soundboard', time, userId, username, soundId: String(effect.soundID), volume: effect.soundVolume ?? 1 });
  }

  // Message handling //

  async pushToActivity(log: string, update = true) {
    if (this.startTime) {
      const timestamp = process.hrtime(this.startTime);
      const time = timestamp[0] * 1000 + timestamp[1] / 1000000;
      this.logs.push(`\`${convertToTimemark(Math.floor(time / 1000), { includeHours: true })}\`: ${log}`);
    } else this.logs.push(`<t:${Math.floor(Date.now() / 1000)}:R>: ${log}`);
    if (this.logs.length > MAX_ACTIVITY_LOGS) this.logs.splice(0, this.logs.length - MAX_ACTIVITY_LOGS);
    this.logWrite(`<[Activity] ${new Date().toISOString()}>: ${log}\n`);
    if (update) return this.updateMessage();
  }

  writeToLog(log: string, type?: string) {
    if (!this.closing) this.logWrite(`<[Internal:${type}] ${new Date().toISOString()}>: ${log}\n`);
  }

  get emojis() {
    return this.recorder.client.slash.emojis;
  }

  messageContent() {
    let color: number | undefined = undefined;
    let title = this.t('common.loading');
    switch (this.state) {
      case RecordingState.IDLE: {
        color = 0x3498db;
        break;
      }
      case RecordingState.RECORDING: {
        title = `🔴 ${this.t('recording.panel.recording')}`;
        if (this.warningState === null) color = 0x2ecc71;
        else color = 0xf1c40f;
        break;
      }
      case RecordingState.CONNECTING: {
        title = this.t('recording.panel.connecting');
        color = 0xf39c12;
        break;
      }
      case RecordingState.RECONNECTING: {
        title = this.t('recording.panel.reconnecting');
        color = 0xf39c12;
        break;
      }
      case RecordingState.ERROR: {
        title = this.t('recording.panel.error');
        color = 0xe74c3c;
        break;
      }
      case RecordingState.ENDED: {
        title = this.t('recording.panel.ended');
        break;
      }
    }

    if (this.warningState !== null)
      switch (this.warningState) {
        case WarningState.DEAFENED: {
          title = `⚠️ ${this.t('recording.panel.deafened')}`;
          break;
        }
      }

    const startedTimestamp = this.startedAt ? Math.floor(this.startedAt.valueOf() / 1000) : null;
    const voiceRegion = this.connection?.endpoint?.hostname;
    return {
      flags: MessageFlags.IS_COMPONENTS_V2,
      allowedMentions: {
        everyone: false,
        users: false,
        roles: false
      },
      components: [
        {
          type: ComponentType.CONTAINER,
          accent_color: color,
          components: [
            {
              type: ComponentType.TEXT_DISPLAY,
              content: stripIndents`
                -# ${this.t('recording.panel.info.owner', { user: this.user.mention })}
                ## ${title}
                ${this.stateDescription ?? ''}
              `
            },
            {
              type: ComponentType.SEPARATOR,
              divider: true,
              spacing: SeparatorSpacingSize.SMALL
            },
            {
              type: ComponentType.TEXT_DISPLAY,
              content: [
                `**${this.t('common.rec_id')}:** \`${this.id}\``,
                `**${this.t('common.channel')}:** ${this.channel.mention}`,
                startedTimestamp ? `**${this.t('common.started')}:** <t:${startedTimestamp}:T> (<t:${startedTimestamp}:R>)` : '',
                voiceRegion ? `**${this.t('common.voice_region')}:** ${voiceRegion.replace(/\.discord\.media$/, '')}` : '',
                this.latency ? `**${this.t('common.voice_latency')}:** ${this.latency}ms${this.latency > MAX_LATENCY_WARNING ? ' ⚠️' : ''}` : ''
              ]
                .filter((v) => !!v)
                .join('\n')
            },
            {
              type: ComponentType.COLLAPSIBLE,
              items: [
                {
                  label: this.t('common.activity'),
                  expanded: true,
                  components: [
                    {
                      type: ComponentType.TEXT_DISPLAY,
                      content: this.logs.length
                        ? `${this.logs.slice(-MAX_ACTIVITY_LOGS).join('\n')}`
                        : `-# *${this.t('recording.panel.no_activity')}*`
                    }
                  ]
                }
              ]
            },
            {
              type: ComponentType.ACTION_ROW,
              components: [
                {
                  type: ComponentType.BUTTON,
                  style: ButtonStyle.DESTRUCTIVE,
                  label: this.t('recording.actions.stop'),
                  custom_id: `rec:${this.id}:stop`,
                  disabled: this.state !== RecordingState.RECORDING && this.state !== RecordingState.RECONNECTING,
                  emoji: this.emojis.getPartial('stop')
                },
                {
                  type: ComponentType.BUTTON,
                  style: ButtonStyle.PRIMARY,
                  label: this.t('recording.actions.note'),
                  custom_id: `rec:${this.id}:note`,
                  disabled: this.state !== RecordingState.RECORDING && this.state !== RecordingState.RECONNECTING,
                  emoji: this.emojis.getPartial('addnote')
                },
                {
                  type: ComponentType.OVERFLOW_MENU,
                  groups: [
                    {
                      components: [
                        {
                          type: ComponentType.MENU_ACTION_ITEM,
                          style: MenuActionItemStyle.DEFAULT,
                          label: this.t('e2ee.view_details'),
                          custom_id: `rec:${this.id}:e2ee`,
                          disabled:
                            this.state !== RecordingState.RECORDING &&
                            this.state !== RecordingState.RECONNECTING &&
                            this.connection?.daveProtocolVersion &&
                            this.connection.daveProtocolVersion > 0,
                          emoji: this.emojis.getPartial('e2ee')
                        }
                      ]
                    }
                  ]
                }
              ]
            }
          ]
        },
        ...(![RecordingState.ENDED, RecordingState.ERROR].includes(this.state)
          ? [
              {
                type: ComponentType.TEXT_DISPLAY,
                content: `-# ${this.t('recording.panel.footer')}`
              }
            ]
          : [])
      ]
    } as EditMessageOptions as any;
  }

  async updateMessage() {
    if (!this.messageChannelID || !this.messageID) return false;

    try {
      this.lastMessageError = null;
      await this.recorder.client.bot.editMessage(this.messageChannelID!, this.messageID!, this.messageContent());
      return true;
    } catch (e) {
      this.recorder.logger.error(`Failed to update message ${this.messageID} for recording ${this.id}`, e);
      this.writeToLog(`Failed to update message ${this.messageID} for recording ${this.id}`, 'message');
      this.lastMessageError = e as Error;
      if (e instanceof DiscordRESTError && BAD_MESSAGE_CODES.includes(e.code)) {
        this.messageChannelID = null;
        this.messageID = null;
      }
      return false;
    }
  }
}
