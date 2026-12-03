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
import { Flex, HStack, Text } from "@chakra-ui/react";
import type { NodeProps, Node as NodeType } from "@xyflow/react";
import { useTranslation } from "react-i18next";
import { AiOutlineGroup } from "react-icons/ai";
import { FiMaximize2, FiMinimize2, FiShare2 } from "react-icons/fi";

import { IconButton, RouterLink } from "src/system-components";

import { NodeWrapper } from "src/components/Graph/NodeWrapper";
import { opacityStyle } from "src/components/Graph/graphTypes";
import type { CustomNodeProps } from "src/components/Graph/reactflowUtils";
import { StateBadge } from "src/components/StateBadge";
import Time from "src/components/Time";

import { DagIcon } from "src/assets/DagIcon";
import { buildTaskInstanceUrl } from "src/utils/links";

import { useAssetMapContext } from "./AssetMapContext";
import { StorageIcon } from "./StorageIcon";
import { isPipelineNodeId } from "./buildAssetMap";
import type { ProducerAttempt } from "./producerAttempt";

type MapNodeProps = NodeProps<NodeType<CustomNodeProps>>;

const getAttemptLink = ({ dagId, isMapped, runId, taskId }: ProducerAttempt) =>
  buildTaskInstanceUrl({ currentPathname: "", dagId, isMapped, runId, taskId });

export const MapAssetNode = ({
  data: { height, id, isFiltered, isSelected, label, width },
}: MapNodeProps) => {
  const { t: translate } = useTranslation(["assets", "common"]);
  const { entryByNodeId } = useAssetMapContext();
  const { asset, attempt } = entryByNodeId.get(id) ?? {};
  const lastEvent = asset?.last_asset_event?.timestamp;
  const producingDagIds = [...new Set(asset?.producing_tasks.map((task) => task.dag_id))];

  let borderColor = "border";

  if (isSelected) {
    borderColor = "blue.500";
  } else if (attempt !== undefined) {
    borderColor = `${attempt.state}.solid`;
  }

  return (
    <NodeWrapper>
      <Flex
        bg="bg"
        borderColor={borderColor}
        borderRadius={5}
        borderWidth={isSelected ? 4 : 2}
        cursor="pointer"
        data-testid={`asset-map-node-${label}`}
        flexDirection="column"
        gap={0.5}
        height={`${height}px`}
        justifyContent="center"
        overflow="hidden"
        px={2}
        width={`${width}px`}
        {...opacityStyle(isFiltered)}
      >
        <HStack gap={1.5}>
          <StorageIcon uri={asset?.uri} />
          {asset === undefined ? (
            <Text fontSize="sm" fontWeight="bold" truncate>
              {label}
            </Text>
          ) : (
            <RouterLink fontSize="sm" fontWeight="bold" to={`/assets/${asset.id}`} truncate>
              {label}
            </RouterLink>
          )}
        </HStack>
        <HStack color="fg.muted" fontSize="xs" gap={1.5}>
          {attempt === undefined ? undefined : (
            <RouterLink to={getAttemptLink(attempt)}>
              <StateBadge fontSize="xs" py={0} state={attempt.state}>
                {translate(`common:states.${attempt.state}`)}
              </StateBadge>
            </RouterLink>
          )}
          {lastEvent === undefined || lastEvent === null ? (
            <Text>{translate("assetMap.noEvents")}</Text>
          ) : (
            <Time datetime={lastEvent} />
          )}
        </HStack>
        {producingDagIds.length === 0 ? undefined : (
          <HStack color="fg.muted" fontSize="xs" gap={1}>
            <DagIcon />
            <Text truncate>{producingDagIds.join(", ")}</Text>
          </HStack>
        )}
      </Flex>
    </NodeWrapper>
  );
};

export const MapDagNode = ({ data: { height, isFiltered, isSelected, label, width } }: MapNodeProps) => (
  <NodeWrapper>
    <Flex
      alignItems="center"
      bg="bg.muted"
      borderColor={isSelected ? "blue.500" : "border"}
      borderRadius="full"
      borderStyle="dashed"
      borderWidth={isSelected ? 4 : 2}
      cursor="pointer"
      gap={1.5}
      height={`${height}px`}
      justifyContent="center"
      px={3}
      width={`${width}px`}
      {...opacityStyle(isFiltered)}
    >
      <DagIcon />
      <RouterLink fontSize="sm" to={`/dags/${label}`} truncate>
        {label}
      </RouterLink>
    </Flex>
  </NodeWrapper>
);

export const MapGroupNode = ({ data: { height, id, isFiltered, isOpen, label, width } }: MapNodeProps) => {
  const { t: translate } = useTranslation(["assets", "common"]);
  const { summaryByGroupId, toggleGroup } = useAssetMapContext();
  const { assetCount = 0, attempts = [] } = summaryByGroupId.get(id) ?? {};
  const [worstAttempt] = attempts;
  const isPipeline = isPipelineNodeId(id);
  const toggleLabel = translate(isOpen ? "assetMap.collapseGroup" : "assetMap.expandGroup");
  const countByState = new Map<ProducerAttempt["state"], number>();

  for (const attempt of attempts) {
    countByState.set(attempt.state, (countByState.get(attempt.state) ?? 0) + 1);
  }

  const count = (
    <Text color="fg.muted" flexShrink={0} fontSize="sm">
      {translate(isPipeline ? "assetMap.linkedAssetCount" : "assetMap.assetCount", { count: assetCount })}
    </Text>
  );

  return (
    <NodeWrapper>
      <Flex
        bg={isOpen ? "bg.muted" : "bg"}
        borderColor={!isOpen && worstAttempt !== undefined ? `${worstAttempt.state}.solid` : "border"}
        borderRadius={8}
        borderStyle={isPipeline ? "dashed" : "solid"}
        borderWidth={2}
        data-testid={`asset-map-group-${label}`}
        flexDirection="column"
        gap={1}
        height={`${height}px`}
        px={3}
        py={2}
        width={`${width}px`}
        {...opacityStyle(isFiltered)}
      >
        <HStack justifyContent="space-between">
          <HStack gap={1.5} minWidth={0}>
            {isPipeline ? <FiShare2 /> : <AiOutlineGroup />}
            <Text fontWeight="bold" truncate>
              {label}
            </Text>
            {Boolean(isOpen) ? count : undefined}
          </HStack>
          {toggleGroup === undefined ? undefined : (
            <IconButton
              aria-label={toggleLabel}
              label={toggleLabel}
              onClick={(event) => {
                event.stopPropagation();
                toggleGroup(id);
              }}
              size="xs"
              variant="ghost"
            >
              {isOpen ? <FiMinimize2 /> : <FiMaximize2 />}
            </IconButton>
          )}
        </HStack>
        {Boolean(isOpen) ? undefined : (
          <HStack gap={2}>
            {count}
            {[...countByState].map(([state, stateCount]) => (
              <StateBadge fontSize="xs" key={state} py={0} state={state}>
                {stateCount} {translate(`common:states.${state}`)}
              </StateBadge>
            ))}
          </HStack>
        )}
      </Flex>
    </NodeWrapper>
  );
};
