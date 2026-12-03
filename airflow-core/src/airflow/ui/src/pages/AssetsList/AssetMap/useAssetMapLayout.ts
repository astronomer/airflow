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

import type { EdgeResponse, NodeResponse } from "openapi/requests/types.gen";

import type { Direction } from "src/components/Graph/DirectionDropdown";
import { layoutGraph } from "src/components/Graph/useGraphLayout";

import { getLeaves, splitIslands } from "./buildAssetMap";

type Layout = Awaited<ReturnType<typeof layoutGraph>>;
type Point = { x: number; y: number };
type Size = { height: number; width: number };

const GAP = 80;
// Wider than tall, like the screen the map is read on.
const ASPECT_RATIO = 1.8;

/** Place boxes left to right in rows, in the order given. */
export const packRows = (sizes: Array<Size>): Array<Point> => {
  const area = sizes.reduce((total, size) => total + (size.width + GAP) * (size.height + GAP), 0);
  const rowWidth = Math.max(Math.sqrt(area * ASPECT_RATIO), ...sizes.map((size) => size.width));
  let rowHeight = 0;
  let left = 0;
  let top = 0;

  return sizes.map((size) => {
    // A box may hang over the row width by up to half of itself. Wrapping any sooner turns a
    // handful of similar boxes into a single column.
    if (left > 0 && left + size.width / 2 > rowWidth) {
      left = 0;
      top += rowHeight + GAP;
      rowHeight = 0;
    }
    const point = { x: left, y: top };

    left += size.width + GAP;
    rowHeight = Math.max(rowHeight, size.height);

    return point;
  });
};

const getSize = ({ nodes }: Layout): Size => ({
  height: Math.max(0, ...nodes.map((node) => node.position.y + (node.height ?? 0))),
  width: Math.max(0, ...nodes.map((node) => node.position.x + (node.width ?? 0))),
});

const shiftPoint = (point: Point, offset: Point) => ({ x: point.x + offset.x, y: point.y + offset.y });

const shiftLayout = ({ edges, nodes }: Layout, offset: Point): Layout => ({
  edges: edges.map((edge) =>
    edge.data === undefined
      ? edge
      : {
          ...edge,
          data: {
            rest: {
              ...edge.data.rest,
              labels: edge.data.rest.labels?.map((label) => ({
                ...label,
                ...shiftPoint({ x: label.x ?? 0, y: label.y ?? 0 }, offset),
              })),
              sections: edge.data.rest.sections?.map((section) => ({
                ...section,
                bendPoints: section.bendPoints?.map((bendPoint) => shiftPoint(bendPoint, offset)),
                endPoint: shiftPoint(section.endPoint, offset),
                startPoint: shiftPoint(section.startPoint, offset),
              })),
            },
          },
        },
  ),
  nodes: nodes.map((node) => ({ ...node, position: shiftPoint(node.position, offset) })),
});

type Props = {
  direction: Direction;
  edges: Array<EdgeResponse>;
  nodes: Array<NodeResponse>;
  openGroupIds: Array<string>;
};

export const useAssetMapLayout = ({ direction, edges, nodes, openGroupIds }: Props) =>
  useQuery({
    // A map of every asset is mostly separate pipelines. Laid out as one graph they stack in a
    // single column, since the layout does not pack disconnected parts once groups are nested.
    // Each island is laid out on its own instead and the results are packed into rows.
    queryFn: async (): Promise<Layout> => {
      const islands = splitIslands(nodes, edges)
        .map((island) => ({ island, leafCount: getLeaves(island.nodes).length }))
        // Biggest pipelines first, so they sit at the top left where reading starts. Counted in
        // assets and Dags, since a closed box is one node however much it holds.
        .sort((left, right) => right.leafCount - left.leafCount);
      const layouts = await Promise.all(
        islands.map(({ island }) =>
          layoutGraph({
            ...island,
            direction,
            openGroupIds: openGroupIds.filter((groupId) => island.nodes.some((node) => node.id === groupId)),
          }),
        ),
      );
      const sized = layouts.map((layout) => ({ layout, size: getSize(layout) }));
      const offsets = packRows(sized.map(({ size }) => size));
      const shifted = sized.map(({ layout }, index) => shiftLayout(layout, offsets[index] ?? { x: 0, y: 0 }));

      return {
        edges: shifted.flatMap((layout) => layout.edges),
        nodes: shifted.flatMap((layout) => layout.nodes),
      };
    },
    queryKey: ["assetMapLayout", nodes, edges, openGroupIds, direction],
  });
