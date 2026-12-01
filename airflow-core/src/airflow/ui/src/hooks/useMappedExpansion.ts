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
import { useSearchParams } from "react-router-dom";

import { TaskInstanceService } from "openapi/requests/services.gen";

import { useGroups } from "src/context/groups";
import type { TaskInstanceResponse } from "openapi/requests/types.gen";

export const MAPPED_PAGE_SIZE = 10;
export type MappedSort = "duration" | "index" | "problems";

const ORDER_BY: Record<MappedSort, Array<string>> = {
  duration: ["-duration", "map_index"],
  index: ["map_index"],
  problems: ["state", "map_index"],
};

/**
 * Which mapped tasks are expanded (same state as task groups), plus a page and sort in the URL
 * shared by Grid, Gantt and Graph.
 */
export const useMappedExpansion = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  // open / closed lives with the task groups (saved per Dag, Expand all / Collapse all)
  const { mappedTaskIds, openGroupIds, toggleGroupId } = useGroups();
  const expanded = openGroupIds.filter((id) => mappedTaskIds.includes(id));
  const page = Number(searchParams.get("mapped_page") ?? 0);
  const sort = (searchParams.get("mapped_sort") ?? "index") as MappedSort;

  const update = (changes: Record<string, string | undefined>) => {
    const next = new URLSearchParams(searchParams);

    Object.entries(changes).forEach(([key, value]) => {
      if (value === undefined || value === "") {
        next.delete(key);
      } else {
        next.set(key, value);
      }
    });
    setSearchParams(next, { replace: true });
  };

  return {
    expanded,
    isExpanded: (taskId: string) => expanded.includes(taskId),
    page,
    setPage: (value: number) => update({ mapped_page: value ? String(value) : undefined }),
    setSort: (value: MappedSort) => update({ mapped_page: undefined, mapped_sort: value === "index" ? undefined : value }),
    sort,
    toggle: (taskId: string) => {
      toggleGroupId(taskId);
      update({ mapped_page: undefined });
    },
  };
};

/** One page of a mapped task's instances in one run (Gantt / Graph). */
export const useMappedPage = ({
  dagId,
  enabled,
  page,
  runId,
  sort,
  taskId,
}: {
  dagId: string;
  enabled: boolean;
  page: number;
  runId?: string;
  sort: MappedSort;
  taskId: string;
}) =>
  useQuery({
    enabled: enabled && runId !== undefined,
    queryFn: () =>
      TaskInstanceService.getMappedTaskInstances({
        dagId,
        dagRunId: runId ?? "",
        limit: MAPPED_PAGE_SIZE,
        offset: page * MAPPED_PAGE_SIZE,
        orderBy: ORDER_BY[sort],
        taskId,
      }),
    queryKey: ["mappedPage", dagId, runId, taskId, page, sort],
  });

/** The same page of map indexes across several runs (Grid columns). */
export const useMappedAcrossRuns = ({
  dagId,
  enabled,
  page,
  runIds,
  taskId,
}: {
  dagId: string;
  enabled: boolean;
  page: number;
  runIds: Array<string>;
  taskId: string;
}) =>
  useQuery({
    enabled: enabled && runIds.length > 0,
    queryFn: async () => {
      const indexes = Array.from({ length: MAPPED_PAGE_SIZE }, (_, offset) => page * MAPPED_PAGE_SIZE + offset);
      const response = await TaskInstanceService.getTaskInstancesBatch({
        dagId: "~",
        dagRunId: "~",
        requestBody: {
          dag_ids: [dagId],
          dag_run_ids: runIds,
          page_limit: MAPPED_PAGE_SIZE * runIds.length,
          task_ids: indexes.map((index) => [taskId, index]) as unknown as Array<string>,
        },
      });
      const byKey = new Map<string, TaskInstanceResponse>();

      response.task_instances.forEach((ti) => byKey.set(`${ti.dag_run_id}|${ti.map_index}`, ti));

      return byKey;
    },
    queryKey: ["mappedAcrossRuns", dagId, taskId, page, runIds],
  });
