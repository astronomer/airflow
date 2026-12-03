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
import { useQueries } from "@tanstack/react-query";

import {
  useAssetServiceGetAssets,
  useDagServiceGetDagsUi,
  useDependenciesServiceGetDependencies,
} from "openapi/queries";
import { UseTaskInstanceServiceGetTaskInstancesKeyFn } from "openapi/queries/common";
import { TaskInstanceService } from "openapi/requests/services.gen";
import type { AssetResponse } from "openapi/requests/types.gen";

import { useAutoRefresh } from "src/utils";

import { getAssetNodeId } from "./buildAssetMap";
import { getProducerAttempt, getRunKey, type ProducerAttempt } from "./producerAttempt";

// One page of each list. A deployment with more assets or producing Dags than this needs a
// route that answers for the whole map; the proof of concept reads what exists today.
const PAGE_LIMIT = 100;

export type AssetMapEntry = {
  asset: AssetResponse;
  // Set when the newest run of a producing Dag has not written the asset: the task failed, was
  // blocked upstream or is still going. Absent when the last event is the whole story.
  attempt?: ProducerAttempt;
};

export const useAssetMapData = () => {
  const refetchInterval = useAutoRefresh({ checkPendingRuns: true });

  const {
    data: graph,
    error: graphError,
    isLoading: isGraphLoading,
  } = useDependenciesServiceGetDependencies(undefined, undefined, { refetchInterval });
  const {
    data: assetData,
    error: assetError,
    isLoading: isAssetLoading,
  } = useAssetServiceGetAssets({ limit: PAGE_LIMIT }, undefined, { refetchInterval });

  const assets = assetData?.assets ?? [];
  const producingDagIds = [
    ...new Set(assets.flatMap((asset) => asset.producing_tasks.map((task) => task.dag_id))),
  ].sort();

  const { data: dagData } = useDagServiceGetDagsUi(
    { dagIds: producingDagIds, dagRunsLimit: 1, limit: PAGE_LIMIT },
    undefined,
    { enabled: producingDagIds.length > 0, refetchInterval },
  );

  const latestRunByDagId = new Map(
    (dagData?.dags ?? []).flatMap((dag) => {
      const [latestRun] = dag.latest_dag_runs;

      return latestRun === undefined ? [] : [[dag.dag_id, latestRun] as const];
    }),
  );

  // A run that succeeded wrote its assets, and their events already say so. Only the runs that
  // did not are worth a request for their task instances.
  const unsettledRuns = [...latestRunByDagId.values()].filter((run) => run.state !== "success");

  const taskInstanceResults = useQueries({
    queries: unsettledRuns.map((run) => {
      const params = { dagId: run.dag_id, dagRunId: run.run_id, limit: PAGE_LIMIT };

      return {
        queryFn: () => TaskInstanceService.getTaskInstances(params),
        queryKey: UseTaskInstanceServiceGetTaskInstancesKeyFn(params),
        refetchInterval: run.state === "failed" ? (false as const) : refetchInterval,
      };
    }),
  });

  const taskInstancesByRun = new Map(
    unsettledRuns.map((run, index) => [
      getRunKey(run.dag_id, run.run_id),
      taskInstanceResults[index]?.data?.task_instances ?? [],
    ]),
  );

  const entryByNodeId = new Map<string, AssetMapEntry>(
    assets.map((asset) => [
      getAssetNodeId(asset.id),
      { asset, attempt: getProducerAttempt(asset.producing_tasks, latestRunByDagId, taskInstancesByRun) },
    ]),
  );

  return {
    assets,
    entryByNodeId,
    error: graphError ?? assetError,
    graph,
    isLoading: isGraphLoading || isAssetLoading,
  };
};
