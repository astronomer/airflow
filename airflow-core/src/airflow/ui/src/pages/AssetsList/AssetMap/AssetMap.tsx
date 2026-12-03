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

import { Box, HStack, Text } from "@chakra-ui/react";
import { Background, Controls, MiniMap, Panel, ReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useTranslation } from "react-i18next";

import { FitViewOnLayout } from "src/layouts/Details/Graph/components/FitViewOnLayout";

import { ErrorAlert } from "src/components/ErrorAlert";
import { edgeTypes } from "src/components/Graph/graphTypes";
import { StateBadge } from "src/components/StateBadge";

import { useColorMode } from "src/context/colorMode";
import { useDefaultGraphDirection } from "src/hooks/useUserSettings";
import { getReactFlowThemeStyle } from "src/theme";

import { AssetMapContext } from "./AssetMapContext";
import { assetMapNodeTypes } from "./assetMapNodeTypes";
import { buildAssetMap, getLineage, type AssetMapGraph } from "./buildAssetMap";
import { compareAttempts, type ProducerAttempt } from "./producerAttempt";
import { useAssetMapData } from "./useAssetMapData";
import { useAssetMapLayout } from "./useAssetMapLayout";

const EMPTY_MAP: AssetMapGraph = { edges: [], groupIds: [], nodes: [] };

const countAssets = (map: AssetMapGraph) =>
  map.nodes.reduce((count, node) => {
    if (node.children) {
      return count + node.children.length;
    }

    return node.type === "dag" ? count : count + 1;
  }, 0);

export const AssetMap = () => {
  const { t: translate } = useTranslation("assets");
  const { colorMode = "light" } = useColorMode();
  const [direction] = useDefaultGraphDirection();
  const { assets, entryByNodeId, error, graph } = useAssetMapData();

  const [selectedId, setSelectedId] = useState<string>();
  const [closedGroupIds, setClosedGroupIds] = useState<Array<string>>([]);

  const map = useMemo(
    () => (graph === undefined ? EMPTY_MAP : buildAssetMap(graph, assets)),
    [assets, graph],
  );
  const openGroupIds = map.groupIds.filter((groupId) => !closedGroupIds.includes(groupId));

  const { data: layoutData } = useAssetMapLayout({
    direction,
    edges: map.edges,
    nodes: map.nodes,
    openGroupIds,
  });

  const childIdsByGroupId = new Map(
    map.nodes.flatMap((node) =>
      node.children ? [[node.id, node.children.map((child) => child.id)] as const] : [],
    ),
  );
  const attemptsByGroupId = new Map(
    [...childIdsByGroupId].map(([groupId, childIds]) => [
      groupId,
      childIds
        .flatMap((childId): Array<ProducerAttempt> => {
          const attempt = entryByNodeId.get(childId)?.attempt;

          return attempt === undefined ? [] : [attempt];
        })
        .sort(compareAttempts),
    ]),
  );
  const notUpdated = [...entryByNodeId.values()]
    .flatMap((entry) => (entry.attempt === undefined ? [] : [entry.attempt]))
    .sort(compareAttempts);

  // Selecting a node keeps its upstream and downstream at full strength and fades the rest. A
  // group stands in for its assets wherever the layout drew an edge to the group.
  const lineage = selectedId === undefined ? undefined : getLineage(map.edges, selectedId);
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

  const toggleGroup = (groupId: string) =>
    setClosedGroupIds((closed) =>
      closed.includes(groupId) ? closed.filter((id) => id !== groupId) : [...closed, groupId],
    );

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
      <AssetMapContext.Provider value={{ attemptsByGroupId, entryByNodeId, toggleGroup }}>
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
              fontSize="sm"
              gap={3}
              px={3}
              py={1}
            >
              <Text>{translate("assetMap.assetCount", { count: countAssets(map) })}</Text>
              <Text color="fg.muted">{translate("assetMap.groupCount", { count: map.groupIds.length })}</Text>
              {notUpdated.length === 0 ? undefined : (
                <StateBadge fontSize="xs" py={0} state={notUpdated[0]?.state}>
                  {translate("assetMap.notUpdated", { count: notUpdated.length })}
                </StateBadge>
              )}
            </HStack>
          </Panel>
        </ReactFlow>
      </AssetMapContext.Provider>
    </Box>
  );
};
