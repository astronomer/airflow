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
import type { Edge, Node } from "@xyflow/react";

/**
 * POC: re-position an ELK layout on time. ELK keeps doing what it is good at (ordering);
 * x, widths, lanes and edge routes are computed here from start/end times.
 */
export type GraphTimeMode = "elastic" | "graph" | "timeline";

export type NodeTiming = {
  end: number;
  /** Per-run / per-pass / per-event segments drawn inside one row. */
  segments?: Array<{ end: number; start: number; state?: string | null }>;
  start: number;
  state?: string | null;
};

export type TimeAxis =
  | { columns: Array<{ label: number; wait: number; x: number }>; end: number; kind: "elastic"; vertical?: boolean }
  | { kind: "timeline"; now?: number; pxPerMs: number; t0: number; t1: number };

type AnyNode = Node;
type AnyEdge = Edge;
type Box = { h: number; w: number; x: number; y: number };

const ELASTIC_SPARE_PX = 900;
const TIMELINE_WIDTH_PX = 1800;
const LANE_PX = 46;
const BAR_PX = 14;
const LABEL_PX = 20;
const CHAIN_GAP_PX = 8;

const boxOf = (node: AnyNode): Box => ({
  h: node.height ?? Number(node.data.height ?? 0),
  w: node.width ?? Number(node.data.width ?? 0),
  x: node.position.x,
  y: node.position.y,
});

const parentOf = (node: AnyNode) => (node as { parentNode?: string } & AnyNode).parentNode;

const isContainer = (node: AnyNode, nodes: Array<AnyNode>) => nodes.some((other) => parentOf(other) === node.id);

const orthoSection = (id: string, from: Box, to: Box) => {
  const start = { x: from.x + from.w, y: from.y + from.h / 2 };
  const end = { x: to.x, y: to.y + to.h / 2 };
  const mid = end.x - start.x > 60 ? end.x - 28 : (start.x + end.x) / 2;

  return {
    bendPoints: Math.abs(end.y - start.y) < 1 ? [] : [{ x: mid, y: start.y }, { x: mid, y: end.y }],
    endPoint: end,
    id,
    startPoint: start,
  };
};

const withSections = (edge: AnyEdge, sections: Array<unknown>): AnyEdge => {
  const rest = (edge.data?.rest ?? {}) as Record<string, unknown>;

  return { ...edge, data: { ...edge.data, rest: { ...rest, labels: [], sections } } };
};

/** Recompute container boxes as the bounding box of their children (deepest first). */
const refitContainers = (nodes: Array<AnyNode>, boxes: Map<string, Box>, pad: { bottom: number; side: number; top: number }) => {
  const depth = (node: AnyNode): number => {
    const parent = parentOf(node);

    return parent === undefined ? 0 : 1 + depth(nodes.find((other) => other.id === parent) ?? node);
  };

  nodes
    .filter((node) => isContainer(node, nodes))
    .sort((a, b) => depth(b) - depth(a))
    .forEach((container) => {
      const children = nodes.filter((node) => parentOf(node) === container.id).map((node) => boxes.get(node.id)).filter((box): box is Box => box !== undefined);

      if (children.length === 0) {
        return;
      }
      const x0 = Math.min(...children.map((box) => box.x));
      const y0 = Math.min(...children.map((box) => box.y));
      const x1 = Math.max(...children.map((box) => box.x + box.w));
      const y1 = Math.max(...children.map((box) => box.y + box.h));

      // never narrower than ELK made it (its minimum fits the group's header)
      boxes.set(container.id, {
        h: y1 - y0 + pad.top + pad.bottom,
        w: Math.max(x1 - x0 + pad.side * 2, boxOf(container).w),
        x: x0 - pad.side,
        y: y0 - pad.top,
      });
    });
};

const applyBoxes = (nodes: Array<AnyNode>, boxes: Map<string, Box>, extra?: (node: AnyNode, box: Box) => Partial<AnyNode>) =>
  nodes.map((node) => {
    const box = boxes.get(node.id);

    if (!box) {
      return node;
    }

    return {
      ...node,
      data: { ...node.data, height: box.h, width: box.w },
      height: box.h,
      position: { x: box.x, y: box.y },
      width: box.w,
      ...extra?.(node, box),
    };
  });

// ---------------------------------------------------------------------------- elastic

export type LoopPass = {
  end: number;
  iteration: number;
  /** The pass's execution coordinates, so clicking its node opens that exact TI. */
  loopId?: string;
  regionId?: string | null;
  regionIndex?: number | null;
  start: number;
  state?: string | null;
};

const PASS_GAP_PX = 70;

/**
 * Lay a loop's passes side by side: pass 1 is the original body, each further pass is a copy of
 * the body to its right, chained by a dashed "next pass" edge. Everything right of the loop moves
 * over to make room. Edges leaving the loop leave from the last pass.
 */
const unrollLoops = (
  nodes: Array<AnyNode>,
  edges: Array<AnyEdge>,
  boxes: Map<string, Box>,
  passes: Map<string, Array<LoopPass>>,
) => {
  let allNodes = [...nodes];
  let allEdges = [...edges];
  // flow-space gaps opened by unrolling: everything at or past `at` moved by `extra`
  const gaps: Array<{ at: number; extra: number }> = [];

  nodes
    .filter((node) => Boolean(node.data.isLoop) && isContainer(node, nodes))
    .forEach((loop) => {
      const body = allNodes.filter((node) => parentOf(node) === loop.id && !isContainer(node, allNodes));
      const passCount = Math.max(0, ...body.map((node) => passes.get(node.id)?.length ?? 0));

      if (body.length === 0 || passCount < 2) {
        return;
      }
      const bodyBoxes = body.map((node) => boxes.get(node.id)).filter((box): box is Box => box !== undefined);
      const x0 = Math.min(...bodyBoxes.map((box) => box.x));
      const x1 = Math.max(...bodyBoxes.map((box) => box.x + box.w));
      const stride = x1 - x0 + PASS_GAP_PX;
      const extra = stride * (passCount - 1);
      const bodyIds = new Set(body.map((node) => node.id));
      const loopIds = new Set([loop.id, ...bodyIds]);

      // make room: shift everything that starts right of the loop body
      gaps.push({ at: x1, extra });
      boxes.forEach((box, id) => {
        if (!loopIds.has(id) && box.x >= x1) {
          boxes.set(id, { ...box, x: box.x + extra });
        }
      });

      const cloneId = (id: string, pass: number) => (pass === 1 ? id : `${id}::pass${pass}`);
      const passState = (id: string, pass: number) => passes.get(id)?.find((item) => item.iteration === pass)?.state;
      const withPass = (node: AnyNode, pass: number): AnyNode => {
        const ti = node.data.taskInstance as Record<string, unknown> | undefined;
        const state = passState(node.id, pass);

        return {
          ...node,
          data: {
            ...node.data,
            label: `${String(node.data.label)} · pass ${pass}`,
            loopPass: passes.get(node.id)?.find((item) => item.iteration === pass) ?? { end: 0, iteration: pass, start: 0 },
            taskId: node.id,
            taskInstance: ti === undefined && state === undefined ? ti : { ...ti, state: state ?? null },
          },
          id: cloneId(node.id, pass),
        };
      };

      allNodes = allNodes.map((node) => (bodyIds.has(node.id) ? withPass(node, 1) : node));
      for (let pass = 2; pass <= passCount; pass += 1) {
        body.forEach((node) => {
          const box = boxes.get(node.id);

          allNodes.push(withPass(node, pass));
          if (box) {
            boxes.set(cloneId(node.id, pass), { ...box, x: box.x + stride * (pass - 1) });
          }
        });
      }

      const first = body.reduce((best, node) => ((boxes.get(node.id)?.x ?? 0) < (boxes.get(best.id)?.x ?? 0) ? node : best));
      const last = body.reduce((best, node) => ((boxes.get(node.id)?.x ?? 0) > (boxes.get(best.id)?.x ?? 0) ? node : best));
      const nextEdges: Array<AnyEdge> = [];

      allEdges = allEdges.flatMap((edge) => {
        const inside = bodyIds.has(edge.source) && bodyIds.has(edge.target);

        if (inside) {
          // each pass reuses pass 1's ELK route, slid along by the pass stride
          return Array.from({ length: passCount }, (_, index) => ({
            ...edge,
            data: { ...edge.data, unroll: { offset: stride * index } },
            id: `${edge.id}::pass${index + 1}`,
            source: cloneId(edge.source, index + 1),
            target: cloneId(edge.target, index + 1),
          }));
        }
        if (bodyIds.has(edge.source)) {
          return [{ ...edge, data: { ...edge.data, unroll: { reroute: true } }, source: cloneId(edge.source, passCount) }];
        }

        return [edge];
      });
      for (let pass = 1; pass < passCount; pass += 1) {
        const template = allEdges.find((edge) => edge.type !== undefined) ?? allEdges[0];

        nextEdges.push({
          ...(template as AnyEdge),
          data: { ...template?.data, rest: { isSetupTeardown: true, labels: [], sections: [] }, unroll: { reroute: true } },
          id: `${loop.id}::next${pass}`,
          source: cloneId(last.id, pass),
          target: cloneId(first.id, pass + 1),
        });
      }
      allEdges = [...allEdges, ...nextEdges];
    });

  return { edges: allEdges, gaps, nodes: allNodes };
};

export type FlowDirection = "DOWN" | "LEFT" | "RIGHT" | "UP";

/**
 * Elastic works in a "flow space" where layers always advance left to right. These map a box
 * between that space and the screen for the graph's direction, so time follows the flow:
 * DOWN puts the earliest work at the top, LEFT at the right, UP at the bottom.
 */
const toFlow = (box: Box, direction: FlowDirection): Box => {
  const turned = direction === "DOWN" || direction === "UP" ? { h: box.w, w: box.h, x: box.y, y: box.x } : box;

  return direction === "LEFT" || direction === "UP" ? { ...turned, x: -(turned.x + turned.w) } : turned;
};
const fromFlow = (box: Box, direction: FlowDirection): Box => {
  const unmirrored = direction === "LEFT" || direction === "UP" ? { ...box, x: -(box.x + box.w) } : box;

  return direction === "DOWN" || direction === "UP"
    ? { h: unmirrored.w, w: unmirrored.h, x: unmirrored.y, y: unmirrored.x }
    : unmirrored;
};

/** Orthogonal route leaving the source on the side the flow points to. */
const orthoSectionFor = (id: string, from: Box, to: Box, direction: FlowDirection) => {
  if (direction === "RIGHT") {
    return orthoSection(id, from, to);
  }
  if (direction === "LEFT") {
    const start = { x: from.x, y: from.y + from.h / 2 };
    const end = { x: to.x + to.w, y: to.y + to.h / 2 };
    const mid = start.x - end.x > 60 ? end.x + 28 : (start.x + end.x) / 2;

    return { bendPoints: Math.abs(end.y - start.y) < 1 ? [] : [{ x: mid, y: start.y }, { x: mid, y: end.y }], endPoint: end, id, startPoint: start };
  }
  const down = direction === "DOWN";
  const start = { x: from.x + from.w / 2, y: down ? from.y + from.h : from.y };
  const end = { x: to.x + to.w / 2, y: down ? to.y : to.y + to.h };
  const gap = Math.abs(end.y - start.y);
  const mid = gap > 60 ? (down ? end.y - 28 : end.y + 28) : (start.y + end.y) / 2;

  return { bendPoints: Math.abs(end.x - start.x) < 1 ? [] : [{ x: start.x, y: mid }, { x: end.x, y: mid }], endPoint: end, id, startPoint: start };
};

const elastic = (
  nodes: Array<AnyNode>,
  edges: Array<AnyEdge>,
  timings: Map<string, NodeTiming>,
  passes = new Map<string, Array<LoopPass>>(),
  direction: FlowDirection = "RIGHT",
) => {
  const leaves = nodes.filter((node) => !isContainer(node, nodes));
  const flowBox = new Map(leaves.map((node) => [node.id, toFlow(boxOf(node), direction)]));

  // Columns: leaves whose extents overlap along the flow form one column. Nested groups put
  // leaves at many slightly different offsets; clustering them avoids a column per offset.
  const sorted = [...leaves].sort((a, b) => (flowBox.get(a.id)?.x ?? 0) - (flowBox.get(b.id)?.x ?? 0));
  const columns: Array<{ end: number; ids: Array<string>; start: number }> = [];

  sorted.forEach((node) => {
    const box = flowBox.get(node.id);

    if (!box) {
      return;
    }
    const last = columns.at(-1);

    if (last && box.x < last.end) {
      last.end = Math.max(last.end, box.x + box.w);
      last.ids.push(node.id);
    } else {
      columns.push({ end: box.x + box.w, ids: [node.id], start: box.x });
    }
  });

  let previous: number | undefined;
  const rawStarts = columns.map((column) => {
    const times = column.ids.map((id) => timings.get(id)?.start).filter((time): time is number => time !== undefined);

    return times.length ? Math.min(...times) : undefined;
  });
  // The axis must read in time order. Layout order can disagree with time (e.g. an input that
  // arrived after this run sits upstream of it), so keep the longest run of columns whose times
  // only increase and leave the rest unlabeled instead of letting the axis jump back and forth.
  const ownStarts = keepTimeOrdered(rawStarts);
  const starts = ownStarts.map((start) => {
    previous = start ?? previous;

    return previous;
  });
  const waits = starts.map((start, index) => {
    const before = starts[index - 1];

    return index === 0 || start === undefined || before === undefined ? 0 : Math.max(0, start - before);
  });
  const total = waits.reduce((sum, wait) => sum + wait, 0) || 1;
  let accumulated = 0;
  const shifts = columns.map((_, index) => {
    accumulated += waits[index] ?? 0;

    return (accumulated / total) * ELASTIC_SPARE_PX;
  });
  const columnIndex = new Map<string, number>();

  columns.forEach((column, index) => column.ids.forEach((id) => columnIndex.set(id, index)));

  // Shift at any flow position: rigid inside a column, interpolated across the gap between two.
  // Monotonic and continuous, so ELK's orthogonal routes stay orthogonal and attached.
  const shiftAt = (position: number) => {
    for (let index = 0; index < columns.length; index += 1) {
      const column = columns[index];
      const shift = shifts[index] ?? 0;

      if (column === undefined) {
        continue;
      }
      if (position <= column.end) {
        if (position >= column.start || index === 0) {
          return shift;
        }
        const before = columns[index - 1];
        const beforeShift = shifts[index - 1] ?? 0;

        if (before === undefined) {
          return shift;
        }
        const ratio = (position - before.end) / Math.max(1, column.start - before.end);

        return beforeShift + (shift - beforeShift) * ratio;
      }
    }

    return shifts.at(-1) ?? 0;
  };

  // flow space: shift columns along x, unroll loop passes along x
  const boxes = new Map<string, Box>();

  leaves.forEach((node) => {
    const box = flowBox.get(node.id);

    if (box) {
      boxes.set(node.id, { ...box, x: box.x + (shifts[columnIndex.get(node.id) ?? 0] ?? 0) });
    }
  });
  const unrolled = unrollLoops(nodes, edges, boxes, passes);

  // back to screen space; group padding and edge routes are screen-space concepts
  boxes.forEach((box, id) => boxes.set(id, fromFlow(box, direction)));
  refitContainers(unrolled.nodes, boxes, { bottom: 15, side: 15, top: 80 });

  const movePoint = (point: { x: number; y: number }, offset = 0) => {
    const flow = toFlow({ h: 0, w: 0, x: point.x, y: point.y }, direction);
    let x = flow.x + shiftAt(flow.x);

    // the space unrolled loop passes opened up, in the order it was opened
    unrolled.gaps.forEach((gap) => {
      if (x >= gap.at) {
        x += gap.extra;
      }
    });
    const moved = fromFlow({ ...flow, x: x + offset }, direction);

    return { x: moved.x, y: moved.y };
  };

  type Section = { bendPoints?: Array<{ x: number; y: number }>; endPoint: { x: number; y: number }; id: string; startPoint: { x: number; y: number } };

  const vertical = direction === "DOWN" || direction === "UP";
  const axisPos = (index: number) => {
    const shifted = (columns[index]?.start ?? 0) + (shifts[index] ?? 0);
    const screen = fromFlow({ h: 0, w: 0, x: shifted, y: 0 }, direction);

    return vertical ? screen.y : screen.x;
  };

  return {
    axis: {
      // Only columns with their own start time get a label, and never the same second twice;
      // the wait is measured from the last label actually shown.
      columns: (() => {
        const labels: Array<{ label: number; wait: number; x: number }> = [];

        ownStarts.forEach((start, index) => {
          const shown = labels.at(-1);

          if (start === undefined || (shown && Math.floor(start / 1000) === Math.floor(shown.label / 1000))) {
            return;
          }
          labels.push({ label: start, wait: shown ? Math.max(0, start - shown.label) : 0, x: axisPos(index) });
        });

        return labels;
      })(),
      // the far edge of the last column, for times past every label (a deadline still ahead)
      end: (() => {
        const last = columns.length - 1;
        const screen = fromFlow({ h: 0, w: 0, x: (columns[last]?.end ?? 0) + (shifts[last] ?? 0), y: 0 }, direction);

        return vertical ? screen.y : screen.x;
      })(),
      kind: "elastic" as const,
      vertical,
    },
    edges: unrolled.edges.map((edge) => {
      const sections = (edge.data?.rest as { sections?: Array<Section> } | undefined)?.sections;
      const from = boxes.get(edge.source);
      const to = boxes.get(edge.target);

      const unroll = edge.data?.unroll as { offset?: number; reroute?: boolean } | undefined;

      // Keep ELK's route (it already avoids nodes) and move each point with its column. Only
      // edges with no ELK route (loop "next pass" / exit edges) are routed fresh.
      if (!unroll?.reroute && sections && sections.length > 0) {
        const offset = unroll?.offset ?? 0;
        const move = (point: { x: number; y: number }) => movePoint(point, offset);
        // A container's box is refit from its children, so its border no longer sits where ELK
        // ended the edge; pull the end (or start) onto the border along the flow axis.
        const snap = (point: { x: number; y: number }, box: Box | undefined, side: "end" | "start") => {
          if (!box) {
            return point;
          }
          const flowPoint = toFlow({ h: 0, w: 0, x: point.x, y: point.y }, direction);
          const flowBox = toFlow(box, direction);
          const x = side === "start" ? flowBox.x : flowBox.x + flowBox.w;
          const back = fromFlow({ ...flowPoint, x }, direction);

          return { x: back.x, y: back.y };
        };
        const sourceIsContainer = isContainer({ id: edge.source } as AnyNode, unrolled.nodes);
        const targetIsContainer = isContainer({ id: edge.target } as AnyNode, unrolled.nodes);

        return withSections(
          edge,
          sections.map((section, index) => {
            const startPoint = move(section.startPoint);
            const endPoint = move(section.endPoint);

            return {
              ...section,
              bendPoints: section.bendPoints?.map(move),
              endPoint: targetIsContainer && index === sections.length - 1 ? snap(endPoint, to, "start") : endPoint,
              startPoint: sourceIsContainer && index === 0 ? snap(startPoint, from, "end") : startPoint,
            };
          }),
        );
      }

      return from && to ? withSections(edge, [orthoSectionFor(`${edge.id}-e`, from, to, direction)]) : edge;
    }),
    nodes: applyBoxes(unrolled.nodes, boxes),
  };
};

// ---------------------------------------------------------------------------- timeline

const timeline = (nodes: Array<AnyNode>, edges: Array<AnyEdge>, timings: Map<string, NodeTiming>, now: number) => {
  const timed = [...timings.values()];
  const t0 = timed.length ? Math.min(...timed.map((timing) => timing.start)) : now - 3_600_000;
  const lastEnd = timed.length ? Math.max(...timed.map((timing) => timing.end)) : now;
  const waitingAt = Math.max(lastEnd, Math.min(now, lastEnd + (lastEnd - t0) * 0.08));
  const t1 = waitingAt + (lastEnd - t0) * 0.15 + 1;
  const pxPerMs = TIMELINE_WIDTH_PX / (t1 - t0);
  const xOf = (time: number) => (time - t0) * pxPerMs;
  const containers = new Set(nodes.filter((node) => isContainer(node, nodes)).map((node) => node.id));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const timingOf = (id: string): NodeTiming => timings.get(id) ?? { end: waitingAt + 60_000 / pxPerMs * 0 + (lastEnd - t0) * 0.04, start: waitingAt, state: null };
  const ups = new Map<string, Array<string>>();

  edges.forEach((edge) => ups.set(edge.target, [...(ups.get(edge.target) ?? []), edge.source]));

  const label = (node: AnyNode) => String(node.data.label ?? node.id);
  const children = (id: string | undefined) => nodes.filter((node) => parentOf(node) === id);
  const descendants = (node: AnyNode): Array<AnyNode> =>
    containers.has(node.id) ? children(node.id).flatMap(descendants) : [node];
  const spanOf = (node: AnyNode) => {
    const leaves = descendants(node);
    const start = Math.min(...leaves.map((leaf) => timingOf(leaf.id).start));
    const end = Math.max(...leaves.map((leaf) => timingOf(leaf.id).end));

    return { end, start };
  };

  // critical path over leaves: walk back from the last end via the latest-finishing upstream
  const critical = new Set<string>();
  const leafIds = nodes.filter((node) => !containers.has(node.id) && timings.has(node.id)).map((node) => node.id);
  let current = leafIds.reduce<string | undefined>((best, id) => (best === undefined || timingOf(id).end > timingOf(best).end ? id : best), undefined);

  while (current !== undefined) {
    critical.add(current);
    const candidates = (ups.get(current) ?? []).filter((id) => timings.has(id));

    current = candidates.length ? candidates.reduce((best, id) => (timingOf(id).end > timingOf(best).end ? id : best)) : undefined;
  }

  const relLane = new Map<string, number>();
  const pack = (items: Array<AnyNode>): number => {
    const occupied = new Map<number, Array<[number, number, string]>>();
    const lane = new Map<string, number>();
    const height = (node: AnyNode): number => (containers.has(node.id) ? pack(children(node.id)) + 1 : 1);
    const heights = new Map(items.map((node) => [node.id, height(node)]));
    const span = (node: AnyNode): [number, number] => {
      const { end, start } = spanOf(node);

      return [xOf(start) - (containers.has(node.id) ? 12 : 0), Math.max(xOf(end), xOf(start) + label(node).length * 7.5) + 12];
    };
    const levelOf = (id: string) => {
      let node = byId.get(id);

      while (node && !items.includes(node)) {
        node = byId.get(parentOf(node) ?? "");
      }

      return node;
    };
    const blocker = (node: AnyNode) => {
      const inputs = new Set<AnyNode>();

      descendants(node).forEach((leaf) => (ups.get(leaf.id) ?? []).forEach((up) => {
        const level = levelOf(up);

        if (level && level !== node) {
          inputs.add(level);
        }
      }));

      return [...inputs].reduce<AnyNode | undefined>((best, item) => (best === undefined || spanOf(item).end > spanOf(best).end ? item : best), undefined);
    };
    const free = (start: number, size: number, [a, b]: [number, number], chainTo?: AnyNode) => {
      for (let offset = 0; offset < size; offset += 1) {
        if ((occupied.get(start + offset) ?? []).some(([c, d, id]) => a < d && c < b && !(id === chainTo?.id && xOf(spanOf(chainTo).end) <= a + 2))) {
          return false;
        }
      }

      return true;
    };
    const put = (node: AnyNode, at: number) => {
      lane.set(node.id, at);
      for (let offset = 0; offset < (heights.get(node.id) ?? 1); offset += 1) {
        occupied.set(at + offset, [...(occupied.get(at + offset) ?? []), [...span(node), node.id]]);
      }
    };
    const order = [...items].sort(
      (a, b) =>
        Number(descendants(b).some((leaf) => critical.has(leaf.id))) - Number(descendants(a).some((leaf) => critical.has(leaf.id))) ||
        spanOf(a).start - spanOf(b).start ||
        a.position.y - b.position.y,
    );

    order.forEach((node) => {
      const up = blocker(node);
      const preferred = up ? (lane.get(up.id) ?? 0) : 0;
      const gap = up ? xOf(spanOf(node).start) - xOf(spanOf(up).end) : Infinity;

      if (up && !containers.has(node.id) && !containers.has(up.id) && gap < CHAIN_GAP_PX && free(preferred, 1, span(node), up)) {
        put(node, preferred);

        return;
      }
      for (let distance = 0; distance < 200; distance += 1) {
        for (const candidate of distance === 0 ? [preferred] : [preferred + distance, preferred - distance]) {
          if (free(candidate, heights.get(node.id) ?? 1, span(node))) {
            put(node, candidate);

            return;
          }
        }
      }
    });
    const lanes = [...occupied.keys()];
    const lo = lanes.length ? Math.min(...lanes) : 0;

    items.forEach((node) => relLane.set(node.id, (lane.get(node.id) ?? 0) - lo));

    return lanes.length ? Math.max(...lanes) - lo + 1 : 1;
  };
  const absolute = new Map<string, number>();
  const place = (items: Array<AnyNode>, base: number) =>
    items.forEach((node) => {
      const at = base + (relLane.get(node.id) ?? 0);

      absolute.set(node.id, at);
      if (containers.has(node.id)) {
        place(children(node.id), at + 1);
      }
    });

  pack(children(undefined));
  place(children(undefined), 0);

  const boxes = new Map<string, Box>();
  const barY = (id: string) => (absolute.get(id) ?? 0) * LANE_PX + LABEL_PX;

  nodes.forEach((node) => {
    if (containers.has(node.id)) {
      return;
    }
    const timing = timingOf(node.id);
    const x = xOf(timing.start);

    boxes.set(node.id, { h: BAR_PX + LABEL_PX, w: Math.max(4, xOf(timing.end) - x), x, y: barY(node.id) - LABEL_PX });
  });
  refitContainers(nodes, boxes, { bottom: 8, side: 10, top: 26 });

  const barBox = (id: string): Box | undefined => {
    const box = boxes.get(id);

    return box && !containers.has(id) ? { h: BAR_PX, w: box.w, x: box.x, y: box.y + LABEL_PX } : box;
  };

  return {
    axis: { kind: "timeline" as const, now: Math.min(now, t1), pxPerMs, t0, t1 },
    edges: edges.map((edge) => {
      const from = barBox(edge.source);
      const to = barBox(edge.target);

      if (!from || !to) {
        return edge;
      }
      const x0 = from.x + from.w;
      const y0 = from.y + from.h / 2;
      const x1 = to.x;
      const y1 = to.y + to.h / 2;

      if (Math.abs(y1 - y0) < 1) {
        return withSections(edge, [{ endPoint: { x: Math.max(x0 + 1, x1), y: y1 }, id: `${edge.id}-t`, startPoint: { x: x0, y: y0 } }]);
      }
      if (x1 - x0 < CHAIN_GAP_PX) {
        const x = Math.max(x0, x1) + 1.5;
        const down = y1 > y0;

        return withSections(edge, [
          { endPoint: { x, y: down ? to.y - 1 : to.y + to.h + 1 }, id: `${edge.id}-t`, startPoint: { x, y: down ? from.y + from.h : from.y } },
        ]);
      }

      return withSections(edge, [orthoSection(`${edge.id}-t`, from, to)]);
    }),
    nodes: applyBoxes(nodes, boxes, (node, box) => {
      if (containers.has(node.id)) {
        return { type: "timeband", zIndex: -1 };
      }
      const timing = timings.get(node.id);

      return {
        data: {
          ...node.data,
          height: box.h,
          isCritical: critical.has(node.id),
          segments: timing?.segments?.map((segment) => ({
            state: segment.state ?? timing.state,
            w: Math.max(2, xOf(segment.end) - xOf(segment.start)),
            x: xOf(segment.start) - box.x,
          })),
          timing,
          waiting: timing === undefined,
          width: box.w,
        },
        type: "timebar",
      };
    }),
  };
};

/**
 * Elastic layout order: an ELK partition per top-level node so layers follow time, not just the
 * edges. Timed nodes are ranked by start time; an untimed node (a condition gate, an asset with no
 * event on the chain) goes right before its earliest ranked output, or else right after its
 * latest ranked input. Ids that aren't top-level (e.g. a task inside the open Dag) count as `container`.
 */
export const computeTimePartitions = ({
  container,
  edges,
  ids,
  times,
}: {
  container?: string;
  edges: Array<{ source_id: string; target_id: string }>;
  ids: Array<string>;
  times: Map<string, number>;
}) => {
  const top = new Set(ids);
  const resolve = (id: string) => (top.has(id) ? id : container);
  const distinct = [...new Set(ids.flatMap((id) => (times.has(id) ? [times.get(id) ?? 0] : [])))].sort((a, b) => a - b);

  if (distinct.length < 2) {
    return undefined;
  }
  const partitions = new Map<string, number>();

  ids.forEach((id) => {
    const time = times.get(id);

    if (time !== undefined) {
      partitions.set(id, (distinct.indexOf(time) + 1) * 2);
    }
  });
  const links = edges.flatMap((edge) => {
    const source = resolve(edge.source_id);
    const target = resolve(edge.target_id);

    return source === undefined || target === undefined || source === target ? [] : [{ source, target }];
  });
  const untimed = ids.filter((id) => !times.has(id));
  const passes = untimed.length + 1;

  // before the earliest ranked output first (a gate sits right before its Dag)...
  for (let pass = 0; pass < passes; pass += 1) {
    untimed.forEach((id) => {
      const ranked = links
        .filter((link) => link.source === id)
        .map((link) => partitions.get(link.target))
        .filter((rank): rank is number => rank !== undefined);

      if (ranked.length) {
        partitions.set(id, Math.max(0, Math.min(...ranked) - 1));
      }
    });
  }
  // ...then right after the latest ranked input for what feeds nothing ranked
  for (let pass = 0; pass < passes; pass += 1) {
    untimed
      .filter((id) => !links.some((link) => link.source === id && times.has(link.target)))
      .forEach((id) => {
        if (links.some((link) => link.source === id && partitions.has(link.target))) {
          return;
        }
        const ranked = links
          .filter((link) => link.target === id)
          .map((link) => partitions.get(link.source))
          .filter((rank): rank is number => rank !== undefined);

        if (ranked.length) {
          partitions.set(id, Math.max(...ranked) + 1);
        }
      });
  }

  return Object.fromEntries(ids.map((id) => [id, partitions.get(id) ?? 0]));
};

/** Longest non-decreasing subsequence of the defined times; every other entry becomes undefined. */
const keepTimeOrdered = (times: Array<number | undefined>) => {
  const defined = times.flatMap((time, index) => (time === undefined ? [] : [{ index, time }]));
  const length = defined.map(() => 1);
  const previous = defined.map(() => -1);

  defined.forEach((item, current) => {
    for (let before = 0; before < current; before += 1) {
      if ((defined[before]?.time ?? Infinity) <= item.time && (length[before] ?? 0) + 1 > (length[current] ?? 0)) {
        length[current] = (length[before] ?? 0) + 1;
        previous[current] = before;
      }
    }
  });
  const kept = new Set<number>();
  let cursor = length.indexOf(Math.max(0, ...length));

  while (cursor >= 0) {
    kept.add(defined[cursor]?.index ?? -1);
    cursor = previous[cursor] ?? -1;
  }

  return times.map((time, index) => (kept.has(index) ? time : undefined));
};

export const applyTimeMode = ({
  direction = "RIGHT",
  edges,
  mode,
  nodes,
  now = Date.now(),
  passes,
  timings,
}: {
  direction?: FlowDirection;
  edges: Array<AnyEdge>;
  mode: GraphTimeMode;
  nodes: Array<AnyNode>;
  now?: number;
  passes?: Map<string, Array<LoopPass>>;
  timings: Map<string, NodeTiming>;
}): { axis?: TimeAxis; edges: Array<AnyEdge>; nodes: Array<AnyNode> } => {
  if (mode === "graph" || nodes.length === 0) {
    return { edges, nodes };
  }

  return mode === "elastic" ? elastic(nodes, edges, timings, passes, direction) : timeline(nodes, edges, timings, now);
};
