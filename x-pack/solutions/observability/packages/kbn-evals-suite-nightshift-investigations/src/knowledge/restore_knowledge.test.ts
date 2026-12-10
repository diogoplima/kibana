/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Client } from '@elastic/elasticsearch';
import { ToolingLog } from '@kbn/tooling-log';
import {
  KNOWLEDGE_INDICES,
  LEGACY_WIKI_AI_INDEX_DEST,
  KNOWLEDGE_SNAPSHOT_FORMAT,
  KNOWLEDGE_SNAPSHOT_VOLUME,
  restoreKnowledge,
  saveKnowledgeSnapshot,
  selectedKnowledge,
  selectedLearning,
  toTargetSpace,
} from './restore_knowledge';

const ENV = {
  NIGHTSHIFT_KNOWLEDGE_ES_URL: 'https://c0.example:443',
  NIGHTSHIFT_KNOWLEDGE_ES_API_KEY: 'key',
  NIGHTSHIFT_KNOWLEDGE_SPACE_ID: 'ops',
};

const memoryHit = {
  _id: 'ops:memory_checkout-latency',
  _source: { '@timestamp': '2026-11-01T00:00:00Z', attributes: { space_id: 'ops', slug: 'x' } },
};

const legacyCortexHit = {
  _id: 'ops:cortex_service_autoops-api-gateway',
  _source: {
    '@timestamp': '2026-11-09T18:47:11.893Z',
    type: 'service',
    tags: ['cortex', 'service'],
    attributes: { space_id: 'ops', slug: 'autoops-api-gateway' },
  },
};

const createSource = (hitsByIndex: Record<string, unknown[]>, missingIndices: string[] = []) =>
  ({
    helpers: {
      async *scrollSearch({ index }: { index: string }) {
        if (missingIndices.includes(index)) {
          throw Object.assign(new Error(`no such index [${index}]`), { statusCode: 404 });
        }
        yield { body: { hits: { hits: hitsByIndex[index] ?? [] } } };
      },
    },
    close: jest.fn(),
  }) as unknown as Client;

const createTarget = () =>
  ({
    deleteByQuery: jest.fn().mockResolvedValue({}),
    bulk: jest.fn().mockResolvedValue({ items: [{ index: { _id: 'x' } }] }),
    indices: { refresh: jest.fn().mockResolvedValue({}) },
  }) as unknown as jest.Mocked<Client> & { indices: { refresh: jest.Mock } };

const log = new ToolingLog();

describe('selectedKnowledge', () => {
  it('returns the selection in canonical order and rejects unknown systems', () => {
    expect(selectedKnowledge(undefined)).toEqual([]);
    expect(selectedKnowledge(' wiki,memory ')).toEqual(['memory', 'wiki']);
    expect(() => selectedKnowledge('cortex')).toThrow(
      'Unknown NIGHTSHIFT_KNOWLEDGE systems: cortex'
    );
  });
});

describe('selectedLearning', () => {
  it('returns the selection in canonical order and rejects unknown systems', () => {
    expect(selectedLearning(undefined)).toEqual([]);
    expect(selectedLearning('decision-trees, memory')).toEqual(['memory', 'decision-trees']);
    expect(() => selectedLearning('cortex')).toThrow('Unknown NIGHTSHIFT_LEARNING systems: cortex');
  });
});

describe('toTargetSpace', () => {
  it('rewrites the id prefix and space_id, keeping every other field', () => {
    expect(toTargetSpace(memoryHit, 'ops', 'default')).toEqual({
      id: 'default:memory_checkout-latency',
      source: {
        '@timestamp': '2026-11-01T00:00:00Z',
        attributes: { space_id: 'default', slug: 'x' },
      },
    });
  });

  it('normalizes legacy cortex page ids and tags to wiki', () => {
    expect(toTargetSpace(legacyCortexHit, 'ops', 'default')).toEqual({
      id: 'default:wiki_service_autoops-api-gateway',
      source: {
        '@timestamp': '2026-11-09T18:47:11.893Z',
        type: 'service',
        tags: ['wiki', 'service'],
        attributes: { space_id: 'default', slug: 'autoops-api-gateway' },
      },
    });
  });
});

describe('restoreKnowledge', () => {
  it('touches nothing when every switch is off', async () => {
    const esClient = createTarget();
    const createSourceClient = jest.fn();
    expect(
      await restoreKnowledge({
        esClient,
        log,
        systems: [],
        learning: [],
        env: ENV,
        createSourceClient,
      })
    ).toEqual({ knowledge: 'none' });
    expect(createSourceClient).not.toHaveBeenCalled();
    expect(esClient.deleteByQuery).not.toHaveBeenCalled();
  });

  it('clears every system without reading a source when only learning is on', async () => {
    const esClient = createTarget();
    const createSourceClient = jest.fn();
    expect(
      await restoreKnowledge({
        esClient,
        log,
        systems: [],
        learning: ['decision-trees'],
        env: {},
        createSourceClient,
      })
    ).toEqual({ knowledge: 'none', learning: 'decision-trees' });
    expect(createSourceClient).not.toHaveBeenCalled();
    expect(esClient.deleteByQuery.mock.calls.map(([params]) => params.index)).toEqual(
      Object.values(KNOWLEDGE_INDICES)
    );
    expect(esClient.bulk).not.toHaveBeenCalled();
  });

  it('records the learning systems next to restored knowledge', async () => {
    const esClient = createTarget();
    const source = createSource({ [KNOWLEDGE_INDICES.memory]: [memoryHit] });
    const metadata = await restoreKnowledge({
      esClient,
      log,
      systems: ['memory'],
      learning: ['memory', 'wiki'],
      env: ENV,
      createSourceClient: () => source,
    });
    expect(metadata).toMatchObject({ knowledge: 'memory', learning: 'memory,wiki' });
  });

  it('clears every system in the eval space and writes only the selected ones', async () => {
    const esClient = createTarget();
    const source = createSource({ [KNOWLEDGE_INDICES.memory]: [memoryHit] });

    const metadata = await restoreKnowledge({
      esClient,
      log,
      systems: ['memory'],
      env: ENV,
      createSourceClient: () => source,
    });

    expect(esClient.deleteByQuery.mock.calls.map(([params]) => params.index)).toEqual(
      Object.values(KNOWLEDGE_INDICES)
    );
    expect(esClient.bulk).toHaveBeenCalledTimes(1);
    expect(esClient.bulk.mock.calls[0][0].operations).toEqual([
      { index: { _index: KNOWLEDGE_INDICES.memory, _id: 'default:memory_checkout-latency' } },
      toTargetSpace(memoryHit, 'ops', 'default').source,
    ]);
    expect(metadata).toEqual({
      knowledge: 'memory',
      knowledge_source: 'c0.example/ops',
      knowledge_memory_documents: 1,
      knowledge_memory_newest: '2026-11-01T00:00:00Z',
    });
    expect(source.close).toHaveBeenCalled();
  });

  // Embeddings are computed on write, so a large restore must not hit the client's 30s default.
  it('writes in small batches, each allowed minutes', async () => {
    const esClient = createTarget();
    const hits = Array.from({ length: 45 }, (_, index) => ({
      ...memoryHit,
      _id: `ops:memory_${index}`,
    }));
    const source = createSource({ [KNOWLEDGE_INDICES.memory]: hits });

    await restoreKnowledge({
      esClient,
      log,
      systems: ['memory'],
      env: ENV,
      createSourceClient: () => source,
    });

    expect(esClient.bulk.mock.calls.map(([params]) => params.operations?.length)).toEqual([
      40, 40, 10,
    ]);
    for (const [, options] of esClient.bulk.mock.calls) {
      expect(options).toEqual({ requestTimeout: 5 * 60_000 });
    }
  });

  it('falls back to the pre-rename cortex index when the wiki index is missing or empty', async () => {
    const esClient = createTarget();
    const source = createSource({ [LEGACY_WIKI_AI_INDEX_DEST]: [legacyCortexHit] }, [
      KNOWLEDGE_INDICES.wiki,
    ]);

    const metadata = await restoreKnowledge({
      esClient,
      log,
      systems: ['wiki'],
      env: ENV,
      createSourceClient: () => source,
    });

    expect(esClient.bulk).toHaveBeenCalledTimes(1);
    expect(esClient.bulk.mock.calls[0][0].operations).toEqual([
      {
        index: {
          _index: KNOWLEDGE_INDICES.wiki,
          _id: 'default:wiki_service_autoops-api-gateway',
        },
      },
      toTargetSpace(legacyCortexHit, 'ops', 'default').source,
    ]);
    expect(metadata).toEqual({
      knowledge: 'wiki',
      knowledge_source: 'c0.example/ops',
      knowledge_wiki_documents: 1,
      knowledge_wiki_newest: '2026-11-09T18:47:11.893Z',
    });
  });

  it('fails before clearing anything when the source space has no documents', async () => {
    const esClient = createTarget();
    await expect(
      restoreKnowledge({
        esClient,
        log,
        systems: ['wiki'],
        env: ENV,
        createSourceClient: () => createSource({}),
      })
    ).rejects.toThrow('no wiki documents in space ops');
    expect(esClient.deleteByQuery).not.toHaveBeenCalled();
  });

  it('fails when a document is rejected on write', async () => {
    const esClient = createTarget();
    esClient.bulk.mockResolvedValue({
      errors: true,
      items: [{ index: { _id: 'default:x', error: { type: 'inference_exception' } } }],
    } as never);
    await expect(
      restoreKnowledge({
        esClient,
        log,
        systems: ['memory'],
        env: ENV,
        createSourceClient: () => createSource({ [KNOWLEDGE_INDICES.memory]: [memoryHit] }),
      })
    ).rejects.toThrow('inference_exception');
  });
});

describe('restoreKnowledge from NIGHTSHIFT_KNOWLEDGE_FILE', () => {
  const treeHit = {
    _id: 'default:tree_x',
    _source: { '@timestamp': '2026-12-09T10:00:00Z', attributes: { space_id: 'default' } },
  };
  const snapshot = {
    format: KNOWLEDGE_SNAPSHOT_FORMAT,
    space_id: 'default',
    created_at: '2026-12-09T12:00:00.000Z',
    systems: { memory: [], wiki: [], 'decision-trees': [treeHit] },
  };

  it('restores the selected systems from the file, without a source cluster', async () => {
    const esClient = createTarget();
    const createSourceClient = jest.fn();
    const readFile = jest.fn(() => JSON.stringify(snapshot));

    const metadata = await restoreKnowledge({
      esClient,
      log,
      systems: ['decision-trees'],
      learning: [],
      env: { NIGHTSHIFT_KNOWLEDGE_FILE: '/snapshots/lc-v1-train-r1.json' },
      createSourceClient,
      readFile,
    });

    expect(readFile).toHaveBeenCalledWith('/snapshots/lc-v1-train-r1.json');
    expect(createSourceClient).not.toHaveBeenCalled();
    expect(esClient.deleteByQuery).toHaveBeenCalledTimes(Object.keys(KNOWLEDGE_INDICES).length);
    expect(esClient.bulk.mock.calls[0][0].operations).toEqual([
      { index: { _index: KNOWLEDGE_INDICES['decision-trees'], _id: 'default:tree_x' } },
      treeHit._source,
    ]);
    expect(metadata).toMatchObject({
      knowledge: 'decision-trees',
      knowledge_source: 'file:lc-v1-train-r1.json@2026-12-09T12:00:00.000Z',
      knowledge_decision_trees_documents: 1,
    });
  });

  it('restores a system the snapshot saved empty as empty, with a warning', async () => {
    const esClient = createTarget();
    const warn = jest.spyOn(log, 'warning').mockImplementation(() => {});

    const metadata = await restoreKnowledge({
      esClient,
      log,
      systems: ['memory', 'decision-trees'],
      learning: [],
      env: { NIGHTSHIFT_KNOWLEDGE_FILE: '/snapshots/x.json' },
      readFile: () => JSON.stringify(snapshot),
    });

    expect(warn).toHaveBeenCalledWith(
      '/snapshots/x.json holds no memory documents, so memory starts empty'
    );
    // Only the trees are written; an empty bulk request would be rejected.
    expect(esClient.bulk).toHaveBeenCalledTimes(1);
    expect(metadata).toMatchObject({
      knowledge_memory_documents: 0,
      knowledge_decision_trees_documents: 1,
    });
    warn.mockRestore();
  });

  it.each([
    ['not a snapshot', '{"systems":{}}', 'is not a nightshift-knowledge-snapshot/v1 file'],
    [
      'missing a selected system',
      JSON.stringify({ ...snapshot, systems: { 'decision-trees': [treeHit] } }),
      'NIGHTSHIFT_KNOWLEDGE_FILE=/snapshots/x.json has no memory entry',
    ],
  ])('fails before clearing anything when the file is %s', async (_label, contents, message) => {
    const esClient = createTarget();
    await expect(
      restoreKnowledge({
        esClient,
        log,
        systems: ['memory'],
        learning: [],
        env: { NIGHTSHIFT_KNOWLEDGE_FILE: '/snapshots/x.json' },
        readFile: () => contents,
      })
    ).rejects.toThrow(message);
    expect(esClient.deleteByQuery).not.toHaveBeenCalled();
  });
});

describe('saveKnowledgeSnapshot', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'knowledge-snapshot-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("writes every system's documents in the space, a missing index as empty", async () => {
    const treeHit = { _id: 'default:tree_x', _source: { type: 'decision_tree' } };
    const source = createSource({ [KNOWLEDGE_INDICES['decision-trees']]: [treeHit] }, [
      KNOWLEDGE_INDICES.wiki,
    ]);
    const esClient = Object.assign(source, {
      indices: { refresh: jest.fn().mockResolvedValue({}) },
    }) as unknown as Client;
    const write = jest.fn((file: string, content: string, { volume }: { volume: string }) => {
      const path = join(dir, volume, file);
      mkdirSync(join(dir, volume), { recursive: true });
      writeFileSync(path, content);
      return { path };
    });

    const { path, counts } = await saveKnowledgeSnapshot({
      esClient,
      log,
      name: 'lc-v1-train-r1',
      now: () => new Date('2026-12-09T00:00:00Z'),
      write,
    });

    expect(path).toBe(join(dir, KNOWLEDGE_SNAPSHOT_VOLUME, 'lc-v1-train-r1.json'));
    expect(counts).toEqual({ memory: 0, wiki: 0, 'decision-trees': 1 });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      format: KNOWLEDGE_SNAPSHOT_FORMAT,
      space_id: 'default',
      created_at: '2026-12-09T00:00:00.000Z',
      systems: { memory: [], wiki: [], 'decision-trees': [treeHit] },
    });
  });

  it('refuses a path instead of a name', async () => {
    await expect(
      saveKnowledgeSnapshot({ esClient: {} as Client, log, name: '../escape' })
    ).rejects.toThrow('must be a name');
  });
});
