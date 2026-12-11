import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

test(
  'PostgreSQL 事件卡迁移只清理临时表中的卡片和专属设置',
  { skip: process.env.AQ_TEST_EVENT_CARD_PG !== '1' },
  () => {
    const migration = readFileSync(
      join(__dirname, '../../prisma/migrations/20261209120000_remove_event_cards/migration.sql'),
      'utf8'
    );
    const sql = `
BEGIN;
SET LOCAL search_path = pg_temp, pg_catalog;
CREATE TEMP TABLE event_cards (id text);
CREATE TEMP TABLE project_settings (project_id text, settings_extensions jsonb);
CREATE TEMP TABLE relation_events (id text, summary text);
INSERT INTO event_cards VALUES ('card-1');
INSERT INTO project_settings VALUES ('p1', '{"eventCardMemoryEnabled":true,"generateEventCardsOnSave":true,"generateRelationEventsOnSave":true,"custom":{"keep":1}}');
INSERT INTO relation_events VALUES ('r1', 'keep');
${migration}
DO $$
BEGIN
  IF to_regclass('pg_temp.event_cards') IS NOT NULL THEN RAISE EXCEPTION 'cards remain'; END IF;
  IF (SELECT settings_extensions FROM project_settings WHERE project_id='p1') <> '{"generateRelationEventsOnSave":true,"custom":{"keep":1}}'::jsonb THEN RAISE EXCEPTION 'settings damaged'; END IF;
  IF (SELECT summary FROM relation_events WHERE id='r1') <> 'keep' THEN RAISE EXCEPTION 'relation changed'; END IF;
END $$;
ROLLBACK;
`;
    const result = spawnSync(
      'docker',
      [
        'exec',
        '-i',
        'aether-quill-postgres',
        'psql',
        '-U',
        'aether',
        '-d',
        'aether_quill',
        '-v',
        'ON_ERROR_STOP=1',
      ],
      { input: sql, encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.match(result.stdout, /ROLLBACK/);
  }
);
