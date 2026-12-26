import { db } from '@craig/db';
import { Logger } from '@craig/logger';
import type Dysnomia from '@projectdysnomia/dysnomia';
import { Client, Constants } from '@projectdysnomia/dysnomia';
import {
  type DiscordGatewayAdapterCreator,
  type DiscordGatewayAdapterLibraryMethods,
  type GatewayVoiceServerUpdateDispatchData,
  type GatewayVoiceStateUpdateDispatchData,
  type VoiceConnection,
  VoiceConnectionManager
} from 'mediaweasel';

import packageJson from '../package.json';
import { type CraigBotConfig, getBotConfig } from './config.js';
import { init as i18nInit } from './i18n.js';
import AutorecordModule from './modules/autorecord.js';
import CacheModule from './modules/cache.js';
import EntitlementsModule from './modules/entitlements.js';
import MetricsModule from './modules/metrics.js';
import RecorderModule from './modules/recorder/index.js';
import ShardingModule from './modules/sharding.js';
import SlashModule from './modules/slash.js';
import UploadModule from './modules/upload.js';
import { client as redisClient } from './redis.js';
import type { LoggerExtra } from './runtime.js';
import { addLogBreadcrumb, close as closeSentry } from './sentry.js';

export const version = packageJson.version;

export const PRODUCTION = process.env.NODE_ENV === 'production';

export class CraigBot {
  readonly config: CraigBotConfig;
  readonly bot: Dysnomia.Client;
  readonly cache: CacheModule;
  readonly entitlements: EntitlementsModule;
  readonly metrics: MetricsModule;
  readonly recorder: RecorderModule;
  readonly autorecord: AutorecordModule;
  readonly sharding: ShardingModule;
  readonly slash: SlashModule;
  readonly upload: UploadModule;
  readonly voice = new VoiceConnectionManager();
  readonly commands = {
    logger: {
      debug: (...args: any[]) => this.log('debug', 'commands', args),
      log: (...args: any[]) => this.log('debug', 'commands', args),
      info: (...args: any[]) => this.log('info', 'commands', args),
      warn: (...args: any[]) => this.log('warn', 'commands', args),
      error: (...args: any[]) => this.log('error', 'commands', args)
    }
  };

  _shard?: Dysnomia.Shard;
  private readonly loggers = new Map<string, Logger>();
  readonly #voiceAdapters = new Map<number, Map<string, DiscordGatewayAdapterLibraryMethods>>();

  constructor(config: CraigBotConfig) {
    this.config = config;
    this.bot = new Client(config.token, {
      requestTimeout: 15000,
      allowedMentions: {
        everyone: false,
        roles: false,
        users: true
      },
      caching: {
        disableMaps: true
      },
      defaultImageFormat: 'png',
      defaultImageSize: 256,
      messageLimit: 0,
      gateway: { ...config.gateway, seedVoiceConnections: false }
    });
    this.cache = new CacheModule(this);
    this.entitlements = new EntitlementsModule(this);
    this.metrics = new MetricsModule(this);
    this.recorder = new RecorderModule(this);
    this.autorecord = new AutorecordModule(this);
    this.sharding = new ShardingModule(this);
    this.slash = new SlashModule(this);
    this.upload = new UploadModule(this);
    this.logDysnomiaEvents();
    this.#disableDysnomiaVoice();
    this.bot.on('rawWS', this.#forwardVoicePacket);
  }

  get shard() {
    if (!this._shard) this._shard = this.bot.shards.values().next().value as Dysnomia.Shard;
    return this._shard;
  }

  get db() {
    return db;
  }

  get version() {
    return version;
  }

  async connect() {
    const start = performance.now();
    client.bot.editStatus('online', client.config.status);
    await this.bot.connect();
    this.#setProcessTitle();
    client.log('info', 'bot', [`Connected in ${performance.now() - start}ms`]);
  }

  async disconnect() {
    this.bot.disconnect({ reconnect: false });
  }

  async loadModules() {
    await Promise.all(
      [this.metrics, this.upload, this.entitlements, this.slash, this.sharding, this.cache, this.recorder, this.autorecord].map((mod) => mod._load())
    );
  }

  joinVoice(channel: Dysnomia.StageChannel | Dysnomia.VoiceChannel) {
    const guildId = channel.guild.id;
    this.voice.get(guildId)?.destroy();
    return this.voice.joinChannel({
      adapterCreator: this.#voiceAdapter(channel.guild.shard, guildId),
      channelId: channel.id,
      guildId
    });
  }

  leaveVoice(guildId: string, connection?: VoiceConnection | null) {
    if (connection && connection.state.status !== 'destroyed') return connection.destroy();
    if (this.voice.get(guildId)) return;
    // Clear leftover voice state, e.g. after a restart
    this.#guildShard(guildId)?.sendWS(Constants.GatewayOPCodes.VOICE_STATE_UPDATE, {
      guild_id: guildId,
      channel_id: null,
      self_mute: false,
      self_deaf: false
    });
  }

  #guildShard(guildId: string) {
    return this.bot.guilds.get(guildId)?.shard;
  }

  #voiceAdapter(shard: Dysnomia.Shard, guildId: string): DiscordGatewayAdapterCreator {
    let adapters = this.#voiceAdapters.get(shard.id);
    if (!adapters) this.#voiceAdapters.set(shard.id, (adapters = new Map()));
    const shardAdapters = adapters;

    return (methods) => {
      shardAdapters.set(guildId, methods);
      return {
        destroy: () => {
          if (shardAdapters.get(guildId) === methods) shardAdapters.delete(guildId);
        },
        sendPayload: (payload) => {
          shard.sendWS(payload.op, payload.d as unknown as Record<string, unknown>);
          return true;
        }
      };
    };
  }

  #disableDysnomiaVoice() {
    const error = () => new Error('Dysnomia voice is disabled!');
    this.bot.joinVoiceChannel = () => Promise.reject(error());
    this.bot.closeVoiceConnection = () => {
      throw error();
    };
    this.bot.voiceConnections.join = () => Promise.reject(error());
    this.bot.voiceConnections.voiceServerUpdate = () => {};
  }

  #forwardVoicePacket = (packet: Dysnomia.RawPacket, shardId: number) => {
    const adapters = this.#voiceAdapters.get(shardId);
    if (!adapters) return;
    if (packet.t === 'VOICE_SERVER_UPDATE') {
      const data = packet.d as GatewayVoiceServerUpdateDispatchData;
      adapters.get(data.guild_id)?.onVoiceServerUpdate({ ...data });
    } else if (packet.t === 'VOICE_STATE_UPDATE') {
      const data = packet.d as GatewayVoiceStateUpdateDispatchData;
      if (data.guild_id && data.user_id === this.bot.user.id) adapters.get(data.guild_id)?.onVoiceStateUpdate({ ...data });
    }
  };

  logDysnomiaEvents() {
    this.bot.on('error', (error) => this.log('error', 'dysnomia', [error]));
    this.bot.removeAllListeners('warn').on('warn', (message) => {
      if (
        !((message as unknown) instanceof Error && (message as unknown as Error).message.startsWith('Unknown guild text channel type:')) &&
        !(typeof message === 'string' && message.startsWith('Unhandled MESSAGE_CREATE type'))
      )
        this.log('warn', 'dysnomia', [message]);
    });
    this.bot.on('debug', (message) => this.log('debug', 'dysnomia', [message]));
  }

  log(level: string, moduleName: string, args: any[], extra?: LoggerExtra) {
    const logger = this.getLogger(moduleName);
    const logArgs = extra && Object.keys(extra).length > 0 ? [...args, extra] : args;
    addLogBreadcrumb(level, moduleName, args);
    switch (level) {
      case 'error':
        logger.error(...logArgs);
        break;
      case 'warn':
        logger.warn(...logArgs);
        break;
      case 'info':
        logger.info(...logArgs);
        break;
      default:
        logger.debug(...logArgs);
        break;
    }
  }

  private getLogger(moduleName: string) {
    const existing = this.loggers.get(moduleName);
    if (existing) return existing;

    const logger = new Logger(moduleName, {
      level: this.config.logger.level || (PRODUCTION ? 'info' : 'debug'),
      prefix: (chalk) => (process.env.SHARD_ID ? chalk.white.bgBlue(` shard ${process.env.SHARD_ID} `) : '')
    });
    this.loggers.set(moduleName, logger);
    return logger;
  }

  #setProcessTitle() {
    let botName = 'Craig';
    if (process.env.pm_pid_path && process.env.pm_id) {
      try {
        const pm2Name = process.env.pm_pid_path
          .split('\\')
          .reverse()[0]
          .split('/')
          .reverse()[0]
          .slice(0, -`-${process.env.pm_id}.pid`.length)
          .split('-')
          .join(' ');
        botName = `${pm2Name} [${process.env.pm_id}]`;
      } catch (e) {}
    }

    process.title = `${botName} - ${
      process.env.SHARD_ID ? `Shard #${process.env.SHARD_ID} (of ${process.env.SHARD_COUNT})` : `${client.bot.shards.size} shard(s)`
    }`;
  }
}

export const client = new CraigBot(getBotConfig());

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals) {
  if (shuttingDown) return;
  shuttingDown = true;
  client.log('warn', 'sys', [`Caught ${signal}`]);
  await disconnect();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

process.on('unhandledRejection', (r) => {
  client.log('error', 'sys', ['Unhandled rejection:', r]);
});

process.on('uncaughtException', (e) => {
  client.log('error', 'sys', ['Uncaught exception:', e, ...('errors' in e ? ((e as any).errors as Error[]) : [])]);
});

async function checkDatabase() {
  await db.selectNoFrom((eb) => eb.val(1).as('ok')).execute();
}

export async function connect() {
  const start = performance.now();

  await Promise.all([client.loadModules(), i18nInit(client.config.assets.localeFolder), redisClient.connect(), checkDatabase()]);

  client.sharding.send('preloaded');
  client.log('info', 'bot', [`Preloaded in ${performance.now() - start}ms`]);

  if (process.env.DELAYED_START !== 'true') await client.connect();
}

export async function disconnect() {
  await client.disconnect();
  await closeSentry();
  await db.destroy();
  redisClient.disconnect();
}
