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
import { Box, useToken } from "@chakra-ui/react";
import { Background, Controls, MiniMap, ReactFlow, type Node as ReactFlowNode } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import dayjs from "dayjs";
import { useMemo, useRef } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useLocalStorage } from "usehooks-ts";

import { useAssetServiceGetAssetEvents } from "openapi/queries";
import type { AssetEventResponse, AssetResponse } from "openapi/requests/types.gen";

import type { Direction } from "src/components/Graph/DirectionDropdown";
import { DownloadButton } from "src/components/Graph/DownloadButton";
import { edgeTypes, nodeTypes } from "src/components/Graph/graphTypes";
import { getGatePathEdgeIdsForSelection, type CustomNodeProps } from "src/components/Graph/reactflowUtils";
import { useGraphLayout } from "src/components/Graph/useGraphLayout";
import { useAnimatedGraph } from "src/components/Graph/useAnimatedGraph";
import { FitViewOnLayout } from "src/layouts/Details/Graph/components/FitViewOnLayout";
import { TimeAxisOverlay } from "src/components/Graph/TimeNodes";
import { applyTimeMode, computeTimePartitions, type GraphTimeMode } from "src/components/Graph/timeModes";
import { useDependencyTimings } from "src/components/Graph/useDependencyTimings";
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

import { directionKey } from "src/constants/localStorage";
import { useColorMode } from "src/context/colorMode";
import { useDefaultGraphDirection } from "src/hooks/useUserSettings";
import { useDependencyGraph } from "src/queries/useDependencyGraph";
import { getReactFlowThemeStyle } from "src/theme";
import { taskNodeSeparator } from "src/utils/assetGraph";

const FADED_STYLE = { opacity: 0.25, transition: "opacity 0.2s" };

export const AssetGraph = ({
  asset,
  dependencyType = "scheduling",
  focusNodeId,
  selectedEvent: selectedEventProp,
  selectedNodeIds = [],
}: {
  readonly asset?: AssetResponse;
  readonly dependencyType?: "data" | "scheduling";
  /** Graph node to center on (default: the asset in the URL), e.g. a trigger's watched asset. */
  readonly focusNodeId?: string;
  /** An event selected by the page itself (e.g. on an alias page, whose events span assets). */
  readonly selectedEvent?: AssetEventResponse;
  /** Extra nodes to mark selected, e.g. the watcher nodes of the trigger being viewed. */
  readonly selectedNodeIds?: Array<string>;
}) => {
  const { assetId: routeAssetId } = useParams();
  const nodeId = focusNodeId ?? `asset:${routeAssetId}`;
  const assetId = nodeId.startsWith("asset:") ? nodeId.slice(6) : routeAssetId;
  const { colorMode = "light" } = useColorMode();

  // Fetch graph data from backend - filtering is done server-side
  const { data: graphData = { edges: [], nodes: [] } } = useDependencyGraph(nodeId, {
    dependencyType,
  });

  const [defaultDirection] = useDefaultGraphDirection();
  const [direction] = useLocalStorage<Direction>(directionKey(assetId ?? ""), defaultDirection);

  // POC: Graph / Elastic / Timeline plus the waiting treatment, same as the Dag graph with all dependencies.
  const [storedTimeMode, setTimeMode] = useLocalStorage<GraphTimeMode>("graph-time-mode", "graph");
  const dependency = useDependencyTimings(graphData.nodes, true, graphData.edges);
  // A selected asset event (from the events list): trace its runs and events up and down.
  const [searchParams] = useSearchParams();
  const selectedEventId = searchParams.get("event");
  const { data: recentEvents } = useAssetServiceGetAssetEvents(
    { assetId: Number(assetId), limit: 100, orderBy: ["-timestamp"] },
    undefined,
    { enabled: selectedEventId !== null && Boolean(assetId) },
  );
  const selectedEvent =
    selectedEventProp ?? recentEvents?.asset_events.find((item) => String(item.id) === selectedEventId);
  // A selected partition (from the Partitions tab), when no event is selected.
  const partitionKey = selectedEventId === null ? (searchParams.get("partition") ?? undefined) : undefined;
  const hasSelection = selectedEvent !== undefined || partitionKey !== undefined;
  const operatorNodeIds = graphData.nodes
    .map((node) => node.id)
    .filter((id) => id.startsWith("trigger:") || id.startsWith("sensor:"));
  const { data: rawLineage } = useEventLineage({
    enabled: hasSelection,
    event: selectedEvent,
    operatorNodeIds,
    partitionKey,
  });
  const lineage = useMemo(() => withSourceNodes(rawLineage, graphData.nodes), [rawLineage, graphData.nodes]);
  // Elastic: order the top-level layers by time (a selected event: only its chain's times).
  const partitions = useMemo(() => {
    if (storedTimeMode !== "elastic" || dependencyType === "data") {
      return undefined;
    }
    const times = new Map<string, number>();

    (hasSelection ? chainTimings(lineage) : dependency.timings).forEach((timing, id) => times.set(id, timing.start));

    return times.size === 0
      ? undefined
      : computeTimePartitions({ edges: graphData.edges, ids: graphData.nodes.map((node) => node.id), times });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storedTimeMode, dependencyType, hasSelection, lineage, JSON.stringify([...dependency.timings].map(([id, t]) => [id, t.start])), graphData]);

  const { data: layoutData, dataUpdatedAt } = useGraphLayout({
    ...graphData,
    direction,
    openGroupIds: [],
    partitions,
  });

  const [selectedDarkColor, selectedLightColor] = useToken("colors", ["bg.muted", "bg.emphasized"]);

  const selectedColor = colorMode === "dark" ? selectedDarkColor : selectedLightColor;

  const isNodeSelected = (id: string) =>
    selectedNodeIds.length > 0 ? selectedNodeIds.includes(id) : id === nodeId;

  const nodes = layoutData?.nodes.map((node) =>
    isNodeSelected(node.id) ? { ...node, data: { ...node.data, isSelected: true } } : node,
  );

  const gatePathEdgeIds = layoutData
    ? getGatePathEdgeIdsForSelection(layoutData.nodes, layoutData.edges, isNodeSelected)
    : new Set<string>();

  const edges = (layoutData?.edges ?? []).map((edge) => ({
    ...edge,
    data: {
      ...edge.data,
      rest: {
        ...edge.data?.rest,
        edgeType: dependencyType,
        isSelected:
          `asset:${asset?.id}` === edge.source ||
          `asset:${asset?.id}` === edge.target ||
          gatePathEdgeIds.has(edge.id),
      },
    },
  }));

  // Task-dependency view: chain entries are keyed by Dag; the node is the producing task.
  const taskLineage = (id: string) => {
    if (!id.startsWith("task:")) {
      return undefined;
    }
    const [dagPart, taskPart] = id.slice(5).split(taskNodeSeparator);
    const entry = lineage?.get(`dag:${dagPart}`);

    return entry?.run?.taskId === taskPart ? entry : undefined;
  };
  const lineageTaskIds = graphData.nodes.map((node) => node.id).filter((id) => taskLineage(id) !== undefined);
  const usedEdges = usedConditionEdges(graphData.nodes, graphData.edges, (id, dag) => {
    const consumed = consumedOnChain(lineage, dag);

    if (consumed) {
      return consumed.includes(id);
    }

    // a selected partition: what the chain found for it; otherwise the next run's queue
    return partitionKey === undefined
      ? Boolean(dag && dependency.queuedByDag.get(dag)?.has(id))
      : Boolean(lineage?.get(id)?.event);
  });
  const lineageIds = lineagePathIds(lineage, graphData.nodes, graphData.edges, lineageTaskIds, usedEdges);
  // With an event selected, fade everything its chain did not use.
  const chainActive = hasSelection && lineage !== undefined;
  const openPaths = openConditionNeighbors(graphData.edges, lineageIds, usedEdges.conditions, waitingIds(lineage));
  // Elastic needs start times to stretch by; without any, only the plain graph makes sense.
  // Any time at all is enough: run/event times, a selected event, or a traced chain.
  // A selected event: only its chain's times, not each node's latest run / event.
  const timings = new Map(hasSelection ? chainTimings(lineage) : dependency.timings);

  lineage?.forEach((entry, id) => {
    if (entry.event && !timings.has(id)) {
      const time = dayjs(entry.event.timestamp).valueOf();

      timings.set(id, { end: time, start: time, state: "success" });
    }
  });
  const hasTimings = timings.size > 0 || hasSelection || (lineage?.size ?? 0) > 0;
  const timeMode: GraphTimeMode = hasTimings && storedTimeMode === "elastic" ? "elastic" : "graph";
  const timed = applyTimeMode({
    direction,
    edges: edges.map((edge) => {
      const sourceStatus = dependency.status.get(edge.source);
      const targetStatus = dependency.status.get(edge.target);
      const isPending =
        !hasSelection &&
        (sourceStatus === "pending" || (targetStatus === "waiting" && sourceStatus !== "happened"));

      const inLineage = isChainEdge(edge, lineageIds, usedEdges);
      // an inferred link (worked out, not recorded) is dashed and never bold
      const isInferred = inLineage && isInferredEdge(lineage, edge);
      const isUsed = usedEdges.has(`${edge.source}-${edge.target}`) && !isInferred;

      const isFaded = chainActive && !inLineage && !openPaths.edgeKeys.has(`${edge.source}-${edge.target}`);

      return isPending || inLineage || isUsed || isFaded
        ? {
            ...edge,
            data: {
              ...edge.data,
              rest: {
                ...edge.data.rest,
                isFiltered: isFaded || edge.data.rest.isFiltered,
                isPending: (isPending && !inLineage && !isUsed) || isInferred,
                isSelected: inLineage || edge.data.rest.isSelected,
                isUsed,
              },
            },
          }
        : edge;
    }),
    mode: timeMode,
    nodes: (nodes ?? []).map((node) => ({
      ...node,
      data: {
        ...node.data,
        // only events on the selected chain get the bold border, not every asset with a recent event
        depStatus: lineage?.get(node.id)?.waiting
          ? "running"
          : lineage?.get(node.id)?.run?.taskState === "failed"
            ? "failed"
            : (node.id.startsWith("asset")
                  ? Boolean(lineage?.get(node.id)?.event)
                  : Boolean(lineage?.get(node.id)?.run && !lineage.get(node.id)?.run?.pruned)) || taskLineage(node.id)
              ? "happened"
            : lineage || dependency.status.get(node.id) === "happened"
              ? undefined
              : dependency.status.get(node.id),
        // task-dependency nodes show the task instance that produced the event
        ...(taskLineage(node.id)?.run
          ? {
              taskInstance: {
                state: taskLineage(node.id)?.run?.taskState ?? null,
                task_id: taskLineage(node.id)?.run?.taskId ?? "",
              } as unknown as CustomNodeProps["taskInstance"],
            }
          : {}),
        lineage: lineage?.get(node.id),
        // without a selected event the counts describe nothing in view, so the gates stay plain
        conditionStatus: hasSelection ? usedEdges.conditions.get(node.id) : undefined,
        note: lineage ? undefined : dependency.notes.get(node.id),
      },
      style: chainActive && !lineageIds.has(node.id) && !openPaths.nodes.has(node.id) ? FADED_STYLE : node.style,
    })),
    timings,
  });
  // For a vertical elastic axis the guide lines run across the graph, so they need its width.
  const animateKey = `${timeMode}:${dataUpdatedAt}`;
  const animated = useAnimatedGraph(timed, animateKey);
  // recenter once each new layout (mode switch, time-ordered relayout) has glided in
  const fitKey = useMemo(() => (layoutData === undefined ? undefined : { animateKey }), [animateKey, layoutData === undefined]);
  const hasFittedRef = useRef(false);
  // the first fit waits a moment for React Flow to measure the nodes
  const fitDelay = hasFittedRef.current ? 480 : 50;

  if (fitKey !== undefined) {
    hasFittedRef.current = true;
  }
  const contentHeight =
    timed.axis?.kind === "elastic" && timed.axis.vertical
      ? Math.max(0, ...timed.nodes.map((node) => node.position.x + (node.width ?? 0)))
      : Math.max(0, ...timed.nodes.map((node) => node.position.y + (node.height ?? 0)));

  return (
    <>
    <Box left="50%" position="absolute" top={2} transform="translateX(-50%)" zIndex={5}>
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
    </Box>

    <ReactFlow
      colorMode={colorMode}
      defaultEdgeOptions={{ zIndex: 1 }}
      edges={animated.edges as typeof edges}
      edgeTypes={edgeTypes}
      // Fit view to selected task or the whole graph on render
      fitView
      maxZoom={1.5}
      minZoom={0.25}
      nodes={animated.nodes as typeof nodes}
      nodesDraggable={false}
      nodeTypes={nodeTypes}
      onlyRenderVisibleElements
      style={getReactFlowThemeStyle(colorMode)}
    >
      <Background />
      <TimeAxisOverlay axis={timed.axis} height={contentHeight} />
      <FitViewOnLayout delayMs={fitDelay} layoutData={fitKey} />
      <Controls showInteractive={false}>
        <DownloadButton name={asset?.name ?? asset?.uri ?? "asset"} />
      </Controls>
      <MiniMap
        nodeStrokeColor={(node: ReactFlowNode<CustomNodeProps>) =>
          node.data.isSelected && selectedColor !== undefined ? selectedColor : ""
        }
        nodeStrokeWidth={15}
        pannable
        zoomable
      />
    </ReactFlow>
    </>
  );
};
