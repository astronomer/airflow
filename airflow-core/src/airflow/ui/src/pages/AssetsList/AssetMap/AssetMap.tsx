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
import { useMemo, useState } from "react";

import { Box, Button, HStack, Text } from "@chakra-ui/react";
import { Background, Controls, MiniMap, Panel, ReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";

import { FitViewOnLayout } from "src/layouts/Details/Graph/components/FitViewOnLayout";

import { ErrorAlert } from "src/components/ErrorAlert";
import { edgeTypes } from "src/components/Graph/graphTypes";
import { StateBadge } from "src/components/StateBadge";

import { useColorMode } from "src/context/colorMode";
import { useDefaultGraphDirection } from "src/hooks/useUserSettings";
import { getReactFlowThemeStyle } from "src/theme";

import { AssetMapContext, type GroupSummary } from "./AssetMapContext";
import { assetMapNodeTypes } from "./assetMapNodeTypes";
import {
  buildAssetMap,
  filterAssetMap,
  findMatches,
  getLeaves,
  getLineage,
  isPipelineNodeId,
  type AssetMapGraph,
} from "./buildAssetMap";
import { compareAttempts, type ProducerAttempt } from "./producerAttempt";
import { useAssetMapData } from "./useAssetMapData";
import { useAssetMapLayout } from "./useAssetMapLayout";

const EMPTY_MAP: AssetMapGraph = { edges: [], groupIds: [], nodes: [] };
const EXPANDED_PARAM = "expanded";

type Props = {
  // Cuts the map down to the assets and Dags it finds and everything upstream and downstream.
  readonly search: string;
};

export const AssetMap = ({ search }: Props) => {
  const { t: translate } = useTranslation("assets");
  const { colorMode = "light" } = useColorMode();
  const [direction] = useDefaultGraphDirection();
  const [searchParams, setSearchParams] = useSearchParams();
  const { assets, entryByNodeId, error, graph } = useAssetMapData();

  const [selectedId, setSelectedId] = useState<string>();

  const fullMap = useMemo(
    () => (graph === undefined ? EMPTY_MAP : buildAssetMap(graph, assets)),
    [assets, graph],
  );
  const isSearching = search.trim() !== "";
  const map = isSearching
    ? filterAssetMap(
        fullMap,
        getLineage(
          fullMap.edges,
          // A Dag that only produces is not on the map, so its assets answer for its name.
          findMatches(
            fullMap,
            search,
            (nodeId) => entryByNodeId.get(nodeId)?.asset.producing_tasks.map((task) => task.dag_id) ?? [],
          ),
        ),
      )
    : fullMap;

  // The map opens with every box closed: a handful of boxes with their counts, however many
  // assets there are. A search has already cut it down to one lineage, so it is shown in full.
  const expandedIds = searchParams.getAll(EXPANDED_PARAM);
  const openGroupIds = isSearching
    ? map.groupIds
    : map.groupIds.filter((groupId) => expandedIds.includes(groupId));
  const setExpandedIds = (groupIds: Array<string>) => {
    searchParams.delete(EXPANDED_PARAM);
    groupIds.forEach((groupId) => searchParams.append(EXPANDED_PARAM, groupId));
    setSearchParams(searchParams, { replace: true });
  };
  const toggleGroup = (groupId: string) =>
    setExpandedIds(
      expandedIds.includes(groupId) ? expandedIds.filter((id) => id !== groupId) : [...expandedIds, groupId],
    );

  const { data: layoutData } = useAssetMapLayout({
    direction,
    edges: map.edges,
    nodes: map.nodes,
    openGroupIds,
  });

  const getAttempts = (nodeIds: Array<string>) =>
    nodeIds
      .flatMap((nodeId): Array<ProducerAttempt> => {
        const attempt = entryByNodeId.get(nodeId)?.attempt;

        return attempt === undefined ? [] : [attempt];
      })
      .sort(compareAttempts);
  const leaves = getLeaves(map.nodes);
  const assetCount = leaves.filter((node) => node.type !== "dag").length;
  const notUpdated = getAttempts(leaves.map((node) => node.id));
  const groupCount = map.groupIds.filter((groupId) => !isPipelineNodeId(groupId)).length;

  const childIdsByGroupId = new Map(
    map.nodes.flatMap((node) =>
      node.children ? [[node.id, node.children.map((child) => child.id)] as const] : [],
    ),
  );
  const summaryByGroupId = new Map(
    map.nodes.flatMap((node): Array<[string, GroupSummary]> =>
      node.children
        ? [
            [
              node.id,
              {
                assetCount: node.children.filter((child) => child.type !== "dag").length,
                attempts: getAttempts(node.children.map((child) => child.id)),
              },
            ],
          ]
        : [],
    ),
  );

  // Selecting a node keeps its upstream and downstream at full strength and fades the rest. A
  // group stands in for its assets wherever the layout drew an edge to the group.
  const lineage = selectedId === undefined ? undefined : getLineage(map.edges, [selectedId]);
  const isInLineage = (nodeId: string) =>
    lineage === undefined ||
    lineage.has(nodeId) ||
    (childIdsByGroupId.get(nodeId) ?? []).some((childId) => lineage.has(childId));

  const nodes = layoutData?.nodes.map((node) => ({
    ...node,
    data: { ...node.data, isFiltered: !isInLineage(node.id), isSelected: node.id === selectedId },
    // Only the nodes on screen are rendered, and fitting the view counts measured nodes alone.
    // The layout already knows every size, so the first fit covers the whole map.
    measured: { height: node.height, width: node.width },
  }));
  const edges = layoutData?.edges.map((edge) => {
    const isOnLineage = isInLineage(edge.source) && isInLineage(edge.target);

    return edge.data === undefined
      ? edge
      : {
          ...edge,
          data: {
            rest: {
              ...edge.data.rest,
              isFiltered: !isOnLineage,
              isSelected: lineage !== undefined && isOnLineage,
            },
          },
        };
  });

  if (Boolean(error)) {
    return <ErrorAlert error={error} />;
  }

  return (
    <Box
      borderColor="border"
      borderRadius={8}
      borderWidth={1}
      data-testid="asset-map"
      height="calc(100vh - 150px)"
    >
      <AssetMapContext.Provider
        value={{ entryByNodeId, summaryByGroupId, toggleGroup: isSearching ? undefined : toggleGroup }}
      >
        <ReactFlow
          colorMode={colorMode}
          defaultEdgeOptions={{ zIndex: 1 }}
          edges={edges}
          edgesFocusable={false}
          edgeTypes={edgeTypes}
          maxZoom={1.5}
          minZoom={0.05}
          nodes={nodes}
          nodesConnectable={false}
          nodesDraggable={false}
          nodeTypes={assetMapNodeTypes}
          onlyRenderVisibleElements
          onNodeClick={(_, node) => {
            if (!childIdsByGroupId.has(node.id)) {
              setSelectedId((selected) => (selected === node.id ? undefined : node.id));
            }
          }}
          onPaneClick={() => setSelectedId(undefined)}
          style={getReactFlowThemeStyle(colorMode)}
        >
          <Background />
          <FitViewOnLayout layoutData={layoutData} />
          <Controls showInteractive={false} />
          <MiniMap pannable style={{ height: 150, width: 200 }} zoomable />
          <Panel position="top-left">
            <HStack
              bg="bg"
              borderColor="border"
              borderRadius={5}
              borderWidth={1}
              data-testid="asset-map-summary"
              fontSize="sm"
              gap={3}
              px={3}
              py={1}
            >
              {isSearching && assetCount === 0 ? (
                <Text>{translate("assetMap.noMatch")}</Text>
              ) : (
                <Text>{translate("assetMap.assetCount", { count: assetCount })}</Text>
              )}
              {groupCount === 0 ? undefined : (
                <Text color="fg.muted">{translate("assetMap.groupCount", { count: groupCount })}</Text>
              )}
              {notUpdated.length === 0 ? undefined : (
                <StateBadge fontSize="xs" py={0} state={notUpdated[0]?.state}>
                  {translate("assetMap.notUpdated", { count: notUpdated.length })}
                </StateBadge>
              )}
              {isSearching || openGroupIds.length === map.groupIds.length ? undefined : (
                <Button
                  data-testid="asset-map-expand-all"
                  onClick={() => setExpandedIds(map.groupIds)}
                  size="2xs"
                  variant="outline"
                >
                  {translate("assetMap.expandAll")}
                </Button>
              )}
              {isSearching || openGroupIds.length === 0 ? undefined : (
                <Button
                  data-testid="asset-map-collapse-all"
                  onClick={() => setExpandedIds([])}
                  size="2xs"
                  variant="outline"
                >
                  {translate("assetMap.collapseAll")}
                </Button>
              )}
            </HStack>
          </Panel>
        </ReactFlow>
      </AssetMapContext.Provider>
    </Box>
  );
};
