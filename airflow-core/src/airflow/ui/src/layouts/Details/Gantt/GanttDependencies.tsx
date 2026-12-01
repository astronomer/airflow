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
import { useParams } from "react-router-dom";

import { useStructureServiceStructureData } from "openapi/queries";

import { ROW_HEIGHT } from "../Grid/constants";
import type { GridTask } from "../Grid/utils";
import type { GanttDataItem } from "./utils";


type Props = {
  readonly flatNodes: Array<GridTask>;
  readonly maxMs: number;
  readonly minMs: number;
  readonly rowSegments: Array<Array<GanttDataItem>>;
  readonly width: number;
};

/** Below this horizontal gap the handoff is drawn as a straight drop instead of an elbow. */
const VERTICAL_GAP_PX = 8;

export const GanttDependencies = ({ flatNodes, maxMs, minMs, rowSegments, width }: Props) => {
  const { dagId = "", taskId: selectedTaskId } = useParams();
  const { data } = useStructureServiceStructureData({ dagId }, undefined, { enabled: Boolean(dagId) });

  if (width <= 0 || data === undefined) {
    return undefined;
  }

  const span = Math.max(1, maxMs - minMs);
  const xOf = (ms: number) => ((ms - minMs) / span) * width;
  // Map every task id to the visible row that represents it (itself, or its closed group).
  const rowIndex = new Map<string, number>();

  flatNodes.forEach((node, index) => {
    if (node.mapParent === undefined) {
      rowIndex.set(node.id, index);
    }
  });
  const visibleRow = (id: string) => {
    let current = id;

    while (current) {
      const index = rowIndex.get(current);

      if (index !== undefined) {
        return index;
      }
      const dot = current.lastIndexOf(".");

      current = dot > 0 ? current.slice(0, dot) : "";
    }

    return undefined;
  };
  const rowStart = (index: number) => Math.min(...(rowSegments[index] ?? []).map((seg) => seg.x[0]));
  const rowEnd = (index: number) => Math.max(...(rowSegments[index] ?? []).map((seg) => seg.x[1]));

  const pairs = new Map<string, { from: number; to: number }>();

  const isExpandedSummary = (index: number) =>
    flatNodes[index]?.isOpen === true || flatNodes[index]?.isMappedOpen === true;
  // Rows nested under an expanded group / mapped task (everything deeper, until the depth returns).
  const childRows = (index: number) => {
    const depth = flatNodes[index]?.depth ?? 0;
    const rows: Array<number> = [];

    for (let row = index + 1; row < flatNodes.length && (flatNodes[row]?.depth ?? 0) > depth; row += 1) {
      if (!isExpandedSummary(row) && !flatNodes[row]?.isPager && (rowSegments[row] ?? []).length > 0) {
        rows.push(row);
      }
    }

    return rows;
  };
  // An expanded summary row recedes, so its arrows move to its children: out of the child that
  // finished last, into the child that started first.
  const resolve = (index: number, side: "end" | "start") => {
    if (!isExpandedSummary(index)) {
      return index;
    }
    const rows = childRows(index);

    if (rows.length === 0) {
      return index;
    }

    return rows.reduce((best, row) =>
      side === "end" ? (rowEnd(row) > rowEnd(best) ? row : best) : rowStart(row) < rowStart(best) ? row : best,
    );
  };

  data.edges.forEach((edge) => {
    const rawFrom = visibleRow(edge.source_id);
    const rawTo = visibleRow(edge.target_id);

    if (rawFrom === undefined || rawTo === undefined || rawFrom === rawTo) {
      return;
    }
    const from = resolve(rawFrom, "end");
    const to = resolve(rawTo, "start");

    if (from === to) {
      return;
    }
    if (!Number.isFinite(rowEnd(from)) || !Number.isFinite(rowStart(to))) {
      return;
    }
    pairs.set(`${from}-${to}`, { from, to });
  });

  const selectedRow = selectedTaskId === undefined ? undefined : visibleRow(selectedTaskId);

  const paths = [...pairs.entries()].map(([key, { from, to }]) => {
    const touchesSelected = selectedRow !== undefined && (from === selectedRow || to === selectedRow);
    const x0 = xOf(rowEnd(from));
    const x1 = xOf(rowStart(to));
    const y0 = from * ROW_HEIGHT + ROW_HEIGHT / 2;
    const y1 = to * ROW_HEIGHT + ROW_HEIGHT / 2;
    const down = y1 > y0;
    const d =
      x1 - x0 < VERTICAL_GAP_PX
        ? `M${Math.max(x0, x1) + 1.5},${y0 + (down ? 7 : -7)} V${y1 + (down ? -8 : 8)}`
        : `M${x0},${y0} H${x0 + 5} V${y1} H${x1 - 1}`;

    return { d, key, touchesSelected };
  });

  return (
    <svg
      aria-hidden
      height={flatNodes.length * ROW_HEIGHT}
      style={{ left: 0, overflow: "visible", pointerEvents: "none", position: "absolute", top: 0, zIndex: 2 }}
      width={width}
    >
      <defs>
        {["muted", "selected"].map((kind) => (
          <marker
            id={`gantt-arrow-${kind}`}
            key={kind}
            markerHeight={6}
            markerWidth={6}
            orient="auto"
            refX={7}
            refY={4}
            viewBox="0 0 8 8"
          >
            <path d="M0,0 L8,4 L0,8 z" fill={kind === "selected" ? "var(--chakra-colors-blue-solid)" : "var(--chakra-colors-fg-muted)"} />
          </marker>
        ))}
      </defs>
      {paths.map(({ d, key, touchesSelected }) => (
        <path
          d={d}
          fill="none"
          key={key}
          markerEnd={`url(#gantt-arrow-${touchesSelected ? "selected" : "muted"})`}
          opacity={touchesSelected ? 1 : 0.6}
          stroke={touchesSelected ? "var(--chakra-colors-blue-solid)" : "var(--chakra-colors-fg-muted)"}
          strokeWidth={touchesSelected ? 2 : 1.2}
        />
      ))}
    </svg>
  );
};
