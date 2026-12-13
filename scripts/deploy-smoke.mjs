import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: flags } = parseArgs({
  options: {
    'project-name': { type: 'string' },
    artifacts: { type: 'string' },
    'validate-config': { type: 'boolean' },
    help: { type: 'boolean' },
  },
});

if (flags.help) {
  console.log(
    'node scripts/deploy-smoke.mjs [--artifacts directory] [--project-name aq-smoke-name] [--validate-config]'
  );
  process.exit(0);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const project = flags['project-name'] ?? `aq-smoke-${randomBytes(8).toString('hex')}`;
assert.match(
  project,
  /^aq-smoke-[a-z0-9][a-z0-9-]{2,35}$/,
  'Use a fresh aq-smoke-* Compose project'
);

const artifacts = flags.artifacts
  ? resolve(flags.artifacts)
  : mkdtempSync(join(tmpdir(), 'aq-deploy-smoke-logs-'));
mkdirSync(artifacts, { recursive: true });
const lifecycleLog = join(artifacts, 'lifecycle.log');
const composeLog = join(artifacts, 'compose.log');
const temporary = mkdtempSync(join(tmpdir(), 'aq-deploy-smoke-'));
const envFile = join(temporary, 'smoke.env');
const statePath = join(temporary, 'author-state.json');
const backupPath = join(temporary, 'workspace-backup');

const databaseUser = 'aq_smoke';
const databaseName = 'aq_deployment_smoke';
const testEmail = 'owner@deployment-smoke.invalid';
const secret = () => randomBytes(32).toString('hex');
const databasePassword = secret();
const testPassword = secret();
const mockModelKey = secret();
const credentials = {
  JWT_SECRET: secret(),
  DOCS_WORKER_TOKEN: secret(),
  DOCS_RAG_TOKEN: secret(),
  DOCS_SCOPE_SIGNING_SECRET: secret(),
  RAG_GATEWAY_TOKEN: secret(),
};
const modelBase = 'http://smoke-provider:3003/v1';
const fixtureEnv = {
  POSTGRES_USER: databaseUser,
  POSTGRES_DB: databaseName,
  POSTGRES_PASSWORD: databasePassword,
  AQ_DEPLOYMENT_SMOKE: '1',
  AQ_SMOKE_PASSWORD: testPassword,
  ...credentials,
  VECTOR_PROVIDER: 'qdrant',
  EMBEDDING_PROVIDER: 'siliconflow',
  EMBEDDING_MODEL: 'deployment-smoke-embedding',
  DEEPSEEK_API_KEY: mockModelKey,
  SILICONFLOW_API_KEY: mockModelKey,
  PROVIDER_API_KEY: mockModelKey,
  DEEPSEEK_API_URL: `${modelBase}/chat/completions`,
  SILICONFLOW_API_URL: `${modelBase}/chat/completions`,
  PROVIDER_API_URL: `${modelBase}/chat/completions`,
  SILICONFLOW_API_BASE: modelBase,
};
const redactions = [databasePassword, testPassword, mockModelKey, ...Object.values(credentials)];
const publicBuildOverrides = new Set([
  'AQ_SMOKE_DEBIAN_MIRROR',
  'AQ_SMOKE_NPM_REGISTRY',
  'AQ_SMOKE_PRISMA_ENGINES_MIRROR',
  'AQ_SMOKE_BCRYPT_BINARY_HOST_MIRROR',
]);
const dockerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      publicBuildOverrides.has(name.toUpperCase()) ||
      !/^(COMPOSE_|POSTGRES_|AQ_DEPLOYMENT_SMOKE$|AQ_SMOKE_|HTTP_PORT$)/i.test(name)
  )
);
Object.assign(dockerEnv, {
  AQ_SMOKE_PROJECT: project,
  AQ_SMOKE_ENV_FILE: envFile,
});

const composeArgs = [
  'compose',
  '--project-name',
  project,
  '--env-file',
  envFile,
  '-f',
  join(root, 'infra/deploy/docker-compose.prod.yml'),
  '-f',
  join(root, 'infra/deploy/docker-compose.smoke.yml'),
];

function redact(output) {
  output = output.replace(
    /\b(?:postgres(?:ql)?|rediss?):\/\/[^\s"'<>]+/gi,
    '[redacted database URL]'
  );
  for (const value of redactions) output = output.replaceAll(value, '[redacted]');
  return output;
}

function note(message) {
  const item = redact(`[${new Date().toISOString()}] ${message}`);
  console.log(item);
  appendFileSync(lifecycleLog, `${item}\n`);
}

let activeChild;
let interrupted = false;

function interrupt() {
  interrupted = true;
  activeChild?.kill();
}

function run(executable, args, options = {}) {
  const {
    env = dockerEnv,
    timeoutMs = 120_000,
    logFile = lifecycleLog,
    logOutput = true,
    allowFailure = false,
    cleanup = false,
  } = options;
  if (interrupted && !cleanup) throw new Error('Deployment smoke interrupted');
  const command = [executable, ...args].join(' ');
  appendFileSync(logFile, `\n$ ${redact(command)}\n`);
  return new Promise((resolveResult, reject) => {
    const child = spawn(executable, args, {
      cwd: root,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChild = child;
    let stdout = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-32768);
      if (logOutput) appendFileSync(logFile, redact(chunk));
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      appendFileSync(logFile, redact(chunk));
    });
    child.once('error', (error) => reject(new Error(`${executable}: ${error.message}`)));
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      activeChild = undefined;
      if (timedOut) return reject(new Error(`Timed out: ${command}`));
      if (code !== 0 && !allowFailure) {
        return reject(new Error(`Command failed (${code ?? signal}): ${command}`));
      }
      resolveResult({ code, stdout: stdout.trim() });
    });
  });
}

const docker = (args, options) => run('docker', args, options);
const compose = (args, options) => docker([...composeArgs, ...args], options);

async function validateCompose() {
  const rendered = await compose(['config', '--format', 'json'], { logOutput: false });
  const config = JSON.parse(rendered.stdout);
  const { services } = config;
  const unresolved = await compose(['config', '--no-env-resolution', '--format', 'json'], {
    logOutput: false,
  });
  const serviceFiles = JSON.parse(unresolved.stdout).services;
  assert.equal(config.name, project, 'Unexpected Compose project');
  assert.equal(config.networks?.default?.internal, true, 'The service network must be internal');
  assert.ok(
    Object.values(config.volumes).every(
      (volume) => !volume.external && volume.name.startsWith(`${project}_`)
    ),
    'Volumes must belong to the isolated Compose project'
  );
  for (const [name, service] of Object.entries(services)) {
    assert.ok(
      service.volumes?.every((volume) => volume.type === 'volume') ?? true,
      `Host volume found on ${name}`
    );
    if (name !== 'nginx')
      assert.equal(service.ports?.length ?? 0, 0, `Unexpected host port on ${name}`);
  }
  const [entry] = services.nginx.ports;
  assert.ok(
    services.nginx.ports.length === 1 &&
      entry.host_ip === '127.0.0.1' &&
      entry.target === 80 &&
      (!entry.published || entry.published === '0'),
    'Nginx must have only one dynamic loopback port'
  );
  const credentialOwners = {
    api: Object.keys(credentials),
    'rag-orchestrator': ['DOCS_RAG_TOKEN', 'RAG_GATEWAY_TOKEN'],
    worker: ['DOCS_WORKER_TOKEN'],
  };
  for (const [name, allowed] of Object.entries(credentialOwners)) {
    const files = serviceFiles[name].env_file;
    assert.ok(
      files?.length === 1 && realpathSync(files[0].path) === realpathSync(envFile),
      `Unexpected environment file on ${name}`
    );
    for (const [key, value] of Object.entries(credentials)) {
      const expected = allowed.includes(key) ? value : '';
      assert.ok(
        services[name].environment[key] === expected,
        `Unexpected ${key} assignment on ${name}`
      );
    }
  }
}

async function verifyFreshLocalProject() {
  const host =
    dockerEnv.DOCKER_CONTEXT || !dockerEnv.DOCKER_HOST
      ? (
          await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
            logOutput: false,
          })
        ).stdout
      : dockerEnv.DOCKER_HOST;
  assert.ok(
    /^(unix:\/\/|npipe:\/\/\/\/\.\/pipe\/|tcp:\/\/(localhost|127\.0\.0\.1):\d+$)/.test(host),
    'The smoke requires a local Docker endpoint'
  );
  const server = await docker(['version', '--format', '{{.Server.Os}}']);
  assert.equal(server.stdout, 'linux', 'The smoke requires Linux containers');
  const filter = `label=com.docker.compose.project=${project}`;
  const existing = [
    ['ps', '--all', '--quiet', '--filter', filter],
    ['volume', 'ls', '--quiet', '--filter', filter],
    ['network', 'ls', '--quiet', '--filter', filter],
  ];
  for (const args of existing) {
    assert.equal(
      (await docker(args)).stdout,
      '',
      `Compose project already has resources: ${project}`
    );
  }
}

async function waitForApi(baseUrl, expectedStatus, check) {
  const deadline = Date.now() + 45_000;
  let lastStatus;
  do {
    const response = await fetch(`${baseUrl}/ready`, {
      redirect: 'error',
      signal: AbortSignal.timeout(4_000),
    }).catch(() => null);
    lastStatus = response?.status;
    if (lastStatus === expectedStatus) {
      const result = await response.json();
      if (expectedStatus === 200) {
        assert.equal(result.code, 0);
        assert.equal(result.data?.status, 'ready');
        assert.deepEqual(result.data?.checks, { workspace: 'ok', postgresql: 'ok' });
      } else {
        assert.equal(result.error, 'API_NOT_READY');
        assert.equal(result.code, 1502);
        assert.match(result.msg, new RegExp(`\\b${check}\\b`));
      }
      return;
    }
    await response?.body?.cancel();
    await delay(750);
  } while (Date.now() < deadline && !interrupted);
  throw new Error(
    `GET /ready expected ${expectedStatus}, last response: ${lastStatus ?? 'unreachable'}`
  );
}

function waitForService(service, port, expectedStatus) {
  const probe = `
    const [port, status] = process.argv.slice(1).map(Number);
    const check = async (route) => {
      const response = await fetch('http://127.0.0.1:' + port + route, {
        signal: AbortSignal.timeout(4000)
      }).catch(() => null);
      await response?.body?.cancel();
      return response?.status;
    };
    const deadline = Date.now() + 30000;
    do {
      const [health, ready] = await Promise.all([check('/health'), check('/ready')]);
      if (health === 200 && ready === status) process.exit(0);
      await new Promise((resolve) => setTimeout(resolve, 750));
    } while (Date.now() < deadline);
    console.error('Expected /health=200 and /ready=' + status);
    process.exit(1);
  `;
  return compose(
    [
      'exec',
      '-T',
      service,
      'node',
      '--input-type=module',
      '-e',
      probe,
      String(port),
      String(expectedStatus),
    ],
    { timeoutMs: 45_000 }
  );
}

async function checkInfrastructureOutage(dependency, services) {
  note(`Stopping ${dependency} and checking service readiness`);
  await compose(['stop', '--timeout', '10', dependency]);
  for (const [service, port, expectedStatus] of services) {
    await waitForService(service, port, expectedStatus);
  }
  await compose(['start', '--wait', '--wait-timeout', '95', dependency]);
  for (const [service, port] of services) await waitForService(service, port, 200);
}

function sql(statement) {
  return compose([
    'exec',
    '-T',
    'postgres',
    'psql',
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    databaseUser,
    '-d',
    databaseName,
    '-c',
    statement,
  ]);
}

function runPostgresRegression() {
  const pgTest = `
    const { spawnSync } = require('node:child_process');
    const database = new URL(process.env.DATABASE_URL);
    if (process.env.AQ_DEPLOYMENT_SMOKE !== '1' || database.host !== 'postgres:5432' ||
        database.pathname !== '/aq_deployment_smoke' || database.username !== 'aq_smoke') {
      throw new Error('PG regression requires the isolated smoke database');
    }
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', '--test',
      'src/modules/projects/chapter-refinement.pg-rebuild.test.ts',
      'src/modules/projects/chapter-segment-review.pg.test.ts',
    ], {
      env: {
        ...process.env,
        REFINEMENT_PG_TEST_URL: process.env.DATABASE_URL,
        REVIEW_PG_TEST_URL: process.env.DATABASE_URL,
      },
      stdio: 'inherit',
    });
    process.exit(result.status ?? 1);
  `;
  return compose(['run', '-T', '--rm', '--no-deps', '--entrypoint', 'node', 'api', '-e', pgTest], {
    timeoutMs: 180_000,
  });
}

let ownsProject = false;
let builtImages = false;
let passed = false;

async function deploymentSmoke() {
  note(`Compose project ${project}, diagnostics ${artifacts}`);
  writeFileSync(
    envFile,
    Object.entries(fixtureEnv)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n'),
    {
      mode: 0o600,
    }
  );
  await validateCompose();
  if (flags['validate-config']) {
    note('Isolated Compose configuration validated');
    return;
  }
  await verifyFreshLocalProject();
  ownsProject = true;

  note('Building the production application and Nginx images');
  await compose(['build', 'migrate', 'nginx'], { timeoutMs: 720_000, logFile: composeLog });
  builtImages = true;
  note('Starting isolated PostgreSQL, Redis, Qdrant and model fixture');
  await compose(
    [
      'up',
      '-d',
      '--no-build',
      '--wait',
      '--wait-timeout',
      '120',
      'postgres',
      'redis',
      'qdrant',
      'smoke-provider',
    ],
    { timeoutMs: 165_000 }
  );

  note('Applying migrations and creating fixture accounts');
  await compose(['up', '-d', '--no-build', 'migrate']);
  const migration = (await compose(['ps', '--all', '--quiet', 'migrate'])).stdout;
  assert.match(migration, /^[a-f0-9]{12,64}$/, 'Expected the isolated migration container');
  const migrationExit = await docker(['wait', migration], { timeoutMs: 150_000 });
  assert.equal(migrationExit.stdout, '0', 'Production Prisma migrations failed');
  note('Running the existing PostgreSQL session recovery regressions');
  await runPostgresRegression();
  await compose([
    'run',
    '-T',
    '--rm',
    '--no-deps',
    '--entrypoint',
    'node',
    'api',
    '/app/scripts/fixtures/deployment-smoke-seed.cjs',
  ]);
  await compose(
    [
      'up',
      '-d',
      '--no-build',
      '--no-deps',
      '--wait',
      '--wait-timeout',
      '150',
      'api',
      'rag-orchestrator',
      'worker',
      'nginx',
    ],
    { timeoutMs: 190_000 }
  );

  const { stdout: address } = await compose(['port', 'nginx', '80']);
  assert.match(address, /^127\.0\.0\.1:\d+$/, 'Nginx must be published only on a loopback port');
  const baseUrl = `http://${address}`;
  const http = (phase, options) =>
    run(process.execPath, [join(root, 'scripts/deployment-smoke-http.mjs'), phase], {
      ...options,
      env: {
        ...dockerEnv,
        AQ_SMOKE_BASE_URL: baseUrl,
        AQ_SMOKE_STATE_PATH: statePath,
        AQ_SMOKE_EMAIL: testEmail,
        AQ_SMOKE_PASSWORD: testPassword,
      },
    });

  note('Checking readiness through Nginx on an empty workspace');
  await waitForApi(baseUrl, 200);
  await http('ready');
  await http('before-restart');
  note('Restarting API and continuing the saved writing session');
  await compose(['restart', 'api']);
  await waitForApi(baseUrl, 200);
  await http('after-restart');

  note('Stopping PostgreSQL to verify readiness and failed writes');
  await compose(['stop', '--timeout', '10', 'postgres']);
  await waitForApi(baseUrl, 503, 'postgresql');
  await http('postgres-outage');
  const negative = await http('ready', { allowFailure: true });
  assert.equal(
    negative.code,
    1,
    'The normal smoke must exit nonzero against an unready deployment'
  );
  note('The normal readiness smoke exited 1 during the simulated PostgreSQL outage');
  await compose(['start', '--wait', '--wait-timeout', '95', 'postgres']);
  await waitForApi(baseUrl, 200);

  await checkInfrastructureOutage('redis', [
    ['worker', 3002, 503],
    ['rag-orchestrator', 3001, 200],
  ]);
  await checkInfrastructureOutage('qdrant', [
    ['worker', 3002, 503],
    ['rag-orchestrator', 3001, 503],
  ]);

  note('Making the populated workspace unreadable for one API startup');
  await sql('ALTER TABLE "chapters" RENAME TO "aq_smoke_unavailable_chapters"');
  await compose(['restart', 'api']);
  await waitForApi(baseUrl, 503, 'workspace');
  await http('workspace-init-failure');
  await sql('ALTER TABLE "aq_smoke_unavailable_chapters" RENAME TO "chapters"');
  await compose(['restart', 'api']);
  await waitForApi(baseUrl, 200);
  await http('ready');
  note('Rehearsing the workspace backup in a new PostgreSQL container');
  const postgres = (await compose(['ps', '--quiet', 'postgres'])).stdout;
  const rag = (await compose(['ps', '--quiet', 'rag-orchestrator'])).stdout;
  assert.match(postgres, /^[a-f0-9]{12,64}$/);
  assert.match(rag, /^[a-f0-9]{12,64}$/);
  const backupScript = join(root, 'scripts/workspace-backup.mjs');
  await run(process.execPath, [
    backupScript,
    'create',
    backupPath,
    '--postgres',
    postgres,
    '--database',
    databaseName,
    '--user',
    databaseUser,
    '--rag',
    rag,
  ]);
  const restored = await run(process.execPath, [backupScript, 'restore', backupPath]);
  const recovery = JSON.parse(restored.stdout);
  assert.ok(
    Number(recovery.required.segmentReviews.count) > 0,
    'Expected a restored writing checkpoint'
  );
  assert.equal(recovery.vectorIndex.status, 'rebuild_required');
  note('Checking live document indexing and workbench retrieval through Nginx');
  const retrieval = await compose([
    'exec',
    '-T',
    'rag-orchestrator',
    'node',
    '/app/scripts/deployment-smoke-retrieval.mjs',
  ]);
  const retrievalReport = JSON.parse(retrieval.stdout);
  assert.equal(retrievalReport.result, 'pass');
  writeFileSync(
    join(artifacts, 'live-retrieval.json'),
    JSON.stringify(retrievalReport, null, 2) + '\n'
  );
  note('Deployment smoke passed');
}

process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
try {
  await deploymentSmoke();
  passed = true;
} catch (error) {
  note(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  if (ownsProject) {
    const diagnostics = { cleanup: true, logFile: composeLog, allowFailure: true };
    try {
      await compose(['ps', '--all'], diagnostics);
      await compose(['logs', '--no-color', '--timestamps'], diagnostics);
    } catch (error) {
      note(`Could not collect all Compose diagnostics: ${error.message}`);
    }
    try {
      await compose(['down', '--volumes', '--remove-orphans'], { cleanup: true });
      if (builtImages) {
        await docker(['image', 'rm', `${project}-nginx:smoke`, `${project}-app:smoke`], {
          cleanup: true,
          allowFailure: true,
        });
      }
    } catch (error) {
      note(`Could not tear down isolated Compose project ${project}: ${error.message}`);
      process.exitCode = 1;
    }
    if (!passed) note(`Deployment failed. See ${lifecycleLog} and ${composeLog}`);
  }
  rmSync(envFile, { force: true });
  rmSync(statePath, { force: true });
  if (dirname(resolve(backupPath)) === resolve(temporary)) {
    rmSync(backupPath, { recursive: true, force: true });
  }
  rmdirSync(temporary);
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
}
