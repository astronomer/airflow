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
import { Flex, Heading, HStack, LinkOverlay, Text } from "@chakra-ui/react";
import type { NodeProps, Node as NodeType } from "@xyflow/react";
import { FiDatabase } from "react-icons/fi";
import { useParams, useSearchParams, Link as RouterLink } from "react-router-dom";

import {
  useAssetServiceGetAssetEvents,
  useAssetServiceNextRunAssets,
  useDagRunServiceGetUpstreamAssetEvents,
} from "openapi/queries";

import Time from "../Time";
import { NodeWrapper } from "./NodeWrapper";
import { depStatusStyles } from "./depStatusStyles";
import type { CustomNodeProps } from "./reactflowUtils";

export const AssetNode = ({
  data: { depStatus, height, id, isSelected, label, lineage, width },
}: NodeProps<NodeType<CustomNodeProps, "asset">>) => {
  const { dagId = "", runId = "" } = useParams();
  const { data: upstreamEventsData } = useDagRunServiceGetUpstreamAssetEvents(
    { dagId, dagRunId: runId },
    undefined,
    { enabled: Boolean(dagId) && Boolean(runId), refetchInterval: 15_000 },
  );

  const { data: downstreamEventsData } = useAssetServiceGetAssetEvents(
    { sourceDagId: dagId, sourceRunId: runId },
    undefined,
    // the selected run's tasks may still be producing events
    { enabled: Boolean(dagId) && Boolean(runId), refetchInterval: 15_000 },
  );

  const assetEvent = [
    ...(upstreamEventsData?.asset_events ?? []),
    ...(downstreamEventsData?.asset_events ?? []),
  ].find((event) => event.name === label);

  const assetId = id.replace("asset:", "");

  // No run selected: show the event this Dag has already received toward its next run (queued),
  // so a Dag waiting on an asset condition shows which inputs have arrived.
  // same endpoint as the Dag header's Schedule
  const { data: nextRunData } = useAssetServiceNextRunAssets({ dagId }, undefined, {
    enabled: Boolean(dagId) && !runId,
  });
  // a selected run or partition shows its own chain's event, never what is queued for the next run
  const [searchParams] = useSearchParams();
  const queuedEvent =
    runId || searchParams.has("partition") || lineage?.event
      ? undefined
      : nextRunData?.events.find((event) => String(event.id) === assetId && Boolean(event.last_update));
  const status = queuedEvent ? "happened" : depStatus;
  const shownEvent = lineage?.event ?? assetEvent;

  return (
    <NodeWrapper>
      <Flex
        bg="bg.muted"
        borderColor={isSelected ? "border.inverted" : "border"}
        borderRadius={5}
        borderWidth={isSelected ? 4 : 2}
        {...depStatusStyles(status, isSelected)}
        cursor="default"
        flexDirection="column"
        height={`${height}px`}
        px={3}
        py={isSelected ? 0 : 1}
        width={`${width}px`}
      >
        <HStack>
          <Heading ml={-2} size="sm">
            <FiDatabase />
          </Heading>
          <LinkOverlay asChild>
            <RouterLink style={{ color: "var(--chakra-colors-fg-info)" }} to={`/assets/${assetId}${shownEvent ? `?event=${shownEvent.id}` : ""}`}>
              {label}
            </RouterLink>
          </LinkOverlay>
        </HStack>
        {queuedEvent ? (
          <Text color="fg.muted" fontSize="sm">
            <Time datetime={queuedEvent.last_update} />
          </Text>
        ) : shownEvent ? (
          // only the time: the graph's edges already show where the event came from and went
          <Text color="fg.muted" fontSize="sm">
            <Time datetime={shownEvent.timestamp} />
          </Text>
        ) : !runId && depStatus === "pending" ? (
          <Text color="fg.muted" fontSize="sm" fontStyle="italic">
            Waiting for an event
          </Text>
        ) : undefined}
      </Flex>
    </NodeWrapper>
  );
};
