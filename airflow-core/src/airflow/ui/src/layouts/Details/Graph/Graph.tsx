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
import { useEffect, useMemo, useRef } from "react";

import { Box, HStack, Spinner, useToken } from "@chakra-ui/react";
import { Background, MiniMap, ReactFlow, type Node as ReactFlowNode } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useParams, useSearchParams } from "react-router-dom";
import { useLocalStorage } from "usehooks-ts";
import dayjs from "dayjs";

import { useQueries } from "@tanstack/react-query";

import {
  useDagRunServiceGetDagRun,
  useGanttServiceGetGanttData,
  useStructureServiceStructureData,
} from "openapi/queries";
import { TaskInstanceService } from "openapi/requests/services.gen";
import type { NodeResponse } from "openapi/requests/types.gen";

import { flattenGraphNodes } from "src/layouts/Details/Grid/utils.ts";

import type { Direction } from "src/components/Graph/DirectionDropdown";
import { edgeTypes, nodeTypes } from "src/components/Graph/graphTypes";
import { getGatePathEdgeIdsForSelection, type CustomNodeProps } from "src/components/Graph/reactflowUtils";
import { useGraphLayout } from "src/components/Graph/useGraphLayout";
import { elasticPosition, TimeAxisOverlay } from "src/components/Graph/TimeNodes";
import { useRunDeadline } from "src/queries/useRunDeadline";
import { applyTimeMode, computeTimePartitions, type GraphTimeMode, type LoopPass, type NodeTiming } from "src/components/Graph/timeModes";
import { useDependencyTimings } from "src/components/Graph/useDependencyTimings";
import { useAnimatedGraph } from "src/components/Graph/useAnimatedGraph";
import {
  chainTimings,
  consumedOnChain,
  isChainEdge,
  isInferredEdge,
  lineagePathIds,
  openConditionNeighbors,
  useEventLineage,
  usedConditionEdges,
  waitingIds,
  withSourceNodes,
} from "src/components/Graph/useEventLineage";
import { ButtonGroupToggle } from "src/system-components";

import { SHOW_ALL_DEPENDENCIES_KEY, directionKey } from "src/constants/localStorage";
import { useColorMode } from "src/context/colorMode";
import { useGroups } from "src/context/groups";
import { MAPPED_PAGE_SIZE, useMappedExpansion } from "src/hooks/useMappedExpansion";
import useSelectedVersion from "src/hooks/useSelectedVersion";
import { useDefaultGraphDirection } from "src/hooks/useUserSettings";
import { useDependencyGraph } from "src/queries/useDependencyGraph";
import { useGridTiSummariesStream } from "src/queries/useGridTISummaries.ts";
import { getReactFlowThemeStyle } from "src/theme";

import { FitViewOnLayout } from "./components/FitViewOnLayout";
import { PartitionPicker } from "./components/PartitionPicker";
import { GraphControls } from "./components/GraphControls";
import { useFilteredNodesAndEdges } from "./hooks/useFilteredNodesAndEdges";
import { useGraphSearchParams } from "./hooks/useGraphSearchParams";
import { useGraphFilteredNodes } from "./useGraphFilteredNodes";
import { nodeColor } from "./utils/nodeColor";

// Hoisted to module scope so ReactFlow receives a stable reference and skips
// its internal shallow-equality check on every render.
const defaultEdgeOptions = { zIndex: 1 };

const FADED_STYLE = { opacity: 0.25, transition: "opacity 0.2s" };

export const Graph = () => {
  const { colorMode = "light" } = useColorMode();
  const { dagId = "", groupId, runId = "", taskId } = useParams();

  const selectedVersion = useSelectedVersion();

  const { depth, filterRoot, graphFilters, hasActiveFilter, includeDownstream, includeUpstream } =
    useGraphSearchParams();

  // corresponds to the "bg", "bg.emphasized", "border.inverted" semantic tokens
  const [oddLight, oddDark, evenLight, evenDark, selectedDarkColor, selectedLightColor] = useToken("colors", [
    "bg",
    "fg",
    "bg.muted",
    "bg.emphasized",
    "bg.muted",
    "bg.emphasized",
  ]);

  const { allGroupIds, openGroupIds, setAllGroupIds } = useGroups();

  const [showAllDependencies] = useLocalStorage<boolean>(SHOW_ALL_DEPENDENCIES_KEY, false);
  const [defaultDirection] = useDefaultGraphDirection();
  const [direction] = useLocalStorage<Direction>(directionKey(dagId), defaultDirection);

  const selectedColor = colorMode === "dark" ? selectedDarkColor : selectedLightColor;
  const { data: graphData = { edges: [], nodes: [] } } = useStructureServiceStructureData(
    {
      dagId,
      depth,
      includeDownstream,
      includeUpstream,
      root: hasActiveFilter && filterRoot !== undefined ? filterRoot : undefined,
      versionNumber: selectedVersion,
    },
    undefined,
    { enabled: selectedVersion !== undefined },
  );

  useEffect(() => {
    const observedGroupIds = flattenGraphNodes(graphData.nodes).allGroupIds;

    if (
      observedGroupIds.length !== allGroupIds.length ||
      observedGroupIds.some((element, index) => allGroupIds[index] !== element)
    ) {
      setAllGroupIds(observedGroupIds);
    }
  }, [allGroupIds, graphData.nodes, setAllGroupIds]);

  const { data: dagDependencies = { edges: [], nodes: [] } } = useDependencyGraph(`dag:${dagId}`, {
    enabled: showAllDependencies,
  });

  const dagDepEdges = showAllDependencies ? dagDependencies.edges : [];
  const dagDepNodes = showAllDependencies ? dagDependencies.nodes : [];

  const layoutEdges = [...graphData.edges, ...dagDepEdges];
  const { expanded: expandedMapped, page: mappedPage } = useMappedExpansion();
  // Same page the card shows (shared query cache), so ELK can size each card to its rows.
  // The list is one run's instances, so cards only exist with a run selected.
  const mappedRunId = runId;
  const mappedPages = useQueries({
    queries: expandedMapped.map((mappedTaskId) => ({
      enabled: mappedRunId !== undefined,
      queryFn: () =>
        TaskInstanceService.getMappedTaskInstances({
          dagId,
          dagRunId: mappedRunId ?? "",
          limit: MAPPED_PAGE_SIZE,
          offset: mappedPage * MAPPED_PAGE_SIZE,
          orderBy: ["map_index"],
          taskId: mappedTaskId,
        }),
      queryKey: ["mappedPage", dagId, mappedRunId, mappedTaskId, mappedPage, "index"],
    })),
  });
  const mappedSizes = new Map(
    (mappedRunId === undefined ? [] : expandedMapped).map((mappedTaskId, index) => {
      const pageData = mappedPages[index]?.data;

      return [
        mappedTaskId,
        // until the page loads, reserve a full page so the card isn't laid out clipped
        pageData
          ? { count: pageData.task_instances.length, hasPager: (pageData.total_entries ?? 0) > MAPPED_PAGE_SIZE }
          : { count: MAPPED_PAGE_SIZE, hasPager: true },
      ];
    }),
  );
  const markExpanded = (nodes: Array<NodeResponse>): Array<NodeResponse> =>
    nodes.map((node) => ({
      ...node,
      ...(node.children ? { children: markExpanded(node.children) } : {}),
      ...(node.is_mapped && !node.children && mappedSizes.has(node.id) ? { expandedMapped: mappedSizes.get(node.id) } : {}),
    }));
  const taskNodes = markExpanded(graphData.nodes);
  const layoutNodes = dagDepNodes.length
    ? dagDepNodes.map((node) => (node.id === `dag:${dagId}` ? { ...node, children: taskNodes } : node))
    : taskNodes;
  const layoutOpenGroupIds = [...openGroupIds, ...(showAllDependencies ? [`dag:${dagId}`] : [])];

  const { data: dagRun } = useDagRunServiceGetDagRun({ dagId, dagRunId: runId }, undefined, {
    enabled: Boolean(runId),
  });

  const runDeadline = useRunDeadline({
    dagId,
    runEnd: dagRun?.end_date,
    runId,
    runStart: dagRun?.start_date,
    runState: dagRun?.state,
  });

  const [storedTimeMode, setTimeMode] = useLocalStorage<GraphTimeMode>("graph-time-mode", "graph");
  const timeModeChoice: GraphTimeMode = storedTimeMode === "elastic" ? "elastic" : "graph";
  const dependencyTimings = useDependencyTimings(dagDepNodes, showAllDependencies, dagDepEdges);
  // A selected partition (no run selected): the chain is every event carrying that key.
  const [searchParams, setSearchParams] = useSearchParams();
  const partitionKey = runId ? undefined : (searchParams.get("partition") ?? undefined);
  const hasSelection = Boolean(runId) || partitionKey !== undefined;
  const operatorNodeIds = dagDepNodes
    .map((node) => node.id)
    .filter((id) => id.startsWith("trigger:") || id.startsWith("sensor:"));
  const { data: rawLineage } = useEventLineage({
    dagId,
    enabled: showAllDependencies,
    operatorNodeIds,
    partitionKey,
    runId,
  });
  // watchers behind watcher events and the aliases events came through need no request
  const lineage = useMemo(() => withSourceNodes(rawLineage, dagDepNodes), [rawLineage, dagDepNodes]);

  // Elastic: order the top-level dependency layers by time (a selected run: its chain's times).
  const layoutTimes = new Map<string, number>();

  if (timeModeChoice === "elastic" && showAllDependencies) {
    (hasSelection ? chainTimings(lineage) : dependencyTimings.timings).forEach((timing, id) => layoutTimes.set(id, timing.start));
    if (runId && dagRun?.start_date) {
      layoutTimes.set(`dag:${dagId}`, dayjs(dagRun.start_date).valueOf());
    }
  }
  const partitions = useMemo(
    () =>
      layoutTimes.size === 0
        ? undefined
        : computeTimePartitions({
            container: `dag:${dagId}`,
            edges: [...dagDepEdges, ...graphData.edges],
            ids: dagDepNodes.map((node) => node.id),
            times: layoutTimes,
          }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify([...layoutTimes]), dagDepNodes, dagDepEdges, dagId],
  );

  const { data, dataUpdatedAt, isPending } = useGraphLayout({
    direction,
    edges: layoutEdges,
    nodes: layoutNodes,
    openGroupIds: layoutOpenGroupIds,
    partitions,
    versionNumber: selectedVersion,
  });

  const { summariesByRunId } = useGridTiSummariesStream({
    dagId,
    runIds: runId ? [runId] : [],
    states: dagRun ? [dagRun.state] : undefined,
  });
  const gridTISummaries = runId ? summariesByRunId.get(runId) : undefined;

  const isNodeSelected = (nodeId: string) =>
    nodeId === taskId || nodeId === groupId || nodeId === `dag:${dagId}`;

  // Add task instances to the node data but without having to recalculate how the graph is laid out
  const nodesWithTI = data?.nodes.map((node) => {
    const taskInstance = gridTISummaries?.task_instances.find((ti) => ti.task_id === node.id);

    return {
      ...node,
      data: {
        ...node.data,
        isSelected: isNodeSelected(node.id),
        taskInstance,
      },
    };
  });

  const baseFilteredNodes = useGraphFilteredNodes(nodesWithTI, graphFilters);

  const { edges: filteredEdges, nodes } = useFilteredNodesAndEdges({
    baseFilteredNodes,
    dagId,
    groupId,
    layoutEdges: data?.edges ?? [],
    taskId,
  });

  const gatePathEdgeIds = data
    ? getGatePathEdgeIdsForSelection(data.nodes, data.edges, isNodeSelected)
    : new Set<string>();
  const edges =
    gatePathEdgeIds.size > 0
      ? filteredEdges.map((edge) =>
          gatePathEdgeIds.has(edge.id)
            ? { ...edge, data: { ...edge.data, rest: { ...edge.data?.rest, isSelected: true } } }
            : edge,
        )
      : filteredEdges;

  const selectedNodeId = taskId ?? groupId;

  // POC: Graph / Elastic / Timeline. ELK still orders; times come from the TI summaries
  // (and, with all dependencies shown, from the latest Dag runs and asset events).
  // No run selected: the events behind this Dag's fulfilled asset conditions, and their sources.
  // No run: what this Dag has received toward its next run. A run: what that run consumed.
  // condition inputs that actually satisfied it (bold): what the chain's run of that Dag consumed,
  // or with no run selected, what is queued toward the next run
  const usedEdges = usedConditionEdges(dagDepNodes, dagDepEdges, (id, dag) => {
    // a Dag with a run on the chain: what that run consumed
    const consumed = consumedOnChain(lineage, dag);

    if (consumed) {
      return consumed.includes(id);
    }

    // otherwise what is queued toward its next run; events its earlier runs consumed don't count
    // a selected partition: what the chain found for that partition; otherwise the next run's queue
    return partitionKey === undefined
      ? Boolean(dag && dependencyTimings.queuedByDag.get(dag)?.has(id))
      : Boolean(lineage?.get(id)?.event);
  });
  const lineageIds = lineagePathIds(lineage, dagDepNodes, dagDepEdges, [`dag:${dagId}`], usedEdges);
  // With a run selected, fade the dependencies its chain did not use (this Dag's own tasks stay).
  const chainActive = hasSelection && lineage !== undefined;
  const depNodeIds = new Set(dagDepNodes.map((node) => node.id));
  const openPaths = openConditionNeighbors(dagDepEdges, lineageIds, usedEdges.conditions, waitingIds(lineage));
  // Bold green border = an event that counts here: with a run, its chain's events; without one,
  // only what is queued toward this Dag's next run (not every asset with a recent event).
  const nodeDepStatus = (id: string) => {
    const entry = lineage?.get(id);

    if (id.startsWith("asset")) {
      const counts = hasSelection
        ? Boolean(entry?.event)
        : Boolean(dependencyTimings.queuedByDag.get(`dag:${dagId}`)?.has(id));

      return counts ? "happened" : dependencyTimings.status.get(id) === "pending" && !hasSelection ? "pending" : undefined;
    }
    // a sensor still waiting, or a trigger / sensor task that failed
    if (entry?.waiting) {
      return "running";
    }
    if (entry?.run?.taskState === "failed" || entry?.run?.taskState === "upstream_failed") {
      return "failed";
    }
    if (entry?.run && !entry.run.pruned) {
      return "happened";
    }
    const status = hasSelection ? undefined : dependencyTimings.status.get(id);

    // a recent run alone isn't on the chain; keep running / failed / waiting
    return status === "happened" ? undefined : status;
  };
  // Tasks the selected run didn't run fade like an untaken event path. A task with no state only
  // counts once the run has finished; until then it may still run.
  const runFinished = dagRun?.state === "success" || dagRun?.state === "failed";
  const notRunTaskIds = new Set(
    (gridTISummaries?.task_instances ?? [])
      .filter(
        (ti) =>
          ti.state === "skipped" ||
          ti.state === "upstream_failed" ||
          ti.state === "removed" ||
          (runFinished && (ti.state === null || ti.state === undefined)),
      )
      .map((ti) => ti.task_id),
  );
  const isFadedNode = (id: string) =>
    notRunTaskIds.has(id) ||
    (chainActive && depNodeIds.has(id) && !lineageIds.has(id) && !openPaths.nodes.has(id));
  // A selected run: only its chain's times (latest runs / events may be other runs').
  // assets feeding this Dag (directly or through its condition gates), for the partition picker
  const partitionInputAssetIds = [
    ...new Set(
      dagDepEdges
        .filter(
          (edge) =>
            edge.source_id.startsWith("asset:") &&
            (edge.target_id === `dag:${dagId}` || edge.target_id.startsWith(`dag:${dagId}-`)),
        )
        .map((edge) => Number(edge.source_id.slice(6))),
    ),
  ];
  const timings = new Map<string, NodeTiming>(hasSelection ? chainTimings(lineage) : dependencyTimings.timings);

  if (runId && dagRun?.start_date) {
    timings.set(`dag:${dagId}`, {
      end: dagRun.end_date ? dayjs(dagRun.end_date).valueOf() : Date.now(),
      start: dayjs(dagRun.start_date).valueOf(),
      state: dagRun.state,
    });
  }

  gridTISummaries?.task_instances.forEach((ti) => {
    if (ti.min_start_date !== null && ti.min_start_date !== undefined) {
      timings.set(ti.task_id, {
        end: ti.max_end_date ? dayjs(ti.max_end_date).valueOf() : Date.now(),
        start: dayjs(ti.min_start_date).valueOf(),
        state: ti.state,
      });
    }
  });
  // Loop passes (latest try per pass) so Elastic can lay the passes side by side.
  const { data: ganttData } = useGanttServiceGetGanttData({ dagId, runId: runId ?? "" }, undefined, {
    enabled: timeModeChoice === "elastic" && Boolean(runId),
  });
  const loopPasses = new Map<string, Array<LoopPass>>();

  ganttData?.task_instances.forEach((ti) => {
    const iteration = ti.loop_iteration?.iteration;

    if (iteration === undefined || ti.start_date === null) {
      return;
    }
    const list = loopPasses.get(ti.task_id) ?? [];
    const existing = list.findIndex((pass) => pass.iteration === iteration);
    const pass = {
      end: ti.end_date ? dayjs(ti.end_date).valueOf() : Date.now(),
      iteration,
      loopId: ti.loop_iteration?.loop_id,
      regionId: ti.region_id,
      regionIndex: ti.region_index,
      start: dayjs(ti.start_date).valueOf(),
      state: ti.state,
    };

    if (existing === -1) {
      list.push(pass);
    } else {
      list[existing] = pass;
    }
    loopPasses.set(ti.task_id, list);
  });
  // Elastic needs start times to stretch by; without any, only the plain graph makes sense.
  // Any time at all is enough: a selected run, task times, or events behind a pending condition.
  lineage?.forEach((entry, id) => {
    if (entry.event && !timings.has(id)) {
      const time = dayjs(entry.event.timestamp).valueOf();

      timings.set(id, { end: time, start: time, state: "success" });
    }
  });
  const hasTimings = timings.size > 0 || Boolean(runId) || (lineage?.size ?? 0) > 0;
  const timeMode: GraphTimeMode = hasTimings ? timeModeChoice : "graph";
  const timed = applyTimeMode({
    direction,
    edges: edges.map((edge) => {
      const sourceStatus = dependencyTimings.status.get(edge.source);
      const targetStatus = dependencyTimings.status.get(edge.target);
      const isPending =
        !hasSelection && (sourceStatus === "pending" || (targetStatus === "waiting" && sourceStatus !== "happened"));

      const inLineage = isChainEdge(edge, lineageIds, usedEdges);
      // an inferred link (worked out, not recorded) is dashed and never bold
      const isInferred = inLineage && isInferredEdge(lineage, edge);
      const isUsed = usedEdges.has(`${edge.source}-${edge.target}`) && !isInferred;

      const isFaded =
        notRunTaskIds.has(edge.source) ||
        notRunTaskIds.has(edge.target) ||
        (chainActive &&
          depNodeIds.has(edge.source) &&
          depNodeIds.has(edge.target) &&
          !inLineage &&
          !openPaths.edgeKeys.has(`${edge.source}-${edge.target}`));

      return isPending || inLineage || isUsed || isFaded
        ? {
            ...edge,
            data: {
              ...edge.data,
              rest: {
                ...edge.data?.rest,
                isFiltered: isFaded || edge.data?.rest.isFiltered,
                isPending: (isPending && !inLineage && !isUsed) || isInferred,
                isSelected: inLineage || edge.data?.rest.isSelected,
                isUsed,
              },
            },
          }
        : edge;
    }),
    mode: timeMode,
    nodes: (nodes ?? []).map((node) => ({
      ...node,
      style: isFadedNode(node.id) ? FADED_STYLE : node.style,
      data: {
        ...node.data,
        depStatus: nodeDepStatus(node.id),
        lineage: lineage?.get(node.id),
        conditionStatus: usedEdges.conditions.get(node.id),
        note: hasSelection ? undefined : dependencyTimings.notes.get(node.id),
      },
    })),
    passes: loopPasses,
    timings,
  });
  // glide on a mode switch and when a new layout lands (e.g. the time-ordered one)
  const animated = useAnimatedGraph(timed, `${timeMode}:${dataUpdatedAt}`);
  const animateKey = `${timeMode}:${dataUpdatedAt}`;
  // recenter once each new layout (mode switch, time-ordered relayout, group toggle) has glided in
  const fitKey = useMemo(() => (data === undefined ? undefined : { animateKey }), [animateKey, data === undefined]);
  const hasFittedRef = useRef(false);
  // the first fit waits a moment for React Flow to measure the nodes
  const fitDelay = hasFittedRef.current ? 480 : 50;

  if (fitKey !== undefined) {
    hasFittedRef.current = true;
  }
  // For a vertical elastic axis the guide lines run across the graph, so they need its width.
  const contentHeight =
    timed.axis?.kind === "elastic" && timed.axis.vertical
      ? Math.max(0, ...timed.nodes.map((node) => node.position.x + (node.width ?? 0)))
      : Math.max(0, ...timed.nodes.map((node) => node.position.y + (node.height ?? 0)));
  // the deadline line and its label, so the fit keeps one drawn past the last node in view
  const deadlineAt =
    timed.axis?.kind === "elastic" && runDeadline !== undefined
      ? elasticPosition(timed.axis.columns, timed.axis.end, runDeadline.time)
      : undefined;
  const deadlineBounds =
    deadlineAt === undefined || timed.axis?.kind !== "elastic"
      ? undefined
      : timed.axis.vertical
        ? { height: 20, width: contentHeight + 150, x: -150, y: deadlineAt }
        : { height: contentHeight + 60, width: 130, x: deadlineAt, y: -60 };

  return (
    <Box height="100%" position="relative" width="100%">
      {isPending ? (
        <Box
          alignItems="center"
          display="flex"
          height="100%"
          justifyContent="center"
          left={0}
          position="absolute"
          top={0}
          width="100%"
          zIndex={10}
        >
          <Spinner color="brand.solid" size="xl" />
        </Box>
      ) : undefined}
      <HStack gap={2} left="50%" position="absolute" top={2} transform="translateX(-50%)" zIndex={5}>
        <ButtonGroupToggle
          bg="bg"
          onChange={setTimeMode}
          options={[
            { label: "Graph", value: "graph" },
            {
              disabled: !hasTimings,
              label: "Elastic",
              title: hasTimings ? undefined : "Needs a selected run, a run time or an asset event",
              value: "elastic",
            },
            ]}
          size="xs"
          value={timeMode}
        />
        <PartitionPicker
          dagId={dagId}
          inputAssetIds={partitionInputAssetIds}
          onChange={(key) => {
            const next = new URLSearchParams(searchParams);

            if (key === undefined) {
              next.delete("partition");
            } else {
              next.set("partition", key);
            }
            setSearchParams(next, { replace: true });
          }}
          runPartitionKey={runId ? (dagRun?.partition_key ?? undefined) : undefined}
          value={partitionKey}
        />
      </HStack>

      <ReactFlow
        colorMode={colorMode}
        defaultEdgeOptions={defaultEdgeOptions}
        edges={animated.edges as typeof edges}
        edgesFocusable={false}
        edgeTypes={edgeTypes}
        maxZoom={1.5}
        minZoom={0.01}
        nodes={animated.nodes as typeof nodes}
        nodesConnectable={false}
        nodesDraggable={false}
        nodesFocusable={false}
        nodeTypes={nodeTypes}
        onlyRenderVisibleElements
        style={getReactFlowThemeStyle(colorMode)}
      >
        <Background />
        {/* Fit the viewport after each new ELK layout instead of using the
            fitView prop, which re-fires on every re-mount even when nodes are
            served from the React Query cache. */}
        {/* after a layout's glide finishes, ease the viewport onto it (immediately the first time) */}
        <FitViewOnLayout delayMs={fitDelay} extraBounds={deadlineBounds} layoutData={fitKey} />
        <TimeAxisOverlay axis={timed.axis} deadline={runDeadline} height={contentHeight} />
        <GraphControls dagId={dagId} selectedNodeId={selectedNodeId} />
        {/* Hide the MiniMap for large graphs — it processes all nodes even when
            onlyRenderVisibleElements is set, adding meaningful paint cost with
            little benefit at 500+ nodes where the map is a near-solid blob. */}
        {data !== undefined && data.nodes.length <= 500 ? (
          <MiniMap
            nodeColor={(node: ReactFlowNode<CustomNodeProps>) =>
              nodeColor(
                node,
                colorMode === "dark" ? evenDark : evenLight,
                colorMode === "dark" ? oddDark : oddLight,
              )
            }
            nodeStrokeColor={(node: ReactFlowNode<CustomNodeProps>) =>
              node.data.isSelected && selectedColor !== undefined ? selectedColor : ""
            }
            nodeStrokeWidth={15}
            pannable
            style={{ height: 150, width: 200 }}
            zoomable
          />
        ) : undefined}
      </ReactFlow>
    </Box>
  );
};
