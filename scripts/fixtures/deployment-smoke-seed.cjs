const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');

const fromApi = createRequire(resolve(__dirname, '../../services/api/package.json'));

async function main() {
  assert.equal(
    process.env.AQ_DEPLOYMENT_SMOKE,
    '1',
    'Only the deployment smoke database may be seeded'
  );
  const database = new URL(process.env.DATABASE_URL ?? '');
  assert.equal(database.protocol, 'postgresql:');
  assert.equal(database.host, 'postgres:5432');
  assert.equal(database.username, 'aq_smoke');
  assert.equal(database.pathname, '/aq_deployment_smoke');
  assert.equal(database.search, '');
  assert.equal(database.hash, '');
  const ownerEmail = process.env.AQ_SMOKE_EMAIL ?? 'owner@deployment-smoke.invalid';
  const password = process.env.AQ_SMOKE_PASSWORD;
  assert.ok(password, 'AQ_SMOKE_PASSWORD is required for the synthetic accounts');

  const { PrismaClient } = fromApi('@prisma/client');
  const { hash } = fromApi('bcrypt');
  const db = new PrismaClient({ datasources: { db: { url: database.href } } });
  try {
    const passwordHash = await hash(password, 10);
    await db.$transaction(async (tx) => {
      assert.equal(
        await tx.user.count(),
        0,
        'Deployment smoke accounts require an empty user table'
      );
      assert.equal(
        await tx.project.count(),
        0,
        'Deployment smoke accounts require an empty workspace'
      );
      const now = new Date();
      await tx.user.createMany({
        data: ['owner', 'editor', 'viewer', 'outsider'].map((role) => ({
          id: `aq-smoke-${role}`,
          email: role === 'owner' ? ownerEmail : `${role}@deployment-smoke.invalid`,
          password: passwordHash,
          name: `Deployment smoke ${role}`,
          createdAt: now,
          updatedAt: now,
        })),
      });
    });
  } finally {
    await db.$disconnect();
  }
  console.log('Seeded four synthetic deployment smoke accounts');
}

main().catch(() => {
  console.error(
    'Deployment smoke account seeding failed. Check the isolated database, migrations, and fixture environment.'
  );
  process.exitCode = 1;
});
