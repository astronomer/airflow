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
import { useDagRunServiceGetDagRun } from "openapi/queries";
import { RunTypeIcon } from "src/components/RunTypeIcon";
import { StateBadge } from "src/components/StateBadge";
import { Box, Text, HStack } from "@chakra-ui/react";
import { useTranslation } from "react-i18next";
import { FiDatabase } from "react-icons/fi";
import { Link } from "react-router-dom";

import type { AssetEventResponse } from "openapi/requests/types.gen";

import { Tooltip } from "src/system-components";

import Time from "src/components/Time";

import { getTaskInstanceLink } from "src/utils/links";

import { aliasesOf } from "../Graph/useEventLineage";

import RenderedJsonField from "../RenderedJsonField";
import { TriggeredRuns } from "./TriggeredRuns";

export const AssetEvent = ({
  assetId,
  event,
  isSelected = false,
  onSelect,
}: {
  readonly assetId?: number;
  readonly event: AssetEventResponse;
  readonly isSelected?: boolean;
  /** POC: pick this event to trace its chain of runs and events in the asset graph. */
  readonly onSelect?: (event: AssetEventResponse) => void;
}) => {
  const { t: translate } = useTranslation("dashboard");
  const { t: rootTranslate } = useTranslation();
  const { data: sourceRun } = useDagRunServiceGetDagRun(
    { dagId: event.source_dag_id ?? "", dagRunId: event.source_run_id ?? "" },
    undefined,
    { enabled: Boolean(event.source_dag_id) && Boolean(event.source_run_id) },
  );
  let source: React.ReactNode = "";

  // POC: trigger_id / watcher_name / created_by are bookkeeping, not part of the event's own extra
  const {
    created_by: createdBy,
    from_rest_api: fromRestAPI,
    from_trigger: fromTrigger,
    trigger_id: triggerId,
    watcher_name: watcherName,
    ...extra
  } = event.extra ?? {};
  const aliases = aliasesOf(event);

  if (fromRestAPI === true) {
    source = typeof createdBy === "string" ? `API · ${createdBy}` : "API";
  } else if (fromTrigger === true) {
    const label = typeof watcherName === "string" ? `Asset watcher ${watcherName}` : "Asset watcher";

    source =
      typeof triggerId === "number" ? (
        <Link to={`/triggers/${triggerId}`}>
          <Box color="fg.info" padding={0}>
            {label}
          </Box>
        </Link>
      ) : (
        label
      );
  }

  return (
    <Box
      _hover={onSelect ? { bg: "bg.muted" } : undefined}
      bg={isSelected ? "brand.emphasized" : undefined}
      borderBottomWidth={1}
      borderRadius={onSelect ? "sm" : undefined}
      cursor={onSelect ? "pointer" : undefined}
      fontSize={13}
      onClick={(clickEvent) => {
        // links inside the card keep working; anywhere else selects the event
        if (onSelect && !(clickEvent.target as HTMLElement).closest("a")) {
          onSelect(event);
        }
      }}
      pb={2}
      px={onSelect ? 2 : undefined}
    >
      <Text fontWeight="bold">
        <Time datetime={event.timestamp} />
      </Text>
      {Boolean(assetId) ? undefined : (
        <HStack>
          <Box>
            <FiDatabase />
          </Box>
          <Tooltip
            content={
              <div>
                <Text>
                  {translate("group")}: {event.group ?? ""}
                </Text>
                <Text>
                  {translate("uri")}: {event.uri ?? ""}
                </Text>
              </div>
            }
            showArrow
          >
            <Link to={`/assets/${event.asset_id}?event=${event.id}`}>
              <Box color="fg.info" overflowWrap="anywhere" padding={0}>
                {event.name ?? ""}
              </Box>
            </Link>
          </Tooltip>
        </HStack>
      )}
      <HStack flexWrap="wrap">
        <Box>{translate("source")}: </Box>
        {source === "" ? (
          <Link
            to={getTaskInstanceLink({
              dag_id: event.source_dag_id ?? "",
              dag_run_id: event.source_run_id ?? "",
              map_index: event.source_map_index,
              region_id: event.source_region_id ?? undefined,
              region_index: event.source_region_index ?? undefined,
              task_id: event.source_task_id ?? "",
            })}
          >
            <Box color="fg.info" overflowWrap="anywhere" padding={0}>
              {event.source_dag_id}
            </Box>
          </Link>
        ) : (
          source
        )}
        {aliases.length > 0 ? <Text color="fg.muted">via alias {aliases.join(", ")}</Text> : undefined}
      </HStack>
      {sourceRun ? (
        // POC: the producing run's state and type; a manual or scheduled run has no upstream
        // asset events, which explains an empty chain above it.
        <HStack flexWrap="wrap" gap={2}>
          <Box>Source run: </Box>
          <StateBadge fontSize="xs" state={sourceRun.state}>
            {sourceRun.state}
          </StateBadge>
          <HStack color="fg.muted" gap={1}>
            <RunTypeIcon runType={sourceRun.run_type} />
            <Text>{sourceRun.run_type.replaceAll("_", " ")}</Text>
          </HStack>
        </HStack>
      ) : undefined}
      <HStack>
        <TriggeredRuns dagRuns={event.created_dagruns} />
      </HStack>
      {
        // eslint-disable-next-line no-eq-null, eqeqeq
        event.partition_key == null ? undefined : (
          <HStack>
            <Text>
              {rootTranslate("dagRun.partitionKey")}: {event.partition_key}
            </Text>
          </HStack>
        )
      }
      {Object.keys(extra).length >= 1 ? <RenderedJsonField collapsed content={extra} /> : undefined}
    </Box>
  );
};
