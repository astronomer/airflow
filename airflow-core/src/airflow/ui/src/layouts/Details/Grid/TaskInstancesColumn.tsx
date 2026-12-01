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
import type { MouseEvent } from "react";

import { Box, type BoxProps, Flex } from "@chakra-ui/react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { Link as RouterLink, useParams, useSearchParams } from "react-router-dom";

import type { GridRunsResponse, GridTISummaries } from "openapi/requests";
import type { LightGridTaskInstanceSummary, TaskInstanceResponse } from "openapi/requests/types.gen";

import { StateIcon } from "src/components/StateIcon";
import TaskInstanceTooltip from "src/components/TaskInstanceTooltip";
import { VersionIndicatorOptions } from "src/constants/showVersionIndicatorOptions";
import type { GridCell } from "src/context/gridSelection";

import { GridTI } from "./GridTI";
import { DagVersionIndicator } from "./VersionIndicator";
import { ROW_HEIGHT } from "./constants";
import { getCellKey } from "./useGridSelection";
import type { GridTask } from "./utils";

type Props = {
  readonly mappedCells?: Map<string, TaskInstanceResponse>;
  readonly nodes: Array<GridTask>;
  readonly onCellClick?: (event: MouseEvent<HTMLAnchorElement>, cell: GridCell) => void;
  readonly run: GridRunsResponse;
  // Keys of the selected cells and of the cells inside the selected groups.
  readonly selectedCellKeys?: ReadonlySet<string>;
  readonly showVersionIndicatorMode?: VersionIndicatorOptions;
  readonly tiSummaries?: GridTISummaries;
  readonly virtualItems?: Array<VirtualItem>;
};

type CellBorderProps = Pick<BoxProps, "borderBottomWidth" | "borderColor" | "borderTopWidth">;

const taskInstanceCellBorderProps = (hideRowBorders: boolean, rowIndex: number): CellBorderProps =>
  hideRowBorders
    ? { borderBottomWidth: 0, borderTopWidth: 0 }
    : {
        borderBottomWidth: 1,
        borderColor: "border",
        borderTopWidth: rowIndex === 0 ? 1 : 0,
      };

export const TaskInstancesColumn = ({
  mappedCells,
  nodes,
  onCellClick,
  run,
  selectedCellKeys,
  showVersionIndicatorMode,
  tiSummaries,
  virtualItems,
}: Props) => {
  const { dagId = "", mapIndex: selectedMapIndex, runId, taskId: selectedTaskId } = useParams();
  const [searchParams] = useSearchParams();
  const isSelected = runId === run.run_id;

  const itemsToRender =
    virtualItems ?? nodes.map((_, index) => ({ index, size: ROW_HEIGHT, start: index * ROW_HEIGHT }));

  const taskInstances = tiSummaries?.task_instances ?? [];
  const taskInstanceMap = new Map<string, LightGridTaskInstanceSummary>();

  for (const ti of taskInstances) {
    taskInstanceMap.set(ti.task_id, ti);
  }

  const versionNumbers = new Set(
    taskInstances.map((ti) => ti.dag_version_number).filter((vn) => vn !== null && vn !== undefined),
  );
  const hasMixedVersions = versionNumbers.size > 1;

  const hideRowBorders = isSelected;

  return (
    <Box
      bg={isSelected ? "brand.emphasized" : undefined}
      data-run-id={run.run_id}
      data-selected={isSelected}
      position="relative"
      transition="background-color 0.2s"
      width="18px"
    >
      {itemsToRender.map((virtualItem, idx) => {
        const node = nodes[virtualItem.index];

        if (!node) {
          return undefined;
        }

        if (node.mapParent !== undefined) {
          const mapped = node.isPager ? undefined : mappedCells?.get(`${run.run_id}|${node.mapParent}|${node.mapIndex}`);
          const isSelectedMapRow =
            !node.isPager && node.mapParent === selectedTaskId && String(node.mapIndex) === selectedMapIndex;

          return (
            <Box
              {...taskInstanceCellBorderProps(hideRowBorders, virtualItem.index)}
              // the selected map index row's band runs through every run column (the crosshair)
              bg={isSelectedMapRow ? "brand.emphasized" : undefined}
              height={`${ROW_HEIGHT}px`}
              key={`${node.id}-${run.run_id}`}
              left={0}
              position="absolute"
              top={0}
              transform={`translateY(${virtualItem.start}px)`}
              width="18px"
            >
              {mapped ? (
                <TaskInstanceTooltip openDelay={500} positioning={{ placement: "bottom" }} taskInstance={mapped}>
                  <RouterLink
                    replace
                    to={{
                      pathname: `/dags/${dagId}/runs/${run.run_id}/tasks/${node.mapParent}/mapped/${node.mapIndex}`,
                      search: searchParams.toString(),
                    }}
                  >
                    <Flex
                      alignItems="center"
                      bg={`${mapped.state ?? "none"}.solid`}
                      borderRadius={4}
                      color={`${mapped.state ?? "none"}.contrast`}
                      height="14px"
                      justifyContent="center"
                      mt="3px"
                      mx="2px"
                      outline={
                        isSelected && node.mapParent === selectedTaskId && String(node.mapIndex) === selectedMapIndex
                          ? "2px solid"
                          : undefined
                      }
                      outlineColor="blue.solid"
                      outlineOffset="1px"
                      width="14px"
                    >
                      <StateIcon size={10} state={mapped.state} />
                    </Flex>
                  </RouterLink>
                </TaskInstanceTooltip>
              ) : undefined}
            </Box>
          );
        }

        const taskInstance = taskInstanceMap.get(node.id);

        if (!taskInstance) {
          return (
            <Box
              {...taskInstanceCellBorderProps(hideRowBorders, virtualItem.index)}
              height={`${ROW_HEIGHT}px`}
              key={`${node.id}-${run.run_id}`}
              left={0}
              position="absolute"
              top={0}
              transform={`translateY(${virtualItem.start}px)`}
              width="18px"
            />
          );
        }

        let hasVersionChangeFlag = false;

        if (
          hasMixedVersions &&
          (showVersionIndicatorMode === VersionIndicatorOptions.DAG_VERSION ||
            showVersionIndicatorMode === VersionIndicatorOptions.ALL) &&
          idx > 0
        ) {
          const prevVirtualItem = itemsToRender[idx - 1];
          const prevNode = prevVirtualItem ? nodes[prevVirtualItem.index] : undefined;
          const prevTaskInstance = prevNode ? taskInstanceMap.get(prevNode.id) : undefined;

          hasVersionChangeFlag = Boolean(
            prevTaskInstance && prevTaskInstance.dag_version_number !== taskInstance.dag_version_number,
          );
        }

        return (
          <Box
            {...taskInstanceCellBorderProps(hideRowBorders, virtualItem.index)}
            height={`${ROW_HEIGHT}px`}
            key={node.id}
            left={0}
            position="absolute"
            top={0}
            transform={`translateY(${virtualItem.start}px)`}
          >
            {hasVersionChangeFlag && (
              <DagVersionIndicator
                dagVersionNumber={taskInstance.dag_version_number ?? undefined}
                orientation="horizontal"
              />
            )}
            <GridTI
              dagId={dagId}
              hasNote={taskInstance.has_note ?? false}
              instance={taskInstance}
              isExpanded={(node.isGroup === true && node.isOpen === true) || node.isMappedOpen === true}
              isGroup={node.isGroup}
              isMapped={node.is_mapped}
              isMultiSelected={
                selectedCellKeys === undefined || selectedCellKeys.size === 0
                  ? undefined
                  : selectedCellKeys.has(getCellKey(run.run_id, node.id))
              }
              label={node.label}
              loopMaxIterations={node.loop_max_iterations}
              onClick={(event) => onCellClick?.(event, { runId: run.run_id, taskId: node.id })}
              runId={run.run_id}
              taskId={node.id}
            />
          </Box>
        );
      })}
    </Box>
  );
};
