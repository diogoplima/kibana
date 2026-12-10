/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { resolve } from 'path';
import { REPO_ROOT } from '@kbn/repo-info';
import { createInOrderGate, resolveOrcaCaseIds, selectOrcaCaseIds } from './orca_case_ids';
import { createOrcaCutoffGate } from './orca_cutoff_gate';
import { resolveOrcaRun, ORCA_PUBLIC_RELEASE } from './orca_dataset';
import type { InvestigationExample } from './types';

const FILE = 'evals/splits/lc-v1-train.json';
const listFile = (contents: unknown) => (path: string) => {
  expect(path).toBe(resolve(REPO_ROOT, FILE));
  return JSON.stringify(contents);
};
const list = { name: 'lc-v1-train', release: 'public755', case_ids: ['c', 'a', 'b'] };

const example = (caseId: string) =>
  ({
    input: { question: caseId },
    output: {},
    metadata: { case_id: caseId },
  }) as unknown as InvestigationExample;

describe('resolveOrcaCaseIds', () => {
  it('is undefined without NIGHTSHIFT_ORCA_CASE_IDS_FILE', () => {
    const readFile = jest.fn();
    expect(resolveOrcaCaseIds({}, 'public755', readFile)).toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('reads the list relative to the repository root, keeping its order', () => {
    const caseIds = resolveOrcaCaseIds(
      { NIGHTSHIFT_ORCA_CASE_IDS_FILE: ` ${FILE} ` },
      'public755',
      listFile(list)
    );
    expect(caseIds).toEqual({
      name: 'lc-v1-train',
      caseIds: ['c', 'a', 'b'],
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('fingerprints the order as well as the contents', () => {
    const fingerprint = (caseIds: string[]) =>
      resolveOrcaCaseIds(
        { NIGHTSHIFT_ORCA_CASE_IDS_FILE: FILE },
        'public755',
        listFile({ ...list, case_ids: caseIds })
      )?.sha256;
    expect(fingerprint(['a', 'b'])).not.toBe(fingerprint(['b', 'a']));
  });

  it.each([
    [
      { ...list, release: 'sampled50' },
      'is for release sampled50, but NIGHTSHIFT_ORCA_RELEASE is public755',
    ],
    [{ ...list, case_ids: ['a', 'b', 'a'] }, 'lists a more than once'],
    [{ ...list, case_ids: [] }, 'is not { name, release, case_ids }'],
    [{ ...list, name: 'Has Spaces' }, 'is not { name, release, case_ids }'],
    [{ release: 'public755', case_ids: ['a'] }, 'is not { name, release, case_ids }'],
  ])('rejects an unusable list (%#)', (contents, message) => {
    expect(() =>
      resolveOrcaCaseIds({ NIGHTSHIFT_ORCA_CASE_IDS_FILE: FILE }, 'public755', listFile(contents))
    ).toThrow(message);
  });
});

describe('resolveOrcaRun with a case list', () => {
  it('returns the release and the list', () => {
    expect(
      resolveOrcaRun(
        { NIGHTSHIFT_ORCA_RELEASE: 'public755', NIGHTSHIFT_ORCA_CASE_IDS_FILE: FILE },
        listFile(list)
      )
    ).toEqual({
      release: ORCA_PUBLIC_RELEASE,
      caseIds: expect.objectContaining({ name: 'lc-v1-train', caseIds: ['c', 'a', 'b'] }),
    });
  });

  it('rejects a list together with a slice', () => {
    expect(() =>
      resolveOrcaRun(
        {
          NIGHTSHIFT_ORCA_RELEASE: 'public755',
          NIGHTSHIFT_ORCA_SLICE: '1/5',
          NIGHTSHIFT_ORCA_CASE_IDS_FILE: FILE,
        },
        listFile(list)
      )
    ).toThrow('Set NIGHTSHIFT_ORCA_SLICE or NIGHTSHIFT_ORCA_CASE_IDS_FILE, not both');
  });

  it('rejects a list made for another release', () => {
    expect(() => resolveOrcaRun({ NIGHTSHIFT_ORCA_CASE_IDS_FILE: FILE }, listFile(list))).toThrow(
      'NIGHTSHIFT_ORCA_RELEASE is sampled50'
    );
  });
});

describe('selectOrcaCaseIds', () => {
  const examples = ['a', 'b', 'c', 'd'].map(example);

  it("returns the listed examples in the list's order", () => {
    expect(
      selectOrcaCaseIds(examples, { name: 'x', caseIds: ['c', 'a', 'b'] }).map(
        ({ metadata }) => metadata.case_id
      )
    ).toEqual(['c', 'a', 'b']);
  });

  it('fails on a case the release does not have', () => {
    expect(() => selectOrcaCaseIds(examples, { name: 'x', caseIds: ['a', 'zz'] })).toThrow(
      'ORCA case list x names cases the release does not have: zz'
    );
  });
});

describe('createInOrderGate', () => {
  const tick = () => new Promise((resolveTick) => setImmediate(resolveTick));

  it('starts listed work in list order, whatever order it arrives in', async () => {
    const gate = createInOrderGate(['c', 'a', 'b']);
    const started: string[] = [];
    const run = (key: string) =>
      gate(key, async (signal) => {
        started.push(key);
        signal();
        await tick();
        return key;
      });
    await expect(Promise.all(['a', 'b', 'c'].map(run))).resolves.toEqual(['a', 'b', 'c']);
    expect(started).toEqual(['c', 'a', 'b']);
  });

  it('holds the next key until the previous one signals', async () => {
    const gate = createInOrderGate(['a', 'b']);
    let signalA: () => void = () => {};
    let finishA: () => void = () => {};
    const events: string[] = [];
    const first = gate('a', (signal) => {
      signalA = signal;
      events.push('a waiting');
      return new Promise<void>((resolveFirst) => {
        finishA = resolveFirst;
      });
    });
    const second = gate('b', async () => {
      events.push('b started');
    });
    await tick();
    expect(events).toEqual(['a waiting']);
    signalA();
    await second;
    // b starts once a has signalled, while a is still running.
    expect(events).toEqual(['a waiting', 'b started']);
    finishA();
    await first;
  });

  it('lets the next key through when earlier work fails before signalling', async () => {
    const gate = createInOrderGate(['a', 'b']);
    const first = gate('a', async () => {
      throw new Error('no key for this cutoff');
    });
    const second = gate('b', async () => 'b ran');
    await expect(first).rejects.toThrow('no key for this cutoff');
    await expect(second).resolves.toBe('b ran');
  });

  // The cutoff gate alone runs a cutoff's waiting tasks together: a, c, then b.
  it.each([
    [
      ['a', 'b', 'c'],
      ['a', 'b', 'c'],
    ],
    [[], ['a', 'c', 'b']],
  ])(
    'keeps the order across cutoffs in front of the ORCA cutoff gate (order %j)',
    async (order, expected) => {
      const cutoffOf: Record<string, string> = { a: 'day-1', b: 'day-2', c: 'day-1' };
      const activated: string[] = [];
      const inCutoff = createOrcaCutoffGate({
        concurrency: 1,
        activate: async (cutoff) => {
          activated.push(cutoff);
        },
      });
      const inOrder = createInOrderGate(order);
      const ran: string[] = [];
      await Promise.all(
        ['a', 'b', 'c'].map((key) =>
          inOrder(key, (started) =>
            inCutoff(cutoffOf[key], async () => {
              started();
              ran.push(key);
              await tick();
            })
          )
        )
      );
      expect(ran).toEqual(expected);
      expect(activated).toEqual(
        expected
          .map((key) => cutoffOf[key])
          .filter((cutoff, index, all) => cutoff !== all[index - 1])
      );
    }
  );

  it('runs work for keys outside the list at once', async () => {
    const gate = createInOrderGate([]);
    await expect(gate('anything', async () => 'ran')).resolves.toBe('ran');
  });
});
