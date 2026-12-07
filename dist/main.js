'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_STORAGE_URL = 'http://172.28.0.1:8082';
const DEFAULT_MOUNT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 500;

function parseBoolean(raw) {
  if (typeof raw === 'boolean') return raw;
  const norm = String(raw ?? '').trim().toLowerCase();
  return norm === 'true' || norm === '1' || norm === 'yes';
}

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function expandHome(targetPath, env) {
  if (!targetPath) return targetPath;
  const home = env.HOME || os.homedir();
  if (targetPath === '~') return home;
  if (targetPath.startsWith('~/')) return path.join(home, targetPath.slice(2));
  return targetPath;
}

function appendFileCommand(filePath, key, value) {
  if (!filePath) return;
  const str = String(value);
  if (str.includes('\n') || str.includes('\r')) {
    const delim = `LEBIT_EOF_${crypto.randomBytes(8).toString('hex')}`;
    fs.appendFileSync(filePath, `${key}<<${delim}\n${str}\n${delim}\n`, 'utf8');
  } else {
    fs.appendFileSync(filePath, `${key}=${str}\n`, 'utf8');
  }
}

function parseExistingLeases(raw) {
  if (!raw || !String(raw).trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postJsonWithRetry(url, token, payload, opts) {
  const { timeoutMs, maxAttempts, retryBaseMs, fetchImpl = fetch } = opts;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const bodyText = await resp.text();
      if (resp.ok) {
        try {
          return JSON.parse(bodyText);
        } catch (parseErr) {
          throw new Error(`Invalid JSON from ${url}: ${parseErr.message}`);
        }
      }

      const err = new Error(`HTTP ${resp.status} from ${url}: ${bodyText.slice(0, 512)}`);
      err.status = resp.status;
      if (!isRetryableStatus(resp.status) || attempt === maxAttempts) {
        throw err;
      }
      lastErr = err;
    } catch (err) {
      if (err && typeof err.status === 'number' && !isRetryableStatus(err.status)) {
        throw err;
      }
      lastErr = err;
      if (attempt === maxAttempts) {
        throw lastErr;
      }
    } finally {
      clearTimeout(timer);
    }

    const backoff = retryBaseMs * Math.pow(2, attempt - 1);
    console.log(
      `::notice::Transient error mounting LebitSH Sticky Disk (attempt ${attempt}/${maxAttempts}): ${lastErr.message}; retrying in ${backoff}ms...`
    );
    await sleep(backoff);
  }

  throw lastErr;
}

function createSymlinkClean(mountPath, targetPath) {
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true });

  // Remove any existing file, directory, or dangling symlink cleanly before linking.
  try {
    fs.lstatSync(targetPath);
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw err;
    }
  }

  fs.symlinkSync(mountPath, targetPath);
}

async function runMain(env = process.env, opts = {}) {
  const diskKey = (env.INPUT_KEY || '').trim();
  const rawTargetPath = (env.INPUT_PATH || '').trim();
  const readOnly = parseBoolean(env['INPUT_READ-ONLY'] ?? env.INPUT_READ_ONLY ?? 'false');

  if (!diskKey) {
    throw new Error('Input "key" is required.');
  }
  if (!rawTargetPath) {
    throw new Error('Input "path" is required.');
  }

  const targetPath = expandHome(rawTargetPath, env);
  const storageUrl = (env.LEBIT_STORAGE_URL || DEFAULT_STORAGE_URL).replace(/\/+$/, '');
  const jobToken = (env.LEBIT_JOB_TOKEN || env.LEBIT_STICKYDISK_TOKEN || '').trim();

  if (!jobToken) {
    console.log(
      `::warning::LEBIT_JOB_TOKEN not set; creating empty directory at ${targetPath} instead of mounting LebitSH Sticky Disk.`
    );
    fs.mkdirSync(targetPath, { recursive: true });
    return { mounted: false, targetPath, readOnly };
  }

  const payload = {
    job_id: env.LEBIT_JOB_ID || 'local',
    repo_full_name: env.GITHUB_REPOSITORY || '',
    disk_key: diskKey,
    disk_type: 'stickydisk',
    branch: env.GITHUB_REF_NAME || 'main',
    event: env.GITHUB_EVENT_NAME || 'push',
    read_only: readOnly,
  };

  const timeoutMs = parsePositiveInt(env.LEBIT_STICKYDISK_MOUNT_TIMEOUT_MS, DEFAULT_MOUNT_TIMEOUT_MS);
  const maxAttempts = parsePositiveInt(env.LEBIT_STICKYDISK_MOUNT_RETRIES, DEFAULT_MAX_ATTEMPTS);
  const retryBaseMs = parsePositiveInt(env.LEBIT_STICKYDISK_RETRY_BASE_MS, DEFAULT_RETRY_BASE_MS);

  const resp = await postJsonWithRetry(`${storageUrl}/v1/stickydisk/mount`, jobToken, payload, {
    timeoutMs,
    maxAttempts,
    retryBaseMs,
    fetchImpl: opts.fetchImpl || fetch,
  });

  const leaseId = String(resp.lease_id || '').trim();
  const containerPath = String(resp.container_mount_path || '').trim();
  const hostPath = String(resp.mount_path || '').trim();

  // Prefer container-visible bind path (/lebit-mounts/<lease_id>) inside container sandboxes,
  // falling back to host/virtio-blk path on bare-metal or Firecracker MicroVMs.
  let mountPath = hostPath;
  if (containerPath && fs.existsSync(path.dirname(containerPath))) {
    mountPath = containerPath;
  }

  if (!leaseId || !mountPath) {
    throw new Error(
      `LebitSH storage mount response missing lease_id or mount_path: ${JSON.stringify(resp)}`
    );
  }

  createSymlinkClean(mountPath, targetPath);

  // Append lease record to GITHUB_STATE JSON array (supports multiple stickydisks per job
  // without ever clobbering LEBIT_STICKYDISK_LEASE_ID in GITHUB_ENV).
  const leases = parseExistingLeases(env.STATE_LEASES);
  const record = {
    lease_id: leaseId,
    disk_key: diskKey,
    target_path: targetPath,
    mount_path: mountPath,
    read_only: readOnly,
    default_branch: env.GITHUB_BASE_REF || 'main',
    storage_url: storageUrl,
  };
  leases.push(record);

  appendFileCommand(env.GITHUB_STATE, 'LEASES', JSON.stringify(leases));
  appendFileCommand(env.GITHUB_OUTPUT, 'lease-id', leaseId);
  appendFileCommand(env.GITHUB_OUTPUT, 'mount-path', mountPath);

  const modeLabel = readOnly ? 'read-only' : 'read-write';
  console.log(
    `Mounted LebitSH Sticky Disk '${diskKey}' (lease=${leaseId}, mode=${modeLabel}, hydrated=${Boolean(
      resp.hydrated
    )}) -> ${targetPath} (backing=${mountPath})`
  );

  return { mounted: true, lease: record, leases };
}

if (require.main === module) {
  runMain().catch((err) => {
    console.error(`::error::LebitSH Sticky Disk mount failed: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
}

module.exports = {
  runMain,
  parseBoolean,
  parseExistingLeases,
  expandHome,
  createSymlinkClean,
};
