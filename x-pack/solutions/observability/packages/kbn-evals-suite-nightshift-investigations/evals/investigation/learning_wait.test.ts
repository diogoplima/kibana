/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { HttpHandler } from '@kbn/core/public';
import { ExecutionStatus, type WorkflowExecutionDto } from '@kbn/workflows';
import { waitForLearning } from './learning_wait';

const fetch = jest.fn() as unknown as HttpHandler;
const output = { case_id: 'case-1', conversation_id: 'conversation-1' };
const execution = (status: ExecutionStatus) => ({ id: 'exec-1', status }) as WorkflowExecutionDto;

const setup = (find: jest.Mock) => {
  const log = { info: jest.fn(), warning: jest.fn() };
  return { log, run: () => waitForLearning({ fetch, output, startedAtMs: 1_000, log, find }) };
};

describe('waitForLearning', () => {
  it("waits for the optimize run of the investigation's conversation", async () => {
    const find = jest.fn().mockResolvedValue(execution(ExecutionStatus.COMPLETED));
    const { log, run } = setup(find);
    await run();
    expect(find).toHaveBeenCalledWith(fetch, 'conversation-1', 1_000);
    expect(log.info).toHaveBeenCalledWith(
      expect.stringMatching(/^Learning: optimize run exec-1 for case-1 completed/)
    );
    expect(log.warning).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<WorkflowExecutionDto | undefined>, string]>([
    ['a missing run', () => Promise.resolve(undefined), 'no optimize run found for case-1'],
    [
      'a failed run',
      () => Promise.resolve(execution(ExecutionStatus.FAILED)),
      `optimize run exec-1 for case-1 ended ${ExecutionStatus.FAILED}`,
    ],
    ['a lookup error', () => Promise.reject(new Error('boom')), 'could not wait'],
  ])('logs %s without failing the example', async (_label, result, message) => {
    const { log, run } = setup(jest.fn(result));
    await expect(run()).resolves.toBeUndefined();
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining(message));
  });

  it('skips the wait for an investigation without a conversation', async () => {
    const find = jest.fn();
    const log = { info: jest.fn(), warning: jest.fn() };
    await waitForLearning({ fetch, output: { case_id: 'case-1' }, startedAtMs: 0, log, find });
    expect(find).not.toHaveBeenCalled();
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining('has no conversation'));
  });
});
