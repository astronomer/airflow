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
import { Box, Flex, Text } from "@chakra-ui/react";
import { Handle, Position, ViewportPortal, type NodeProps } from "@xyflow/react";
import dayjs from "dayjs";

import { useTimezone } from "src/context/timezone";
import { deadlineColor, type RunDeadline } from "src/queries/useRunDeadline";
import { formatDate, getRelativeTime } from "src/utils/datetimeUtils";

import type { NodeTiming, TimeAxis } from "./timeModes";

type TimeBarData = {
  isCritical?: boolean;
  isSelected?: boolean;
  label: string;
  note?: string;
  segments?: Array<{ state?: string | null; w: number; x: number }>;
  timing?: NodeTiming;
  type?: string;
  waiting?: boolean;
  width: number;
};

const DOT_TYPES = new Set(["asset", "asset-alias", "asset-name-ref", "asset-uri-ref"]);

/** A task (or Dag / asset) on the timeline: label above, Gantt-style bar below. */
export const TimeBarNode = ({ data }: NodeProps) => {
  const { isCritical, isSelected, label, note, segments, timing, type, waiting, width } = data as unknown as TimeBarData;
  const state = timing?.state ?? "none";
  const isDot = DOT_TYPES.has(type ?? "");

  return (
    <Box height="34px" position="relative" width={`${width}px`}>
      <Handle position={Position.Left} style={{ opacity: 0, top: 27 }} type="target" />
      <Text
        color={waiting ? "fg.muted" : "fg"}
        fontSize="xs"
        fontStyle={waiting ? "italic" : undefined}
        fontWeight={isCritical || isSelected ? "bold" : "medium"}
        left={isDot ? "12px" : "4px"}
        lineHeight="16px"
        position="absolute"
        top={isDot ? "19px" : 0}
        whiteSpace="nowrap"
      >
        {label}
        {note ? (
          <Text as="span" color="fg.muted" fontWeight="normal">
            {`  ·  ${note}`}
          </Text>
        ) : undefined}
      </Text>
      {isDot ? (
        <Box
          bg={waiting ? "transparent" : `${state}.solid`}
          borderColor={waiting ? "border.emphasized" : `${state}.solid`}
          borderRadius="full"
          borderWidth={2}
          height="10px"
          left={0}
          position="absolute"
          top="22px"
          width="10px"
        />
      ) : segments && segments.length > 0 ? (
        segments.map((segment) => (
          <Box
            bg={`${segment.state ?? state}.solid`}
            borderRadius="4px"
            height="14px"
            key={segment.x}
            left={`${segment.x}px`}
            position="absolute"
            top="20px"
            width={`${segment.w}px`}
          />
        ))
      ) : (
        <Box
          bg={waiting ? "transparent" : `${state}.solid`}
          borderColor={isSelected ? "blue.solid" : waiting ? "border.emphasized" : isCritical ? "blue.solid" : "transparent"}
          borderRadius="4px"
          borderStyle={waiting ? "dashed" : "solid"}
          borderWidth={waiting || isCritical || isSelected ? 2 : 0}
          height="14px"
          left={0}
          position="absolute"
          top="20px"
          width="100%"
        />
      )}
      <Handle position={Position.Right} style={{ opacity: 0, top: 27 }} type="source" />
    </Box>
  );
};

/** A task group (or loop) on the timeline: a band behind its children. */
export const TimeBandNode = ({ data }: NodeProps) => {
  const { height, isLoop, label, width } = data as unknown as { height: number; isLoop?: boolean; label: string; width: number };

  return (
    <Box
      bg={isLoop ? "purple.subtle" : "color-mix(in srgb, cornflowerblue 18%, var(--chakra-colors-bg))"}
      borderColor={isLoop ? "purple.solid" : "border.emphasized"}
      borderRadius="5px"
      borderStyle={isLoop ? "dashed" : "solid"}
      borderWidth={1}
      height={`${height}px`}
      px={2}
      width={`${width}px`}
    >
      <Text fontSize="xs" fontWeight="bold">
        {label}
      </Text>
    </Box>
  );
};

/**
 * Where a time falls on the elastic axis: interpolated between the two labeled columns around it.
 * Past the last column it sits a fixed step beyond, since the axis has no scale there.
 */
export const PAST_END_PX = 40;
export const elasticPosition = (columns: Array<{ label: number; x: number }>, end: number, time: number) => {
  const first = columns[0];
  const last = columns.at(-1);

  if (first === undefined || last === undefined) {
    return undefined;
  }
  if (time <= first.label) {
    return first.x;
  }
  if (time >= last.label) {
    return end + (end < first.x ? -PAST_END_PX : PAST_END_PX);
  }
  const after = columns.findIndex((column) => column.label >= time);
  const right = columns[after];
  const left = columns[after - 1];

  if (right === undefined || left === undefined) {
    return right?.x;
  }

  return left.x + ((right.x - left.x) * (time - left.label)) / Math.max(1, right.label - left.label);
};

const DeadlineMark = ({ deadline, length, vertical, x }: { deadline: RunDeadline; length: number; vertical?: boolean; x: number }) => {
  const color = deadlineColor(deadline.status);
  const label =
    deadline.status === "missed"
      ? "Deadline missed"
      : deadline.status === "met"
        ? "Deadline met"
        : `Deadline ${getRelativeTime(new Date(deadline.time).toISOString())}`;

  return vertical ? (
    <Flex left={0} pointerEvents="none" position="absolute" top={0} transform={`translate(-150px, ${x}px)`}>
      <Text color={color} fontSize="xs" fontWeight="bold" textAlign="end" title={deadline.name} whiteSpace="nowrap" width="110px">
        {label}
      </Text>
      <Box borderColor={color} borderStyle={deadline.status === "missed" || deadline.status === "close" ? "solid" : "dashed"} borderTopWidth={2} ml={2} width={`${length + 150}px`} />
    </Flex>
  ) : (
    <Box left={0} pointerEvents="none" position="absolute" top={0} transform={`translate(${x}px, -60px)`}>
      <Text color={color} fontSize="xs" fontWeight="bold" title={deadline.name} whiteSpace="nowrap">
        {label}
      </Text>
      <Box borderColor={color} borderLeftWidth={2} borderStyle={deadline.status === "missed" || deadline.status === "close" ? "solid" : "dashed"} height={`${length + 60}px`} />
    </Box>
  );
};

/** Time ticks (timeline) or column start times (elastic), drawn in flow coordinates. */
export const TimeAxisOverlay = ({
  axis,
  deadline,
  height,
}: {
  axis?: TimeAxis;
  deadline?: RunDeadline;
  height: number;
}) => {
  const { selectedTimezone } = useTimezone();

  if (axis === undefined) {
    return undefined;
  }
  const deadlineX =
    axis.kind === "elastic" && deadline !== undefined ? elasticPosition(axis.columns, axis.end, deadline.time) : undefined;
  const deadlineMark =
    deadline !== undefined && deadlineX !== undefined ? (
      <DeadlineMark deadline={deadline} length={height} vertical={axis.kind === "elastic" && axis.vertical} x={deadlineX} />
    ) : undefined;

  if (axis.kind === "elastic" && axis.vertical) {
    // Top-to-bottom / bottom-to-top: time runs down the Y axis; labels sit left of each row.
    return (
      <ViewportPortal>
        {axis.columns.map((column, index) => (
          <Flex
            alignItems="center"
            gap={2}
            key={column.x}
            left={0}
            pointerEvents="none"
            position="absolute"
            top={0}
            transform={`translate(-150px, ${column.x}px)`}
          >
            <Box textAlign="end" width="110px">
              <Text fontSize="sm" fontWeight="bold" whiteSpace="nowrap">
                {column.label ? formatDate(column.label, selectedTimezone, "HH:mm:ss") : ""}
              </Text>
              {index > 0 && column.wait > 0 ? (
                <Text color="fg.muted" fontSize="xs" whiteSpace="nowrap">
                  +{Math.floor(column.wait / 60_000)}m {Math.round(column.wait / 1000) % 60}s
                </Text>
              ) : undefined}
            </Box>
            <Box borderColor="border.emphasized" borderStyle="dashed" borderTopWidth={1} width={`${height + 150}px`} />
          </Flex>
        ))}
        {deadlineMark}
      </ViewportPortal>
    );
  }
  if (axis.kind === "elastic") {
    return (
      <ViewportPortal>
        {axis.columns.map((column, index) => (
          <Box key={column.x} left={0} pointerEvents="none" position="absolute" top={0} transform={`translate(${column.x}px, -44px)`}>
            <Text fontSize="sm" fontWeight="bold" whiteSpace="nowrap">
              {column.label ? formatDate(column.label, selectedTimezone, "HH:mm:ss") : ""}
            </Text>
            {index > 0 && column.wait > 0 ? (
              <Text color="fg.muted" fontSize="xs" whiteSpace="nowrap">
                +{Math.floor(column.wait / 60_000)}m {Math.round(column.wait / 1000) % 60}s
              </Text>
            ) : undefined}
            <Box borderColor="border.emphasized" borderLeftWidth={1} borderStyle="dashed" height={`${height + 44}px`} />
          </Box>
        ))}
        {deadlineMark}
      </ViewportPortal>
    );
  }
  const span = axis.t1 - axis.t0;
  const steps = [1, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21_600].map((seconds) => seconds * 1000);
  const step = steps.find((candidate) => (candidate * axis.pxPerMs) >= 110) ?? span;
  // align ticks to whole minutes / hours in the user's timezone, not UTC
  const offsetMs = dayjs(axis.t0).tz(selectedTimezone).utcOffset() * 60_000;
  const first = Math.ceil((axis.t0 + offsetMs) / step) * step - offsetMs;
  const ticks: Array<number> = [];

  for (let time = first; time <= axis.t1; time += step) {
    ticks.push(time);
  }

  return (
    <ViewportPortal>
      {ticks.map((time) => (
        <Box key={time} left={0} pointerEvents="none" position="absolute" top={0} transform={`translate(${(time - axis.t0) * axis.pxPerMs}px, -30px)`}>
          <Text color="fg.muted" fontSize="xs" transform="translateX(-50%)" whiteSpace="nowrap">
            {formatDate(time, selectedTimezone, step >= 60_000 ? "HH:mm" : "HH:mm:ss")}
          </Text>
          <Box borderColor="border" borderLeftWidth={1} height={`${height + 30}px`} />
        </Box>
      ))}
      {axis.now === undefined ? undefined : (
        <Box left={0} pointerEvents="none" position="absolute" top={0} transform={`translate(${(axis.now - axis.t0) * axis.pxPerMs}px, -30px)`}>
          <Text color="red.solid" fontSize="xs" fontWeight="bold" whiteSpace="nowrap">
            now
          </Text>
          <Box borderColor="red.solid" borderLeftWidth={2} borderStyle="dashed" height={`${height + 30}px`} />
        </Box>
      )}
    </ViewportPortal>
  );
};
