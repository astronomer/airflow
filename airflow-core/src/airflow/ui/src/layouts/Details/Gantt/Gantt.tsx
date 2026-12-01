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
import { useRef } from "react";
import type { RefObject } from "react";

import { Box, Flex } from "@chakra-ui/react";
import dayjs from "dayjs";
import { useParams, useSearchParams } from "react-router-dom";

import { useGanttServiceGetGanttData } from "openapi/queries";
import type { DagRunState, DagRunType } from "openapi/requests/types.gen";

import {
  GANTT_AXIS_HEIGHT_PX,
  GANTT_ROW_OFFSET_PX,
  GANTT_TOP_PADDING_PX,
} from "src/layouts/Details/Grid/constants";
import { useMappedRows } from "src/layouts/Details/Grid/useMappedRows";
import { flattenNodes } from "src/layouts/Details/Grid/utils";

import { SearchParamsKeys } from "src/constants/searchParams";
import { useGroups } from "src/context/groups";
import { useTimezone } from "src/context/timezone";
import { NavigationModes, useNavigation } from "src/hooks/navigation";
import { useGridRuns } from "src/queries/useGridRuns";
import { useGridStructure } from "src/queries/useGridStructure";
import { useGridTiSummariesStream } from "src/queries/useGridTISummaries";
import { useRunDeadline } from "src/queries/useRunDeadline";
import { isStatePending, useAutoRefresh } from "src/utils";

import { GanttTimeline } from "./GanttTimeline";
import { buildGanttRowSegments, computeGanttTimeRangeMs, transformGanttData, type GanttDataItem } from "./utils";

const GANTT_STANDALONE_VIRTUALIZER_PADDING_START_PX = GANTT_TOP_PADDING_PX + GANTT_AXIS_HEIGHT_PX;

type Props = {
  readonly dagRunState?: DagRunState | undefined;
  readonly limit: number;
  readonly offset?: number;
  readonly runAfterGte?: string | undefined;
  readonly runAfterLte?: string | undefined;
  readonly runIdPattern?: string | undefined;
  readonly runType?: DagRunType | undefined;
  readonly sharedScrollContainerRef?: RefObject<HTMLDivElement | null>;
  readonly triggeringUser?: string | undefined;
};

export const Gantt = ({
  dagRunState,
  limit,
  offset,
  runAfterGte,
  runAfterLte,
  runIdPattern,
  runType,
  sharedScrollContainerRef,
  triggeringUser,
}: Props) => {
  const standaloneScrollRef = useRef<HTMLDivElement | null>(null);
  const usesSharedScroll = sharedScrollContainerRef !== undefined;

  const scrollContainerRef = usesSharedScroll ? sharedScrollContainerRef : standaloneScrollRef;

  const { dagId = "", runId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const { openGroupIds, toggleGroupId } = useGroups();
  const { selectedTimezone } = useTimezone();

  const filterRoot = searchParams.get("root") ?? undefined;
  const includeUpstream = searchParams.get("upstream") === "true";
  const includeDownstream = searchParams.get("downstream") === "true";
  const depthParam = searchParams.get("depth");
  const depth = depthParam !== null && depthParam !== "" ? parseInt(depthParam, 10) : undefined;

  // Task-level time window, written by the Start/End Date pills in GridFilters.
  const startDateGte = searchParams.get(SearchParamsKeys.START_DATE_GTE) ?? undefined;
  const startDateLte = searchParams.get(SearchParamsKeys.START_DATE_LTE) ?? undefined;
  const endDateGte = searchParams.get(SearchParamsKeys.END_DATE_GTE) ?? undefined;
  const endDateLte = searchParams.get(SearchParamsKeys.END_DATE_LTE) ?? undefined;

  // Match the Grid's query and discard its pagination lookahead row so the combined view polls once.
  const { data: dataGridRuns, isLoading: runsLoading } = useGridRuns({
    dagRunState,
    limit: limit + 1,
    offset,
    runAfterGte,
    runAfterLte,
    runIdPattern,
    runType,
    triggeringUser,
  });
  const gridRuns = dataGridRuns?.slice(0, limit);
  const { data: dagStructure, isLoading: structureLoading } = useGridStructure({
    dagRunState,
    depth,
    includeDownstream,
    includeUpstream,
    limit,
    root: filterRoot,
    runIdPattern,
    runType,
    triggeringUser,
  });
  const selectedRun = gridRuns?.find((run) => run.run_id === runId);
  const refetchInterval = useAutoRefresh({ dagId });

  const { summariesByRunId } = useGridTiSummariesStream({
    dagId,
    endDateGte,
    endDateLte,
    runIds: runId && selectedRun ? [runId] : [],
    startDateGte,
    startDateLte,
    states: selectedRun ? [selectedRun.state] : [],
  });
  const gridTiSummaries = summariesByRunId.get(runId);
  const summariesLoading = Boolean(runId && selectedRun && !summariesByRunId.has(runId));

  const { data: ganttData, isLoading: ganttLoading } = useGanttServiceGetGanttData(
    { dagId, endDateGte, endDateLte, runId, startDateGte, startDateLte },
    undefined,
    {
      enabled: Boolean(dagId) && Boolean(runId) && Boolean(selectedRun),
      refetchInterval: (query) =>
        query.state.data?.task_instances.some((ti) => isStatePending(ti.state)) ? refetchInterval : false,
    },
  );

  const { flatNodes } = flattenNodes(dagStructure, openGroupIds);
  const { cells: mappedCells, rows } = useMappedRows({
    dagId,
    flatNodes,
    runIds: runId ? [runId] : [],
    summariesByRunId,
  });

  const { setMode } = useNavigation({
    onToggleGroup: toggleGroupId,
    runs: gridRuns ?? [],
    tasks: flatNodes,
  });

  const isLoading = runsLoading || structureLoading || summariesLoading || ganttLoading;

  const allTries = ganttData?.task_instances ?? [];
  const gridSummaries = gridTiSummaries?.task_instances ?? [];

  const ganttDataItems =
    isLoading || runId === "" ? [] : transformGanttData({ allTries, flatNodes, gridSummaries });

  // Expanded mapped tasks: one bar per map index on the current page (same rows as the Grid).
  const mappedItems: Array<GanttDataItem> = rows
    .filter((row) => row.mapParent !== undefined && !row.isPager)
    .flatMap((row) => {
      const ti = mappedCells.get(`${runId}|${row.mapParent}|${row.mapIndex}`);

      if (!ti?.start_date) {
        return [];
      }
      const start = dayjs(ti.start_date).valueOf();
      const end = ti.end_date ? dayjs(ti.end_date).valueOf() : Date.now();
      const queued = ti.queued_when ? dayjs(ti.queued_when).valueOf() : start;
      const base = {
        isMapped: true,
        mapIndex: ti.map_index,
        rowId: row.id,
        state: ti.state,
        taskId: ti.task_id,
        tryNumber: ti.try_number,
        y: row.id,
      };

      return [
        ...(start - queued > 0 ? [{ ...base, state: "queued" as const, x: [queued, start] as [number, number] }] : []),
        { ...base, end_when: ti.end_date, start_when: ti.start_date, x: [start, Math.max(end, start + 1)] as [number, number] },
      ];
    });
  const rowSegments = buildGanttRowSegments(rows, [...ganttDataItems, ...mappedItems]);

  const { maxMs: dataMaxMs, minMs } = computeGanttTimeRangeMs({
    ganttItems: ganttDataItems,
    selectedRun,
    selectedTimezone,
  });
  const deadline = useRunDeadline({
    dagId,
    runEnd: selectedRun?.end_date,
    runId: runId === "" ? undefined : runId,
    runStart: selectedRun?.start_date,
    runState: selectedRun?.state,
  });
  // Stretch the axis to a deadline that matters (missed or close), or one just past the bars;
  // a far-off one would squash the run, so it's only named at the right edge.
  const dataSpan = Math.max(1, dataMaxMs - minMs);
  const showDeadlineOnAxis =
    deadline !== undefined &&
    deadline.time >= minMs &&
    (deadline.status === "missed" || deadline.status === "close" || deadline.time <= dataMaxMs + dataSpan * 0.5);
  const maxMs =
    showDeadlineOnAxis && deadline.time > dataMaxMs ? deadline.time + dataSpan * 0.03 : dataMaxMs;

  const virtualizerScrollPaddingStart = usesSharedScroll
    ? GANTT_ROW_OFFSET_PX
    : GANTT_STANDALONE_VIRTUALIZER_PADDING_START_PX;

  if (runId === "" || (!isLoading && !selectedRun)) {
    return undefined;
  }

  const timeline =
    Boolean(selectedRun) && dagId ? (
      <GanttTimeline
        dagId={dagId}
        deadline={deadline}
        deadlineOnAxis={showDeadlineOnAxis}
        flatNodes={rows}
        gridSummaries={gridSummaries}
        maxMs={maxMs}
        minMs={minMs}
        onSegmentClick={() => setMode(NavigationModes.TI)}
        rowSegments={rowSegments}
        runId={runId}
        scrollContainerRef={scrollContainerRef}
        virtualizerScrollPaddingStart={virtualizerScrollPaddingStart}
      />
    ) : undefined;

  if (usesSharedScroll) {
    return (
      <Flex flex={1} flexDirection="column" maxW="100%" minW={0} overflow="clip" pt={0}>
        {timeline}
      </Flex>
    );
  }

  return (
    <Flex flex={1} flexDirection="column" maxW="100%" minH={0} minW={0} overflow="hidden">
      <Box flex={1} minH={0} minW={0} overflowX="hidden" overflowY="auto" ref={standaloneScrollRef}>
        {timeline}
      </Box>
    </Flex>
  );
};
