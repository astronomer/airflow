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
import { Text } from "@chakra-ui/react";
import { useParams } from "react-router-dom";

import { useTriggerServiceGetTrigger } from "openapi/queries";

import { GroupsProvider } from "src/context/groups";
import { AssetGraph } from "src/pages/Asset/AssetGraph";

/**
 * POC: the dependency graph around what a trigger is used by. A watcher trigger centers on its
 * watched asset with its watcher nodes selected; a task or callback trigger centers on its Dag.
 */
export const TriggerGraph = () => {
  const { triggerId = "" } = useParams();
  const { data: trigger } = useTriggerServiceGetTrigger({ triggerId: Number(triggerId) });

  if (trigger === undefined) {
    return undefined;
  }
  const watchers = trigger.asset_watchers;
  const dagId = trigger.task_instance?.dag_id ?? trigger.callback?.dag_id ?? undefined;
  const [firstWatcher] = watchers;
  const focusNodeId =
    firstWatcher === undefined ? (dagId === undefined ? undefined : `dag:${dagId}`) : `asset:${firstWatcher.asset_id}`;
  const selectedNodeIds =
    watchers.length > 0
      ? watchers.map((watcher) => `asset-watcher:${watcher.asset_id}:${trigger.id}`)
      : focusNodeId === undefined
        ? []
        : [focusNodeId];

  if (focusNodeId === undefined) {
    return (
      <Text color="fg.muted" p={4}>
        This trigger isn't connected to any Dag or asset.
      </Text>
    );
  }

  return (
    <GroupsProvider dagId="~">
      <AssetGraph focusNodeId={focusNodeId} selectedNodeIds={selectedNodeIds} />
    </GroupsProvider>
  );
};
