const {
  createAudioPlayer,
  AudioPlayerStatus,
  entersState,
  VoiceConnectionStatus,
  NoSubscriberBehavior,
} = require('@discordjs/voice');
const { Routes, PermissionFlagsBits } = require('discord.js');
const fs = require('fs');
const { resolveYtDlpPath } = require('../ytdlpPathResolver');

const CHANNEL_TOPIC_MAX_LENGTH = 500; // voice channel status limit
const CHANNEL_TOPIC_MIN_INTERVAL_MS = 60 * 1000; // keep rapid skips from spamming the API
const CHANNEL_TOPIC_DEFAULT_INTERVAL_MS = 2 * 60 * 1000;

/**
 * The voice-status endpoint is rate-limited; coalesce updates and space them
 * out, backing off further on a 429.
 */
function resolveChannelTopicIntervalMs() {
  const seconds = Number.parseInt(process.env.MUSIC_CHANNEL_TOPIC_INTERVAL_SECONDS || '', 10);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.max(CHANNEL_TOPIC_MIN_INTERVAL_MS, seconds * 1000);
  }
  return CHANNEL_TOPIC_DEFAULT_INTERVAL_MS;
}

function formatSongDuration(duration) {
  if (typeof duration === 'number' && Number.isFinite(duration)) {
    const total = Math.max(0, Math.floor(duration));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    return hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      : `${minutes}:${String(seconds).padStart(2, '0')}`;
  }
  return typeof duration === 'string' ? duration.trim() : '';
}

function truncateChannelStatus(value) {
  let result = '';
  for (const char of value) {
    if (result.length + char.length > CHANNEL_TOPIC_MAX_LENGTH) break;
    result += char;
  }
  return result;
}

/**
 * Build the voice-channel status shown under the channel name while a track
 * is playing. Voice channels have no `topic`; Discord's voice status is the
 * under-name text (max 500 characters).
 *
 * @param {{ title?: string, duration?: string|number, requester?: string }} song
 * @param {number} queued
 * @param {'playing'|'paused'} state
 * @returns {string}
 */
function buildChannelTopic(song, queued = 0, state = 'playing') {
  const icon = state === 'paused' ? '⏸️' : '🎵';
  const title = String(song?.title || 'Unknown track')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = [`${icon} ${title}`];
  const duration = formatSongDuration(song?.duration);
  if (duration) parts.push(`(${duration})`);
  if (song?.requester) parts.push(`• ${song.requester}`);
  if (queued > 0) parts.push(`• ${queued} queued`);
  return truncateChannelStatus(parts.join(' '));
}

/**
 * Resolve the FFmpeg binary.
 *
 * `ffmpeg-static` is an optional dependency: the download can fail (offline CI,
 * GitHub incidents, unsupported architectures), in which case npm skips it. Fall
 * back to a system `ffmpeg` on PATH instead of crashing playback.
 */
function resolveFfmpegBinary() {
  try {
    const staticPath = require('ffmpeg-static');
    if (staticPath && fs.existsSync(staticPath)) return staticPath;
  } catch {
    // Optional dependency missing — handled by the fallback below.
  }

  console.warn('ffmpeg-static binary is unavailable — falling back to system "ffmpeg" from PATH.');
  return 'ffmpeg';
}

// yt-dlp processes we killed ourselves (skip/stop/new track/shutdown). Their exit
// arrives as `code === null` + signal, which must not be reported as a failure.
const intentionallyKilled = new WeakSet();

/**
 * A yt-dlp close event is only a real playback failure when it was not our own
 * kill, not superseded by a newer track, the player is not already idle and the
 * queue is not shutting down.
 */
function shouldReportYtDlpFailure({ code, killed, stale, playerIdle, shuttingDown }) {
  if (shuttingDown) return false;
  if (code === 0) return false;
  if (killed) return false;
  if (stale) return false;
  if (playerIdle) return false;
  return true;
}

class MusicQueue {
  constructor(guildId, client = null) {
    this.guildId = guildId;
    this.client = client;
    this.songs = [];
    this.connection = null;
    this.voiceChannelId = null;
    this.player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
      },
    });
    this.isPlaying = false;
    this.currentSong = null;
    this.disconnectTimer = null;
    this.nowPlayingMessage = null;
    this.readyLock = false;
    this.volume = 0.5; // Default volume 50%
    this.currentResource = null;
    this.autoplay = false; // Autoplay feature
    this.loop = 'off'; // 'off', 'song', or 'queue'
    this.previousSongs = []; // Track song history
    this.filters = {}; // Audio filters
    this.activeFilter = null; // Active audio filter name
    this.stay247 = false; // 24/7 mode — never auto-disconnect
    this.ffmpegProcess = null;
    this.ffmpegPath = null;
    this.isShuttingDown = false;
    this.suppressNextIdleAdvance = false;

    // Voice-channel status mirrors the current track. The status route is
    // rate-limited, so updates are coalesced and spaced (latest track wins).
    const topicFlag = String(process.env.MUSIC_CHANNEL_TOPIC_ENABLED ?? 'true').toLowerCase();
    this.channelTopicEnabled = !['false', '0', 'no', 'off'].includes(topicFlag);
    this.channelTopicIntervalMs = resolveChannelTopicIntervalMs();
    this.channelTopicTimer = null;
    this.pendingChannelTopic = null;
    this.channelTopicRunning = false;
    this.channelTopicNextAt = 0;
    this.channelTopicApplied = false;
    this.channelTopicDisabled = false;
    this.lastChannelTopic = undefined;

    this.player.on(AudioPlayerStatus.Idle, () => {
      console.log('🔄 Player entered Idle state');
      if (this.suppressNextIdleAdvance) {
        this.suppressNextIdleAdvance = false;
        return;
      }
      if (this.isShuttingDown) {
        this.isShuttingDown = false;
        return;
      }
      this.playNext();
    });

    this.player.on('error', (error) => {
      console.error('❌ Audio player error:', error);
      this.playNext();
    });

    this.player.on(AudioPlayerStatus.Playing, () => {
      console.log('▶️ Player is now playing');
    });
  }

  async setupConnection(connection) {
    this.connection = connection;
    this.voiceChannelId = connection.joinConfig?.channelId || null;

    // Wait for connection to be ready before subscribing
    try {
      await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000);
      console.log('✅ Connection is ready');
    } catch (error) {
      console.error('❌ Connection failed to become ready:', error);
      this.destroyConnectionSafely();
      throw new Error('Failed to establish voice connection', { cause: error });
    }

    // Subscribe the connection to the player after connection is ready
    this.connection.subscribe(this.player);
    console.log('✅ Player subscribed to connection');

    this.connection.on('stateChange', async (_, newState) => {
      if (newState.status === VoiceConnectionStatus.Disconnected) {
        const trackedConnection = this.connection;
        if (!trackedConnection) {
          return;
        }

        try {
          await Promise.race([
            entersState(trackedConnection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(trackedConnection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch (error) {
          const isExpectedTeardown =
            this.isShuttingDown ||
            this.connection !== trackedConnection ||
            trackedConnection.state.status === VoiceConnectionStatus.Destroyed;

          if (isExpectedTeardown) {
            return;
          }

          console.warn('⚠️ Connection lost, cleaning up...');
          this.destroyConnectionSafely();
        }
      } else if (newState.status === VoiceConnectionStatus.Destroyed) {
        this.connection = null;
        this.stop();
      } else if (
        !this.readyLock &&
        (newState.status === VoiceConnectionStatus.Connecting ||
          newState.status === VoiceConnectionStatus.Signalling)
      ) {
        this.readyLock = true;
        try {
          await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000);
        } catch {
          this.destroyConnectionSafely();
        } finally {
          this.readyLock = false;
        }
      }
    });
  }

  clearDisconnectTimer() {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  isChannelTopicEnabled() {
    return this.channelTopicEnabled && Boolean(this.client);
  }

  /**
   * Resolve the voice channel the bot is connected to. Kept after the
   * connection is destroyed so the topic can still be restored on leave.
   *
   * @returns {Promise<import('discord.js').VoiceChannel | null>}
   */
  async getVoiceChannel() {
    // Follow the bot if a moderator moves it to another voice channel.
    const guild = this.client?.guilds?.cache?.get(this.guildId);
    const currentChannelId = guild?.members?.me?.voice?.channelId;
    if (currentChannelId) this.voiceChannelId = currentChannelId;

    const channelId = this.voiceChannelId || this.connection?.joinConfig?.channelId;
    if (!channelId || !this.client) return null;

    let channel = this.client.channels.cache.get(channelId);
    if (!channel) {
      try {
        channel = await this.client.channels.fetch(channelId);
      } catch {
        return null;
      }
    }
    return channel;
  }

  /**
   * Schedule the voice-channel status for the current track. Voice channels
   * have no `topic`; Discord's under-name text is the voice status endpoint.
   * The latest request wins and PUTs are spaced by the channel edit limit.
   *
   * @param {'playing'|'paused'} state
   */
  updateChannelTopic(state = 'playing') {
    if (!this.isChannelTopicEnabled()) return;
    this.pendingChannelTopic = { type: 'song', state };
    this.scheduleChannelTopicUpdate();
  }

  /** Clear the voice status (stop, empty queue, leave). */
  restoreChannelTopic() {
    if (!this.isChannelTopicEnabled()) return;
    if (!this.channelTopicApplied) {
      // Never clear a status we did not set.
      this.pendingChannelTopic = null;
      return;
    }
    this.pendingChannelTopic = { type: 'restore', immediate: true };
    this.scheduleChannelTopicUpdate(true);
  }

  /**
   * @param {boolean} [immediate] Skip the interval once (used to clear on stop
   * while the bot is still connected, where Manage Channels is not required).
   */
  scheduleChannelTopicUpdate(immediate = false) {
    if (!this.isChannelTopicEnabled() || this.channelTopicDisabled) return;

    if (immediate && this.channelTopicTimer) {
      clearTimeout(this.channelTopicTimer);
      this.channelTopicTimer = null;
    }
    if (this.channelTopicTimer) return;

    const wait = immediate ? 0 : Math.max(0, this.channelTopicNextAt - Date.now());
    this.channelTopicTimer = setTimeout(() => {
      this.channelTopicTimer = null;
      this.flushChannelTopic().catch((error) => {
        console.warn(`⚠️ Music topic: update failed: ${error.message}`);
      });
    }, wait);
    if (typeof this.channelTopicTimer.unref === 'function') {
      this.channelTopicTimer.unref();
    }
  }

  async flushChannelTopic() {
    if (!this.isChannelTopicEnabled() || this.channelTopicDisabled) return;
    if (this.channelTopicRunning) return;

    this.channelTopicRunning = true;
    try {
      while (this.pendingChannelTopic) {
        const pending = this.pendingChannelTopic;
        const wait = pending.immediate ? 0 : this.channelTopicNextAt - Date.now();
        if (wait > 0) {
          this.scheduleChannelTopicUpdate();
          return;
        }

        this.pendingChannelTopic = null;
        await this.applyChannelTopic(pending);

        if (this.channelTopicDisabled) {
          this.pendingChannelTopic = null;
          return;
        }
      }
    } finally {
      this.channelTopicRunning = false;
      if (this.pendingChannelTopic) {
        this.scheduleChannelTopicUpdate(this.pendingChannelTopic.immediate === true);
      }
    }
  }

  /**
   * @param {{ type: 'song'|'restore', state?: 'playing'|'paused' }} pending
   */
  async applyChannelTopic(pending) {
    const channel = await this.getVoiceChannel();
    if (!channel) return;

    const me = channel.guild?.members?.me;
    const permissions = me ? channel.permissionsFor(me) : null;
    if (permissions && !permissions.has(PermissionFlagsBits.SetVoiceChannelStatus)) {
      this.channelTopicDisabled = true;
      console.warn(
        `⚠️ Music topic: missing Set Voice Channel Status in "${channel.name}"; voice status updates are disabled.`
      );
      return;
    }

    let status;
    if (pending.type === 'restore' || !this.currentSong) {
      if (!this.channelTopicApplied) return;
      status = null;
    } else {
      status = buildChannelTopic(this.currentSong, this.songs.length, pending.state);
    }

    if (status === this.lastChannelTopic) return;

    try {
      await channel.client.rest.put(Routes.channelVoiceStatus(channel.id), {
        body: { status },
        reason: status === null ? 'Music stopped' : 'Music now playing',
      });
      this.lastChannelTopic = status;
      this.channelTopicApplied = status !== null;
      this.channelTopicNextAt = Date.now() + this.channelTopicIntervalMs;
    } catch (error) {
      if (error.code === 50013) {
        this.channelTopicDisabled = true;
        console.warn(
          `⚠️ Music topic: missing Set Voice Channel Status in "${channel.name}"; voice status updates are disabled.`
        );
      } else if (error.code === 10003) {
        this.channelTopicDisabled = true;
      } else if (error.code === 429 || error.status === 429) {
        // discord.js exposes retryAfter in milliseconds; the raw API field is seconds.
        const retryAfterMs = Number(error.retryAfter);
        const rawRetrySeconds = Number(error.rawError?.retry_after);
        const waitMs =
          Number.isFinite(retryAfterMs) && retryAfterMs > 0
            ? retryAfterMs
            : Number.isFinite(rawRetrySeconds) && rawRetrySeconds > 0
              ? rawRetrySeconds * 1000
              : 5000;
        this.channelTopicNextAt = Date.now() + Math.max(5000, waitMs);
        this.pendingChannelTopic = this.pendingChannelTopic || { ...pending, immediate: false };
      } else {
        console.warn(`⚠️ Music topic: could not update "${channel.name}": ${error.message}`);
        this.channelTopicNextAt = Date.now() + this.channelTopicIntervalMs;
        this.pendingChannelTopic = this.pendingChannelTopic || { ...pending, immediate: false };
      }
    }
  }

  destroyConnectionSafely() {
    this.restoreChannelTopic();

    const connection = this.connection;
    this.connection = null;
    this.clearDisconnectTimer();

    const queues = require('../core/queues');
    queues.delete(this.guildId);

    if (!connection || connection.state.status === VoiceConnectionStatus.Destroyed) {
      return false;
    }

    connection.destroy();
    return true;
  }

  classifyYtDlpError(stderrText = '') {
    if (!stderrText) {
      return null;
    }

    if (stderrText.includes('Sign in to confirm your age')) {
      return 'This video is age-restricted and cannot be played by the bot.';
    }

    if (
      stderrText.includes('This video is unavailable') ||
      stderrText.includes('Video unavailable')
    ) {
      return 'This video is unavailable.';
    }

    if (stderrText.includes('Private video')) {
      return 'This video is private.';
    }

    return null;
  }

  addSong(song) {
    this.songs.push(song);
  }

  async playNext() {
    console.log(`🔄 playNext called - Loop: ${this.loop}, Songs in queue: ${this.songs.length}`);

    // Handle loop modes
    if (this.loop === 'song' && this.currentSong) {
      // Loop the current song
      console.log('🔁 Looping current song');
      const songToLoop = { ...this.currentSong };
      this.playSong(songToLoop);
      return;
    }

    if (this.loop === 'queue' && this.currentSong) {
      // Add current song to end of queue
      console.log('🔁 Adding song to end of queue');
      this.songs.push({ ...this.currentSong });
    }

    // Save current song to history
    if (this.currentSong) {
      this.previousSongs.push({ ...this.currentSong });
      // Keep only last 10 songs
      if (this.previousSongs.length > 10) {
        this.previousSongs.shift();
      }
    }

    if (this.songs.length === 0) {
      console.log('⏹️ No more songs in queue');

      // Try autoplay if enabled
      if (this.autoplay && this.currentSong) {
        console.log('🎲 Attempting autoplay...');
        const queued = await this.getRelatedSong();
        if (queued) return;
        console.log('🎲 Autoplay found nothing to play');
      }

      this.isPlaying = false;
      this.currentSong = null;
      this.restoreChannelTopic();

      // In 24/7 mode, never disconnect
      if (this.stay247) {
        console.log('🔄 24/7 mode active — staying in channel');
        return;
      }

      // Set a timer to disconnect after 15 seconds of inactivity
      console.log('⏱️ Setting 15 second disconnect timer');
      this.disconnectTimer = setTimeout(() => {
        if (this.connection && !this.isPlaying && this.songs.length === 0) {
          if (this.destroyConnectionSafely()) {
            console.log(`⏱️ Auto-disconnected from voice channel in guild ${this.guildId}`);
          }
        }
      }, 15000);
      return;
    }

    // Clear disconnect timer if we're playing again
    if (this.disconnectTimer) {
      console.log('⏱️ Clearing disconnect timer');
      this.clearDisconnectTimer();
    }

    this.currentSong = this.songs.shift();
    console.log(`⏭️ Playing next song: ${this.currentSong.title}`);
    await this.playSong(this.currentSong);
  }

  async playSong(song) {
    this.isPlaying = true;

    console.log('🎵 Playing song:', song);

    try {
      if (!song || !song.url) {
        console.error('❌ Invalid song URL, song:', song);
        this.playNext();
        return;
      }

      let playbackFailureHandled = false;
      let ytdlpStderr = '';

      const { createAudioResource, StreamType } = require('@discordjs/voice');
      const { spawn, spawnSync } = require('child_process');
      const path = require('path');
      const fs = require('fs');

      const handleStreamFailure = (rawError) => {
        if (playbackFailureHandled || this.isShuttingDown) {
          return;
        }

        playbackFailureHandled = true;
        const friendlyError = this.classifyYtDlpError(rawError);

        if (friendlyError) {
          console.error(`❌ Skipping "${song.title}": ${friendlyError}`);
        } else {
          console.error('❌ yt-dlp stream failed:', rawError || 'Unknown stream error');
        }

        this.suppressNextIdleAdvance = true;

        // Capture this track's children before anything else can replace them:
        // playNext() below spawns the next song's processes, and a timer that
        // dereferences `this` at fire time would kill the new track instead.
        const deadFfmpeg = this.ffmpegProcess;
        const deadYtdlp = this.ytdlpProcess;
        this.ffmpegProcess = null;
        this.ytdlpProcess = null;

        // Force the stop: with silencePaddingFrames the non-forced stop only
        // schedules silence and emits no Idle, so the flag would survive into the
        // next track and swallow its real Idle event.
        try {
          const stopped = this.player.stop(true);
          if (!stopped) this.suppressNextIdleAdvance = false;
        } catch (_) {
          this.suppressNextIdleAdvance = false;
        }

        if (deadFfmpeg && deadFfmpeg.stdin) {
          try {
            deadFfmpeg.stdin.end();
          } catch (_) {}
        }

        setTimeout(() => {
          if (deadFfmpeg) {
            try {
              deadFfmpeg.kill('SIGKILL');
            } catch (_) {}
          }
          if (deadYtdlp) {
            try {
              intentionallyKilled.add(deadYtdlp);
              deadYtdlp.kill('SIGKILL');
            } catch (_) {}
          }
        }, 100);

        this.playNext();
      };

      // Resolve FFmpeg path once to avoid blocking event loop each song
      if (!this.ffmpegPath) {
        this.ffmpegPath = resolveFfmpegBinary();
      }
      const ffmpegPath = this.ffmpegPath;

      console.log(`🎬 Using FFmpeg from: ${ffmpegPath}`);

      // Make sure connection is ready before playing
      if (!this.connection || this.connection.state.status === VoiceConnectionStatus.Destroyed) {
        console.error('❌ Connection is destroyed, cannot play');
        this.playNext();
        return;
      }

      console.log('🎧 Streaming with yt-dlp → FFmpeg pipeline...');

      // Clean up any previous processes
      if (this.ffmpegProcess) {
        try {
          this.ffmpegProcess.kill('SIGKILL');
        } catch (_) {}
        this.ffmpegProcess = null;
      }
      if (this.ytdlpProcess) {
        try {
          intentionallyKilled.add(this.ytdlpProcess);
          this.ytdlpProcess.kill('SIGKILL');
        } catch (_) {}
        this.ytdlpProcess = null;
      }

      // Resolve yt-dlp path using shared resolver
      const ytdlpPath = resolveYtDlpPath();

      console.log(`📥 Using yt-dlp from: ${ytdlpPath}`);

      // Spawn yt-dlp to download and output audio to stdout
      const ytdlpProcess = spawn(
        ytdlpPath,
        [
          '--format',
          'bestaudio/best',
          '--no-playlist',
          '--no-warnings',
          '--quiet',
          '--force-ipv4',
          '--extractor-retries',
          '3',
          '--fragment-retries',
          '3',
          '--retry-sleep',
          '2',
          '--geo-bypass',
          '--extractor-args',
          'youtube:player_client=android,web',
          '--user-agent',
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
          '--buffer-size',
          '512K',
          '--output',
          '-',
          song.url,
        ],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      // Spawn FFmpeg to convert audio to Opus
      // Build ffmpeg audio filter arguments
      const AUDIO_FILTERS = {
        bassboost: 'bass=g=10,dynaudnorm=f=150:g=15',
        nightcore: 'aresample=48000,asetrate=48000*1.25',
        vaporwave: 'aresample=48000,asetrate=48000*0.8',
        '8d': 'apulsator=hz=0.09',
        karaoke: 'stereotools=mlev=0.015',
        echo: 'aecho=0.8:0.88:60:0.4',
        loud: 'dynaudnorm=f=200',
        earrape: 'acrusher=level_in=8:level_out=18:bits=8:mode=log:aa=1',
        tremolo: 'tremolo=5:0.9',
        vibrato: 'vibrato=f=6.5:d=0.5',
        reverse: 'areverse',
        soft: 'volume=0.3',
      };

      const filterKey = this.activeFilter && AUDIO_FILTERS[this.activeFilter];
      const ffmpegArgs = [
        '-i',
        'pipe:0',
        '-analyzeduration',
        '0',
        '-probesize',
        '32',
        '-loglevel',
        '0',
      ];
      if (filterKey) {
        ffmpegArgs.push('-af', filterKey);
      }
      ffmpegArgs.push(
        '-acodec',
        'pcm_s16le',
        '-f',
        's16le',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-bufsize',
        '512k',
        'pipe:1'
      );

      const ffmpegProcess = spawn(ffmpegPath, ffmpegArgs, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });

      // Store process references
      this.ytdlpProcess = ytdlpProcess;
      this.ffmpegProcess = ffmpegProcess;

      // Pipe yt-dlp output to FFmpeg input
      ytdlpProcess.stdout.pipe(ffmpegProcess.stdin);

      // Prevent stream errors from crashing the bot
      ytdlpProcess.stdout.on('error', () => {});
      ffmpegProcess.stdin.on('error', () => {});
      ffmpegProcess.stdout.on('error', () => {});

      // Error handling
      ytdlpProcess.on('error', (err) => {
        handleStreamFailure(err.message || String(err));
      });

      ffmpegProcess.on('error', (err) => {
        console.error('❌ FFmpeg error:', err);
        if (!playbackFailureHandled) {
          this.playNext();
        }
      });

      ffmpegProcess.on('close', (code, signal) => {
        // Killed on purpose (signal) or a clean exit — nothing to report.
        if (code === 0 || signal || this.isShuttingDown || playbackFailureHandled) return;
        console.error(`❌ FFmpeg exited with code ${code}`);
      });

      ytdlpProcess.stderr.on('data', (data) => {
        const stderrChunk = data.toString();
        ytdlpStderr += stderrChunk;

        const friendlyError = this.classifyYtDlpError(ytdlpStderr);
        if (friendlyError) {
          handleStreamFailure(ytdlpStderr);
          return;
        }

        console.error('yt-dlp stderr:', stderrChunk);
      });

      ytdlpProcess.on('close', (code, signal) => {
        const isFailure = shouldReportYtDlpFailure({
          code,
          killed: intentionallyKilled.has(ytdlpProcess),
          stale: this.ytdlpProcess !== ytdlpProcess,
          playerIdle: this.player.state.status === AudioPlayerStatus.Idle,
          shuttingDown: this.isShuttingDown,
        });

        if (!isFailure) return;

        const reason =
          code === null
            ? `yt-dlp was killed (${signal || 'unknown signal'})`
            : ytdlpStderr || `yt-dlp exited with code ${code}`;

        handleStreamFailure(reason);
      });

      // Create audio resource from FFmpeg output
      const resource = createAudioResource(ffmpegProcess.stdout, {
        inputType: StreamType.Raw,
        inlineVolume: true,
        silencePaddingFrames: 5,
        metadata: {
          title: song.title,
        },
      });

      this.currentResource = resource;

      // Set volume
      if (resource.volume) {
        resource.volume.setVolume(this.volume);
      }

      // Make sure we're still subscribed (redundancy check)
      if (this.connection) {
        this.connection.subscribe(this.player);
      }

      console.log('▶️ Starting playback...');
      this.player.play(resource);
      this.updateChannelTopic('playing');

      // Wait a moment to confirm playback started
      await new Promise((resolve) => setTimeout(resolve, 100));
      console.log(`✅ Player status: ${this.player.state.status}`);
    } catch (error) {
      console.error('❌ Error playing song:', error);
      this.playNext();
    }
  }

  playPrevious() {
    if (this.previousSongs.length === 0) {
      return false;
    }

    const previousSong = this.previousSongs.pop();
    // Add current song back to front of queue if it exists
    if (this.currentSong) {
      this.songs.unshift(this.currentSong);
    }

    this.player.stop(true);
    // Manually set current song and play
    this.currentSong = null;
    this.songs.unshift(previousSong);
    return true;
  }

  setLoop(mode) {
    const validModes = ['off', 'song', 'queue'];
    if (!validModes.includes(mode)) {
      return false;
    }
    this.loop = mode;
    return true;
  }

  jump(position) {
    if (position < 1 || position > this.songs.length) {
      return false;
    }

    // Remove all songs before the position
    const skipped = position - 1;
    this.songs.splice(0, skipped);
    this.player.stop(true);
    return true;
  }

  stop() {
    this.isShuttingDown = true;
    this.clearDisconnectTimer();
    this.songs = [];

    // Detach this track's children before the forced stop: Idle fires
    // synchronously and must never see the old processes.
    const deadFfmpeg = this.ffmpegProcess;
    const deadYtdlp = this.ytdlpProcess;
    this.ffmpegProcess = null;
    this.ytdlpProcess = null;

    // Force: a non-forced stop only drains silencePaddingFrames, and while paused
    // it never reaches Idle at all. The Idle handler consumes isShuttingDown;
    // clear it here too for the already-idle case, where no event is emitted.
    this.player.stop(true);
    this.isShuttingDown = false;

    // Close FFmpeg stdin to prevent write errors
    if (deadFfmpeg && deadFfmpeg.stdin) {
      try {
        deadFfmpeg.stdin.end();
      } catch (_) {}
    }

    // Kill processes after a short delay
    setTimeout(() => {
      if (deadFfmpeg) {
        try {
          deadFfmpeg.kill('SIGKILL');
        } catch (_) {}
      }
      if (deadYtdlp) {
        try {
          intentionallyKilled.add(deadYtdlp);
          deadYtdlp.kill('SIGKILL');
        } catch (_) {}
      }
    }, 100);

    this.isPlaying = false;
    this.currentSong = null;
    this.restoreChannelTopic();
  }

  skip() {
    // Capture this track's children first: the forced stop below advances the
    // queue synchronously and replaces them with the next song's processes.
    const deadFfmpeg = this.ffmpegProcess;
    const deadYtdlp = this.ytdlpProcess;
    this.ffmpegProcess = null;
    this.ytdlpProcess = null;

    // Stop the player first (forced: Idle must fire even while paused)
    this.player.stop(true);

    // Close FFmpeg stdin to prevent write errors
    if (deadFfmpeg && deadFfmpeg.stdin) {
      try {
        deadFfmpeg.stdin.end();
      } catch (_) {}
    }

    // Kill processes after a short delay
    setTimeout(() => {
      if (deadFfmpeg) {
        try {
          deadFfmpeg.kill('SIGKILL');
        } catch (_) {}
      }
      if (deadYtdlp) {
        try {
          intentionallyKilled.add(deadYtdlp);
          deadYtdlp.kill('SIGKILL');
        } catch (_) {}
      }
    }, 100);
  }

  pause() {
    this.player.pause();
    this.updateChannelTopic('paused');
  }

  resume() {
    this.player.unpause();
    this.updateChannelTopic('playing');
  }

  setVolume(volume) {
    // Clamp volume between 0 and 2 (0% to 200%)
    this.volume = Math.max(0, Math.min(2, volume));
    if (this.currentResource && this.currentResource.volume) {
      this.currentResource.volume.setVolume(this.volume);
    }
    return Math.round(this.volume * 100); // Return percentage
  }

  increaseVolume() {
    return this.setVolume(this.volume + 0.1);
  }

  decreaseVolume() {
    return this.setVolume(this.volume - 0.1);
  }

  /**
   * Queue a related track for autoplay.
   * @returns {Promise<boolean>} true when a song was queued and playback restarted
   */
  async getRelatedSong() {
    if (!this.currentSong || !this.currentSong.url) return false;

    try {
      // Autoplay — search a related track by the current song's title.
      const { searchYouTube } = require('./youtubeSearch');
      const related = await searchYouTube(this.currentSong.title, { limit: 5 });

      // Get a random video from results (not the same as current)
      const relatedVideos = related.filter((v) => v.url !== this.currentSong.url);
      if (relatedVideos.length === 0) return false;

      const randomVideo = relatedVideos[Math.floor(Math.random() * relatedVideos.length)];

      const song = {
        title: randomVideo.title,
        url: randomVideo.url,
        duration: randomVideo.durationInSec || 0,
        thumbnail: randomVideo.thumbnails?.[0]?.url,
        requester: 'Autoplay',
      };

      this.addSong(song);
      console.log('🎵 Autoplay added:', song.title);
      this.playNext();
      return true;
    } catch (error) {
      console.error('Error getting related song:', error);
      this.isPlaying = false;
      return false;
    }
  }
}

module.exports = MusicQueue;
module.exports.resolveFfmpegBinary = resolveFfmpegBinary;
module.exports.shouldReportYtDlpFailure = shouldReportYtDlpFailure;
module.exports.buildChannelTopic = buildChannelTopic;
module.exports.resolveChannelTopicIntervalMs = resolveChannelTopicIntervalMs;
