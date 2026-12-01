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
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";

import { AssetService, DagRunService, TaskInstanceService, XcomService } from "openapi/requests/services.gen";
import type { AssetEventResponse, DagRunState, DagRunType, TaskInstanceState } from "openapi/requests/types.gen";

import type { NodeTiming } from "./timeModes";

/** The concrete event / run a dependency-graph node contributed to a chain of asset events. */
export type LineageEntry = {
  /** Dag nodes only: asset node ids this Dag's run on the chain actually consumed. */
  consumed?: Array<string>;
  event?: AssetEventResponse;
  /** The link to this node is worked out (e.g. by logical date), not recorded: drawn dashed, never counted. */
  inferred?: boolean;
  /** Run of this Dag in the chain, with the task that produced (or will consume) the event. */
  run?: {
    end?: string | null;
    logicalDate?: string | null;
    /** The run is gone (e.g. removed by `airflow db clean`): the chain ends here. */
    pruned?: boolean;
    runId: string;
    runType?: DagRunType;
    start?: string | null;
    state?: DagRunState | null;
    taskId?: string | null;
    taskState?: TaskInstanceState | null;
  };
  /** Something here is still waiting (e.g. a sensor up for reschedule): an open path, never faded. */
  waiting?: boolean;
};

const MAX_DEPTH = 4;

/** Aliases an event was emitted through (POC: the API field is newer than the generated client). */
export const aliasesOf = (event?: AssetEventResponse) =>
  ((event as { source_aliases?: Array<{ name: string }> } | undefined)?.source_aliases ?? []).map((alias) => alias.name);

/** Graph node ids an event counts as: its asset and every alias it came through. */
const inputIdsOf = (event: AssetEventResponse) => [
  `asset:${event.asset_id}`,
  ...aliasesOf(event).map((name) => `asset-alias:${name}`),
];

type Entries = Map<string, LineageEntry>;

const runDetails = async (dagId: string, runId: string, taskId?: string | null, mapIndex?: number) => {
  const run = await DagRunService.getDagRun({ dagId, dagRunId: runId }).catch(() => undefined);
  const ti =
    taskId === null || taskId === undefined
      ? undefined
      : await (mapIndex !== undefined && mapIndex >= 0
          ? TaskInstanceService.getMappedTaskInstance({ dagId, dagRunId: runId, mapIndex, taskId })
          : TaskInstanceService.getTaskInstance({ dagId, dagRunId: runId, taskId })
        ).catch(() => undefined);

  return {
    end: run?.end_date,
    logicalDate: run?.logical_date,
    pruned: run === undefined,
    runId,
    runType: run?.run_type,
    start: run?.start_date ?? run?.run_after,
    state: run?.state,
    taskId,
    taskState: ti?.state,
  };
};

/** Walk up: event → the run that produced it → the events that run consumed → ... */
const traceUpstream = async (start: Array<AssetEventResponse>, entries: Entries) => {
  let frontier = start;
  const seenRuns = new Set<string>();

  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth += 1) {
    const next: Array<AssetEventResponse> = [];

    for (const event of frontier) {
      entries.set(`asset:${event.asset_id}`, { ...entries.get(`asset:${event.asset_id}`), event });
      const { source_dag_id: sourceDagId, source_run_id: sourceRunId } = event;

      if (sourceDagId === null || sourceDagId === undefined || sourceRunId === null || sourceRunId === undefined) {
        continue;
      }
      const key = `${sourceDagId}|${sourceRunId}`;

      if (seenRuns.has(key)) {
        continue;
      }
      seenRuns.add(key);
      // eslint-disable-next-line no-await-in-loop
      const [run, upstream] = await Promise.all([
        runDetails(sourceDagId, sourceRunId, event.source_task_id, event.source_map_index),
        DagRunService.getUpstreamAssetEvents({ dagId: sourceDagId, dagRunId: sourceRunId }).catch(() => ({
          asset_events: [],
        })),
      ]);

      entries.set(`dag:${sourceDagId}`, {
        consumed: upstream.asset_events.flatMap(inputIdsOf),
        run,
      });
      next.push(...upstream.asset_events.filter((item) => !entries.has(`asset:${item.asset_id}`)));
    }
    frontier = next;
  }
};

/** Walk down: event → the runs it triggered → the events those runs produced → their runs. */
const traceDownstream = async (event: AssetEventResponse, entries: Entries, depth = 0) => {
  if (depth >= 2) {
    return;
  }
  for (const created of event.created_dagruns) {
    if (entries.has(`dag:${created.dag_id}`)) {
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const [run, produced, consumed] = await Promise.all([
      runDetails(created.dag_id, created.run_id),
      AssetService.getAssetEvents({ limit: 20, sourceDagId: created.dag_id, sourceRunId: created.run_id }).catch(
        () => ({ asset_events: [] }),
      ),
      // the triggered run's other inputs, so its condition shows complete (e.g. All 2/2)
      DagRunService.getUpstreamAssetEvents({ dagId: created.dag_id, dagRunId: created.run_id }).catch(() => ({
        asset_events: [],
      })),
    ]);

    entries.set(`dag:${created.dag_id}`, {
      consumed: consumed.asset_events.flatMap(inputIdsOf),
      run: { ...run, state: run.state ?? (created.state as DagRunState) },
    });
    // eslint-disable-next-line no-await-in-loop
    await traceUpstream(consumed.asset_events.filter((item) => !entries.has(`asset:${item.asset_id}`)), entries);
    for (const out of produced.asset_events) {
      if (!entries.has(`asset:${out.asset_id}`)) {
        entries.set(`asset:${out.asset_id}`, { event: out });
        // eslint-disable-next-line no-await-in-loop
        await traceDownstream(out, entries, depth + 1);
      }
    }
  }
};

const WAITING_STATES = new Set(["deferred", "queued", "running", "scheduled", "up_for_reschedule", "up_for_retry"]);

const xcomValue = (dagId: string, runId: string, taskId: string, xcomKey: string) =>
  XcomService.getXcomEntry({ dagId, dagRunId: runId, stringify: false, taskId, xcomKey })
    .then((response) => (response as { value: unknown }).value)
    .catch(() => undefined);

/**
 * Links made by operators rather than assets, from the graph's `trigger:<parent>:<child>:<task>` and
 * `sensor:<upstream>:<downstream>:<task>` nodes:
 * - TriggerDagRunOperator: parent → child from the task's `trigger_run_id` XCom (recorded); child →
 *   parent by finding the parent task whose XCom holds the child's run id (recorded, a short search).
 * - ExternalTaskSensor: the sensor's `external_run_ids` XCom once it matched (recorded); before that,
 *   the external run with the same logical date (inferred) and the sensor's own state (maybe waiting).
 */
const traceOperatorLinks = async (entries: Entries, nodeIds: Array<string>) => {
  for (let pass = 0; pass < 2; pass += 1) {
    for (const id of nodeIds) {
      const [kind, source, target, taskId] = id.split(":");

      if (entries.has(id) || source === undefined || target === undefined || taskId === undefined) {
        continue;
      }
      if (kind === "trigger") {
        const parent = entries.get(`dag:${source}`)?.run;
        const child = entries.get(`dag:${target}`)?.run;

        if (parent && !parent.pruned) {
          // eslint-disable-next-line no-await-in-loop
          const [childRunId, ti] = await Promise.all([
            xcomValue(source, parent.runId, taskId, "trigger_run_id"),
            TaskInstanceService.getTaskInstance({ dagId: source, dagRunId: parent.runId, taskId }).catch(() => undefined),
          ]);

          if (typeof childRunId === "string") {
            entries.set(id, {
              run: { end: ti?.end_date, runId: parent.runId, start: ti?.start_date, taskId, taskState: ti?.state },
            });
            if (!entries.get(`dag:${target}`)?.run) {
              // eslint-disable-next-line no-await-in-loop
              entries.set(`dag:${target}`, { ...entries.get(`dag:${target}`), run: await runDetails(target, childRunId) });
            }
          }
        } else if (child && !child.pruned) {
          // eslint-disable-next-line no-await-in-loop
          const candidates = await TaskInstanceService.getTaskInstancesBatch({
            dagId: "~",
            dagRunId: "~",
            requestBody: { dag_ids: [source], order_by: "-end_date", page_limit: 25, task_ids: [taskId] },
          }).catch(() => ({ task_instances: [] }));

          for (const ti of candidates.task_instances) {
            // eslint-disable-next-line no-await-in-loop
            if ((await xcomValue(source, ti.dag_run_id, taskId, "trigger_run_id")) === child.runId) {
              entries.set(id, {
                run: { end: ti.end_date, runId: ti.dag_run_id, start: ti.start_date, taskId, taskState: ti.state },
              });
              // eslint-disable-next-line no-await-in-loop
              entries.set(`dag:${source}`, { ...entries.get(`dag:${source}`), run: await runDetails(source, ti.dag_run_id, taskId) });
              break;
            }
          }
        }
      } else if (kind === "sensor") {
        const waiter = entries.get(`dag:${target}`)?.run;

        if (!waiter || waiter.pruned) {
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        const [ti, matched] = await Promise.all([
          TaskInstanceService.getTaskInstance({ dagId: target, dagRunId: waiter.runId, taskId }).catch(() => undefined),
          xcomValue(target, waiter.runId, taskId, "external_run_ids"),
        ]);

        if (!ti) {
          continue;
        }
        const matchedRunId = Array.isArray(matched) && typeof matched[0] === "string" ? matched[0] : undefined;
        let externalRunId = matchedRunId;

        if (externalRunId === undefined && waiter.logicalDate) {
          // not matched yet: the run the sensor is looking for, by logical date
          // eslint-disable-next-line no-await-in-loop
          const found = await DagRunService.getDagRuns({
            dagId: source,
            limit: 1,
            logicalDateGte: waiter.logicalDate,
            logicalDateLte: waiter.logicalDate,
          }).catch(() => ({ dag_runs: [] }));

          externalRunId = found.dag_runs[0]?.dag_run_id;
        }
        entries.set(id, {
          // inferred only when an external run was found by logical date, not when nothing matched
          inferred: matchedRunId === undefined && externalRunId !== undefined,
          run: { end: ti.end_date, runId: waiter.runId, start: ti.start_date, taskId, taskState: ti.state },
          waiting: WAITING_STATES.has(ti.state ?? ""),
        });
        if (externalRunId !== undefined && !entries.get(`dag:${source}`)?.run) {
          // eslint-disable-next-line no-await-in-loop
          const run = await runDetails(source, externalRunId);

          entries.set(`dag:${source}`, { ...entries.get(`dag:${source}`), inferred: matchedRunId === undefined, run });
        }
      }
    }
  }
};

/**
 * POC: the chain of asset events and Dag runs around a starting point.
 * - `dagId`: start from the events that Dag already received toward its next run (queued).
 * - `event`: start from one selected asset event, tracing both up and down.
 */
export const useEventLineage = ({
  dagId,
  enabled,
  event,
  operatorNodeIds = [],
  partitionKey,
  runId,
}: {
  dagId?: string;
  enabled: boolean;
  event?: AssetEventResponse;
  /** The graph's `trigger:` and `sensor:` node ids, to follow operator links from runs on the chain. */
  operatorNodeIds?: Array<string>;
  /** A selected partition: start from every event carrying this key. */
  partitionKey?: string;
  /** With a run selected: start from the asset events that run consumed. */
  runId?: string;
}) =>
  useQuery({
    enabled: enabled && (Boolean(dagId) || event !== undefined || Boolean(partitionKey)),
    queryFn: async () => {
      const entries: Entries = new Map();

      if (partitionKey) {
        // the key is on every event of the partition, so no walk is needed to find them
        const keyed = await AssetService.getAssetEvents({ limit: 100, orderBy: ["-timestamp"], partitionKey }).catch(
          () => ({ asset_events: [] }),
        );
        const latestPerAsset = [
          ...new Map([...keyed.asset_events].reverse().map((item) => [item.asset_id, item] as const)).values(),
        ];

        await traceUpstream(latestPerAsset, entries);
        for (const item of latestPerAsset) {
          // eslint-disable-next-line no-await-in-loop
          await traceDownstream(item, entries);
        }
        await traceOperatorLinks(entries, operatorNodeIds);

        return entries;
      }
      if (event) {
        await traceUpstream([event], entries);
        await traceDownstream(event, entries);
        await traceOperatorLinks(entries, operatorNodeIds);

        return entries;
      }
      // runId may be "" (route default) when no run is selected
      if (runId && dagId) {
        const [consumed, produced] = await Promise.all([
          DagRunService.getUpstreamAssetEvents({ dagId, dagRunId: runId }).catch(() => ({ asset_events: [] })),
          // what this run produced, and the runs those events triggered
          AssetService.getAssetEvents({ limit: 50, sourceDagId: dagId, sourceRunId: runId }).catch(() => ({
            asset_events: [],
          })),
        ]);

        await traceUpstream(consumed.asset_events, entries);
        entries.set(`dag:${dagId}`, {
          ...entries.get(`dag:${dagId}`),
          consumed: consumed.asset_events.flatMap(inputIdsOf),
          run: await runDetails(dagId, runId),
        });
        for (const event of produced.asset_events) {
          entries.set(`asset:${event.asset_id}`, { ...entries.get(`asset:${event.asset_id}`), event });
          // eslint-disable-next-line no-await-in-loop
          await traceDownstream(event, entries);
        }
        await traceOperatorLinks(entries, operatorNodeIds);

        return entries;
      }
      // same source as the Dag header's Schedule: inputs with an update toward the next run
      const [nextRun, queued] = await Promise.all([
        AssetService.nextRunAssets({ dagId: dagId ?? "" }).catch(() => ({ events: [] })),
        AssetService.getDagAssetQueuedEvents({ dagId: dagId ?? "" }).catch(() => ({ queued_events: [] })),
      ]);
      // the exact event behind each queue entry (falls back to the asset's latest event)
      const queuedEventIds = new Map(
        queued.queued_events.map((item) => [item.asset_id, (item as { asset_event_id?: number }).asset_event_id] as const),
      );
      const start = (
        await Promise.all(
          nextRun.events
            .filter((item) => Boolean(item.last_update))
            .map((item) =>
              AssetService.getAssetEvents({ assetId: item.id, limit: 25, orderBy: ["-timestamp"] })
                .then(
                  (response) =>
                    response.asset_events.find((candidate) => candidate.id === queuedEventIds.get(item.id)) ??
                    response.asset_events[0],
                )
                .catch(() => undefined),
            ),
        )
      ).filter((item): item is AssetEventResponse => item !== undefined);

      await traceUpstream(start, entries);

      return entries;
    },
    queryKey: ["eventLineage", dagId, runId, event?.id, partitionKey, operatorNodeIds.join(",")],
    // tasks keep producing events; keep the chain current without a reload
    refetchInterval: 15_000,
  });

/**
 * Elastic timings from the chain alone: each event at its timestamp, each run from start to end.
 * With a run or event selected, this replaces "latest run / latest event" timings, which can
 * belong to other runs and would put the selection on the wrong timeline.
 */
export const chainTimings = (entries: Entries | undefined) => {
  const timings = new Map<string, NodeTiming>();

  entries?.forEach((entry, id) => {
    if (entry.event) {
      const time = dayjs(entry.event.timestamp).valueOf();

      timings.set(id, { end: time, start: time, state: "success" });
    } else if (entry.run?.start) {
      timings.set(id, {
        end: entry.run.end ? dayjs(entry.run.end).valueOf() : Date.now(),
        start: dayjs(entry.run.start).valueOf(),
        state: entry.run.state,
      });
    }
  });

  return timings;
};

/**
 * Source nodes that need no request: the watcher behind a watcher event (from the event's
 * `trigger_id`, or the asset's only watcher; with several and no id they are all inferred) and the
 * aliases an event came through.
 */
export const withSourceNodes = (entries: Entries | undefined, nodes: Array<{ id: string }>) => {
  if (!entries) {
    return entries;
  }
  const next: Entries = new Map(entries);

  entries.forEach((entry, id) => {
    const { event } = entry;

    if (!event || !id.startsWith("asset:")) {
      return;
    }
    const extra = (event.extra ?? {}) as { from_trigger?: boolean; trigger_id?: number };

    if (extra.from_trigger) {
      const watchers = nodes.filter((node) => node.id.startsWith(`asset-watcher:${event.asset_id}:`));
      const exact = extra.trigger_id === undefined ? undefined : `asset-watcher:${event.asset_id}:${extra.trigger_id}`;

      if (exact !== undefined && watchers.some((node) => node.id === exact)) {
        next.set(exact, { event });
      } else {
        watchers.forEach((node) => next.set(node.id, { event, inferred: watchers.length > 1 }));
      }
    }
    aliasesOf(event).forEach((name) => next.set(`asset-alias:${name}`, { ...next.get(`asset-alias:${name}`), event }));
  });

  return next;
};

/** Ids on the chain that are still waiting (open paths, never faded). */
export const waitingIds = (entries: Entries | undefined) =>
  [...(entries ?? new Map<string, LineageEntry>())].filter(([, entry]) => entry.waiting).map(([id]) => id);

/** Whether an edge touches an inferred link: drawn dashed, never bold. */
export const isInferredEdge = (entries: Entries | undefined, edge: { source: string; target: string }) =>
  Boolean(entries?.get(edge.source)?.inferred) || Boolean(entries?.get(edge.target)?.inferred);

/** Condition gates are scoped by their Dag ("dag:<id>-and-gate-0"), so they share the "dag:" prefix. */
export const isConditionId = (id: string) => /-(?:and|or)-gate-\d+$/u.test(id);
export const isDagId = (id: string) => id.startsWith("dag:") && !isConditionId(id);

/** Ids on the chain plus the AND / OR condition nodes it feeds (they share the highlight). */
export const lineagePathIds = (
  entries: Entries | undefined,
  nodes: Array<{ id: string; type?: string }>,
  edges: Array<{ source_id: string; target_id: string }>,
  extra: Array<string> = [],
  used = new Set<string>(),
) => {
  const ids = new Set<string>(entries ? [...entries.keys(), ...extra] : []);
  const gateIds = new Set(nodes.filter((node) => node.type === "asset-condition").map((node) => node.id));

  // a gate is on the chain only when an input actually counted toward it
  for (let pass = 0; pass < 3 && entries; pass += 1) {
    edges.forEach((edge) => {
      if (ids.has(edge.source_id) && gateIds.has(edge.target_id) && used.has(`${edge.source_id}-${edge.target_id}`)) {
        ids.add(edge.target_id);
      }
    });
  }

  return ids;
};

/**
 * Whether an edge belongs to the highlighted chain. Both ends must be on it, and an input into a
 * condition or Dag must have actually counted: an asset on the chain only feeds the Dags whose
 * run consumed its event, not every Dag scheduled on it.
 */
export const isChainEdge = (edge: { source: string; target: string }, ids: Set<string>, used: Set<string>) => {
  if (!ids.has(edge.source) || !ids.has(edge.target)) {
    return false;
  }
  // inputs are assets (or condition gates feeding a parent gate / their Dag)
  const isInput = edge.source.startsWith("asset") || isConditionId(edge.source);

  return isInput && (isDagId(edge.target) || isConditionId(edge.target)) ? used.has(`${edge.source}-${edge.target}`) : true;
};

/**
 * Conditions on the chain that are still open (e.g. All 1/2): their path hasn't concluded, so
 * nothing around them fades. Returns the nodes and edge keys that touch them.
 */
export const openConditionNeighbors = (
  edges: Array<{ source_id: string; target_id: string }>,
  ids: Set<string>,
  conditions: Map<string, { satisfied: boolean }>,
  /** Other waiting nodes on the chain (a sensor still waiting): open paths too. */
  waiting: Array<string> = [],
) => {
  const open = new Set([
    ...[...conditions].filter(([id, state]) => ids.has(id) && !state.satisfied).map(([id]) => id),
    ...waiting,
  ]);
  const nodes = new Set<string>(open);
  const edgeKeys = new Set<string>();

  edges.forEach((edge) => {
    if (open.has(edge.source_id) || open.has(edge.target_id)) {
      nodes.add(edge.source_id);
      nodes.add(edge.target_id);
      edgeKeys.add(`${edge.source_id}-${edge.target_id}`);
    }
  });

  return { edgeKeys, nodes };
};

/** Asset node ids the chain's run of a Dag consumed; undefined when the chain has no run of it. */
export const consumedOnChain = (entries: Entries | undefined, dagNodeId: string | undefined) =>
  dagNodeId === undefined ? undefined : entries?.get(dagNodeId)?.consumed;

/**
 * Edges that actually satisfied an asset condition: an asset edge whose event arrived, and an
 * edge out of an All gate when every input is used / an Any gate when at least one is.
 * Nested gates resolve recursively, so "Any 1/2" bolds one input and "All 2/2" bolds both.
 */
export const usedConditionEdges = (
  nodes: Array<{ asset_condition_type?: string | null; id: string; type?: string }>,
  edges: Array<{ source_id: string; target_id: string }>,
  /** Whether the asset's event counted toward this Dag (the Dag the condition schedules). */
  hasArrived: (id: string, dagNodeId: string | undefined) => boolean,
) => {
  const gates = new Map(nodes.filter((node) => node.type === "asset-condition").map((node) => [node.id, node]));
  const inputs = (id: string) => edges.filter((edge) => edge.target_id === id).map((edge) => edge.source_id);
  // the Dag each condition gate ultimately schedules (gates can nest)
  const dagOf = (id: string, depth = 0): string | undefined => {
    const targets = edges.filter((edge) => edge.source_id === id).map((edge) => edge.target_id);

    return (
      targets.find(isDagId) ??
      (depth < 4 ? targets.filter((target) => gates.has(target)).map((target) => dagOf(target, depth + 1)).find(Boolean) : undefined)
    );
  };
  /** Evaluate gates with a given notion of "this input is met"; nested gates resolve recursively. */
  const evaluator = (isMet: (id: string, dag: string | undefined) => boolean) => {
    const memo = new Map<string, boolean>();
    const evaluate = (id: string, seen = new Set<string>(), dag?: string): boolean => {
      const gate = gates.get(id);

      if (!gate) {
        return isMet(id, dag);
      }
      if (memo.has(id)) {
        return memo.get(id) ?? false;
      }
      if (seen.has(id)) {
        return false;
      }
      seen.add(id);
      const results = inputs(id).map((input) => evaluate(input, seen, dagOf(id)));
      const satisfied =
        gate.asset_condition_type === "and-gate" ? results.length > 0 && results.every(Boolean) : results.some(Boolean);

      memo.set(id, satisfied);

      return satisfied;
    };

    return evaluate;
  };
  const isUsed = evaluator(hasArrived);
  const used = new Set<string>();
  /** Per condition node: how many inputs are met, of how many, and whether it is satisfied. */
  const conditions = new Map<string, { met: number; satisfied: boolean; total: number }>();

  gates.forEach((_, id) => {
    const results = inputs(id).map((input) => isUsed(input, new Set(), dagOf(id)));

    conditions.set(id, { met: results.filter(Boolean).length, satisfied: isUsed(id), total: results.length });
  });

  edges.forEach((edge) => {
    const intoGate = gates.has(edge.target_id);
    const outOfGate = gates.has(edge.source_id);
    // assets, aliases and name/uri refs all feed a Dag directly
    const intoDag = isDagId(edge.target_id) && edge.source_id.startsWith("asset");
    const dag = intoDag ? edge.target_id : intoGate ? dagOf(edge.target_id) : undefined;

    if ((intoGate || outOfGate || intoDag) && isUsed(edge.source_id, new Set(), dag)) {
      used.add(`${edge.source_id}-${edge.target_id}`);
    }
  });

  return Object.assign(used, { conditions });
};
