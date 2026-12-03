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

// An asset that was not given a group is stored with this one. On the map it is boxed with the
// assets it is linked to instead, since most deployments never set a group.
const DEFAULT_GROUP = "asset";
const PIPELINE_PREFIX = "asset-pipeline:";

const ASSET_NODE_TYPES = new Set<NodeResponse["type"]>([
  "asset",
  "asset-alias",
  "asset-name-ref",
  "asset-uri-ref",
]);

export const getAssetNodeId = (assetId: number) => `asset:${assetId}`;
export const getGroupNodeId = (group: string) => `asset-group:${group}`;
export const getPipelineNodeId = (label: string) => `${PIPELINE_PREFIX}${label}`;
export const isPipelineNodeId = (nodeId: string) => nodeId.startsWith(PIPELINE_PREFIX);

export type AssetMapGraph = {
  edges: Array<EdgeResponse>;
  // Every box on the map: the asset groups first, then the pipelines of ungrouped assets.
  groupIds: Array<string>;
  nodes: Array<NodeResponse>;
};

type Island = { edges: Array<EdgeResponse>; nodes: Array<NodeResponse> };

const pushTo = (map: Map<string, Array<string>>, key: string, value: string) => {
  map.set(key, [...(map.get(key) ?? []), value]);
};

const compareLabels = (left: NodeResponse, right: NodeResponse) => left.label.localeCompare(right.label);

/** The assets and Dags of the map, without the boxes around them. */
export const getLeaves = (nodes: Array<NodeResponse>) => nodes.flatMap((node) => node.children ?? [node]);

/**
 * Split nodes into the parts that share no edge and no box.
 *
 * Every edge must join two of the given nodes or their children.
 */
export const splitIslands = (nodes: Array<NodeResponse>, edges: Array<EdgeResponse>): Array<Island> => {
  const topLevelIdByNodeId = new Map(
    nodes.flatMap((node) => [node, ...(node.children ?? [])].map((member) => [member.id, node.id])),
  );
  const parentById = new Map(nodes.map((node) => [node.id, node.id]));
  const findRoot = (nodeId: string) => {
    let rootId = nodeId;

    for (let parentId = parentById.get(rootId); parentId !== undefined && parentId !== rootId;) {
      rootId = parentId;
      parentId = parentById.get(rootId);
    }

    return rootId;
  };
  const getIslandId = (nodeId: string) => findRoot(topLevelIdByNodeId.get(nodeId) ?? nodeId);

  for (const edge of edges) {
    parentById.set(getIslandId(edge.source_id), getIslandId(edge.target_id));
  }

  const islands = new Map<string, Island>(nodes.map((node) => [findRoot(node.id), { edges: [], nodes: [] }]));

  for (const node of nodes) {
    islands.get(findRoot(node.id))?.nodes.push(node);
  }
  for (const edge of edges) {
    islands.get(getIslandId(edge.source_id))?.edges.push(edge);
  }

  return [...islands.values()];
};

// One asset linked to nothing but Dags is clearer as it is than as a box of one.
const isPipeline = (island: Island) => island.nodes.filter((node) => node.type !== "dag").length > 1;

// A pipeline has no name of its own, so it takes the name of the asset it starts from.
const buildPipelineNode = ({ edges, nodes }: Island): NodeResponse => {
  const targetIds = new Set(edges.map((edge) => edge.target_id));
  const assets = nodes.filter((node) => node.type !== "dag");
  const roots = assets.filter((node) => !targetIds.has(node.id));
  const [first] = [...(roots.length === 0 ? assets : roots)].sort(compareLabels);
  const label = first?.label ?? "";

  // The layout treats any node with children as a group. "task" is the type it is given there,
  // and the map renders it with its own group component.
  return { children: nodes, id: getPipelineNodeId(label), label, type: "task" };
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
 *
 * Every asset then goes in a box that can be drawn closed, so the map can open as a handful of
 * boxes however many assets there are. An asset with a group is boxed with its group. The rest
 * are boxed with whatever they are linked to, and an asset linked to no other asset stays as it
 * is. A consuming Dag sits inside a group only when it reads from and writes to that group.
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
  const edges = [
    ...new Map(
      edgePairs.map(([sourceId, targetId]): [string, EdgeResponse] => [
        `${sourceId}-${targetId}`,
        { source_id: sourceId, target_id: targetId },
      ]),
    ).values(),
  ];

  const connectedAssetIds = new Set(dags.flatMap((dag) => [...dag.inputs, ...dag.outputs]));
  const assetNodes = graph.nodes.filter((node) => connectedAssetIds.has(node.id));
  const assetGroupByNodeId = new Map(assets.map((asset) => [getAssetNodeId(asset.id), asset.group]));
  const getGroup = (nodeId: string) => {
    const group = assetGroupByNodeId.get(nodeId);

    return group === DEFAULT_GROUP ? undefined : group;
  };
  const getJunctionGroup = ({ inputs, outputs }: (typeof junctions)[number]) => {
    const groups = new Set([...inputs, ...outputs].map(getGroup));
    const [onlyGroup] = groups;

    return groups.size === 1 && outputs.length > 0 ? onlyGroup : undefined;
  };

  const groupByNodeId = new Map([
    ...assetNodes.map((node) => [node.id, getGroup(node.id)] as const),
    ...junctions.map((junction) => [junction.node.id, getJunctionGroup(junction)] as const),
  ]);
  const members = [...assetNodes, ...junctions.map((junction) => junction.node)];

  const groupNodes = [...new Set(members.flatMap((node) => groupByNodeId.get(node.id) ?? []))]
    .sort((left, right) => left.localeCompare(right))
    .map((group): NodeResponse => ({
      children: members.filter((node) => groupByNodeId.get(node.id) === group),
      id: getGroupNodeId(group),
      label: group,
      type: "task",
    }));

  const ungrouped = members.filter((node) => groupByNodeId.get(node.id) === undefined);
  const ungroupedIds = new Set(ungrouped.map((node) => node.id));
  const islands = splitIslands(
    ungrouped,
    edges.filter((edge) => ungroupedIds.has(edge.source_id) && ungroupedIds.has(edge.target_id)),
  );
  const pipelineNodes = islands.filter(isPipeline).map(buildPipelineNode).sort(compareLabels);
  const boxes = [...groupNodes, ...pipelineNodes];

  return {
    edges,
    groupIds: boxes.map((node) => node.id),
    nodes: [...boxes, ...islands.filter((island) => !isPipeline(island)).flatMap((island) => island.nodes)],
  };
};

/** The nodes whose name, or one of the texts given for them, contains the search. */
export const findMatches = (
  map: AssetMapGraph,
  search: string,
  getSearchTexts: (nodeId: string) => Array<string>,
) => {
  const needle = search.trim().toLowerCase();
  const hasNeedle = (text: string) => text.toLowerCase().includes(needle);

  return map.nodes.flatMap((node) => {
    // The name of a group finds everything in it. A pipeline is named after one of its assets,
    // which is found by its own name.
    const isGroupMatch = Boolean(node.children) && !isPipelineNodeId(node.id) && hasNeedle(node.label);

    return (node.children ?? [node])
      .filter((leaf) => isGroupMatch || [leaf.label, ...getSearchTexts(leaf.id)].some(hasNeedle))
      .map((leaf) => leaf.id);
  });
};

/** The map cut down to the given assets and Dags. A box left empty goes with them. */
export const filterAssetMap = (map: AssetMapGraph, keptIds: Set<string>): AssetMapGraph => {
  const nodes = map.nodes.flatMap((node): Array<NodeResponse> => {
    if (!node.children) {
      return keptIds.has(node.id) ? [node] : [];
    }
    const children = node.children.filter((child) => keptIds.has(child.id));

    return children.length === 0 ? [] : [{ ...node, children }];
  });

  return {
    edges: map.edges.filter((edge) => keptIds.has(edge.source_id) && keptIds.has(edge.target_id)),
    groupIds: nodes.filter((node) => Boolean(node.children)).map((node) => node.id),
    nodes,
  };
};

/** The given nodes and every node upstream and downstream of them. */
export const getLineage = (edges: Array<EdgeResponse>, nodeIds: Array<string>) => {
  const lineage = new Set(nodeIds);

  const walk = (from: "source_id" | "target_id", to: "source_id" | "target_id") => {
    const queue = [...nodeIds];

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
