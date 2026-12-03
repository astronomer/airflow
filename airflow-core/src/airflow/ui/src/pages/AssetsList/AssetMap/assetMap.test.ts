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
import { describe, expect, it } from "vitest";

import type { BaseGraphResponse, NodeResponse } from "openapi/requests/types.gen";

import {
  buildAssetMap,
  filterAssetMap,
  findMatches,
  getLeaves,
  getLineage,
  splitIslands,
} from "./buildAssetMap";
import { getProducerAttempt, getRunKey } from "./producerAttempt";
import { packRows } from "./useAssetMapLayout";

const buildNode = (id: string, type: NodeResponse["type"], label = id): NodeResponse => ({ id, label, type });
const getSortedIds = (nodes: Array<NodeResponse>) => nodes.map((node) => node.id).sort();
const getSearchTexts = (nodeId: string) => (nodeId === "asset:2" ? ["stg_loader"] : []);

// ingest (Dag) -> raw -> dbt (Dag) -> stg and audit -> [AND gate] -> mart (@asset) -> report (Dag)
const graph: BaseGraphResponse = {
  edges: [
    { source_id: "dag:ingest", target_id: "asset:1" },
    { source_id: "asset:1", target_id: "dag:dbt" },
    { source_id: "dag:dbt", target_id: "asset:2" },
    { source_id: "dag:dbt", target_id: "asset:4" },
    { source_id: "asset:2", target_id: "dag:mart-and-gate-0" },
    { source_id: "dag:mart-and-gate-0", target_id: "dag:mart" },
    { source_id: "dag:mart", target_id: "asset:3" },
    { source_id: "asset:3", target_id: "dag:report" },
  ],
  nodes: [
    buildNode("dag:ingest", "dag", "ingest"),
    buildNode("asset:1", "asset", "raw"),
    buildNode("dag:dbt", "dag", "dbt"),
    buildNode("asset:2", "asset", "stg"),
    buildNode("asset:4", "asset", "audit"),
    buildNode("dag:mart-and-gate-0", "asset-condition"),
    buildNode("dag:mart", "dag", "mart"),
    buildNode("asset:3", "asset", "mart"),
    buildNode("dag:report", "dag", "report"),
  ],
};
const assets = [
  { group: "ingest", id: 1 },
  { group: "asset", id: 2 },
  { group: "marts", id: 3 },
  { group: "asset", id: 4 },
];

describe("buildAssetMap", () => {
  const map = buildAssetMap(graph, assets);
  const edgeIds = map.edges.map((edge) => `${edge.source_id} > ${edge.target_id}`);

  it("keeps a Dag only where it consumes an asset", () => {
    const dagIds = getLeaves(map.nodes)
      .filter((node) => node.type === "dag")
      .map((node) => node.id);

    // ingest only produces, and mart is the Dag of an @asset.
    expect(dagIds).toEqual(["dag:dbt", "dag:report"]);
  });

  it("points the inputs of an @asset Dag straight at its asset, through the condition gate", () => {
    expect(edgeIds).toContain("asset:2 > asset:3");
    expect(edgeIds.some((edgeId) => edgeId.includes("gate") || edgeId.includes("dag:mart"))).toBe(false);
  });

  it("routes a Dag with inputs and outputs through a junction, not asset to asset", () => {
    expect(edgeIds).toEqual(
      expect.arrayContaining(["asset:1 > dag:dbt", "dag:dbt > asset:2", "dag:dbt > asset:4"]),
    );
    expect(edgeIds).not.toContain("asset:1 > asset:2");
  });

  const getChildIds = (boxId: string) =>
    map.nodes.find((node) => node.id === boxId)?.children?.map((node) => node.id);

  it("boxes assets by group", () => {
    expect(getChildIds("asset-group:ingest")).toEqual(["asset:1"]);
    expect(getChildIds("asset-group:marts")).toEqual(["asset:3"]);
  });

  it("boxes linked assets that have no group, with the Dag between them, under the name of one", () => {
    expect(map.groupIds).toEqual(["asset-group:ingest", "asset-group:marts", "asset-pipeline:audit"]);
    expect(getChildIds("asset-pipeline:audit")).toEqual(["asset:2", "asset:4", "dag:dbt"]);
  });

  it("leaves a Dag that only reads from a group outside the group", () => {
    expect(map.nodes.map((node) => node.id)).toContain("dag:report");
  });

  it("puts a Dag inside a group when it reads from and writes to that group", () => {
    const inner = buildAssetMap(
      {
        edges: [
          { source_id: "asset:1", target_id: "dag:refine" },
          { source_id: "dag:refine", target_id: "asset:2" },
        ],
        nodes: [
          buildNode("asset:1", "asset", "bronze"),
          buildNode("dag:refine", "dag", "refine"),
          buildNode("asset:2", "asset", "silver"),
        ],
      },
      [
        { group: "lake", id: 1 },
        { group: "lake", id: 2 },
      ],
    );

    expect(inner.nodes.map((node) => node.id)).toEqual(["asset-group:lake"]);
    expect(getSortedIds(getLeaves(inner.nodes))).toEqual(["asset:1", "asset:2", "dag:refine"]);
  });

  it("finds upstream and downstream of an asset without its siblings", () => {
    const lineage = getLineage(map.edges, ["asset:3"]);

    expect([...lineage].sort()).toEqual(["asset:1", "asset:2", "asset:3", "dag:dbt", "dag:report"]);
  });

  it.each([
    { expected: ["asset:4"], name: "part of an asset name, in any case", search: "AUD" },
    { expected: ["asset:3"], name: "the name of a group", search: "marts" },
    { expected: ["asset:2"], name: "a Dag that only produces", search: "loader" },
    { expected: ["dag:dbt"], name: "a Dag drawn on the map", search: "dbt" },
    { expected: [], name: "nothing", search: "missing" },
  ])("searches by $name", ({ expected, search }) => {
    expect(findMatches(map, search, getSearchTexts)).toEqual(expected);
  });

  it("cuts the map down to a lineage and drops what is left out of each box", () => {
    const filtered = filterAssetMap(map, getLineage(map.edges, ["asset:3"]));

    expect(getSortedIds(getLeaves(filtered.nodes))).toEqual([
      "asset:1",
      "asset:2",
      "asset:3",
      "dag:dbt",
      "dag:report",
    ]);
    expect(filtered.groupIds).toEqual(map.groupIds);
    expect(filtered.edges.some((edge) => edge.target_id === "asset:4")).toBe(false);
    expect(filterAssetMap(map, new Set(["asset:1"])).groupIds).toEqual(["asset-group:ingest"]);
  });
});

describe("getProducerAttempt", () => {
  const latestRunByDagId = new Map([
    ["loaders", { run_id: "run_2" }],
    ["trainer", { run_id: "run_9" }],
  ]);
  const taskInstancesByRun = new Map([
    [
      getRunKey("loaders", "run_2"),
      [
        { map_index: -1, state: "success" as const, task_id: "load_invoices" },
        { map_index: -1, state: "failed" as const, task_id: "load_refunds" },
        { map_index: 0, state: "success" as const, task_id: "export_region" },
        { map_index: 1, state: "failed" as const, task_id: "export_region" },
      ],
    ],
    [getRunKey("trainer", "run_9"), [{ map_index: -1, state: "running" as const, task_id: "train" }]],
  ]);

  it.each([
    {
      expected: undefined,
      name: "a producer that succeeded in a run that failed elsewhere",
      producingTasks: [{ dag_id: "loaders", task_id: "load_invoices" }],
    },
    {
      expected: {
        dagId: "loaders",
        isMapped: false,
        runId: "run_2",
        state: "failed",
        taskId: "load_refunds",
      },
      name: "one of two producers in a run failed",
      producingTasks: [
        { dag_id: "loaders", task_id: "load_invoices" },
        { dag_id: "loaders", task_id: "load_refunds" },
      ],
    },
    {
      expected: {
        dagId: "loaders",
        isMapped: true,
        runId: "run_2",
        state: "failed",
        taskId: "export_region",
      },
      name: "one map index of a mapped producer failed",
      producingTasks: [{ dag_id: "loaders", task_id: "export_region" }],
    },
    {
      expected: {
        dagId: "loaders",
        isMapped: false,
        runId: "run_2",
        state: "failed",
        taskId: "load_refunds",
      },
      name: "a failed producer outranks a running one in another Dag",
      producingTasks: [
        { dag_id: "trainer", task_id: "train" },
        { dag_id: "loaders", task_id: "load_refunds" },
      ],
    },
    {
      expected: undefined,
      name: "a producing Dag whose latest run was not fetched because it succeeded",
      producingTasks: [{ dag_id: "healthy", task_id: "write" }],
    },
  ])("answers for $name", ({ expected, producingTasks }) => {
    expect(getProducerAttempt(producingTasks, latestRunByDagId, taskInstancesByRun)).toEqual(expected);
  });
});

describe("asset map layout", () => {
  it("keeps pipelines that share a group in one island and splits the rest", () => {
    const nodes = [
      {
        children: [buildNode("asset:1", "asset"), buildNode("asset:3", "asset")],
        ...buildNode("group", "task"),
      },
      buildNode("asset:2", "asset"),
      buildNode("asset:4", "asset"),
      buildNode("asset:5", "asset"),
      buildNode("asset:6", "asset"),
    ];
    const edges = [
      { source_id: "asset:1", target_id: "asset:2" },
      { source_id: "asset:3", target_id: "asset:4" },
      { source_id: "asset:5", target_id: "asset:6" },
    ];

    const islands = splitIslands(nodes, edges).map((island) => getSortedIds(island.nodes));

    expect(islands).toEqual([
      ["asset:2", "asset:4", "group"],
      ["asset:5", "asset:6"],
    ]);
  });

  it("packs equal boxes into rows instead of one column or one line", () => {
    const box = { height: 100, width: 400 };

    expect(packRows([box, box, box, box])).toEqual([
      { x: 0, y: 0 },
      { x: 480, y: 0 },
      { x: 0, y: 180 },
      { x: 480, y: 180 },
    ]);
  });
});
