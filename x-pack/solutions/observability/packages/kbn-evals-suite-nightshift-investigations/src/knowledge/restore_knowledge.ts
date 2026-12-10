/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { Client } from '@elastic/elasticsearch';
import type { estypes } from '@elastic/elasticsearch';
import { readFileSync } from 'fs';
import { basename, resolve } from 'path';
import { writeFileSync } from '@kbn/fs';
import { REPO_ROOT } from '@kbn/repo-info';
import type { ToolingLog } from '@kbn/tooling-log';
import {
  DECISION_TREE_AI_INDEX_DEST,
  MEMORY_INDEX,
  WIKI_AI_INDEX_DEST,
} from '@kbn/nightshift-investigations-plugin/common';

/** Each knowledge switch and the index its system stores everything in, in canonical order. */
export const KNOWLEDGE_INDICES = {
  memory: MEMORY_INDEX,
  wiki: WIKI_AI_INDEX_DEST,
  'decision-trees': DECISION_TREE_AI_INDEX_DEST,
} as const;

export type KnowledgeSystem = keyof typeof KNOWLEDGE_INDICES;

/** The format of a knowledge snapshot file, so a reader can refuse one it doesn't understand. */
export const KNOWLEDGE_SNAPSHOT_FORMAT = 'nightshift-knowledge-snapshot/v1';

export interface KnowledgeSnapshot {
  format: typeof KNOWLEDGE_SNAPSHOT_FORMAT;
  space_id: string;
  created_at: string;
  /** Every document of each system in the space, without embeddings (recomputed on write). */
  systems: Record<KnowledgeSystem, Array<{ _id: string; _source: Record<string, unknown> }>>;
}

/** Pre-rename Wiki index (#303544); read as a fallback while source clusters still store pages there. */
export const LEGACY_WIKI_AI_INDEX_DEST = 'ai-index-idx-nightshift-cortex';

const SPACE_ID_FIELD = 'attributes.space_id';
// Each document gets its embeddings computed on write, so a batch can take a while: keep batches
// small and give each request minutes rather than the client's default 30s.
const BULK_CHUNK_SIZE = 20;
const BULK_REQUEST_TIMEOUT_MS = 5 * 60_000;
/** How often the restore reports progress, in batches. */
const PROGRESS_EVERY_CHUNKS = 10;
/**
 * Time a run allows for restoring knowledge, on top of its examples. Customer-0's ~4,000 documents
 * take tens of minutes, since each one's embeddings are computed on write.
 */
export const KNOWLEDGE_RESTORE_BUDGET_MS = 60 * 60_000;

const parseSystems = (value: string | undefined, variable: string): KnowledgeSystem[] => {
  const requested = new Set((value ?? '').split(',').map((each) => each.trim()));
  requested.delete('');
  const unknown = [...requested].filter((each) => !(each in KNOWLEDGE_INDICES));
  if (unknown.length > 0) {
    throw new Error(`Unknown ${variable} systems: ${unknown.join(', ')}`);
  }
  return (Object.keys(KNOWLEDGE_INDICES) as KnowledgeSystem[]).filter((each) =>
    requested.has(each)
  );
};

/** `NIGHTSHIFT_KNOWLEDGE`, as the scout hook validated and exported it. */
export const selectedKnowledge = (value = process.env.NIGHTSHIFT_KNOWLEDGE): KnowledgeSystem[] =>
  parseSystems(value, 'NIGHTSHIFT_KNOWLEDGE');

/** `NIGHTSHIFT_LEARNING`, as the scout hook validated and exported it. */
export const selectedLearning = (value = process.env.NIGHTSHIFT_LEARNING): KnowledgeSystem[] =>
  parseSystems(value, 'NIGHTSHIFT_LEARNING');

/**
 * Moves a stored document into the eval's space: its id and `attributes.space_id` both name it.
 * Also rewrites pre-rename Cortex page ids (`cortex_<type>_<slug>`) and `'cortex'` tags to Wiki
 * (`wiki_<type>_<slug>` and `'wiki'`) so `createWikiPageStore` and `materializeWiki` read them.
 */
export const toTargetSpace = (
  hit: { _id: string; _source: Record<string, unknown> },
  sourceSpaceId: string,
  targetSpaceId: string
): { id: string; source: Record<string, unknown> } => {
  const prefix = `${sourceSpaceId}:`;
  const rawPageId = hit._id.startsWith(prefix) ? hit._id.slice(prefix.length) : hit._id;
  const pageId = rawPageId.startsWith('cortex_') ? `wiki_${rawPageId.slice(7)}` : rawPageId;
  const id =
    hit._id.startsWith(prefix) || rawPageId !== pageId ? `${targetSpaceId}:${pageId}` : hit._id;
  const attributes = (hit._source.attributes ?? {}) as Record<string, unknown>;
  const tags = Array.isArray(hit._source.tags)
    ? hit._source.tags.map((tag) => (tag === 'cortex' ? 'wiki' : tag))
    : undefined;
  return {
    id,
    source: {
      ...hit._source,
      ...(tags ? { tags } : {}),
      attributes: { ...attributes, space_id: targetSpaceId },
    },
  };
};

const inSpace = (spaceId: string): estypes.QueryDslQueryContainer => ({
  term: { [SPACE_ID_FIELD]: spaceId },
});

const isIndexNotFound = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'statusCode' in error &&
  (error as { statusCode?: number }).statusCode === 404;

/**
 * Deletes every system's documents in the space. A reused Scout stack keeps the previous run's
 * knowledge, so every system is cleared, not only the selected ones: decision trees run the Wiki
 * runtime, which must not read an earlier run's pages.
 */
const clearKnowledge = async (esClient: Client, spaceId: string): Promise<void> => {
  for (const index of Object.values(KNOWLEDGE_INDICES)) {
    await esClient.deleteByQuery({
      index,
      query: inSpace(spaceId),
      refresh: true,
      conflicts: 'proceed',
      ignore_unavailable: true,
    });
  }
};

const readSpace = async (source: Client, index: string, spaceId: string) => {
  const hits: Array<{ _id: string; _source: Record<string, unknown> }> = [];
  for await (const response of source.helpers.scrollSearch<Record<string, unknown>>({
    index,
    query: inSpace(spaceId),
    size: 500,
    // Embeddings are recomputed on write, by the eval cluster's own inference endpoint.
    _source_excludes: ['_inference_fields'],
  })) {
    for (const hit of response.body.hits.hits) {
      if (hit._id && hit._source) hits.push({ _id: hit._id, _source: hit._source });
    }
  }
  return hits;
};

const readSystem = async (source: Client, system: KnowledgeSystem, spaceId: string) => {
  try {
    const hits = await readSpace(source, KNOWLEDGE_INDICES[system], spaceId);
    if (hits.length > 0 || system !== 'wiki') return hits;
  } catch (error) {
    if (system !== 'wiki' || !isIndexNotFound(error)) throw error;
  }
  return readSpace(source, LEGACY_WIKI_AI_INDEX_DEST, spaceId);
};

const writeAll = async (
  esClient: Client,
  index: string,
  docs: Array<{ id: string; source: Record<string, unknown> }>,
  log?: Pick<ToolingLog, 'info'>
) => {
  const startedAt = Date.now();
  for (let start = 0; start < docs.length; start += BULK_CHUNK_SIZE) {
    const chunk = docs.slice(start, start + BULK_CHUNK_SIZE);
    const response = await esClient.bulk(
      {
        operations: chunk.flatMap(({ id, source }) => [
          { index: { _index: index, _id: id } },
          source,
        ]),
      },
      { requestTimeout: BULK_REQUEST_TIMEOUT_MS }
    );
    const failed = response.items.find((item) => item.index?.error);
    if (failed) {
      throw new Error(
        `Restoring ${index} failed for ${failed.index?._id}: ${JSON.stringify(failed.index?.error)}`
      );
    }
    const written = start + chunk.length;
    if (
      log &&
      written < docs.length &&
      (start / BULK_CHUNK_SIZE + 1) % PROGRESS_EVERY_CHUNKS === 0
    ) {
      log.info(
        `Restoring ${index}: ${written} of ${docs.length} documents (${Math.round(
          (Date.now() - startedAt) / 1000
        )}s)`
      );
    }
  }
  await esClient.indices.refresh({ index });
};

type KnowledgeDumps = Map<
  KnowledgeSystem,
  Array<{ _id: string; _source: Record<string, unknown> }>
>;

interface KnowledgeRead {
  sourceSpaceId: string;
  knowledgeSource: string;
  dumps: KnowledgeDumps;
}

const requireDocuments = (system: KnowledgeSystem, count: number, where: string) => {
  if (count === 0) throw new Error(`The knowledge source has no ${system} documents in ${where}`);
};

/** Each selected system's documents from the cluster `NIGHTSHIFT_KNOWLEDGE_ES_URL` names. */
const readKnowledgeSource = async (
  env: NodeJS.ProcessEnv,
  systems: KnowledgeSystem[],
  createSourceClient: (url: string, apiKey: string) => Client
): Promise<KnowledgeRead> => {
  const { NIGHTSHIFT_KNOWLEDGE_ES_URL: url, NIGHTSHIFT_KNOWLEDGE_ES_API_KEY: apiKey } = env;
  const sourceSpaceId = env.NIGHTSHIFT_KNOWLEDGE_SPACE_ID || 'default';
  if (!url || !apiKey) {
    throw new Error(
      'NIGHTSHIFT_KNOWLEDGE requires NIGHTSHIFT_KNOWLEDGE_ES_URL and NIGHTSHIFT_KNOWLEDGE_ES_API_KEY, or NIGHTSHIFT_KNOWLEDGE_FILE'
    );
  }
  const source = createSourceClient(url, apiKey);
  const dumps: KnowledgeDumps = new Map();
  try {
    for (const system of systems) {
      const hits = await readSystem(source, system, sourceSpaceId);
      requireDocuments(system, hits.length, `space ${sourceSpaceId}`);
      dumps.set(system, hits);
    }
  } finally {
    await source.close();
  }
  return { sourceSpaceId, knowledgeSource: `${new URL(url).host}/${sourceSpaceId}`, dumps };
};

/**
 * Each selected system's documents from a snapshot `saveKnowledgeSnapshot` wrote, at
 * `NIGHTSHIFT_KNOWLEDGE_FILE` (relative to the repository root). A system the snapshot saved with no
 * documents restores as empty, with a warning: a learning run can legitimately learn nothing in
 * one system. A system the file never saved is an error.
 */
const readKnowledgeFile = (
  file: string,
  systems: KnowledgeSystem[],
  readFile: (path: string) => string,
  log: Pick<ToolingLog, 'warning'>
): KnowledgeRead => {
  const snapshot = JSON.parse(readFile(resolve(REPO_ROOT, file))) as Partial<KnowledgeSnapshot>;
  if (snapshot.format !== KNOWLEDGE_SNAPSHOT_FORMAT || !snapshot.systems || !snapshot.space_id) {
    throw new Error(`NIGHTSHIFT_KNOWLEDGE_FILE=${file} is not a ${KNOWLEDGE_SNAPSHOT_FORMAT} file`);
  }
  const dumps: KnowledgeDumps = new Map();
  for (const system of systems) {
    const hits = snapshot.systems[system];
    if (!hits) {
      throw new Error(`NIGHTSHIFT_KNOWLEDGE_FILE=${file} has no ${system} entry`);
    }
    if (hits.length === 0) {
      log.warning(`${file} holds no ${system} documents, so ${system} starts empty`);
    }
    dumps.set(system, hits);
  }
  return {
    sourceSpaceId: snapshot.space_id,
    knowledgeSource: `file:${basename(file)}@${snapshot.created_at ?? 'unknown'}`,
    dumps,
  };
};

/**
 * Replaces the eval space's knowledge with the source space's, for every selected system, before
 * the first example runs. With learning systems selected and nothing to restore, it only clears
 * the space, so learning starts from empty indices. Returns what was loaded and which systems
 * learn, for the experiment's metadata.
 *
 * Known limitation: the dump is the source space's knowledge as it is now. It is not filtered
 * against the cases under test, so it can hold knowledge an earlier investigation of the same case
 * derived.
 */
export const restoreKnowledge = async ({
  esClient,
  log,
  systems = selectedKnowledge(),
  learning = selectedLearning(),
  targetSpaceId = 'default',
  env = process.env,
  createSourceClient = (url, apiKey) => new Client({ node: url, auth: { apiKey } }),
  readFile = (path) => readFileSync(path, 'utf8'),
}: {
  esClient: Client;
  log: ToolingLog;
  systems?: KnowledgeSystem[];
  learning?: KnowledgeSystem[];
  targetSpaceId?: string;
  env?: NodeJS.ProcessEnv;
  createSourceClient?: (url: string, apiKey: string) => Client;
  readFile?: (path: string) => string;
}): Promise<Record<string, string | number>> => {
  // Recorded only when set, so runs without learning keep their metadata unchanged.
  const learningMetadata: Record<string, string> =
    learning.length > 0 ? { learning: learning.join(',') } : {};
  if (systems.length === 0) {
    if (learning.length > 0) {
      await clearKnowledge(esClient, targetSpaceId);
      log.info(
        `Cleared knowledge in space ${targetSpaceId}; ${learning.join(',')} learn from empty`
      );
    }
    return { knowledge: 'none', ...learningMetadata };
  }

  const knowledgeFile = env.NIGHTSHIFT_KNOWLEDGE_FILE?.trim();
  const { sourceSpaceId, knowledgeSource, dumps } = knowledgeFile
    ? readKnowledgeFile(knowledgeFile, systems, readFile, log)
    : await readKnowledgeSource(env, systems, createSourceClient);
  const metadata: Record<string, string | number> = {
    ...learningMetadata,
    knowledge: systems.join(','),
    knowledge_source: knowledgeSource,
  };

  await clearKnowledge(esClient, targetSpaceId);
  for (const [system, hits] of dumps) {
    // An empty bulk request is rejected, and there is nothing to write.
    if (hits.length > 0) {
      await writeAll(
        esClient,
        KNOWLEDGE_INDICES[system],
        hits.map((hit) => toTargetSpace(hit, sourceSpaceId, targetSpaceId)),
        log
      );
    }
    const newest = hits
      .map((hit) => String(hit._source['@timestamp'] ?? ''))
      .reduce((latest, each) => (each > latest ? each : latest), '');
    const key = `knowledge_${system.replace('-', '_')}`;
    metadata[`${key}_documents`] = hits.length;
    metadata[`${key}_newest`] = newest;
    log.info(
      `Restored ${hits.length} ${system} documents from ${metadata.knowledge_source} into space ${targetSpaceId} (newest ${newest})`
    );
  }
  return metadata;
};

const readSpaceOrEmpty = async (esClient: Client, index: string, spaceId: string) => {
  try {
    return await readSpace(esClient, index, spaceId);
  } catch (error) {
    if (isIndexNotFound(error)) return [];
    throw error;
  }
};

/** The `@kbn/fs` volume snapshots are written to: `data/nightshift-knowledge-snapshots/`. */
export const KNOWLEDGE_SNAPSHOT_VOLUME = 'nightshift-knowledge-snapshots';
const SNAPSHOT_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/**
 * Saves every knowledge system's documents in the eval's space as
 * `data/nightshift-knowledge-snapshots/<name>.json`, e.g. what a learning run learned, so a later
 * run can restore exactly that. Returns the file's path and the document count per system.
 */
export const saveKnowledgeSnapshot = async ({
  esClient,
  log,
  name,
  spaceId = 'default',
  now = () => new Date(),
  write = writeFileSync,
}: {
  esClient: Client;
  log: Pick<ToolingLog, 'info'>;
  name: string;
  spaceId?: string;
  now?: () => Date;
  write?: (file: string, content: string, options: { volume: string }) => { path: string };
}): Promise<{ path: string; counts: Record<KnowledgeSystem, number> }> => {
  if (!SNAPSHOT_NAME.test(name)) {
    throw new Error(
      `NIGHTSHIFT_KNOWLEDGE_SNAPSHOT_OUT=${name} must be a name (lowercase letters, digits, . _ -), not a path`
    );
  }
  const systems = {} as KnowledgeSnapshot['systems'];
  for (const [system, index] of Object.entries(KNOWLEDGE_INDICES) as Array<
    [KnowledgeSystem, string]
  >) {
    await esClient.indices.refresh({ index, ignore_unavailable: true });
    systems[system] = await readSpaceOrEmpty(esClient, index, spaceId);
  }
  const snapshot: KnowledgeSnapshot = {
    format: KNOWLEDGE_SNAPSHOT_FORMAT,
    space_id: spaceId,
    created_at: now().toISOString(),
    systems,
  };
  const { path } = write(`${name}.json`, `${JSON.stringify(snapshot, null, 2)}\n`, {
    volume: KNOWLEDGE_SNAPSHOT_VOLUME,
  });
  const counts = Object.fromEntries(
    Object.entries(systems).map(([system, docs]) => [system, docs.length])
  ) as Record<KnowledgeSystem, number>;
  log.info(
    `Saved the knowledge of space ${spaceId} to ${path}: ${Object.entries(counts)
      .map(([system, count]) => `${count} ${system}`)
      .join(', ')}`
  );
  return { path, counts };
};
