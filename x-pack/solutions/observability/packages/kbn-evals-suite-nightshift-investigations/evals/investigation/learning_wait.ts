/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { HttpHandler } from '@kbn/core/public';
import type { ToolingLog } from '@kbn/tooling-log';
import { ExecutionStatus, type WorkflowExecutionDto } from '@kbn/workflows';
import { findOptimizeExecution } from '../reinforcement/task';
import type { InvestigationTaskOutput } from './types';

type FindOptimizeExecution = (
  fetch: HttpHandler,
  conversationId: string,
  startedAtMs: number
) => Promise<WorkflowExecutionDto | undefined>;

/**
 * With learning on, holds the investigation's turn until the agent-optimize run its
 * post-execution hook started (Wiki, Semantic Memory and decision-tree reinforcement) has ended,
 * so the next example reads what this one learned. Never fails the example: a missing or failed
 * optimize run is logged, since the investigation itself is still scored.
 */
export const waitForLearning = async ({
  fetch,
  output,
  startedAtMs,
  log,
  find = findOptimizeExecution,
}: {
  fetch: HttpHandler;
  output: Pick<InvestigationTaskOutput, 'case_id' | 'conversation_id'>;
  startedAtMs: number;
  log: Pick<ToolingLog, 'info' | 'warning'>;
  find?: FindOptimizeExecution;
}): Promise<void> => {
  const { case_id: caseId, conversation_id: conversationId } = output;
  if (!conversationId) {
    log.warning(`Learning: ${caseId} has no conversation, so there is no optimize run to wait for`);
    return;
  }
  const waitStartedMs = Date.now();
  try {
    const execution = await find(fetch, conversationId, startedAtMs);
    const seconds = Math.round((Date.now() - waitStartedMs) / 1000);
    if (!execution) {
      log.warning(`Learning: no optimize run found for ${caseId} (conversation ${conversationId})`);
    } else if (execution.status === ExecutionStatus.COMPLETED) {
      log.info(
        `Learning: optimize run ${execution.id} for ${caseId} completed (waited ${seconds}s)`
      );
    } else {
      log.warning(
        `Learning: optimize run ${execution.id} for ${caseId} ended ${execution.status} (waited ${seconds}s)`
      );
    }
  } catch (error) {
    log.warning(
      `Learning: could not wait for the optimize run of ${caseId}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
};
