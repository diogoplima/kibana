/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { buildFollowUpMessage, giveFollowUpFeedback, selectedFeedback } from './feedback';
import type { InvestigationTaskOutput } from './types';

const incident = {
  events: [
    { event_id: 'd1-i2-adFailure-on', root_cause: 'adFailure', event_time: '2026-01-01T10:42Z' },
  ],
};

describe('selectedFeedback', () => {
  it('defaults to none and rejects unknown modes', () => {
    expect(selectedFeedback(undefined)).toBe('none');
    expect(selectedFeedback(' ')).toBe('none');
    expect(selectedFeedback(' followup ')).toBe('followup');
    expect(() => selectedFeedback('close')).toThrow(
      'Unknown NIGHTSHIFT_FEEDBACK "close"; use none or followup'
    );
  });
});

describe('buildFollowUpMessage', () => {
  it('states the task’s own cause, or that there was no incident', () => {
    expect(buildFollowUpMessage(incident)).toBe(
      [
        'Follow-up from the on-call engineer: we confirmed the root cause.',
        '- adFailure (started 2026-01-01T10:42Z)',
        'If your conclusion differs, it was wrong: correct it.',
      ].join('\n')
    );
    expect(buildFollowUpMessage({ events: [] })).toContain('there was no incident');
  });

  it('lists every active cause, falling back to the event id', () => {
    const message = buildFollowUpMessage({
      events: [
        ...incident.events,
        { event_id: 'd1-i3-cartFailure-on', root_cause: ' ', event_time: '' },
      ],
    });
    expect(message).toContain('Each of these was active in this window:');
    expect(message).toContain('- d1-i3-cartFailure-on\n');
  });
});

describe('giveFollowUpFeedback', () => {
  const log = { info: jest.fn(), warning: jest.fn() };
  const fetch = jest.fn();
  const connector = { id: 'model' };
  const example = { metadata: { case_id: 'case', orca_expected: incident } };
  const output = (overrides: Partial<InvestigationTaskOutput> = {}): InvestigationTaskOutput => ({
    case_id: 'case',
    query: 'q',
    investigation_id: 'investigation',
    conversation_id: 'investigation',
    conversation_round_count: 1,
    ...overrides,
  });

  it('posts the follow-up after the first round, then waits for the learning it starts', async () => {
    const followUp = jest.fn().mockResolvedValue({ message: 'm', conversation_round_count: 2 });
    const waitForLearningRun = jest.fn().mockResolvedValue(undefined);
    const run = output();

    await giveFollowUpFeedback({
      fetch,
      example: example as never,
      output: run,
      connector,
      log,
      followUp,
      waitForLearningRun,
    });

    expect(followUp).toHaveBeenCalledWith(fetch, {
      investigationId: 'investigation',
      roundsBefore: 1,
      message: buildFollowUpMessage(incident),
      connector,
    });
    expect(run.feedback).toEqual({ message: 'm', conversation_round_count: 2 });
    expect(waitForLearningRun).toHaveBeenCalledWith(
      expect.objectContaining({ output: run, startedAtMs: expect.any(Number) })
    );
  });

  it('records a failed follow-up and skips the wait when no round was added', async () => {
    const followUp = jest.fn().mockResolvedValue({ message: 'm', error: 'boom' });
    const waitForLearningRun = jest.fn();
    const run = output();

    await giveFollowUpFeedback({
      fetch,
      example: example as never,
      output: run,
      connector,
      log,
      followUp,
      waitForLearningRun,
    });

    expect(run.feedback).toEqual({ message: 'm', error: 'boom' });
    expect(waitForLearningRun).not.toHaveBeenCalled();
    expect(log.warning).toHaveBeenCalledWith('Feedback: the follow-up on case failed: boom');
  });

  it('posts nothing without an investigation or ground truth', async () => {
    const followUp = jest.fn();
    const run = output({ investigation_id: undefined });

    await giveFollowUpFeedback({
      fetch,
      example: example as never,
      output: run,
      connector,
      log,
      followUp,
    });
    await giveFollowUpFeedback({
      fetch,
      example: { metadata: { case_id: 'case' } } as never,
      output: output(),
      connector,
      log,
      followUp,
    });

    expect(followUp).not.toHaveBeenCalled();
    expect(run.feedback).toEqual({
      message: buildFollowUpMessage(incident),
      error: 'No investigation to follow up',
    });
  });
});
