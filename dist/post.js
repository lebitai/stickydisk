'use strict';

const DEFAULT_STORAGE_URL = 'http://172.28.0.1:8082';
const DEFAULT_COMMIT_TIMEOUT_MS = 60_000;
const DEFAULT_ABORT_TIMEOUT_MS = 15_000;

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parseLeases(raw) {
  if (!raw || !String(raw).trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.log(`::warning::Unable to parse STATE_LEASES JSON: ${err.message}`);
    return [];
  }
}

async function postJson(url, token, payload, timeoutMs, fetchImpl = fetch) {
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
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: resp.ok, status: resp.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

async function runPost(env = process.env, opts = {}) {
  const leases = parseLeases(env.STATE_LEASES);
  if (leases.length === 0) {
    return { processed: 0, results: [] };
  }

  const jobToken = (env.LEBIT_JOB_TOKEN || env.LEBIT_STICKYDISK_TOKEN || '').trim();
  if (!jobToken) {
    console.log('::warning::LEBIT_JOB_TOKEN not set during Sticky Disk post step; skipping commit/release.');
    return { processed: 0, results: [] };
  }

  const commitTimeoutMs = parsePositiveInt(
    env.LEBIT_STICKYDISK_COMMIT_TIMEOUT_MS,
    DEFAULT_COMMIT_TIMEOUT_MS
  );
  const abortTimeoutMs = parsePositiveInt(
    env.LEBIT_STICKYDISK_ABORT_TIMEOUT_MS,
    DEFAULT_ABORT_TIMEOUT_MS
  );
  const fetchImpl = opts.fetchImpl || fetch;

  const results = [];
  for (const lease of leases) {
    if (!lease || !lease.lease_id) continue;
    const leaseId = String(lease.lease_id).trim();
    const diskKey = lease.disk_key || leaseId;
    const storageUrl = String(lease.storage_url || env.LEBIT_STORAGE_URL || DEFAULT_STORAGE_URL).replace(
      /\/+$/,
      ''
    );

    if (lease.read_only === true) {
      const abortUrl = `${storageUrl}/v1/stickydisk/abort`;
      try {
        const res = await postJson(abortUrl, jobToken, { lease_id: leaseId }, abortTimeoutMs, fetchImpl);
        if (res.ok) {
          console.log(
            `Released read-only LebitSH Sticky Disk '${diskKey}' (lease=${leaseId}) via /abort without committing.`
          );
          results.push({ lease_id: leaseId, action: 'abort', ok: true });
        } else {
          console.log(
            `::warning::Failed to release read-only Sticky Disk '${diskKey}' (lease=${leaseId}): HTTP ${res.status} ${res.text.slice(0, 256)}`
          );
          results.push({ lease_id: leaseId, action: 'abort', ok: false, status: res.status });
        }
      } catch (err) {
        console.log(
          `::warning::Error releasing read-only Sticky Disk '${diskKey}' (lease=${leaseId}): ${err.message}`
        );
        results.push({ lease_id: leaseId, action: 'abort', ok: false, error: err.message });
      }
      continue;
    }

    const commitUrl = `${storageUrl}/v1/stickydisk/commit`;
    const defaultBranch = lease.default_branch || env.GITHUB_BASE_REF || 'main';
    try {
      const res = await postJson(
        commitUrl,
        jobToken,
        { lease_id: leaseId, default_branch: defaultBranch },
        commitTimeoutMs,
        fetchImpl
      );
      if (res.ok) {
        const committed = res.json && typeof res.json.committed === 'boolean' ? res.json.committed : true;
        const reason = res.json && res.json.reason ? ` (${res.json.reason})` : '';
        console.log(
          `Finalized LebitSH Sticky Disk '${diskKey}' (lease=${leaseId}, committed=${committed})${reason}`
        );
        results.push({ lease_id: leaseId, action: 'commit', ok: true, committed });
      } else {
        console.log(
          `::warning::Failed to commit LebitSH Sticky Disk '${diskKey}' (lease=${leaseId}): HTTP ${res.status} ${res.text.slice(0, 512)}`
        );
        results.push({ lease_id: leaseId, action: 'commit', ok: false, status: res.status });
      }
    } catch (err) {
      console.log(
        `::warning::Error committing LebitSH Sticky Disk '${diskKey}' (lease=${leaseId}, timeout=${commitTimeoutMs}ms): ${err.message}`
      );
      results.push({ lease_id: leaseId, action: 'commit', ok: false, error: err.message });
    }
  }

  return { processed: results.length, results };
}

if (require.main === module) {
  runPost().catch((err) => {
    // Post step falls back cleanly and never fails an already-completed job.
    console.log(`::warning::LebitSH Sticky Disk post step encountered an unexpected error: ${err && err.message ? err.message : err}`);
  });
}

module.exports = {
  runPost,
  parseLeases,
};
