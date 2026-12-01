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
import { useMemo } from "react";

import { TaskInstanceService } from "openapi/requests/services.gen";
import type { GridTISummaries, TaskInstanceResponse } from "openapi/requests/types.gen";
import { MAPPED_PAGE_SIZE, useMappedExpansion } from "src/hooks/useMappedExpansion";

import type { GridTask } from "./utils";

/**
 * Inserts one row per map index (current page) plus a pager row under every expanded mapped
 * task. Grid, Gantt and the task-name column all render from the returned rows so they stay
 * aligned in the shared scroller.
 */
export const useMappedRows = ({
  dagId,
  flatNodes,
  runIds,
  summariesByRunId,
}: {
  dagId: string;
  flatNodes: Array<GridTask>;
  runIds: Array<string>;
  summariesByRunId?: Map<string, GridTISummaries>;
}) => {
  const { expanded, page } = useMappedExpansion();
  const mappedOpen = flatNodes.filter((node) => Boolean(node.is_mapped) && !node.isGroup && expanded.includes(node.id));

  const totals = new Map<string, number>();

  mappedOpen.forEach((node) => {
    let total = 0;

    summariesByRunId?.forEach((summary) => {
      const ti = summary.task_instances.find((item) => item.task_id === node.id);
      const count = Object.values(ti?.child_states ?? {}).reduce((sum, value) => sum + (value ?? 0), 0);

      total = Math.max(total, count);
    });
    totals.set(node.id, total);
  });

  // One paged listMapped request per (expanded task, run): works on every API version, unlike
  // the batch endpoint's [task_id, map_index] filter.
  const pairs = mappedOpen.flatMap((node) => runIds.map((runId) => ({ runId, taskId: node.id })));
  const results = useQueries({
    queries: pairs.map(({ runId, taskId }) => ({
      queryFn: () =>
        TaskInstanceService.getMappedTaskInstances({
          dagId,
          dagRunId: runId,
          limit: MAPPED_PAGE_SIZE,
          offset: page * MAPPED_PAGE_SIZE,
          orderBy: ["map_index"],
          taskId,
        }),
      queryKey: ["mappedPageForRun", dagId, runId, taskId, page],
    })),
  });

  results.forEach((result, index) => {
    const taskId = pairs[index]?.taskId;

    if (taskId !== undefined && result.data) {
      totals.set(taskId, Math.max(totals.get(taskId) ?? 0, result.data.total_entries ?? 0));
    }
  });

  const cells = useMemo(() => {
    const map = new Map<string, TaskInstanceResponse>();

    results.forEach((result) =>
      result.data?.task_instances.forEach((ti) => map.set(`${ti.dag_run_id}|${ti.task_id}|${ti.map_index}`, ti)),
    );

    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [results.map((result) => result.dataUpdatedAt).join(",")]);

  const rows = useMemo(() => {
    const out: Array<GridTask> = [];

    flatNodes.forEach((node) => {
      if (!mappedOpen.some((open) => open.id === node.id)) {
        out.push(node);

        return;
      }
      out.push({ ...node, isMappedOpen: true });
      const total = totals.get(node.id) ?? 0;
      const start = page * MAPPED_PAGE_SIZE;

      for (let index = start; index < Math.min(total || start + MAPPED_PAGE_SIZE, start + MAPPED_PAGE_SIZE); index += 1) {
        const sample = [...cells.values()].find((ti) => ti.task_id === node.id && ti.map_index === index);

        out.push({
          ...node,
          depth: node.depth + 1,
          id: `${node.id}::${index}`,
          is_mapped: false,
          label: sample?.rendered_map_index ?? `[${index}]`,
          mapIndex: index,
          mapParent: node.id,
        });
      }
      out.push({ ...node, depth: node.depth + 1, id: `${node.id}::pager`, is_mapped: false, isPager: true, mapParent: node.id, mapTotal: total });
    });

    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flatNodes, expanded.join(","), page, cells, [...totals.values()].join(",")]);

  return { cells, rows };
};
