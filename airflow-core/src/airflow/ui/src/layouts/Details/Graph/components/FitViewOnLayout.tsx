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
import { useEffect } from "react";

import { getNodesBounds, type Rect, useReactFlow } from "@xyflow/react";

// Fits the viewport whenever a new layout is committed. Must live inside
// <ReactFlow> to call useReactFlow(). Using layoutData as the dep means it
// only fires when ELK produces a new layout, not on task-instance updates or
// selection changes (unlike the `fitView` prop, which runs on every re-mount).
export const FitViewOnLayout = ({
  delayMs = 0,
  extraBounds,
  layoutData,
}: {
  /** Wait for a layout animation to settle before fitting (Graph ⇄ Elastic). */
  readonly delayMs?: number;
  /** Something drawn outside the nodes that must stay in view, like a deadline past the last node. */
  readonly extraBounds?: Rect;
  readonly layoutData: object | undefined;
}) => {
  const { fitBounds, fitView, getNodes } = useReactFlow();
  const extraKey = extraBounds ? `${Math.round(extraBounds.x)}:${Math.round(extraBounds.y)}` : "";

  useEffect(() => {
    if (layoutData === undefined) {
      return undefined;
    }
    const fit = () => {
      if (extraBounds === undefined) {
        void fitView({ padding: 0.1 });

        return;
      }
      const nodes = getNodesBounds(getNodes());
      const x = Math.min(nodes.x, extraBounds.x);
      const y = Math.min(nodes.y, extraBounds.y);

      void fitBounds(
        {
          height: Math.max(nodes.y + nodes.height, extraBounds.y + extraBounds.height) - y,
          width: Math.max(nodes.x + nodes.width, extraBounds.x + extraBounds.width) - x,
          x,
          y,
        },
        { padding: 0.1 },
      );
    };

    if (delayMs === 0) {
      fit();

      return undefined;
    }
    // no `duration`: an animated fit throws "selection.transition is not a function" here
    const timer = setTimeout(fit, delayMs);

    return () => clearTimeout(timer);
    // extraKey stands in for extraBounds, a new object every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [delayMs, fitBounds, fitView, getNodes, layoutData, extraKey]);

  return null;
};
