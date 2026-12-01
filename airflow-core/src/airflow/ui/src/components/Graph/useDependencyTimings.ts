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
import { useQueries, useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";

import { UseAssetServiceNextRunAssetsKeyFn } from "openapi/queries/common";
import { AssetService, DagRunService } from "openapi/requests/services.gen";
import type { EdgeResponse, NodeResponse } from "openapi/requests/types.gen";

import type { NodeTiming } from "./timeModes";
import { isDagId } from "./useEventLineage";

/** What a dependency-graph node is doing right now, for the "waiting" treatment. */
export type DependencyStatus = "failed" | "happened" | "pending" | "running" | "waiting";

const WINDOW_MS = 24 * 3_600_000;

/**
 * POC: per-node timing and status for a Dag / asset dependency graph, from the latest Dag runs,
 * the latest asset events and each asset-scheduled Dag's queued events (which inputs have
 * arrived since its last run).
 */
export const useDependencyTimings = (nodes: Array<NodeResponse>, enabled: boolean, edges: Array<EdgeResponse> = []) => {
  const dagIds = nodes.filter((node) => isDagId(node.id)).map((node) => node.id.slice(4));
  const assetIds = nodes.filter((node) => node.id.startsWith("asset:")).map((node) => node.id.slice(6));
  const since = dayjs().subtract(WINDOW_MS, "ms").toISOString();

  const { data: runs } = useQuery({
    enabled: enabled && dagIds.length > 0,
    queryFn: () =>
      DagRunService.getListDagRunsBatch({
        dagId: "~",
        requestBody: { dag_ids: dagIds, order_by: "-run_after", page_limit: 500, run_after_gte: since },
      }),
    queryKey: ["depTimingsRuns", dagIds, since.slice(0, 13)],
    refetchInterval: 15_000,
  });
  const events = useQueries({
    queries: assetIds.map((assetId) => ({
      enabled,
      queryFn: () => AssetService.getAssetEvents({ assetId: Number(assetId), limit: 20, orderBy: ["-timestamp"], timestampGte: since }),
      queryKey: ["depTimingsEvents", assetId, since.slice(0, 13)],
      refetchInterval: 15_000,
    })),
  });
  // Same endpoint (and cache) as the Dag header's Schedule, so conditions always agree with it:
  // an input is met when it has a `last_update` toward the next run (handles partitions too).
  const nextRun = useQueries({
    queries: dagIds.map((dagId) => ({
      enabled,
      queryFn: () => AssetService.nextRunAssets({ dagId }).catch(() => ({ events: [] })),
      queryKey: UseAssetServiceNextRunAssetsKeyFn({ dagId }),
      refetchInterval: 15_000,
    })),
  });

  const timings = new Map<string, NodeTiming>();
  const status = new Map<string, DependencyStatus>();
  const notes = new Map<string, string>();
  /** Assets with an event already queued toward some Dag's next run (inputs that have arrived). */
  const arrivedInputs = new Set<string>();
  /** Per Dag node: the assets with an event queued toward its next run. */
  const queuedByDag = new Map<string, Set<string>>();

  if (!enabled) {
    return { arrivedInputs, notes, queuedByDag, status, timings };
  }

  // Latest run per Dag; earlier runs in the window become segments in the same row.
  const runsByDag = new Map<string, Array<{ end: number; start: number; state?: string | null }>>();

  runs?.dag_runs.forEach((run) => {
    const start = dayjs(run.start_date ?? run.run_after).valueOf();
    const end = run.end_date ? dayjs(run.end_date).valueOf() : Date.now();

    runsByDag.set(run.dag_id, [...(runsByDag.get(run.dag_id) ?? []), { end, start, state: run.state }]);
  });
  runsByDag.forEach((list, dagId) => {
    const sorted = [...list].sort((a, b) => a.start - b.start);
    const last = sorted.at(-1);

    if (last) {
      timings.set(`dag:${dagId}`, {
        end: last.end,
        segments: sorted.length > 1 ? sorted : undefined,
        start: sorted[0]?.start ?? last.start,
        state: last.state,
      });
      status.set(`dag:${dagId}`, last.state === "failed" ? "failed" : last.state === "running" || last.state === "queued" ? "running" : "happened");
    }
  });
  events.forEach((result, index) => {
    const list = result.data?.asset_events ?? [];
    const id = `asset:${assetIds[index]}`;

    if (list.length === 0) {
      return;
    }
    const times = list.map((event) => dayjs(event.timestamp).valueOf()).sort((a, b) => a - b);

    timings.set(id, {
      end: times.at(-1) ?? 0,
      segments: times.length > 1 ? times.map((time) => ({ end: time, start: time, state: "success" })) : undefined,
      start: times[0] ?? 0,
      state: "success",
    });
    status.set(id, "happened");
  });

  // Asset-scheduled Dags: which of their input assets have queued events since the last run.
  nextRun.forEach((result, index) => {
    const dagId = dagIds[index];
    const node = `dag:${dagId}`;
    const inputs = edges.filter((edge) => edge.target_id === node && edge.source_id.startsWith("asset:")).map((edge) => edge.source_id);
    const arrived = new Set(
      (result.data?.events ?? []).filter((event) => event.last_update !== null && event.last_update !== undefined).map((event) => `asset:${event.id}`),
    );

    arrived.forEach((id) => arrivedInputs.add(id));
    queuedByDag.set(node, arrived);

    if (inputs.length === 0 || arrived.size === 0) {
      return;
    }
    const met = inputs.filter((input) => arrived.has(input));
    const missing = inputs.filter((input) => !arrived.has(input));

    if (missing.length > 0) {
      status.set(node, "waiting");
      notes.set(node, `waiting · ${met.length}/${inputs.length} inputs · needs ${missing.map((id) => nodes.find((item) => item.id === id)?.label ?? id).join(", ")}`);
      missing.forEach((id) => {
        if (!status.has(id)) {
          status.set(id, "pending");
        }
      });
    }
  });

  return { arrivedInputs, notes, queuedByDag, status, timings };
};
