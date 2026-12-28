import { type AutoRecord, db, getGuildBlessing } from '@craig/db';
import type Dysnomia from '@projectdysnomia/dysnomia';
import { ButtonStyle, ComponentType, MessageFlags } from 'slash-create';

import { createT } from '../i18n.js';
import { checkMaintenance, processCooldown } from '../redis.js';
import { BotModule } from '../runtime.js';
import { reportAutorecordingError } from '../sentry.js';
import { cutoffText, getSelfMember, isChannelNotFull, makeDownloadMessage, parseRewards } from '../util.js';
import Recording, { RecordingState } from './recorder/recording.js';

const TTL = 1000 * 60 * 60; // 1 hour

interface AutoRecordUpsert {
  guildId: string;
  channelId: string;
  userId: string;
  postChannelId: string | null;
  minimum: number;
  triggerUsers: string[];
  triggerRoles: string[];
}

export default class AutorecordModule extends BotModule {
  debounceTimeouts = new Map<string, any>();
  autorecords = new Map<string, AutoRecord>();
  /** Guilds the current rules were loaded for */
  loadedGuilds = new Set<string>();
  /** Counts the changes made by this process, to tell if fetched rules are outdated */
  private changes = 0;
  fetching = false;
  lastRefresh = 0;
  private readonly handleVoiceChannelJoin = this.onVoiceChannelJoin.bind(this);
  private readonly handleVoiceChannelLeave = this.onVoiceChannelLeave.bind(this);
  private readonly handleVoiceChannelSwitch = this.onVoiceChannelSwitch.bind(this);

  constructor(client: any) {
    super(client, {
      name: 'autorecord',
      description: 'Module for handle auto recording.'
    });
  }

  load() {
    this.client.bot.on('voiceChannelJoin', this.handleVoiceChannelJoin);
    this.client.bot.on('voiceChannelLeave', this.handleVoiceChannelLeave);
    this.client.bot.on('voiceChannelSwitch', this.handleVoiceChannelSwitch);
  }

  unload() {
    this.client.bot.removeListener('voiceChannelJoin', this.handleVoiceChannelJoin);
    this.client.bot.removeListener('voiceChannelLeave', this.handleVoiceChannelLeave);
    this.client.bot.removeListener('voiceChannelSwitch', this.handleVoiceChannelSwitch);
  }

  get recorder() {
    return this.client.recorder;
  }

  get entitlements() {
    return this.client.entitlements;
  }

  get emojis() {
    return this.client.slash.emojis;
  }

  private async fetchRules(guildIds: string[]): Promise<AutoRecord[]> {
    const { changes } = this;
    const rules = await db
      .selectFrom('AutoRecord')
      .selectAll()
      .where('clientId', '=', this.client.bot.user.id)
      .where((eb) => eb('guildId', '=', eb.fn.any(eb.val(guildIds))))
      .execute();

    // A rule was changed while the query was running, so these could undo it
    return changes === this.changes ? rules : this.fetchRules(guildIds);
  }

  async fetchAll() {
    if (this.fetching) return;
    this.fetching = true;
    try {
      const { guilds } = this.client.bot;
      const guildIds = Array.from(guilds.keys(), String);
      const rules = await this.fetchRules(guildIds);

      // Guilds may have left while the query was running
      const loadedGuilds = new Set(guildIds.filter((guildId) => guilds.has(guildId)));
      const autorecords = rules.filter((autorecord) => loadedGuilds.has(autorecord.guildId));

      this.logger.debug(`Fetched ${autorecords.length} autorecordings.`);

      this.autorecords = new Map(autorecords.map((autorecord) => [autorecord.channelId, autorecord]));
      this.loadedGuilds = loadedGuilds;
      this.lastRefresh = Date.now();
    } finally {
      this.fetching = false;
    }
  }

  /** Load a guild that was not cached yet during the last refresh, e.g. while guilds are still streaming in after a restart */
  async fetchGuild(guildId: string) {
    const autorecords = await this.fetchRules([guildId]);
    autorecords.forEach((autorecord) => this.autorecords.set(autorecord.channelId, autorecord));
    this.loadedGuilds.add(guildId);
  }

  async upsert(data: AutoRecordUpsert) {
    const clientId = this.client.bot.user.id;
    const values = {
      userId: data.userId,
      minimum: data.minimum,
      triggerUsers: data.triggerUsers,
      triggerRoles: data.triggerRoles,
      postChannelId: data.postChannelId || null
    };
    const newAutoRecording = await db
      .insertInto('AutoRecord')
      .values({ clientId, guildId: data.guildId, channelId: data.channelId, ...values })
      .onConflict((oc) => oc.columns(['clientId', 'guildId', 'channelId']).doUpdateSet(values))
      .returningAll()
      .executeTakeFirstOrThrow();

    this.autorecords.set(newAutoRecording.channelId, newAutoRecording);
    this.changes++;
  }

  async delete(autoRecording: AutoRecord) {
    await db.deleteFrom('AutoRecord').where('id', '=', autoRecording.id).execute();

    this.autorecords.delete(autoRecording.channelId);
    this.changes++;
  }

  /** Delete the rules of a guild for channels that are not in the given list */
  async prune(guildId: string, channelIds: string[]) {
    let query = db.deleteFrom('AutoRecord').where('guildId', '=', guildId).where('clientId', '=', this.client.bot.user.id);
    if (channelIds.length > 0) query = query.where('channelId', 'not in', channelIds);
    const pruned = await query.returning('channelId').execute();

    pruned.forEach(({ channelId }) => this.autorecords.delete(channelId));
    this.changes++;
    return pruned.length;
  }

  async find(channelId: string, guildId: string) {
    if (Date.now() - this.lastRefresh > TTL) await this.fetchAll();
    else if (!this.loadedGuilds.has(guildId)) await this.fetchGuild(guildId);

    return this.autorecords.get(channelId);
  }

  async checkAutorecord(channelId: string, guildId: string) {
    const recording = this.recorder.recordings.get(guildId);
    if (recording && (!recording.autorecorded || recording.channel.id !== channelId)) return;

    const autoRecording = await this.find(channelId, guildId);
    if (!autoRecording) return;

    // Determine min and trigger users
    const guild = this.client.bot.guilds.get(guildId);
    if (!guild) return;
    const channel = guild.channels.get(channelId) as Dysnomia.StageChannel | Dysnomia.VoiceChannel;
    if (!channel) return;

    const memberCount = channel.voiceMembers.filter((m) => !m.bot).length;
    let shouldRecord = autoRecording.minimum === 0 ? false : memberCount >= autoRecording.minimum;
    if (
      !shouldRecord &&
      autoRecording.triggerUsers.length > 0 &&
      channel.voiceMembers.some((member) => !member.bot && autoRecording.triggerUsers.includes(member.id))
    )
      shouldRecord = true;
    if (
      !shouldRecord &&
      autoRecording.triggerRoles.length > 0 &&
      channel.voiceMembers.some((member) => !member.bot && autoRecording.triggerRoles.some((r) => r !== guildId && member.roles.includes(r)))
    )
      shouldRecord = true;

    if (!shouldRecord && recording) {
      this.logger.info(`Stopping autorecord for ${channelId} in ${autoRecording.userId} (${autoRecording.id})...`, false);
      recording.pushToActivity('Autorecord stopped due to lack of users.');
      await recording.stop();
      return;
    }

    if (shouldRecord && !recording) {
      const startLock = this.recorder.claimStart(guildId);
      if (!startLock) return;
      try {
        await this.startAutorecord(autoRecording, guild, channel);
      } finally {
        startLock.release();
      }
    }
  }

  async startAutorecord(autoRecording: AutoRecord, guild: Dysnomia.Guild, channel: Dysnomia.StageChannel | Dysnomia.VoiceChannel) {
    const guildId = guild.id;
    const channelId = channel.id;

    // Get rewards
    const [userData, blessing] = await Promise.all([
      db.selectFrom('User').select(['rewardTier', 'webapp', 'includeBots']).where('id', '=', autoRecording.userId).executeTakeFirst(),
      getGuildBlessing(guildId)
    ]);
    const parsedRewards = parseRewards(this.recorder.client.config, userData?.rewardTier ?? 0, blessing?.rewardTier ?? 0);

    // Remove auto-recording if they lost the ability to autorecord
    if (!parsedRewards.rewards.features.includes('auto')) return void (await this.delete(autoRecording));

    // Check maintenence
    const maintenence = await checkMaintenance(this.client.bot.user.id);
    if (maintenence) return;

    this.logger.info(`Starting to autorecord ${channelId} in ${autoRecording.userId} (${autoRecording.id})...`);
    // Check permissions
    if (!channel.permissionsOf(this.client.bot.user.id).has('voiceConnect'))
      return void this.logger.debug(`Could not connect to ${channelId}: Missing voice connect permissions`);
    if (!isChannelNotFull(channel, this.client.bot.user.id))
      return void this.logger.debug(`Could not connect to ${channelId}: Channel is full and Move Members permission is missing`);
    if (!guild.permissionsOf(this.client.bot.user.id).has('changeNickname'))
      return void this.logger.debug(`Could not connect to ${channelId}: Missing nickname permissions`);

    // Find member
    const member = guild.members.get(autoRecording.userId) || (await guild.fetchMembers({ userIDs: [autoRecording.userId] }))[0];
    if (!member) return void (await this.delete(autoRecording));

    // Check if user can record (sanity check)
    if (parsedRewards.rewards.recordHours <= 0) return void (await this.delete(autoRecording));

    // Check guild-wide cooldown, skip if hit
    const guildCooldown = await processCooldown(`join:guild:${guildId}`, 30, 2);
    if (guildCooldown !== true) return;

    // Nickname the bot
    const selfUser = await getSelfMember(guild, this.client.bot);
    const recNick = cutoffText(`![RECORDING] ${selfUser ? (selfUser.nick ?? selfUser.username) : this.client.bot.user.username}`, 32);
    if (selfUser && (!selfUser.nick || !selfUser.nick.includes('[RECORDING]')))
      try {
        await this.client.bot.editGuildMember(guildId, '@me', { nick: recNick }, 'Setting recording status');
      } catch (e) {
        return void this.logger.warn(`Could not connect to ${channelId} while autorecording: An error occurred while changing my nickname`, e);
      }

    // Start recording
    const locale = guild.preferredLocale ?? 'en';
    const recording = new Recording(this.recorder, channel as any, member.user, createT(locale), locale, true);
    this.recorder.recordings.set(guildId, recording);
    if (autoRecording.postChannelId) {
      const postChannel = guild.channels.get(autoRecording.postChannelId);
      if (
        postChannel &&
        postChannel.permissionsOf(this.client.bot.user.id).has('sendMessages') &&
        postChannel.permissionsOf(this.client.bot.user.id).has('embedLinks')
      ) {
        const message = await this.client.bot.createMessage(postChannel.id, recording.messageContent() as any).catch(() => null);
        if (message) {
          recording.messageID = message.id;
          recording.messageChannelID = message.channel.id;
        }
      }
    }

    const error = await recording
      .start(parsedRewards, { webapp: userData?.webapp ?? false, includeBots: userData?.includeBots ?? true })
      .then(() => (recording.state === RecordingState.ERROR ? recording.stateDescription || 'Unknown error' : false))
      .catch((e) => e);

    if (error !== false) {
      const t = recording.t;
      this.client.commands.logger.error(
        `Failed to start auto-recording ${recording.id} (${guild.name}, ${guild.id}) (${member.username}#${member.discriminator}, ${member.id})`,
        error
      );
      if (typeof error !== 'string') reportAutorecordingError(member, guildId, channelId, error, recording);

      if (recording.state !== RecordingState.ERROR) {
        recording.state = RecordingState.ERROR;
        await recording.stop(true).catch(() => {});
      }

      if (recording.messageID && recording.messageChannelID)
        await this.client.bot
          .editMessage(recording.messageChannelID, recording.messageID, {
            flags: MessageFlags.IS_COMPONENTS_V2,
            components: [
              {
                type: ComponentType.CONTAINER,
                accent_color: 0xe74c3c,
                components: [
                  {
                    type: ComponentType.TEXT_DISPLAY,
                    content: `### ${t('recording.panel.error')}\n${t('recording.start_error')}\n\n**${t('common.rec_id')}:** \`${recording.id}\``
                  },
                  {
                    type: ComponentType.ACTION_ROW,
                    components: [
                      {
                        type: ComponentType.BUTTON,
                        style: ButtonStyle.LINK,
                        label: t('common.support_server'),
                        url: 'https://discord.gg/craig'
                      }
                    ]
                  }
                ]
              }
            ]
          })
          .catch(() => {});
      return;
    }

    // Try to DM user
    const dmChannel = await member.user.getDMChannel().catch(() => null);
    if (dmChannel) await dmChannel.createMessage(makeDownloadMessage(recording, parsedRewards, this.client.config, this.emojis)).catch(() => null);
  }

  async debounceCheck(channelId: string, guildId: string) {
    if (this.debounceTimeouts.has(channelId)) {
      clearTimeout(this.debounceTimeouts.get(channelId));
      this.debounceTimeouts.delete(channelId);
    }

    this.debounceTimeouts.set(
      channelId,
      setTimeout(async () => {
        await this.checkAutorecord(channelId, guildId);
        this.debounceTimeouts.delete(channelId);
      }, 2000)
    );
  }

  onVoiceChannelJoin(member: Dysnomia.Member, newChannel: Dysnomia.StageChannel | Dysnomia.VoiceChannel) {
    if (member.bot) return;
    this.debounceCheck(newChannel.id, member.guild.id);
  }

  onVoiceChannelLeave(member: Dysnomia.Member, oldChannel: Dysnomia.StageChannel | Dysnomia.VoiceChannel) {
    if (member.bot) return;
    this.debounceCheck(oldChannel.id, member.guild.id);
  }

  onVoiceChannelSwitch(
    member: Dysnomia.Member,
    newChannel: Dysnomia.StageChannel | Dysnomia.VoiceChannel,
    oldChannel: Dysnomia.StageChannel | Dysnomia.VoiceChannel
  ) {
    if (member.bot) return;
    this.debounceCheck(newChannel.id, member.guild.id);
    this.debounceCheck(oldChannel.id, member.guild.id);
  }
}
