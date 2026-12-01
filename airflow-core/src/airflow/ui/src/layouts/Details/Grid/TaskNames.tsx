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

import { Box, chakra, Flex, Link } from "@chakra-ui/react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { useTranslation } from "react-i18next";
import { FiChevronUp } from "react-icons/fi";
import { Link as RouterLink, useParams, useSearchParams } from "react-router-dom";

import type { GridTISummaries } from "openapi/requests";

import { TaskName } from "src/components/TaskName";

import { useGroups } from "src/context/groups";
import { MAPPED_PAGE_SIZE, useMappedExpansion } from "src/hooks/useMappedExpansion";
import { setExecutionCoordinates, stripExecutionParams } from "src/utils/executionParams";

import { ROW_HEIGHT } from "./constants";
import type { GridTask } from "./utils";

type Props = {
  /** Run to open a mapped child in when no run is selected (the newest run in the grid). */
  readonly defaultRunId?: string;
  readonly depth?: number;
  readonly nodes: Array<GridTask>;
  readonly onRowClick?: () => void;
  readonly tiSummaries?: GridTISummaries;
  readonly virtualItems?: Array<VirtualItem>;
};

const indent = (depth: number) => `${depth * 0.75 + 0.5}rem`;

export const TaskNames = ({ defaultRunId, nodes, onRowClick, tiSummaries, virtualItems }: Props) => {
  const { t: translate } = useTranslation("dag");
  const { toggleGroupId } = useGroups();
  const { dagId = "", groupId, mapIndex: selectedMapIndex, runId: selectedRunId, taskId } = useParams();
  const [searchParams] = useSearchParams();
  const mappedExpansion = useMappedExpansion();

  const handleToggleGroup = (event: MouseEvent<HTMLSpanElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const groupNodeId = event.currentTarget.dataset.groupId;

    if (groupNodeId !== undefined) {
      toggleGroupId(groupNodeId);
    }
  };

  const onClick = (event: MouseEvent<HTMLSpanElement>) => {
    const groupNodeId = event.currentTarget.dataset.groupId;

    if (groupNodeId === undefined || groupNodeId === "") {
      return;
    }

    const id = groupNodeId;
    const isViewingSameGroup = typeof groupId === "string" && groupId === id;

    if (isViewingSameGroup) {
      toggleGroupId(id);
    }
    onRowClick?.();
  };

  const baseSearchParams = stripExecutionParams(searchParams);
  // A task inside a loop has one row per iteration, so its link needs a coordinate or the API
  // cannot say which one is meant. The grid shows the task once, so point at the newest.
  const searchFor = (nodeId: string) => {
    const summary = tiSummaries?.task_instances.find((ti) => ti.task_id === nodeId);

    return setExecutionCoordinates(
      new URLSearchParams(baseSearchParams),
      summary?.latest_region_id,
      summary?.latest_region_index,
    ).toString();
  };

  // If virtualItems is provided, use virtualization; otherwise render all items
  const itemsToRender =
    virtualItems ?? nodes.map((_, index) => ({ index, size: ROW_HEIGHT, start: index * ROW_HEIGHT }));

  return (
    <>
      {itemsToRender.map((virtualItem) => {
        const node = nodes[virtualItem.index];

        if (!node) {
          return undefined;
        }

        const isSelected =
          node.mapParent === undefined
            ? // an expanded mapped task hands the selection to its selected map index row
              (node.id === taskId && !(node.isMappedOpen && selectedMapIndex !== undefined)) || node.id === groupId
            : !node.isPager && node.mapParent === taskId && String(node.mapIndex) === selectedMapIndex;

        return (
          <Box
            bg={isSelected ? "brand.emphasized" : undefined}
            borderBottomWidth={1}
            borderColor={node.isGroup ? "border.emphasized" : "border"}
            borderTopWidth={virtualItem.index === 0 ? 1 : 0}
            cursor="pointer"
            data-node-id={node.id}
            data-selected={isSelected}
            data-task-id={node.id}
            data-testid={`task-${node.id.replaceAll(".", "-")}`}
            height={`${ROW_HEIGHT}px`}
            id={`task-${node.id.replaceAll(".", "-")}`}
            key={node.id}
            left={0}
            position="absolute"
            right={0}
            top={0}
            transform={`translateY(${virtualItem.start}px)`}
            transition="background-color 0.2s"
          >
            {node.isPager ? (
              <Flex alignItems="center" color="fg.muted" fontSize="xs" gap={2} height="100%" pl={indent(node.depth)}>
                <chakra.button
                  disabled={mappedExpansion.page === 0}
                  onClick={() => mappedExpansion.setPage(mappedExpansion.page - 1)}
                  px={1}
                >
                  ‹
                </chakra.button>
                <span>
                  {mappedExpansion.page * MAPPED_PAGE_SIZE + 1}–
                  {Math.min(node.mapTotal ?? 0, (mappedExpansion.page + 1) * MAPPED_PAGE_SIZE)} of {node.mapTotal ?? "?"}
                </span>
                <chakra.button
                  disabled={(mappedExpansion.page + 1) * MAPPED_PAGE_SIZE >= (node.mapTotal ?? 0)}
                  onClick={() => mappedExpansion.setPage(mappedExpansion.page + 1)}
                  px={1}
                >
                  ›
                </chakra.button>
              </Flex>
            ) : node.mapParent === undefined ? undefined : (
              <Link _hover={{ textDecoration: "none" }} asChild display="inline">
                <RouterLink
                  onClick={onRowClick}
                  replace
                  to={{
                    pathname: `/dags/${dagId}/runs/${selectedRunId ?? defaultRunId ?? ""}/tasks/${node.mapParent}/mapped/${node.mapIndex}`,
                    search: searchParams.toString(),
                  }}
                >
                  <TaskName color="fg.muted" fontSize="sm" fontWeight="normal" label={node.label} paddingLeft={indent(node.depth)} />
                </RouterLink>
              </Link>
            )}
            {node.mapParent === undefined ? node.isGroup ? (
              <Link
                _hover={{ textDecoration: "none" }}
                asChild
                data-testid={node.id}
                display="block"
                width="100%"
              >
                <RouterLink
                  data-group-id={node.id}
                  onClick={onClick}
                  replace
                  style={{ outline: "none" }}
                  to={{
                    pathname: `/dags/${dagId}/tasks/group/${node.id}`,
                    search: searchFor(node.id),
                  }}
                >
                  <Flex alignItems="center" width="100%">
                    <TaskName
                      fontSize="sm"
                      fontWeight="normal"
                      isGroup={true}
                      isLoop={Boolean(node.is_loop)}
                      isMapped={Boolean(node.is_mapped)}
                      label={node.label}
                      paddingLeft={indent(node.depth)}
                      setupTeardownType={node.setup_teardown_type}
                    />
                    <chakra.span
                      _focus={{ outline: "none" }}
                      alignItems="center"
                      aria-label={translate("grid.buttons.toggleGroup")}
                      cursor="pointer"
                      data-group-id={node.id}
                      display="inline-flex"
                      ml={1}
                      onClick={handleToggleGroup}
                      px={1}
                    >
                      <FiChevronUp
                        size={16}
                        style={{
                          transform: `rotate(${node.isOpen ? 0 : 180}deg)`,
                          transition: "transform 0.5s",
                        }}
                      />
                    </chakra.span>
                  </Flex>
                </RouterLink>
              </Link>
            ) : (
              <Link _hover={{ textDecoration: "none" }} asChild data-testid={node.id} display="inline">
                <RouterLink
                  onClick={onRowClick}
                  replace
                  to={{
                    pathname: `/dags/${dagId}/tasks/${node.id}`,
                    search: searchFor(node.id),
                  }}
                >
                  <TaskName
                    display="inline"
                    fontSize="sm"
                    fontWeight="normal"
                    isMapped={Boolean(node.is_mapped)}
                    label={node.label}
                    paddingLeft={indent(node.depth)}
                    setupTeardownType={node.setup_teardown_type}
                  />
                </RouterLink>
              </Link>
            ) : undefined}
            {Boolean(node.is_mapped) && !node.isGroup && node.mapParent === undefined ? (
              <chakra.span
                aria-label="Expand mapped task"
                cursor="pointer"
                display="inline-flex"
                ml={1}
                onClick={(event: MouseEvent<HTMLSpanElement>) => {
                  event.stopPropagation();
                  mappedExpansion.toggle(node.id);
                }}
                px={1}
                verticalAlign="middle"
              >
                <FiChevronUp
                  size={14}
                  style={{ transform: `rotate(${mappedExpansion.isExpanded(node.id) ? 0 : 180}deg)`, transition: "transform 0.3s" }}
                />
              </chakra.span>
            ) : undefined}
          </Box>
        );
      })}
    </>
  );
};
