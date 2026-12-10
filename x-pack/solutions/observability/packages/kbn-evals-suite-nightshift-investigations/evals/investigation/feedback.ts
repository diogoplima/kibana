/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { HttpHandler } from '@kbn/core/public';
import type { EvalConnector } from '@kbn/evals';
import type { ToolingLog } from '@kbn/tooling-log';
import type { OrcaExpected } from './orca/check_prediction';
import { getOrcaExpected } from './orca/rubrics';
import { waitForLearning } from './learning_wait';
import { runFollowUp } from './task';
import type { InvestigationExample, InvestigationTaskOutput } from './types';

/**
 * What the simulated human does after each investigation of a learning run: `none` (F0) leaves it
 * alone, `followup` (F1) replies in the investigation with ORCA's ground truth.
 */
export const FEEDBACK_MODES = ['none', 'followup'] as const;
export type FeedbackMode = (typeof FEEDBACK_MODES)[number];

const isFeedbackMode = (value: string): value is FeedbackMode =>
  FEEDBACK_MODES.some((mode) => mode === value);

/** Parses `NIGHTSHIFT_FEEDBACK`; unset or empty is `none`. */
export const selectedFeedback = (value = process.env.NIGHTSHIFT_FEEDBACK): FeedbackMode => {
  const mode = value?.trim() || 'none';
  if (!isFeedbackMode(mode)) {
    throw new Error(`Unknown NIGHTSHIFT_FEEDBACK "${mode}"; use ${FEEDBACK_MODES.join(' or ')}`);
  }
  return mode;
};

/**
 * The follow-up an on-call engineer would post once the cause was confirmed: the task's own ground
 * truth and nothing else, so it leaks no other task's answer. It states the truth whatever the
 * agent concluded, which is what a human who knows the answer would say.
 */
export const buildFollowUpMessage = ({ events }: OrcaExpected): string => {
  if (events.length === 0) {
    return [
      'Follow-up from the on-call engineer: we checked this window and there was no incident.',
      'Nothing was broken and nothing needed fixing.',
      'If your conclusion named a root cause, it was wrong: correct it.',
    ].join(' ');
  }
  const causes = events.map(
    ({ event_id: eventId, root_cause: rootCause, event_time: eventTime }) =>
      `- ${rootCause.trim() || eventId}${eventTime ? ` (started ${eventTime})` : ''}`
  );
  const intro =
    events.length === 1
      ? 'Follow-up from the on-call engineer: we confirmed the root cause.'
      : 'Follow-up from the on-call engineer: we confirmed the root cause. Each of these was active in this window:';
  return [intro, ...causes, 'If your conclusion differs, it was wrong: correct it.'].join('\n');
};

/**
 * F1: once the investigation's own learning has run, posts the ground-truth follow-up into it and
 * waits for the learning that round starts, so the next task reads what the correction taught.
 * Records the follow-up on `output.feedback`; a failed follow-up is logged, not fatal, since the
 * first round is still scored.
 */
export const giveFollowUpFeedback = async ({
  fetch,
  example,
  output,
  connector,
  log,
  followUp = runFollowUp,
  waitForLearningRun = waitForLearning,
}: {
  fetch: HttpHandler;
  example: Pick<InvestigationExample, 'metadata'>;
  output: InvestigationTaskOutput;
  connector: Pick<EvalConnector, 'id'>;
  log: Pick<ToolingLog, 'info' | 'warning'>;
  followUp?: typeof runFollowUp;
  waitForLearningRun?: typeof waitForLearning;
}): Promise<void> => {
  const { case_id: caseId, investigation_id: investigationId } = output;
  const expected = getOrcaExpected(example.metadata);
  if (!expected) {
    log.warning(`Feedback: ${caseId} has no ORCA ground truth, so no follow-up was posted`);
    return;
  }
  const message = buildFollowUpMessage(expected);
  if (!investigationId) {
    output.feedback = { message, error: 'No investigation to follow up' };
    log.warning(`Feedback: ${caseId} has no investigation, so no follow-up was posted`);
    return;
  }
  const startedAtMs = Date.now();
  const outcome = await followUp(fetch, {
    investigationId,
    roundsBefore: output.conversation_round_count ?? 0,
    message,
    connector,
  });
  output.feedback = outcome;
  if (outcome.error) {
    log.warning(`Feedback: the follow-up on ${caseId} failed: ${outcome.error}`);
    if (outcome.conversation_round_count === undefined) return;
  } else {
    log.info(`Feedback: follow-up on ${caseId} answered (${JSON.stringify(message)})`);
  }
  await waitForLearningRun({ fetch, output, startedAtMs, log });
};
