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
import { Box, HStack, Text } from "@chakra-ui/react";
import type { ColumnDef } from "@tanstack/react-table";

import { useAssetServiceGetAssetAliases } from "openapi/queries";

import { RouterLink } from "src/system-components";

import { DataTable } from "src/components/DataTable";
import type { DataTableFeatures } from "src/components/DataTable/features";
import { useTableURLState } from "src/components/DataTable/useTableUrlState";
import { ErrorAlert } from "src/components/ErrorAlert";

import type { AssetAliasDetail } from "./types";

const linkList = (items: Array<{ key: string; label: string; to: string }>) =>
  items.length === 0 ? (
    <Text color="fg.muted">None</Text>
  ) : (
    <HStack flexWrap="wrap" gap={2}>
      {items.map((item) => (
        <RouterLink key={item.key} to={item.to}>
          {item.label}
        </RouterLink>
      ))}
    </HStack>
  );

const columns: Array<ColumnDef<DataTableFeatures, AssetAliasDetail>> = [
  {
    accessorKey: "name",
    cell: ({ row: { original } }) => (
      <RouterLink to={`/asset_aliases/${encodeURIComponent(original.name)}`}>{original.name}</RouterLink>
    ),
    header: "Name",
  },
  { accessorKey: "group", enableSorting: false, header: "Group" },
  {
    accessorKey: "resolved_assets",
    cell: ({ row: { original } }) =>
      linkList(
        (original.resolved_assets ?? []).map((asset) => ({
          key: String(asset.id),
          label: asset.name,
          to: `/assets/${asset.id}`,
        })),
      ),
    enableSorting: false,
    header: "Resolved to",
  },
  {
    accessorKey: "scheduled_dag_ids",
    cell: ({ row: { original } }) =>
      linkList((original.scheduled_dag_ids ?? []).map((dagId) => ({ key: dagId, label: dagId, to: `/dags/${dagId}` }))),
    enableSorting: false,
    header: "Scheduled Dags",
  },
];

/** POC: asset aliases, a tab of the assets list beside Triggers. */
export const AssetAliasesList = () => {
  const { setTableURLState, tableURLState } = useTableURLState();
  const { pagination } = tableURLState;
  const { data, error, isLoading } = useAssetServiceGetAssetAliases({
    limit: pagination.pageSize,
    offset: pagination.pageIndex * pagination.pageSize,
  });

  return (
    <Box px={4} py={2}>
      <ErrorAlert error={error} />
      <DataTable
        columns={columns}
        data={(data?.asset_aliases ?? [])}
        displayMode="table"
        initialState={tableURLState}
        isLoading={isLoading}
        modelName="Alias"
        onStateChange={setTableURLState}
        total={data?.total_entries ?? 0}
      />
    </Box>
  );
};
