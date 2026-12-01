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
import { Flex, HStack, LinkOverlay, Text } from "@chakra-ui/react";
import type { NodeProps, Node as NodeType } from "@xyflow/react";
import { Link as RouterLink } from "react-router-dom";

import { useDagRunServiceGetDagRuns, useDagServiceGetDag } from "openapi/queries";

import { TogglePause } from "src/components/TogglePause";

import { DagIcon } from "src/assets/DagIcon";
import { useAutoRefresh } from "src/utils";

import { RunTypeIcon } from "src/components/RunTypeIcon";
import { StateBadge } from "src/components/StateBadge";

import { NodeWrapper } from "./NodeWrapper";
import { depStatusStyles } from "./depStatusStyles";
import type { CustomNodeProps } from "./reactflowUtils";

export const DagNode = ({
  data: { depStatus, height, isOpen, isSelected, label, lineage, note, team, width },
}: NodeProps<NodeType<CustomNodeProps, "dag">>) => {
  const refetchInterval = useAutoRefresh({ dagId: label });
  const { data: dag } = useDagServiceGetDag({ dagId: label }, undefined, {
    refetchInterval: (query) => query.state.data?.scheduling_state === "draining" && refetchInterval,
  });
  const { data: unfinishedRuns } = useDagRunServiceGetDagRuns(
    { dagId: label, limit: 1, state: ["queued", "running"] },
    undefined,
    { enabled: dag?.scheduling_state === "active" },
  );

  return (
    <NodeWrapper>
      <Flex
        bg={isOpen ? "bg.muted" : "bg"}
        borderColor={isSelected ? "border.inverted" : "border"}
        borderRadius={5}
        borderWidth={isSelected ? 4 : 2}
        {...depStatusStyles(depStatus, isSelected)}
        cursor="default"
        flexDirection="column"
        height={`${height}px`}
        px={3}
        py={1}
        width={`${width}px`}
      >
        <HStack alignItems="center" justifyContent="space-between">
          <DagIcon />
          <TogglePause
            dagId={dag?.dag_id ?? label}
            disabled={!Boolean(dag)}
            hasUnfinishedRuns={unfinishedRuns === undefined ? undefined : unfinishedRuns.dag_runs.length > 0}
            isPaused={dag?.is_paused}
            schedulingState={dag?.scheduling_state}
            style={{ zIndex: 2 }}
          />
        </HStack>
        <LinkOverlay asChild>
          <RouterLink to={`/dags/${dag?.dag_id ?? label}`}>{dag?.dag_display_name ?? label}</RouterLink>
        </LinkOverlay>
        {lineage?.run?.pruned ? (
          // the chain points at a run that no longer exists (e.g. removed by `airflow db clean`)
          <Text color="fg.muted" fontSize="xs" fontStyle="italic">
            History removed · {lineage.run.runId}
          </Text>
        ) : lineage?.run ? (
          // the run in the chain: its state, its type and a link to it
          <HStack gap={1} overflow="hidden" position="relative" zIndex={1}>
            <StateBadge fontSize="2xs" py={0} state={lineage.run.state ?? null}>
              {lineage.run.state ?? "no status"}
            </StateBadge>
            {lineage.run.runType ? (
              <span title={`${lineage.run.runType.replaceAll("_", " ")} run`}>
                <RunTypeIcon runType={lineage.run.runType} />
              </span>
            ) : undefined}
            <RouterLink
              style={{ fontSize: "12px", overflow: "hidden", textDecoration: "underline", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
              to={`/dags/${dag?.dag_id ?? label}/runs/${lineage.run.runId}`}
            >
              {lineage.run.runId}
            </RouterLink>
          </HStack>
        ) : undefined}
        {lineage?.inferred && !lineage.run?.pruned ? (
          <Text color="fg.muted" fontSize="xs" fontStyle="italic">
            Matched by logical date
          </Text>
        ) : undefined}
        {note ? (
          <Text color="fg.muted" fontSize="xs" fontStyle="italic" overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">
            {note}
          </Text>
        ) : undefined}
        {team !== undefined && team !== null ? (
          <Text
            color="fg.muted"
            fontSize="xs"
            fontStyle="italic"
            overflow="hidden"
            textOverflow="ellipsis"
            whiteSpace="nowrap"
          >
            {team}
          </Text>
        ) : undefined}
      </Flex>
    </NodeWrapper>
  );
};
