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
import { Badge, NativeSelect } from "@chakra-ui/react";
import { useQueries } from "@tanstack/react-query";

import { useDagRunServiceGetDagRuns } from "openapi/queries";
import { AssetService } from "openapi/requests/services.gen";

/**
 * POC: pick a partition to trace, for Dags that run on partitions. A selected run already names its
 * partition, so with a run this only shows that key. Keys come from this Dag's recent runs and its
 * inputs' recent events, so a partition still waiting on inputs (no run yet) can be picked too.
 */
export const PartitionPicker = ({
  dagId,
  inputAssetIds,
  onChange,
  runPartitionKey,
  value,
}: {
  readonly dagId: string;
  readonly inputAssetIds: Array<number>;
  readonly onChange: (key: string | undefined) => void;
  readonly runPartitionKey?: string;
  readonly value?: string;
}) => {
  const { data: runs } = useDagRunServiceGetDagRuns({ dagId, limit: 25, orderBy: ["-run_after"] }, undefined, {
    enabled: runPartitionKey === undefined,
  });
  const inputEvents = useQueries({
    queries: inputAssetIds.map((assetId) => ({
      enabled: runPartitionKey === undefined,
      queryFn: () => AssetService.getAssetEvents({ assetId, limit: 10, orderBy: ["-timestamp"] }),
      queryKey: ["partitionPickerEvents", assetId],
    })),
  });

  if (runPartitionKey !== undefined) {
    return (
      <Badge colorPalette="brand" size="md" variant="surface">
        Partition {runPartitionKey}
      </Badge>
    );
  }
  const keys = [
    ...new Set([
      ...(runs?.dag_runs ?? []).map((run) => run.partition_key),
      ...inputEvents.flatMap((result) => (result.data?.asset_events ?? []).map((event) => event.partition_key)),
    ]),
  ]
    .filter((key): key is string => typeof key === "string" && key !== "")
    .sort()
    .reverse();

  if (keys.length === 0 && value === undefined) {
    return undefined;
  }

  return (
    <NativeSelect.Root bg="bg" size="xs" width="auto">
      <NativeSelect.Field
        aria-label="Partition"
        id="graph-partition"
        onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)}
        value={value ?? ""}
      >
        <option value="">All partitions</option>
        {[...new Set([...(value === undefined ? [] : [value]), ...keys])].map((key) => (
          <option key={key} value={key}>
            Partition {key}
          </option>
        ))}
      </NativeSelect.Field>
      <NativeSelect.Indicator />
    </NativeSelect.Root>
  );
};
