/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { readFileSync } from 'fs';
import { join, relative } from 'path';
import { REPO_ROOT } from '@kbn/repo-info';
import { resolveOrcaCaseIds } from '../orca_case_ids';

interface SplitFile {
  case_ids: string[];
  /** Per task: its ORCA outage (`orca_incident`) and the outages its time window spans. */
  outages: Record<string, { outage: string; covers: string[] }>;
}

const NAMES = ['lc-v1-train', 'lc-v1-test'] as const;
const pathOf = (name: string) => join(__dirname, `${name}.json`);
const readSplit = (name: string): SplitFile => JSON.parse(readFileSync(pathOf(name), 'utf8'));
const load = (name: string) =>
  resolveOrcaCaseIds(
    { NIGHTSHIFT_ORCA_CASE_IDS_FILE: relative(REPO_ROOT, pathOf(name)) },
    'public755'
  );

describe('learning-curve split lc-v1', () => {
  it('loads both lists under their own names, as the eval reads them', () => {
    expect(NAMES.map((name) => [load(name)?.name, load(name)?.caseIds.length])).toEqual([
      ['lc-v1-train', 18],
      ['lc-v1-test', 22],
    ]);
  });

  it('records the outage of every listed task, and only of those', () => {
    for (const name of NAMES) {
      const { case_ids: caseIds, outages } = readSplit(name);
      expect(Object.keys(outages).sort()).toEqual([...caseIds].sort());
    }
  });

  // Tasks of one outage share its telemetry, so learning on one would give the other away.
  it('covers no outage on both sides', () => {
    const [train, test] = NAMES.map((name) => {
      const covered = new Set<string>();
      for (const { outage, covers } of Object.values(readSplit(name).outages)) {
        covered.add(outage);
        covers.forEach((each) => covered.add(each));
      }
      return covered;
    });
    expect([...train].filter((outage) => test.has(outage))).toEqual([]);
  });

  it('asks about each outage once per side, apart from quiet-window controls', () => {
    for (const name of NAMES) {
      const incidentOutages = Object.values(readSplit(name).outages)
        .filter(({ covers }) => covers.length > 0)
        .map(({ outage }) => outage);
      expect(new Set(incidentOutages).size).toBe(incidentOutages.length);
    }
  });

  it('keeps the lists unchanged, since scores of an edited list are not comparable', () => {
    expect(Object.fromEntries(NAMES.map((name) => [name, load(name)?.sha256.slice(0, 12)])))
      .toMatchInlineSnapshot(`
      Object {
        "lc-v1-test": "b8978c29c5ec",
        "lc-v1-train": "c4730b744f17",
      }
    `);
  });
});
