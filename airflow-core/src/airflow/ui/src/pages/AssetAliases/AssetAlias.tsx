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
import { Box, Heading, Text, VStack } from "@chakra-ui/react";
import { useQueries } from "@tanstack/react-query";
import { ReactFlowProvider, useReactFlow } from "@xyflow/react";
import { useTranslation } from "react-i18next";
import { PiRectangleDashed } from "react-icons/pi";
import { Group, Panel, Separator, useDefaultLayout } from "react-resizable-panels";
import { useParams, useSearchParams } from "react-router-dom";

import { useAssetServiceGetAssetAliases } from "openapi/queries";
import { AssetService } from "openapi/requests/services.gen";

import { ProgressBar, RouterLink } from "src/system-components";

import { AssetEvent } from "src/components/Assets/AssetEvent";
import { BreadcrumbRow, CrumbLink, CrumbStack, CrumbText } from "src/components/Breadcrumb";
import { aliasesOf } from "src/components/Graph/useEventLineage";
import { HeaderCard } from "src/components/HeaderCard";
import { GroupsProvider } from "src/context/groups";
import { AssetGraph } from "src/pages/Asset/AssetGraph";
import { useDocumentTitle } from "src/utils";

import type { AssetAliasDetail } from "./types";

/** POC: an asset alias, laid out like the Asset page: its dependency graph left, details right. */
export const AssetAlias = () => (
  <ReactFlowProvider>
    <AssetAliasLayout />
  </ReactFlowProvider>
);

const AssetAliasLayout = () => {
  const { i18n, t: translate } = useTranslation();
  const { aliasName = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const direction = i18n.dir();
  const { fitView, getZoom } = useReactFlow();
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: `asset-alias-${direction}` });

  // no lookup by name in the API, so match the name exactly among the pattern's results
  const { data, isLoading } = useAssetServiceGetAssetAliases({ limit: 50, namePattern: aliasName });
  const alias = (data?.asset_aliases)?.find((item) => item.name === aliasName);

  useDocumentTitle(aliasName);

  // the events that came through this alias, from the assets it resolved to
  const eventQueries = useQueries({
    queries: (alias?.resolved_assets ?? []).map((asset) => ({
      queryFn: () => AssetService.getAssetEvents({ assetId: asset.id, limit: 25, orderBy: ["-timestamp"] }),
      queryKey: ["aliasEvents", asset.id],
    })),
  });
  const events = eventQueries
    .flatMap((result) => result.data?.asset_events ?? [])
    .filter((event) => aliasesOf(event).includes(aliasName))
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp));
  const selectedEventId = searchParams.get("event");
  const selectedEvent = events.find((event) => String(event.id) === selectedEventId);

  return (
    <>
      <BreadcrumbRow aria-label={translate("breadcrumb")} mb={3}>
        <CrumbLink shape={{ hasNotch: false, hasPoint: true }} to="/asset_aliases">
          <CrumbStack caption={translate("nav.assets")} value="Aliases" />
        </CrumbLink>
        <CrumbText shape={{ hasNotch: true, hasPoint: false }}>
          <CrumbStack caption="Alias" isCurrent value={aliasName} />
        </CrumbText>
      </BreadcrumbRow>
      <ProgressBar size="xs" visibility={isLoading ? "visible" : "hidden"} />
      <Box flex={1} minH={0}>
        <Group
          defaultLayout={defaultLayout}
          dir={direction}
          onLayoutChanged={(layout, meta) => {
            onLayoutChanged(layout, meta);
            if (meta.isUserInteraction) {
              const zoom = getZoom();

              void fitView({ maxZoom: zoom, minZoom: zoom });
            }
          }}
          orientation="horizontal"
        >
          <Panel defaultSize={70} id="alias-graph" minSize={6}>
            <Box
              borderColor="bg.muted"
              borderRadius="md"
              borderWidth="2px"
              height="calc(100% - 12px)"
              overflow="hidden"
              position="relative"
            >
              <GroupsProvider dagId="~">
                <AssetGraph
                  focusNodeId={`asset-alias:${aliasName}`}
                  selectedEvent={selectedEvent}
                  selectedNodeIds={[`asset-alias:${aliasName}`]}
                />
              </GroupsProvider>
            </Box>
          </Panel>
          <Separator className="resize-handle">
            <Box
              _hover={{ bg: "info.solid" }}
              borderRadius="full"
              cursor="col-resize"
              height="calc(100% - 12px)"
              mb={3}
              w={1}
            />
          </Separator>
          <Panel defaultSize={30} id="alias-details" minSize={20}>
            <Box
              display="flex"
              flexDirection="column"
              gap={3}
              height="100%"
              minH={0}
              minW={0}
              overflowY="auto"
              paddingInlineStart={2}
            >
              <HeaderCard
                icon={<PiRectangleDashed />}
                stats={[
                  { label: "Group", value: alias?.group ?? "" },
                  {
                    label: "Resolved to",
                    value: (
                      <VStack alignItems="flex-start" gap={0}>
                        {(alias?.resolved_assets ?? []).map((asset) => (
                          <RouterLink key={asset.id} to={`/assets/${asset.id}`}>
                            {asset.name}
                          </RouterLink>
                        ))}
                      </VStack>
                    ),
                  },
                  {
                    label: "Scheduled Dags",
                    value: (
                      <VStack alignItems="flex-start" gap={0}>
                        {(alias?.scheduled_dag_ids ?? []).map((dagId) => (
                          <RouterLink key={dagId} to={`/dags/${dagId}`}>
                            {dagId}
                          </RouterLink>
                        ))}
                      </VStack>
                    ),
                  },
                ]}
                title={aliasName}
                type="asset"
              />
              <Heading size="sm">Events through this alias</Heading>
              {events.length === 0 ? (
                <Text color="fg.muted">No events have come through this alias yet.</Text>
              ) : (
                events.map((event) => (
                  <AssetEvent
                    event={event}
                    isSelected={event.id === selectedEvent?.id}
                    key={event.id}
                    onSelect={(item) => {
                      const next = new URLSearchParams(searchParams);

                      if (item.id === selectedEvent?.id) {
                        next.delete("event");
                      } else {
                        next.set("event", String(item.id));
                      }
                      setSearchParams(next, { replace: true });
                    }}
                  />
                ))
              )}
            </Box>
          </Panel>
        </Group>
      </Box>
    </>
  );
};
