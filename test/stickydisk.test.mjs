import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, before, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAIN_SCRIPT = path.resolve(__dirname, '../dist/main.js');
const POST_SCRIPT = path.resolve(__dirname, '../dist/post.js');

function parseGitHubFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const out = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const heredocMatch = line.match(/^([^=]+)<<(.+)$/);
    if (heredocMatch) {
      const [, key, delim] = heredocMatch;
      const buf = [];
      for (i += 1; i < lines.length && lines[i] !== delim; i += 1) {
        buf.push(lines[i]);
      }
      out[key] = buf.join('\n');
      continue;
    }
    const eq = line.indexOf('=');
    if (eq !== -1) {
      out[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return out;
}

describe('lebitai/stickydisk node20 action', () => {
  let server;
  let baseUrl;
  let tmpRoot;
  let backingRoot;
  let requests;
  let mountHandlerOverride;
  let commitHandlerOverride;
  let leaseCounter = 0;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lebit-stickydisk-test-'));
    backingRoot = path.join(tmpRoot, 'backing');
    fs.mkdirSync(backingRoot, { recursive: true });
    requests = [];

    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          body = { _raw: rawBody };
        }
        requests.push({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization || '',
          body,
        });

        if (req.url === '/v1/stickydisk/mount' && req.method === 'POST') {
          if (mountHandlerOverride) {
            return mountHandlerOverride(req, res, body);
          }
          leaseCounter += 1;
          const leaseId = `lease-${leaseCounter}`;
          const mountDir = path.join(backingRoot, leaseId);
          fs.mkdirSync(mountDir, { recursive: true });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              lease_id: leaseId,
              mount_path: mountDir,
              container_mount_path: mountDir,
              hydrated: true,
            })
          );
          return;
        }

        if (req.url === '/v1/stickydisk/commit' && req.method === 'POST') {
          if (commitHandlerOverride) {
            return commitHandlerOverride(req, res, body);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ committed: true, lease_id: body.lease_id }));
          return;
        }

        if (req.url === '/v1/stickydisk/abort' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ aborted: true, lease_id: body.lease_id }));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeEnv(extra = {}) {
    const runDir = fs.mkdtempSync(path.join(tmpRoot, 'run-'));
    const stateFile = path.join(runDir, 'state');
    const outputFile = path.join(runDir, 'output');
    const envFile = path.join(runDir, 'env');
    fs.writeFileSync(stateFile, '');
    fs.writeFileSync(outputFile, '');
    fs.writeFileSync(envFile, '');
    return {
      runDir,
      stateFile,
      outputFile,
      envFile,
      env: {
        ...process.env,
        LEBIT_STORAGE_URL: baseUrl,
        LEBIT_JOB_TOKEN: 'test-jwt-token',
        LEBIT_JOB_ID: 'job-123',
        GITHUB_REPOSITORY: 'lebitai/minipoetry',
        GITHUB_REF_NAME: 'main',
        GITHUB_BASE_REF: 'main',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_STATE: stateFile,
        GITHUB_OUTPUT: outputFile,
        GITHUB_ENV: envFile,
        LEBIT_STICKYDISK_RETRY_BASE_MS: '10',
        ...extra,
      },
    };
  }

  it('mounts writable stickydisk, creates symlink, records GITHUB_STATE without clobbering GITHUB_ENV, and commits in post', async () => {
    requests.length = 0;
    mountHandlerOverride = null;
    commitHandlerOverride = null;

    const ctx = makeEnv();
    const targetPath = path.join(ctx.runDir, 'workspace', 'node_modules');
    // Pre-create a stale directory at targetPath to confirm clean replacement.
    fs.mkdirSync(targetPath, { recursive: true });
    fs.writeFileSync(path.join(targetPath, 'stale.txt'), 'old');

    const { stdout: mainOut } = await execFileAsync(process.execPath, [MAIN_SCRIPT], {
      env: {
        ...ctx.env,
        INPUT_KEY: 'npm-cache',
        INPUT_PATH: targetPath,
        'INPUT_READ-ONLY': 'false',
      },
    });
    assert.match(mainOut, /Mounted LebitSH Sticky Disk 'npm-cache'/);

    const mountReq = requests.find((r) => r.url === '/v1/stickydisk/mount');
    assert.ok(mountReq, 'expected mount request');
    assert.equal(mountReq.auth, 'Bearer test-jwt-token');
    assert.equal(mountReq.body.disk_key, 'npm-cache');
    assert.equal(mountReq.body.read_only, false);

    // Symlink points to backing mount path.
    const stat = fs.lstatSync(targetPath);
    assert.ok(stat.isSymbolicLink(), 'targetPath must be a symlink');
    const outputs = parseGitHubFile(ctx.outputFile);
    assert.ok(outputs['lease-id']);
    assert.equal(fs.readlinkSync(targetPath), outputs['mount-path']);

    // GITHUB_ENV must NOT have LEBIT_STICKYDISK_LEASE_ID clobbered.
    const envWritten = parseGitHubFile(ctx.envFile);
    assert.equal(envWritten.LEBIT_STICKYDISK_LEASE_ID, undefined);

    // GITHUB_STATE holds JSON array of leases.
    const state = parseGitHubFile(ctx.stateFile);
    const leases = JSON.parse(state.LEASES);
    assert.equal(leases.length, 1);
    assert.equal(leases[0].lease_id, outputs['lease-id']);
    assert.equal(leases[0].read_only, false);

    // Post step commits the writable lease.
    const { stdout: postOut } = await execFileAsync(process.execPath, [POST_SCRIPT], {
      env: {
        ...ctx.env,
        STATE_LEASES: state.LEASES,
      },
    });
    assert.match(postOut, /Finalized LebitSH Sticky Disk 'npm-cache'/);

    const commitReq = requests.find((r) => r.url === '/v1/stickydisk/commit');
    assert.ok(commitReq, 'expected commit request');
    assert.equal(commitReq.body.lease_id, outputs['lease-id']);
    assert.equal(commitReq.body.default_branch, 'main');
  });

  it('sends read_only: true on mount and calls /abort (not /commit) in post for multiple stickydisks', async () => {
    requests.length = 0;
    mountHandlerOverride = null;
    commitHandlerOverride = null;

    const ctx = makeEnv();
    const target1 = path.join(ctx.runDir, 'go-mod');
    const target2 = path.join(ctx.runDir, 'pnpm-store');

    // First mount: read-only
    await execFileAsync(process.execPath, [MAIN_SCRIPT], {
      env: {
        ...ctx.env,
        INPUT_KEY: 'go-mod-ro',
        INPUT_PATH: target1,
        'INPUT_READ-ONLY': 'true',
      },
    });
    const state1 = parseGitHubFile(ctx.stateFile);

    // Second mount: writable, preserving prior STATE_LEASES array
    await execFileAsync(process.execPath, [MAIN_SCRIPT], {
      env: {
        ...ctx.env,
        STATE_LEASES: state1.LEASES,
        INPUT_KEY: 'pnpm-rw',
        INPUT_PATH: target2,
        'INPUT_READ-ONLY': 'false',
      },
    });
    const state2 = parseGitHubFile(ctx.stateFile);
    const leases = JSON.parse(state2.LEASES);
    assert.equal(leases.length, 2, 'must record both stickydisk leases');
    assert.equal(leases[0].disk_key, 'go-mod-ro');
    assert.equal(leases[0].read_only, true);
    assert.equal(leases[1].disk_key, 'pnpm-rw');
    assert.equal(leases[1].read_only, false);

    const mountReqs = requests.filter((r) => r.url === '/v1/stickydisk/mount');
    assert.equal(mountReqs.length, 2);
    assert.equal(mountReqs[0].body.read_only, true);
    assert.equal(mountReqs[1].body.read_only, false);

    // Run post step across both leases
    await execFileAsync(process.execPath, [POST_SCRIPT], {
      env: {
        ...ctx.env,
        STATE_LEASES: state2.LEASES,
      },
    });

    const abortReqs = requests.filter((r) => r.url === '/v1/stickydisk/abort');
    const commitReqs = requests.filter((r) => r.url === '/v1/stickydisk/commit');
    assert.equal(abortReqs.length, 1, 'read-only lease must call /abort');
    assert.equal(abortReqs[0].body.lease_id, leases[0].lease_id);
    assert.equal(commitReqs.length, 1, 'writable lease must call /commit');
    assert.equal(commitReqs[0].body.lease_id, leases[1].lease_id);
  });

  it('retries transient 503 mount errors and succeeds', async () => {
    requests.length = 0;
    let attempts = 0;
    mountHandlerOverride = (_req, res) => {
      attempts += 1;
      if (attempts < 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'storage busy' }));
        return;
      }
      leaseCounter += 1;
      const leaseId = `lease-retry-${leaseCounter}`;
      const mountDir = path.join(backingRoot, leaseId);
      fs.mkdirSync(mountDir, { recursive: true });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ lease_id: leaseId, mount_path: mountDir, container_mount_path: mountDir }));
    };

    const ctx = makeEnv();
    const target = path.join(ctx.runDir, 'retry-target');
    await execFileAsync(process.execPath, [MAIN_SCRIPT], {
      env: {
        ...ctx.env,
        INPUT_KEY: 'retry-key',
        INPUT_PATH: target,
      },
    });

    assert.equal(attempts, 3, 'should retry twice and succeed on 3rd attempt');
    assert.ok(fs.lstatSync(target).isSymbolicLink());
    mountHandlerOverride = null;
  });

  it('does not retry deterministic 403 mount errors', async () => {
    requests.length = 0;
    let attempts = 0;
    mountHandlerOverride = (_req, res) => {
      attempts += 1;
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'quota is 0 GB' }));
    };

    const ctx = makeEnv();
    const target = path.join(ctx.runDir, 'forbidden-target');
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [MAIN_SCRIPT], {
          env: {
            ...ctx.env,
            INPUT_KEY: 'forbidden-key',
            INPUT_PATH: target,
          },
        }),
      /HTTP 403/
    );
    assert.equal(attempts, 1, '403 must not be retried');
    mountHandlerOverride = null;
  });

  it('post step falls back cleanly on commit failure/timeout and processes remaining leases', async () => {
    requests.length = 0;
    commitHandlerOverride = (_req, res, body) => {
      if (body.lease_id === 'lease-fail') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal disk error' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ committed: true, lease_id: body.lease_id }));
    };

    const ctx = makeEnv();
    const leases = [
      { lease_id: 'lease-fail', disk_key: 'disk-1', read_only: false, storage_url: baseUrl },
      { lease_id: 'lease-ok', disk_key: 'disk-2', read_only: false, storage_url: baseUrl },
    ];

    const { stdout } = await execFileAsync(process.execPath, [POST_SCRIPT], {
      env: {
        ...ctx.env,
        STATE_LEASES: JSON.stringify(leases),
      },
    });

    assert.match(stdout, /::warning::Failed to commit LebitSH Sticky Disk 'disk-1'/);
    assert.match(stdout, /Finalized LebitSH Sticky Disk 'disk-2'/);
    assert.equal(requests.filter((r) => r.url === '/v1/stickydisk/commit').length, 2);
    commitHandlerOverride = null;
  });

  it('falls back to empty directory when LEBIT_JOB_TOKEN is unset', async () => {
    const ctx = makeEnv({ LEBIT_JOB_TOKEN: '', LEBIT_STICKYDISK_TOKEN: '' });
    const target = path.join(ctx.runDir, 'fallback-dir');
    const { stdout } = await execFileAsync(process.execPath, [MAIN_SCRIPT], {
      env: {
        ...ctx.env,
        INPUT_KEY: 'no-token-key',
        INPUT_PATH: target,
      },
    });

    assert.match(stdout, /::warning::LEBIT_JOB_TOKEN not set/);
    assert.ok(fs.statSync(target).isDirectory());
  });
});
