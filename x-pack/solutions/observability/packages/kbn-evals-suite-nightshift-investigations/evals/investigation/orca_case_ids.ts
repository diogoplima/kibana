/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import assert from 'assert';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { REPO_ROOT } from '@kbn/repo-info';
import { z, lazySchema } from '@kbn/zod/v4';
import type { InvestigationExample } from './types';

const caseIdsFileSchema = lazySchema(() =>
  z.object({
    name: z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9._-]{0,63}$/,
        'name must be 1-64 lowercase letters, digits, . _ or -'
      ),
    release: z.string().min(1).max(64),
    case_ids: z.array(z.string().min(1).max(256)).min(1).max(1_000),
  })
);

/** A named, ordered list of ORCA tasks to run, from `NIGHTSHIFT_ORCA_CASE_IDS_FILE`. */
export interface OrcaCaseIds {
  name: string;
  caseIds: readonly string[];
  /** Identifies the list and its order, so runs of an edited list never pass as comparable. */
  sha256: string;
}

/**
 * Reads the case-id file `NIGHTSHIFT_ORCA_CASE_IDS_FILE` names (relative to the repository root),
 * or undefined when it is unset. The file must be for `releaseKey` and list each case once.
 */
export const resolveOrcaCaseIds = (
  env: Record<string, string | undefined>,
  releaseKey: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8')
): OrcaCaseIds | undefined => {
  const fileValue = env.NIGHTSHIFT_ORCA_CASE_IDS_FILE?.trim();
  if (!fileValue) return undefined;
  const path = resolve(REPO_ROOT, fileValue);
  const parsed = caseIdsFileSchema.safeParse(JSON.parse(readFile(path)));
  assert(
    parsed.success,
    `NIGHTSHIFT_ORCA_CASE_IDS_FILE=${fileValue} is not { name, release, case_ids }: ${
      parsed.success ? '' : parsed.error.message
    }`
  );
  const { name, release, case_ids: caseIds } = parsed.data;
  assert(
    release === releaseKey,
    `NIGHTSHIFT_ORCA_CASE_IDS_FILE=${fileValue} is for release ${release}, but NIGHTSHIFT_ORCA_RELEASE is ${releaseKey}`
  );
  const duplicates = caseIds.filter((caseId, index) => caseIds.indexOf(caseId) !== index);
  assert(
    duplicates.length === 0,
    `NIGHTSHIFT_ORCA_CASE_IDS_FILE=${fileValue} lists ${[...new Set(duplicates)].join(', ')} more than once`
  );
  return {
    name,
    caseIds,
    sha256: createHash('sha256').update(caseIds.join('\n')).digest('hex'),
  };
};

/** The release's examples for the listed cases, in the list's order; fails on an unknown case. */
export const selectOrcaCaseIds = (
  examples: InvestigationExample[],
  { name, caseIds }: Pick<OrcaCaseIds, 'name' | 'caseIds'>
): InvestigationExample[] => {
  const byCaseId = new Map(examples.map((example) => [example.metadata.case_id, example]));
  const unknown = caseIds.filter((caseId) => !byCaseId.has(caseId));
  assert(
    unknown.length === 0,
    `ORCA case list ${name} names cases the release does not have: ${unknown.join(', ')}`
  );
  return caseIds.map((caseId) => byCaseId.get(caseId) as InvestigationExample);
};

/** Runs `work` for `key` in its turn; `work` calls `started` once it holds its place. */
export type InOrderGate = <T>(key: string, work: (started: () => void) => Promise<T>) => Promise<T>;

/**
 * Runs work for the listed keys in list order: each key's work starts only after the previous
 * key's work has signalled `started`. Work for a key outside the list runs as soon as it arrives.
 * A key whose work fails before signalling still lets the next one through.
 */
export const createInOrderGate = (order: readonly string[]): InOrderGate => {
  const position = new Map(order.map((key, index) => [key, index]));
  const signals = order.map(() => {
    let release: () => void = () => {};
    const promise = new Promise<void>((resolveSignal) => {
      release = resolveSignal;
    });
    return { promise, release };
  });
  return async (key, work) => {
    const index = position.get(key);
    if (index === undefined) return work(() => {});
    if (index > 0) await signals[index - 1].promise;
    const { release } = signals[index];
    try {
      return await work(release);
    } finally {
      release();
    }
  };
};
