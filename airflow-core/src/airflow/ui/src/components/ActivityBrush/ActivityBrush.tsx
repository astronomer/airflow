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
import { Box } from "@chakra-ui/react";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

/**
 * A generic activity strip with a draggable range. The caller decides what the bars are
 * (Dag runs, task instances, asset events, ...) by mapping them to ActivityItems.
 */
export type ActivityItem = {
  readonly id: string;
  /** Marker drawn above the bar, e.g. a backfill or manual run. */
  readonly marker?: boolean;
  /** Position used when spacing is "slot" (e.g. partition date); falls back to time. */
  readonly slotTime?: number;
  readonly state?: string | null;
  /** Position used when spacing is "index" or "time". */
  readonly time: number;
  /** Bar height, relative to the largest value. */
  readonly value: number;
};

/** "index": equal columns in time order. "time": linear time. "slot": one column per expected slot. */
export type ActivitySpacing = "index" | "slot" | "time";
export type ActivityRange = [number, number];

type Props = {
  readonly formatTime?: (time: number) => string;
  readonly height?: number;
  readonly items: Array<ActivityItem>;
  readonly mini?: boolean;
  readonly minRange?: number;
  /** Slot positions with no item; drawn hatched when spacing is "slot". */
  readonly missingSlots?: Array<number>;
  readonly onRangeChange?: (range: ActivityRange) => void;
  readonly onRangeCommit?: (range: ActivityRange) => void;
  readonly range?: ActivityRange;
  readonly slotSize?: number;
  readonly spacing?: ActivitySpacing;
};

const stateColor = (state?: string | null) => `var(--chakra-colors-${state ?? "none"}-solid)`;

type Mapper = { inv: (x: number) => number; slot: number; x: (t: number) => number };

const posOf = (item: ActivityItem, spacing: ActivitySpacing) =>
  spacing === "slot" ? (item.slotTime ?? item.time) : item.time;

const buildMapper = (
  items: Array<ActivityItem>,
  spacing: ActivitySpacing,
  width: number,
  slotSize: number,
): Mapper => {
  const times = items.map((item) => posOf(item, spacing)).sort((a, b) => a - b);

  if (times.length === 0) {
    return { inv: () => 0, slot: width, x: () => 0 };
  }
  if (spacing !== "index") {
    const lo = (times[0] ?? 0) - slotSize / 2;
    const hi = (times.at(-1) ?? 0) + slotSize / 2;
    const span = Math.max(1, hi - lo);

    return {
      inv: (x) => lo + (x / width) * span,
      slot: (slotSize / span) * width,
      x: (t) => ((t - lo) / span) * width,
    };
  }
  // index: piecewise-linear between consecutive items so a time range still maps to a pixel range
  const step = width / times.length;
  const xs = times.map((_, index) => (index + 0.5) * step);
  const last = times.length - 1;
  const at = (index: number) => times[index] ?? 0;
  const xAt = (index: number) => xs[index] ?? 0;

  return {
    inv: (x) => {
      if (x <= xAt(0)) {
        return at(0) - ((xAt(0) - x) / step) * slotSize;
      }
      if (x >= xAt(last)) {
        return at(last) + ((x - xAt(last)) / step) * slotSize;
      }
      const index = Math.floor(x / step - 0.5);

      return at(index) + ((x - xAt(index)) / step) * (at(index + 1) - at(index));
    },
    slot: step,
    x: (t) => {
      if (t <= at(0)) {
        return Math.max(0, xAt(0) - ((at(0) - t) / slotSize) * step);
      }
      if (t >= at(last)) {
        return Math.min(width, xAt(last) + ((t - at(last)) / slotSize) * step);
      }
      let lo = 0;
      let hi = last;

      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);

        if (at(mid) <= t) {
          lo = mid;
        } else {
          hi = mid;
        }
      }

      return xAt(lo) + ((t - at(lo)) / Math.max(1, at(hi) - at(lo))) * step;
    },
  };
};

export const ActivityBrush = ({
  formatTime = (time) => new Date(time).toLocaleString(),
  height = 120,
  items,
  mini = false,
  minRange,
  missingSlots = [],
  onRangeChange,
  onRangeCommit,
  range,
  slotSize = 3_600_000,
  spacing = "index",
}: Props) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(mini ? 120 : 600);
  const drag = useRef<{ kind: "l" | "move" | "r"; startX: number; x0: number; x1: number } | undefined>(
    undefined,
  );
  const [liveRange, setLiveRange] = useState<ActivityRange | undefined>(range);

  useEffect(() => setLiveRange(range), [range]);

  useEffect(() => {
    const element = containerRef.current;

    if (!element || mini) {
      return undefined;
    }
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 600));

    observer.observe(element);

    return () => observer.disconnect();
  }, [mini]);

  const pad = mini ? 2 : 12;
  const innerWidth = Math.max(40, width - pad * 2);
  const mapper = useMemo(
    () => buildMapper(items, spacing, innerWidth, slotSize),
    [items, spacing, innerWidth, slotSize],
  );
  const maxValue = Math.max(1, ...items.map((item) => item.value));
  const base = mini ? height - 1 : height - 28;
  const barArea = mini ? height - 4 : height - 62;
  const minBar = mini ? 3 : 8;
  const barWidth = Math.max(1, Math.min(10, mapper.slot * 0.6));
  const toX = (time: number) => pad + mapper.x(time);
  const current = liveRange;
  const inRange = (item: ActivityItem) =>
    current === undefined || (posOf(item, spacing) >= current[0] && posOf(item, spacing) <= current[1]);
  const x0 = current ? toX(current[0]) : pad;
  const x1 = current ? toX(current[1]) : pad + innerWidth;
  const selectedCount = items.filter(inRange).length;
  const minSpan = minRange ?? slotSize;

  const localX = (event: ReactPointerEvent) => {
    const rect = event.currentTarget.getBoundingClientRect();

    return ((event.clientX - rect.left) / rect.width) * width;
  };

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (mini || !onRangeChange) {
      return;
    }
    const x = localX(event);
    let kind: "l" | "move" | "r" = "move";

    if (Math.abs(x - x0) < 10) {
      kind = "l";
    } else if (Math.abs(x - x1) < 10) {
      kind = "r";
    } else if (x < x0 || x > x1) {
      const time = mapper.inv(x - pad);

      setLiveRange([time, time + minSpan]);
      kind = "r";
    }
    drag.current = { kind, startX: x, x0, x1 };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const state = drag.current;

    if (!state || !liveRange) {
      return;
    }
    const x = Math.max(pad, Math.min(width - pad, localX(event)));
    let next: ActivityRange;

    if (state.kind === "l") {
      next = [Math.min(mapper.inv(x - pad), liveRange[1] - minSpan), liveRange[1]];
    } else if (state.kind === "r") {
      next = [liveRange[0], Math.max(mapper.inv(x - pad), liveRange[0] + minSpan)];
    } else {
      const span = state.x1 - state.x0;
      const left = Math.max(0, Math.min(innerWidth - span, state.x0 - pad + x - state.startX));

      next = [mapper.inv(left), mapper.inv(left + span)];
    }
    setLiveRange(next);
    onRangeChange?.(next);
  };

  const onPointerUp = () => {
    if (drag.current && liveRange) {
      onRangeCommit?.(liveRange);
    }
    drag.current = undefined;
  };

  return (
    <Box ref={containerRef} width={mini ? `${width}px` : "100%"}>
      <svg
        height={height}
        onPointerCancel={onPointerUp}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        style={{ cursor: mini ? undefined : "crosshair", display: "block", touchAction: "none", userSelect: "none" }}
        viewBox={`0 0 ${width} ${height}`}
        width={width}
      >
        <defs>
          <pattern height="5" id="activity-hatch" patternTransform="rotate(45)" patternUnits="userSpaceOnUse" width="5">
            <rect fill="var(--chakra-colors-fg-muted)" height="5" opacity={0.5} width="2" />
          </pattern>
        </defs>
        {spacing === "slot"
          ? missingSlots.map((slot) => (
              <rect
                fill="url(#activity-hatch)"
                height={barArea}
                key={slot}
                width={mapper.slot}
                x={toX(slot) - mapper.slot / 2}
                y={base - barArea}
              />
            ))
          : undefined}
        {items.map((item) => {
          const barHeight = minBar + (barArea - minBar) * (item.value / maxValue);
          const cx = toX(posOf(item, spacing));

          return (
            <g key={item.id}>
              <rect
                fill={inRange(item) ? stateColor(item.state) : "var(--chakra-colors-border-emphasized)"}
                height={barHeight}
                rx={Math.min(2, barWidth / 3)}
                width={barWidth}
                x={cx - barWidth / 2}
                y={base - barHeight}
              />
              {item.marker && !mini ? (
                <circle cx={cx} cy={base - barHeight - 5} fill="var(--chakra-colors-purple-solid)" r={2.6} />
              ) : undefined}
            </g>
          );
        })}
        {current === undefined ? undefined : mini ? (
          <rect
            fill="none"
            height={height - 1}
            rx={2}
            stroke="var(--chakra-colors-blue-solid)"
            strokeWidth={1.2}
            width={Math.max(2, x1 - x0)}
            x={x0}
            y={0.5}
          />
        ) : (
          <>
            <rect
              fill="var(--chakra-colors-blue-subtle)"
              fillOpacity={0.5}
              height={base - 26 + 2}
              rx={3}
              stroke="var(--chakra-colors-blue-solid)"
              width={Math.max(1, x1 - x0)}
              x={x0}
              y={26}
            />
            {[x0, x1].map((handleX) => (
              <rect
                fill="var(--chakra-colors-bg)"
                height={24}
                key={handleX}
                rx={4}
                stroke="var(--chakra-colors-fg)"
                strokeWidth={1.5}
                width={8}
                x={handleX - 4}
                y={(base + 26) / 2 - 12}
              />
            ))}
            <text fill="var(--chakra-colors-fg)" fontSize={11} textAnchor={x1 - x0 < 240 ? "end" : "start"} x={x1 - x0 < 240 ? x0 - 6 : x0 + 6} y={18}>
              {formatTime(current[0])}
            </text>
            <text fill="var(--chakra-colors-fg)" fontSize={11} textAnchor={x1 - x0 < 240 ? "start" : "end"} x={x1 - x0 < 240 ? x1 + 6 : x1 - 6} y={18}>
              {formatTime(current[1])}
            </text>
            <rect fill="var(--chakra-colors-bg-muted)" height={16} rx={3} width={Math.max(1, x1 - x0)} x={x0} y={base + 4} />
            <text
              fill="var(--chakra-colors-fg)"
              fontSize={11}
              textAnchor="middle"
              x={Math.min(Math.max((x0 + x1) / 2, pad + 40), width - 40)}
              y={base + 15.5}
            >
              {selectedCount}
            </text>
          </>
        )}
      </svg>
    </Box>
  );
};
