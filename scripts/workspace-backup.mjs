import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const databaseImage = 'postgres:16-alpine';
const dumpFile = 'postgres.dump';
const manifestFile = 'manifest.json';
const usageFile = 'author-operation-usage.jsonl';
const fixtureLabel = 'aether-quill.workspace-restore';

const requiredRows = {
  projects: ['SELECT id, name, description FROM projects', 'id'],
  accounts: ['SELECT * FROM users', 'id'],
  projectRoles: ['SELECT * FROM project_members', 'project_id, user_id'],
  chapterText: ['SELECT * FROM chapters', 'id'],
  chapterHistory: ['SELECT id, chapter_history_id, saved_versions FROM chapters', 'id'],
  segmentReviews: ['SELECT * FROM chapter_review_sessions', 'id'],
  chapterRefinements: ['SELECT * FROM chapter_refinement_runs', 'id'],
};

function docker(args, options = {}) {
  return new Promise((resolveResult, reject) => {
    const child = spawn('docker', args, {
      windowsHide: true,
      stdio: [
        options.input?.fd ?? (options.sql ? 'pipe' : 'ignore'),
        options.output?.fd ?? 'pipe',
        'pipe',
      ],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.stdin?.on('error', (error) => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.once('close', (code) => {
      if (code === 0) resolveResult(stdout.trim());
      else reject(new Error(`Docker ${args[0]} exited ${code}: ${stderr.trim()}`));
    });
    if (options.sql) child.stdin.end(options.sql);
  });
}

function psqlArgs(target) {
  return [
    'exec',
    '-i',
    target.container,
    'psql',
    '-X',
    '-qAt',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    target.user,
    '-d',
    target.database,
  ];
}

function requireTarget(target) {
  for (const field of ['container', 'database', 'user']) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(target[field] ?? '')) {
      throw new Error(`Supply a valid PostgreSQL ${field}.`);
    }
  }
}

async function checksum(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const fingerprints = Object.entries(requiredRows)
  .map(
    ([name, [query, order]]) =>
      `SELECT '${name}' AS category, count(*)::text AS row_count,
    encode(sha256(convert_to(coalesce(string_agg(
      encode(sha256(convert_to(to_jsonb(source)::text, 'UTF8')), 'hex'),
      '' ORDER BY ${order}
    ), ''), 'UTF8')), 'hex') AS fingerprint FROM (${query}) AS source`
  )
  .join(' UNION ALL ');

async function readFingerprints(target, snapshot) {
  const snapshotStatements = snapshot
    ? `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET TRANSACTION SNAPSHOT '${snapshot}';`
    : '';
  const sql = `SET TIME ZONE 'UTC'; ${snapshotStatements}
    SELECT json_object_agg(category, json_build_object('count', row_count, 'hash', fingerprint))
    FROM (${fingerprints}) AS checks;
    ${snapshot ? 'COMMIT;' : ''}`;
  return JSON.parse(await docker(psqlArgs(target), { sql }));
}

async function withSnapshot(target, read) {
  const child = spawn('docker', psqlArgs(target), {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.on('error', () => {
    // Process termination is handled by the exit promise.
  });
  const exited = new Promise((resolveExit) => {
    child.once('close', resolveExit);
    child.once('error', () => resolveExit(1));
  });
  let timer;
  try {
    const snapshot = await Promise.race([
      new Promise((resolveLine) => lines.once('line', resolveLine)),
      exited.then(() => {
        throw new Error(`Cannot open a PostgreSQL backup snapshot: ${stderr.trim()}`);
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Timed out opening the PostgreSQL backup snapshot.')),
          15000
        );
        timer.unref();
        child.stdin.write(
          'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT pg_export_snapshot();\n'
        );
      }),
    ]);
    if (!/^[A-Fa-f0-9]+-[A-Fa-f0-9]+-[0-9]+$/.test(snapshot)) {
      throw new Error('PostgreSQL did not return a valid backup snapshot.');
    }
    return await read(snapshot);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end('ROLLBACK;\n');
    const stop = setTimeout(() => child.kill(), 3000);
    await exited;
    clearTimeout(stop);
  }
}

async function copyUsage(source, destination) {
  if (!source.rag) return { status: 'missing' };
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(source.rag)) {
    throw new Error('Supply a valid RAG container.');
  }
  const file = join(destination, usageFile);
  try {
    await docker(['cp', `${source.rag}:/app/services/rag-orchestrator/data/${usageFile}`, file]);
    if (!(await lstat(file)).isFile()) throw new Error('Token usage must be a regular file.');
    return { status: 'available', hash: await checksum(file) };
  } catch {
    await rm(file, { force: true });
    return { status: 'missing' };
  }
}

export async function createWorkspaceBackup(source, location) {
  requireTarget(source);
  const destination = resolve(location);
  await mkdir(destination, { mode: 0o700 });
  try {
    const outputPath = join(destination, dumpFile);
    const required = await withSnapshot(source, async (snapshot) => {
      const output = await open(outputPath, 'wx', 0o600);
      try {
        await docker(
          [
            'exec',
            source.container,
            'pg_dump',
            '-Fc',
            '-U',
            source.user,
            '-d',
            source.database,
            '--no-owner',
            '--no-acl',
            '--snapshot',
            snapshot,
          ],
          { output }
        );
      } finally {
        await output.close();
      }
      return readFingerprints(source, snapshot);
    });
    const manifest = {
      version: 1,
      required,
      postgres: { hash: await checksum(outputPath) },
      tokenUsage: await copyUsage(source, destination),
      vectorIndex: { status: 'rebuild_required' },
    };
    const temporary = join(destination, '.manifest.tmp');
    await writeFile(temporary, JSON.stringify(manifest, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    await rename(temporary, join(destination, manifestFile));
    return manifest;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Backup did not complete in ${destination}: ${message}`);
  }
}

async function verifiedManifest(location) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(location, manifestFile), 'utf8'));
  } catch {
    throw new Error('Required manifest.json is missing or invalid.');
  }
  if (manifest?.version !== 1 || !/^[a-f0-9]{64}$/.test(manifest.postgres?.hash ?? '')) {
    throw new Error('Required PostgreSQL manifest fields are missing or invalid.');
  }
  for (const name of Object.keys(requiredRows)) {
    const entry = manifest.required?.[name];
    if (!/^\d+$/.test(entry?.count ?? '') || !/^[a-f0-9]{64}$/.test(entry?.hash ?? '')) {
      throw new Error(`Required ${name} fingerprint is missing or invalid.`);
    }
  }
  let digest;
  try {
    digest = await checksum(join(location, dumpFile));
  } catch {
    throw new Error('Required postgres.dump is missing or unreadable.');
  }
  if (digest !== manifest.postgres.hash)
    throw new Error('Required postgres.dump checksum differs.');
  return manifest;
}

async function checkUsage(location, manifest) {
  if (manifest.tokenUsage?.status !== 'available') return { status: 'missing' };
  try {
    const digest = await checksum(join(location, usageFile));
    return { status: digest === manifest.tokenUsage.hash ? 'available' : 'damaged' };
  } catch {
    return { status: 'missing' };
  }
}

async function awaitPostgres(target) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await docker([
        'exec',
        target.container,
        'pg_isready',
        '-q',
        '-h',
        '127.0.0.1',
        '-U',
        target.user,
        '-d',
        target.database,
      ]);
      return;
    } catch {
      await new Promise((done) => setTimeout(done, 500));
    }
  }
  throw new Error('The isolated PostgreSQL restore target did not become ready.');
}

export async function restoreWorkspaceBackup(location, { keep = false } = {}) {
  const backup = resolve(location);
  const manifest = await verifiedManifest(backup);
  const tokenUsage = await checkUsage(backup, manifest);
  const container = `aq-restore-${randomUUID().replaceAll('-', '')}`;
  const target = { container, user: 'aq_restore', database: 'aq_restore' };
  const password = randomBytes(18).toString('hex');
  const dockerArgs = [
    'run',
    '--detach',
    '--rm',
    '--name',
    container,
    '--label',
    fixtureLabel,
    '--env',
    `POSTGRES_USER=${target.user}`,
    '--env',
    `POSTGRES_PASSWORD=${password}`,
    '--env',
    `POSTGRES_DB=${target.database}`,
  ];
  if (keep) dockerArgs.push('--publish', '127.0.0.1::5432');
  else dockerArgs.push('--network', 'none');
  let started = false;
  let completed = false;
  try {
    await docker([...dockerArgs, databaseImage]);
    started = true;
    await awaitPostgres(target);
    const input = await open(join(backup, dumpFile), 'r');
    try {
      await docker(
        [
          'exec',
          '-i',
          container,
          'pg_restore',
          '--exit-on-error',
          '--single-transaction',
          '--no-owner',
          '--no-acl',
          '-U',
          target.user,
          '-d',
          target.database,
        ],
        { input }
      );
    } finally {
      await input.close();
    }
    const required = await readFingerprints(target);
    for (const name of Object.keys(requiredRows)) {
      if (
        required[name]?.count !== manifest.required[name].count ||
        required[name]?.hash !== manifest.required[name].hash
      ) {
        throw new Error(`Required ${name} differs after recovery.`);
      }
    }
    const address = keep ? await docker(['port', container, '5432/tcp']) : undefined;
    if (address && !/^127\.0\.0\.1:\d+$/.test(address)) {
      throw new Error('The isolated restore target must be bound to loopback.');
    }
    completed = true;
    return {
      required,
      tokenUsage,
      vectorIndex: { status: 'rebuild_required' },
      ...(address
        ? {
            target: {
              container,
              databaseUrl: `postgresql://${target.user}:${password}@${address}/${target.database}`,
            },
          }
        : {}),
    };
  } finally {
    if (started && !(completed && keep)) await docker(['stop', container]);
  }
}

async function cli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      postgres: { type: 'string' },
      user: { type: 'string' },
      database: { type: 'string' },
      rag: { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
  });
  const [action, path] = positionals;
  if (positionals.length !== 2 || !path || !['create', 'restore'].includes(action)) {
    throw new Error(
      'Usage: workspace-backup.mjs create <directory> --postgres <container> --database <name> --user <name> [--rag <container>] | restore <directory> [--keep]'
    );
  }
  if (action === 'create') {
    const manifest = await createWorkspaceBackup(
      { container: values.postgres, user: values.user, database: values.database, rag: values.rag },
      path
    );
    console.log(
      JSON.stringify(
        {
          directory: resolve(path),
          required: Object.keys(manifest.required),
          tokenUsage: manifest.tokenUsage.status,
          vectorIndex: manifest.vectorIndex.status,
        },
        null,
        2
      )
    );
  } else {
    const { target, ...report } = await restoreWorkspaceBackup(path, { keep: values.keep });
    console.log(
      JSON.stringify({ ...report, ...(target ? { container: target.container } : {}) }, null, 2)
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  cli().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
