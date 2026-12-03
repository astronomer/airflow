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
import type {
  AssetResponse,
  BaseGraphResponse,
  EdgeResponse,
  NodeResponse,
} from "openapi/requests/types.gen";

// An asset that was not given a group is stored with this one. It gets no box on the map.
const DEFAULT_GROUP = "asset";

const ASSET_NODE_TYPES = new Set<NodeResponse["type"]>([
  "asset",
  "asset-alias",
  "asset-name-ref",
  "asset-uri-ref",
]);

export const getAssetNodeId = (assetId: number) => `asset:${assetId}`;
export const getGroupNodeId = (group: string) => `asset-group:${group}`;

export type AssetMapGraph = {
  edges: Array<EdgeResponse>;
  groupIds: Array<string>;
  nodes: Array<NodeResponse>;
};

const pushTo = (map: Map<string, Array<string>>, key: string, value: string) => {
  map.set(key, [...(map.get(key) ?? []), value]);
};

/**
 * Turn the Dag dependency graph into a map of assets.
 *
 * The dependency graph alternates assets and Dags, with a gate node per asset condition, so
 * every hop between two assets costs two or three nodes. Here an asset is a node and a Dag
 * shows only where it carries information the assets do not:
 *
 * - a Dag made by `@asset` is the asset, so its inputs point straight at it;
 * - a Dag that only produces is left out, since its assets name it as their producer;
 * - a Dag that consumes stays as a junction. Airflow does not record which input feeds which
 *   output of a Dag, so drawing asset-to-asset edges through it would invent lineage.
 *
 * Condition gates are folded into plain edges: the map shows what depends on what, and the
 * asset page shows the AND/OR.
 */
export const buildAssetMap = (
  graph: BaseGraphResponse,
  assets: Array<Pick<AssetResponse, "group" | "id">>,
): AssetMapGraph => {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const sourcesByTarget = new Map<string, Array<string>>();
  const targetsBySource = new Map<string, Array<string>>();

  for (const edge of graph.edges) {
    pushTo(sourcesByTarget, edge.target_id, edge.source_id);
    pushTo(targetsBySource, edge.source_id, edge.target_id);
  }

  const isAssetNode = (nodeId: string) => {
    const type = nodeById.get(nodeId)?.type;

    return type !== undefined && ASSET_NODE_TYPES.has(type);
  };

  // The assets a Dag is scheduled on, found by walking back through its condition gates.
  const getDagInputs = (dagNodeId: string) => {
    const inputs: Array<string> = [];
    const visited = new Set([dagNodeId]);
    const queue = [dagNodeId];

    for (let nodeId = queue.pop(); nodeId !== undefined; nodeId = queue.pop()) {
      const sourceIds = (sourcesByTarget.get(nodeId) ?? []).filter((sourceId) => !visited.has(sourceId));

      for (const sourceId of sourceIds) {
        visited.add(sourceId);
        if (nodeById.get(sourceId)?.type === "asset-condition") {
          queue.push(sourceId);
        } else if (isAssetNode(sourceId)) {
          inputs.push(sourceId);
        }
      }
    }

    return inputs;
  };

  const dags = graph.nodes
    .filter((node) => node.type === "dag")
    .map((node) => {
      const outputs = (targetsBySource.get(node.id) ?? []).filter(isAssetNode);
      const [onlyOutput] = outputs;
      const isAssetDag =
        outputs.length === 1 && onlyOutput !== undefined && nodeById.get(onlyOutput)?.label === node.label;

      return { asset: isAssetDag ? onlyOutput : undefined, inputs: getDagInputs(node.id), node, outputs };
    });
  const junctions = dags.filter((dag) => dag.asset === undefined && dag.inputs.length > 0);

  const edgePairs = [
    ...dags.flatMap(({ asset, inputs }) =>
      asset === undefined ? [] : inputs.map((input) => [input, asset] as const),
    ),
    ...junctions.flatMap(({ inputs, node, outputs }) => [
      ...inputs.map((input) => [input, node.id] as const),
      ...outputs.map((output) => [node.id, output] as const),
    ]),
  ];
  const edges = new Map(
    edgePairs.map(([sourceId, targetId]): [string, EdgeResponse] => [
      `${sourceId}-${targetId}`,
      { source_id: sourceId, target_id: targetId },
    ]),
  );

  const connectedAssetIds = new Set(dags.flatMap((dag) => [...dag.inputs, ...dag.outputs]));
  const assetNodes = graph.nodes.filter((node) => connectedAssetIds.has(node.id));
  const groupByNodeId = new Map(assets.map((asset) => [getAssetNodeId(asset.id), asset.group]));
  const getGroup = (node: NodeResponse) => {
    const group = groupByNodeId.get(node.id);

    return group === DEFAULT_GROUP ? undefined : group;
  };

  const groupNodes = [...new Set(assetNodes.flatMap((node) => getGroup(node) ?? []))]
    .sort((left, right) => left.localeCompare(right))
    .map((group): NodeResponse => ({
      children: assetNodes.filter((node) => getGroup(node) === group),
      id: getGroupNodeId(group),
      label: group,
      // The layout treats any node with children as a group. "task" is the type it is given
      // there, and the map renders it with its own group component.
      type: "task",
    }));

  return {
    edges: [...edges.values()],
    groupIds: groupNodes.map((node) => node.id),
    nodes: [
      ...groupNodes,
      ...assetNodes.filter((node) => getGroup(node) === undefined),
      ...junctions.map((junction) => junction.node),
    ],
  };
};

/** The node itself and every node upstream and downstream of it. */
export const getLineage = (edges: Array<EdgeResponse>, nodeId: string) => {
  const lineage = new Set([nodeId]);

  const walk = (from: "source_id" | "target_id", to: "source_id" | "target_id") => {
    const queue = [nodeId];

    for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
      const next = edges.filter((edge) => edge[from] === current && !lineage.has(edge[to]));

      for (const edge of next) {
        lineage.add(edge[to]);
        queue.push(edge[to]);
      }
    }
  };

  walk("source_id", "target_id");
  walk("target_id", "source_id");

  return lineage;
};
