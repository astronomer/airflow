/*!
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */
import type {
  DAGRunLightResponse,
  TaskInstanceResponse,
  TaskInstanceState,
  TaskOutletAssetReference,
} from "openapi/requests/types.gen";

// A producer in one of these states has not written the asset in its newest run. Worst first.
const UNFINISHED_STATES: Array<TaskInstanceState> = [
  "failed",
  "upstream_failed",
  "up_for_retry",
  "running",
  "restarting",
  "up_for_reschedule",
  "deferred",
  "awaiting_input",
  "queued",
  "scheduled",
];

export type ProducerAttempt = {
  dagId: string;
  isMapped: boolean;
  runId: string;
  state: TaskInstanceState;
  taskId: string;
};

export const getRunKey = (dagId: string, runId: string) => `${dagId}/${runId}`;

export const compareAttempts = (left: ProducerAttempt, right: ProducerAttempt) =>
  UNFINISHED_STATES.indexOf(left.state) - UNFINISHED_STATES.indexOf(right.state);

/**
 * The producing task that has not written the asset in the newest run of its Dag, if any.
 *
 * An asset event exists only once a producer succeeds, so an asset whose producer failed, was
 * blocked upstream or is still running looks the same as a healthy one. This is what the map
 * draws on top of the last event. With several such producers the worst state is returned.
 */
export const getProducerAttempt = (
  producingTasks: Array<Pick<TaskOutletAssetReference, "dag_id" | "task_id">>,
  latestRunByDagId: Map<string, Pick<DAGRunLightResponse, "run_id">>,
  taskInstancesByRun: Map<string, Array<Pick<TaskInstanceResponse, "map_index" | "state" | "task_id">>>,
): ProducerAttempt | undefined => {
  const attempts = producingTasks.flatMap(({ dag_id: dagId, task_id: taskId }): Array<ProducerAttempt> => {
    const run = latestRunByDagId.get(dagId);

    if (run === undefined) {
      return [];
    }

    const taskInstances = (taskInstancesByRun.get(getRunKey(dagId, run.run_id)) ?? []).filter(
      (taskInstance) => taskInstance.task_id === taskId,
    );
    const state = UNFINISHED_STATES.find((unfinished) =>
      taskInstances.some((taskInstance) => taskInstance.state === unfinished),
    );

    return state === undefined
      ? []
      : [
          {
            dagId,
            isMapped: taskInstances.some((taskInstance) => taskInstance.map_index >= 0),
            runId: run.run_id,
            state,
            taskId,
          },
        ];
  });

  return attempts.sort(compareAttempts)[0];
};
