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
import { useEffect, useRef, useState } from "react";

type AnyNode = Node;
type AnyEdge = Edge;
type Point = { x: number; y: number };
type Section = { bendPoints?: Array<Point>; endPoint: Point; id: string; startPoint: Point };

const DURATION_MS = 450;
const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const mixPoint = (a: Point, b: Point, t: number) => ({ x: mix(a.x, b.x, t), y: mix(a.y, b.y, t) });
const sectionsOf = (edge: AnyEdge) => (edge.data?.rest as { sections?: Array<Section> } | undefined)?.sections;

const interpolate = (from: { edges: Array<AnyEdge>; nodes: Array<AnyNode> }, to: { edges: Array<AnyEdge>; nodes: Array<AnyNode> }, t: number) => {
  const fromNodes = new Map(from.nodes.map((node) => [node.id, node]));
  const fromEdges = new Map(from.edges.map((edge) => [edge.id, edge]));

  return {
    edges: to.edges.map((edge) => {
      const before = fromEdges.get(edge.id);
      const a = before ? sectionsOf(before) : undefined;
      const b = sectionsOf(edge);

      // Points only blend when both routes have the same shape; otherwise show the new route.
      if (!a || !b || a.length !== b.length || a.some((section, index) => (section.bendPoints?.length ?? 0) !== (b[index]?.bendPoints?.length ?? 0))) {
        return edge;
      }

      return {
        ...edge,
        data: {
          ...edge.data,
          rest: {
            ...(edge.data?.rest as Record<string, unknown>),
            sections: b.map((section, index) => {
              const start = a[index] ?? section;

              return {
                ...section,
                bendPoints: section.bendPoints?.map((point, pointIndex) => mixPoint(start.bendPoints?.[pointIndex] ?? point, point, t)),
                endPoint: mixPoint(start.endPoint, section.endPoint, t),
                startPoint: mixPoint(start.startPoint, section.startPoint, t),
              };
            }),
          },
        },
      };
    }),
    nodes: to.nodes.map((node) => {
      const before = fromNodes.get(node.id);

      if (!before) {
        return node;
      }
      const width = mix(Number(before.data.width ?? before.width ?? 0), Number(node.data.width ?? node.width ?? 0), t);
      const height = mix(Number(before.data.height ?? before.height ?? 0), Number(node.data.height ?? node.height ?? 0), t);

      return {
        ...node,
        data: { ...node.data, height, width },
        height,
        position: mixPoint(before.position, node.position, t),
        width,
      };
    }),
  };
};

/**
 * Glide between two layouts of the same graph (e.g. Graph ⇄ Elastic) instead of jumping.
 * Only a change of `animateKey` animates; ordinary data updates render straight through.
 */
export const useAnimatedGraph = <N extends AnyNode, E extends AnyEdge>(
  target: { edges: Array<E>; nodes: Array<N> },
  animateKey: string,
) => {
  const [, setTick] = useState(0);
  const shownRef = useRef(target);
  const keyRef = useRef(animateKey);
  const animationRef = useRef<{ from: { edges: Array<E>; nodes: Array<N> }; start: number } | undefined>(undefined);

  // Catch the change during render so the first frame of the new layout is already the blend.
  if (keyRef.current !== animateKey) {
    keyRef.current = animateKey;
    animationRef.current = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches
      ? undefined
      : { from: shownRef.current, start: performance.now() };
  }

  useEffect(() => {
    let frame = 0;
    const step = () => {
      setTick((value) => value + 1);
      if (animationRef.current && performance.now() - animationRef.current.start < DURATION_MS) {
        frame = requestAnimationFrame(step);
      }
    };

    frame = requestAnimationFrame(step);

    return () => cancelAnimationFrame(frame);
  }, [animateKey]);

  const animation = animationRef.current;
  const t = animation ? Math.min(1, (performance.now() - animation.start) / DURATION_MS) : 1;

  if (t >= 1) {
    animationRef.current = undefined;
  }
  const shown =
    t >= 1 || !animation ? target : (interpolate(animation.from, target, ease(t)) as { edges: Array<E>; nodes: Array<N> });

  shownRef.current = shown;

  return shown;
};
