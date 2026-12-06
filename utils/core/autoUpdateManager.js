const fs = require('fs/promises');
const path = require('path');
const https = require('https');
const { spawn, spawnSync } = require('child_process');
const { scheduleSelfRestart } = require('./selfRestart');

const ROOT_DIR = path.join(__dirname, '..', '..');
const DATA_FILE = process.env.AUTO_UPDATE_STATE_FILE
  ? path.resolve(process.env.AUTO_UPDATE_STATE_FILE)
  : path.join(ROOT_DIR, 'data', 'autoUpdateState.json');
const UPDATER_PATH = path.join(ROOT_DIR, 'self updater', 'updater.py');
const UPDATER_LOCK_PATH = path.join(ROOT_DIR, 'data', 'updater.lock');
const REPO = 'BlackAngelSk/discordbotlast';

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseInteger(
  value,
  fallback,
  min = Number.MIN_SAFE_INTEGER,
  max = Number.MAX_SAFE_INTEGER
) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function truncate(text, max = 1200) {
  const value = String(text || '').trim();
  if (!value) return '';
  if (value.length <= max) return value;
  return `${value.slice(0, max)}...`;
}

function shortSha(sha) {
  const value = String(sha || '').trim();
  return value ? value.slice(0, 8) : 'none';
}

/**
 * Extract the newest commit SHA from GitHub's public Atom commit feed.
 * The feed is not part of the REST API quota, so this is the normal path.
 *
 * @param {string} xml
 * @returns {string | null}
 */
function parseCommitFeed(xml) {
  const text = String(xml || '');
  const idMatch = text.match(/<id>\s*tag:github\.com,2008:Grit::Commit\/([0-9a-f]{40})\s*<\/id>/i);
  if (idMatch) return idMatch[1].toLowerCase();

  const linkMatch = text.match(/\/commit\/([0-9a-f]{40})(?:["'<\s])/i);
  return linkMatch ? linkMatch[1].toLowerCase() : null;
}

/**
 * Treat the `.env.example` placeholder as "no token" instead of sending it as
 * a Bearer token, which would make every GitHub API call fail with 401.
 *
 * @param {string | undefined} value
 * @returns {string}
 */
function sanitizeGithubToken(value) {
  const token = String(value || '').trim();
  if (!token) return '';
  const lowered = token.toLowerCase();
  if (
    lowered.includes('optional') ||
    lowered.includes('placeholder') ||
    lowered.includes('your_') ||
    lowered === 'changeme'
  ) {
    return '';
  }
  return token;
}

/**
 * Resolve a Python 3 interpreter that actually runs on this machine.
 * Windows often has `py` and no `python3`; some installs only expose `python`.
 *
 * @returns {string}
 */
function resolvePythonExecutable() {
  const envExe = String(process.env.PYTHON_EXE || '').trim();
  if (envExe) {
    const probe = spawnSync(envExe, ['--version'], {
      windowsHide: true,
      timeout: 5000,
      stdio: 'ignore',
    });
    if (!probe.error && probe.status === 0) return envExe;
    console.warn(`Auto updater: PYTHON_EXE="${envExe}" did not run; trying auto-detection.`);
  }

  const candidates =
    process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], {
      windowsHide: true,
      timeout: 5000,
      stdio: 'ignore',
    });
    if (!probe.error && probe.status === 0) return candidate;
  }

  return process.platform === 'win32' ? 'python' : 'python3';
}

class AutoUpdateManager {
  constructor() {
    this.timer = null;
    this.checkInFlight = false;
    this.started = false;
    this.scheduleRestart = scheduleSelfRestart;
  }

  isEnabled() {
    // New installs (see .env.example) auto-update; set AUTO_UPDATE_ENABLED=false
    // to opt out. An existing .env that predates the flag used to stay silent.
    return parseBoolean(process.env.AUTO_UPDATE_ENABLED, true);
  }

  getRef() {
    return String(process.env.AUTO_UPDATE_REF || 'main').trim() || 'main';
  }

  getIntervalSeconds() {
    return parseInteger(process.env.AUTO_UPDATE_INTERVAL_SECONDS, 900, 60, 86400);
  }

  getInitialDelaySeconds() {
    return parseInteger(process.env.AUTO_UPDATE_INITIAL_DELAY_SECONDS, 45, 0, 3600);
  }

  getRestartDelayMs() {
    return parseInteger(process.env.AUTO_UPDATE_RESTART_DELAY_MS, 2000, 250, 120000);
  }

  getBackupEnabled() {
    return parseBoolean(process.env.AUTO_UPDATE_BACKUP, true);
  }

  getDeleteMissingEnabled() {
    return parseBoolean(process.env.AUTO_UPDATE_DELETE_MISSING, false);
  }

  getPythonExecutable() {
    return resolvePythonExecutable();
  }

  /**
   * HEAD of the local checkout, when this is a git clone. Used to avoid
   * reinstalling the same commit (and overwriting uncommitted work) on the
   * first run after upgrading from a version without update state.
   *
   * @returns {string}
   */
  getLocalHeadSha() {
    const result = this.runGit(['rev-parse', 'HEAD']);
    if (result && result.status === 0) return String(result.stdout || '').trim();
    return '';
  }

  /**
   * @param {string[]} args
   * @returns {import('child_process').SpawnSyncReturns<string> | null}
   */
  runGit(args) {
    try {
      return spawnSync('git', args, {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
    } catch {
      // Git is optional; release zips do not ship a .git directory.
      return null;
    }
  }

  /**
   * @param {string} ancestorSha
   * @param {string} descendantSha
   * @returns {boolean}
   */
  isAncestor(ancestorSha, descendantSha) {
    const result = this.runGit(['merge-base', '--is-ancestor', ancestorSha, descendantSha]);
    return Boolean(result && result.status === 0);
  }

  /**
   * Compare the local checkout with a remote commit so auto-update never
   * downgrades work that is ahead of GitHub or overwrites a diverged tree.
   *
   * @param {string} remoteSha
   * @returns {{ relation: 'equal' | 'ahead' | 'behind' | 'diverged' | 'unknown', localSha: string }}
   */
  compareLocalToRemote(remoteSha) {
    const localSha = this.getLocalHeadSha();
    if (!localSha) return { relation: 'unknown', localSha: '' };
    if (localSha === remoteSha) return { relation: 'equal', localSha };

    const shallow = this.runGit(['rev-parse', '--is-shallow-repository']);
    if (shallow && shallow.status === 0 && String(shallow.stdout || '').trim() === 'true') {
      // A depth-1 clone cannot prove ancestry; let the updater advance it.
      return { relation: 'behind', localSha };
    }

    const remoteIsAncestor = this.isAncestor(remoteSha, localSha);
    const localIsAncestor = this.isAncestor(localSha, remoteSha);

    if (remoteIsAncestor && !localIsAncestor) return { relation: 'ahead', localSha };
    if (localIsAncestor && !remoteIsAncestor) return { relation: 'behind', localSha };
    if (remoteIsAncestor && localIsAncestor) return { relation: 'equal', localSha };
    return { relation: 'diverged', localSha };
  }

  async start() {
    if (this.started) return;
    this.started = true;

    if (!this.isEnabled()) {
      console.log('Auto updater: disabled (set AUTO_UPDATE_ENABLED=true to enable).');
      return;
    }

    try {
      await fs.access(UPDATER_PATH);
    } catch {
      console.warn(`Auto updater: updater script not found at ${UPDATER_PATH}`);
      return;
    }

    const pythonExe = this.getPythonExecutable();
    const pythonProbe = spawnSync(pythonExe, ['--version'], {
      windowsHide: true,
      timeout: 5000,
      stdio: 'ignore',
    });
    if (pythonProbe.error || pythonProbe.status !== 0) {
      console.warn(
        `Auto updater: Python 3 not found (tried "${pythonExe}"); install Python or set PYTHON_EXE.`
      );
      return;
    }

    const intervalSeconds = this.getIntervalSeconds();
    const initialDelaySeconds = this.getInitialDelaySeconds();

    console.log(
      `Auto updater: enabled (repo=${REPO}, ref=${this.getRef()}, interval=${intervalSeconds}s, initialDelay=${initialDelaySeconds}s).`
    );

    setTimeout(() => {
      this.checkNow('startup').catch((error) => {
        console.error('Auto updater startup check failed:', error.message);
      });
    }, initialDelaySeconds * 1000);

    this.timer = setInterval(() => {
      this.checkNow('interval').catch((error) => {
        console.error('Auto updater interval check failed:', error.message);
      });
    }, intervalSeconds * 1000);

    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  async readState() {
    try {
      const raw = await fs.readFile(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      console.error('Auto updater: failed to read state file:', error.message);
      return {};
    }
  }

  async writeState(state) {
    const parent = path.dirname(DATA_FILE);
    await fs.mkdir(parent, { recursive: true });
    await fs.writeFile(DATA_FILE, JSON.stringify(state, null, 2));
  }

  /**
   * Stamp the checkout with the commit that was just installed, so the next
   * `start.bat` title shows a real build even when the source ZIP had no
   * build-info.txt. A GitHub Actions artifact still carries its own stamp.
   *
   * @param {string} sha
   * @returns {Promise<string>}
   */
  async writeBuildStamp(sha) {
    try {
      const packageJson = JSON.parse(
        await fs.readFile(path.join(ROOT_DIR, 'package.json'), 'utf8')
      );
      const version = String(packageJson.version || '0.0.0').trim();
      const stamp = `${version}+${shortSha(sha).slice(0, 7)}`;
      await fs.writeFile(path.join(ROOT_DIR, 'build-info.txt'), `${stamp}\r\n`, 'utf8');
      console.log(`Auto updater: build stamp ${stamp}.`);
      return stamp;
    } catch (error) {
      console.warn(`Auto updater: could not write build-info.txt: ${error.message}`);
      return '';
    }
  }

  async fetchRemoteSha(ref) {
    // GitHub's public Atom feed is not subject to the 60/hour unauthenticated
    // API quota. Use it first; fall back to the API (with GITHUB_TOKEN when
    // present) for private refs, feed outages, or unusual branch names.
    try {
      return await this.fetchRemoteShaFromFeed(ref);
    } catch (feedError) {
      try {
        return await this.fetchRemoteShaFromApi(ref);
      } catch (apiError) {
        throw new Error(
          `GitHub commit lookup failed (feed: ${feedError.message}; API: ${apiError.message})`,
          { cause: apiError }
        );
      }
    }
  }

  fetchRemoteShaFromFeed(ref) {
    const refPath = String(ref)
      .split('/')
      .map((part) => encodeURIComponent(part))
      .join('/');
    const feedUrl = `https://github.com/${REPO}/commits/${refPath}.atom`;

    return new Promise((resolve, reject) => {
      const req = https.get(
        feedUrl,
        {
          headers: {
            'User-Agent': 'discordbot-auto-updater',
            Accept: 'application/atom+xml, application/xml;q=0.9, */*;q=0.8',
          },
          timeout: 20000,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              return reject(new Error(`GitHub commit feed HTTP ${res.statusCode}`));
            }

            const sha = parseCommitFeed(body);
            if (!sha) {
              return reject(new Error('GitHub commit feed did not include a commit sha'));
            }
            resolve(sha);
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error('GitHub commit feed request timed out'));
      });
      req.on('error', reject);
    });
  }

  fetchRemoteShaFromApi(ref) {
    const token = sanitizeGithubToken(process.env.GITHUB_TOKEN);
    const options = {
      hostname: 'api.github.com',
      path: `/repos/${REPO}/commits/${encodeURIComponent(ref)}`,
      method: 'GET',
      headers: {
        'User-Agent': 'discordbot-auto-updater',
        Accept: 'application/vnd.github+json',
      },
      timeout: 20000,
    };

    if (token) {
      options.headers.Authorization = `Bearer ${token}`;
    }

    return new Promise((resolve, reject) => {
      const req = https.request(options, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(
              new Error(
                `GitHub API HTTP ${res.statusCode}: ${truncate(body, 300) || 'Unknown error'}`
              )
            );
          }

          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return reject(new Error('Invalid JSON response from GitHub API'));
          }

          const sha = String(parsed?.sha || '').trim();
          if (!sha) {
            return reject(new Error('GitHub API response did not include commit sha'));
          }

          resolve(sha);
        });
      });

      req.on('timeout', () => {
        req.destroy(new Error('GitHub API request timed out'));
      });
      req.on('error', reject);
      req.end();
    });
  }

  runUpdater(ref) {
    const pythonExe = this.getPythonExecutable();
    const args = [
      UPDATER_PATH,
      '--lock-file',
      UPDATER_LOCK_PATH,
      'redo',
      '--target',
      ROOT_DIR,
      '--ref',
      ref,
    ];

    if (this.getBackupEnabled()) {
      args.push('--backup');
    }

    if (this.getDeleteMissingEnabled()) {
      args.push('--delete-missing');
    }

    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';

      const child = spawn(pythonExe, args, {
        cwd: ROOT_DIR,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });

      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      child.on('error', (error) => {
        resolve({
          success: false,
          exitCode: -1,
          stdout,
          stderr: `${stderr}\n${error.message}`.trim(),
        });
      });

      child.on('close', (exitCode) => {
        resolve({
          success: exitCode === 0,
          exitCode,
          stdout,
          stderr,
        });
      });
    });
  }

  async checkNow(trigger = 'manual', options = {}) {
    const force = parseBoolean(options?.force, false);
    const applyUpdate = options?.applyUpdate !== false;

    if (!this.isEnabled() && !force) {
      return {
        success: false,
        status: 'disabled',
        trigger,
        message: 'Auto updater is disabled',
      };
    }

    if (this.checkInFlight) {
      return {
        success: false,
        status: 'in-progress',
        trigger,
        message: 'An update check is already running',
      };
    }

    this.checkInFlight = true;

    try {
      const ref = this.getRef();
      const latestSha = await this.fetchRemoteSha(ref);
      const state = await this.readState();
      const nowIso = new Date().toISOString();

      const nextState = {
        ...state,
        repo: REPO,
        ref,
        lastCheckedAt: nowIso,
        lastRemoteSha: latestSha,
      };

      await this.writeState(nextState);

      const lastAppliedSha = String(state.lastAppliedSha || '').trim();
      const shouldUpdate = !lastAppliedSha || lastAppliedSha !== latestSha;

      if (shouldUpdate) {
        const { relation, localSha } = this.compareLocalToRemote(latestSha);

        if (relation === 'equal') {
          await this.writeState({
            ...nextState,
            lastAppliedSha: latestSha,
            lastUpdatedAt: nowIso,
          });
          console.log(
            `Auto updater: local checkout is already at ${latestSha.slice(0, 8)}; nothing to install.`
          );
          return {
            success: true,
            status: 'up-to-date',
            trigger,
            ref,
            latestSha,
            latestShortSha: shortSha(latestSha),
            lastAppliedSha: latestSha,
            lastAppliedShortSha: shortSha(latestSha),
          };
        }

        if (relation === 'ahead' || relation === 'diverged') {
          console.log(
            `Auto updater: local checkout is ${relation} of ${ref} (${shortSha(localSha)} vs ${shortSha(latestSha)}); not overwriting it.`
          );
          return {
            success: true,
            status: 'up-to-date',
            trigger,
            ref,
            latestSha,
            latestShortSha: shortSha(latestSha),
            lastAppliedSha,
            lastAppliedShortSha: shortSha(lastAppliedSha),
            localRelation: relation,
            localSha,
            message: `Local checkout is ${relation} of the remote; auto-update skipped.`,
          };
        }
      }

      if (!shouldUpdate) {
        console.log(`Auto updater: no new commits on ${ref} (${latestSha.slice(0, 8)}).`);
        return {
          success: true,
          status: 'up-to-date',
          trigger,
          ref,
          latestSha,
          latestShortSha: shortSha(latestSha),
          lastAppliedSha,
          lastAppliedShortSha: shortSha(lastAppliedSha),
        };
      }

      if (!applyUpdate) {
        console.log(
          `Auto updater: update available (${shortSha(lastAppliedSha)} -> ${shortSha(latestSha)}), applyUpdate=false.`
        );
        return {
          success: true,
          status: 'update-available',
          trigger,
          ref,
          latestSha,
          latestShortSha: shortSha(latestSha),
          lastAppliedSha,
          lastAppliedShortSha: shortSha(lastAppliedSha),
        };
      }

      console.log(
        `Auto updater: update detected (${lastAppliedSha ? lastAppliedSha.slice(0, 8) : 'none'} -> ${latestSha.slice(0, 8)}), trigger=${trigger}.`
      );

      const result = await this.runUpdater(ref);

      if (!result.success) {
        await this.writeState({
          ...nextState,
          lastFailedAt: new Date().toISOString(),
          lastFailure: {
            exitCode: result.exitCode,
            stderr: truncate(result.stderr, 1200),
            stdout: truncate(result.stdout, 1200),
          },
        });

        console.error(`Auto updater: update failed (exit code ${result.exitCode}).`);
        if (result.stderr) {
          console.error(`Auto updater stderr: ${truncate(result.stderr, 1200)}`);
        }
        return {
          success: false,
          status: 'update-failed',
          trigger,
          ref,
          latestSha,
          latestShortSha: shortSha(latestSha),
          lastAppliedSha,
          lastAppliedShortSha: shortSha(lastAppliedSha),
          exitCode: result.exitCode,
          stderr: truncate(result.stderr, 1200),
          stdout: truncate(result.stdout, 1200),
        };
      }

      await this.writeState({
        ...nextState,
        lastAppliedSha: latestSha,
        lastUpdatedAt: new Date().toISOString(),
        lastSuccess: {
          exitCode: result.exitCode,
          stdout: truncate(result.stdout, 1200),
        },
        lastFailedAt: null,
        lastFailure: null,
      });

      await this.writeBuildStamp(latestSha);

      const delayMs = this.getRestartDelayMs();
      let restartMode = 'scheduled';
      try {
        restartMode = this.scheduleRestart({ rootDir: ROOT_DIR, delayMs, logger: console });
        console.log(
          `Auto updater: update installed successfully (${restartMode}), restarting in ${delayMs}ms.`
        );
      } catch (error) {
        restartMode = 'failed';
        console.error(`Auto updater: update installed but restart failed: ${error.message}`);
        setTimeout(() => {
          process.exit(0);
        }, delayMs);
      }

      return {
        success: true,
        status: 'updated',
        trigger,
        ref,
        latestSha,
        latestShortSha: shortSha(latestSha),
        previousSha: lastAppliedSha,
        previousShortSha: shortSha(lastAppliedSha),
        restartInMs: delayMs,
        restartMode,
        exitCode: result.exitCode,
        stdout: truncate(result.stdout, 1200),
      };
    } catch (error) {
      console.error(`Auto updater: check failed (${error.message}).`);
      return {
        success: false,
        status: 'error',
        trigger,
        message: error.message,
      };
    } finally {
      this.checkInFlight = false;
    }
  }
}

const autoUpdateManager = new AutoUpdateManager();
autoUpdateManager.resolvePythonExecutable = resolvePythonExecutable;
autoUpdateManager.sanitizeGithubToken = sanitizeGithubToken;
autoUpdateManager.parseCommitFeed = parseCommitFeed;
module.exports = autoUpdateManager;
