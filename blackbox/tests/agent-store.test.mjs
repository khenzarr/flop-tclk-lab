import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentStore } from '../agent/store.mjs';

test('continuous status readers cannot prevent durable atomic updates across AgentStore instances', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-store-status-fixture-'));
  const writer = new AgentStore(root); const reader = new AgentStore(root);
  const id = `agent-${randomUUID()}`; const createdAt = '2026-11-30T00:00:00.000Z';
  let active = true; let reads = 0; const readers = [];
  try {
    await writer.transaction(() => writer.save({ id, createdAt, revision: 0, journal: [] }));
    for (let i = 0; i < 8; i++) readers.push((async () => {
      while (active) {
        const value = await reader.read(id);
        assert.equal(value.journal.length, value.revision);
        assert.ok(value.journal.every((entry, index) => entry.sequence === index + 1));
        reads++;
      }
    })());
    for (let revision = 1; revision <= 60; revision++) {
      await writer.transaction(async () => {
        const value = await writer.read(id);
        value.revision = revision; value.journal.push({ sequence: revision });
        await writer.save(value);
      });
    }
    active = false; await Promise.all(readers);
    const restarted = await new AgentStore(root).read(id);
    assert.equal(restarted.revision, 60); assert.equal(restarted.journal.length, 60);
    assert.ok(reads >= 8);
  } finally { active = false; await Promise.allSettled(readers); await rm(root, { recursive: true, force: true }); }
});

test('a failed queued read does not poison later durable writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-store-refusal-fixture-'));
  const store = new AgentStore(root); const id = `agent-${randomUUID()}`;
  try {
    await assert.rejects(store.read(id), /RUN_NOT_FOUND/);
    await store.transaction(() => store.save({ id, createdAt: '2026-11-30T00:00:00.000Z', status: 'REJECTED' }));
    assert.equal((await store.read(id)).status, 'REJECTED');
  } finally { await rm(root, { recursive: true, force: true }); }
});
