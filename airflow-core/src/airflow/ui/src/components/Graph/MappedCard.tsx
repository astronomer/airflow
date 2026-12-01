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
import { Box, Button, Flex, Text } from "@chakra-ui/react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";

import { StateBadge } from "src/components/StateBadge";

import { MAPPED_PAGE_SIZE, useMappedExpansion, useMappedPage } from "src/hooks/useMappedExpansion";

const ROW_PX = 24;
const PAGER_PX = 30;

/** Height the ELK layout reserves for an expanded mapped node: the node header plus its rows. */
export const mappedCardHeight = (count: number, hasPager: boolean) =>
  96 + Math.max(1, count) * ROW_PX + (hasPager ? PAGER_PX : 4);
export const MAPPED_CARD_WIDTH = 300;

/** A page of a mapped task's instances, shown inside its Graph node instead of one node per index. */
export const MappedCard = ({ dagId, runId, taskId }: { dagId: string; runId: string; taskId: string }) => {
  const { page, setPage } = useMappedExpansion();
  const { data } = useMappedPage({ dagId, enabled: true, page, runId, sort: "index", taskId });
  const items = data?.task_instances ?? [];
  const total = data?.total_entries ?? 0;
  const { mapIndex: selectedMapIndex, taskId: selectedTaskId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  return (
    // The node's LinkOverlay stretches a link over the whole card; sit above it so rows get the clicks.
    <Box
      className="nodrag nowheel"
      mt={2}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      position="relative"
      zIndex={2}
    >
      {items.map((ti) => {
        const isSelected = selectedTaskId === taskId && selectedMapIndex === String(ti.map_index);

        return (
          <Flex
            _hover={{ bg: "bg.muted" }}
            alignItems="center"
            bg={isSelected ? "brand.emphasized" : undefined}
            borderRadius="sm"
            cursor="pointer"
            fontSize="xs"
            gap={2}
            height={`${ROW_PX}px`}
            key={ti.map_index}
            onClick={(event) => {
              event.stopPropagation();
              navigate({
                pathname: `/dags/${dagId}/runs/${runId}/tasks/${taskId}/mapped/${ti.map_index}`,
                search: searchParams.toString(),
              });
            }}
            px={1}
            role="button"
          >
            <Text flex={1} fontWeight={isSelected ? "bold" : "normal"} minWidth={0} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">
              {ti.rendered_map_index ?? `[${ti.map_index}]`}
            </Text>
            <StateBadge flexShrink={0} fontSize="2xs" py={0.5} state={ti.state}>
              {ti.state ?? "no status"}
            </StateBadge>
          </Flex>
        );
      })}
      {total <= MAPPED_PAGE_SIZE ? undefined : (
      <Flex alignItems="center" borderTopWidth={1} color="fg.muted" fontSize="xs" gap={2} justifyContent="center" mt={1} pt={1}>
        <Button disabled={page === 0} onClick={() => setPage(page - 1)} size="2xs" variant="ghost">
          ‹
        </Button>
        <Text>
          {total === 0 ? 0 : page * MAPPED_PAGE_SIZE + 1}–{Math.min(total, (page + 1) * MAPPED_PAGE_SIZE)} of {total}
        </Text>
        <Button disabled={(page + 1) * MAPPED_PAGE_SIZE >= total} onClick={() => setPage(page + 1)} size="2xs" variant="ghost">
          ›
        </Button>
      </Flex>
      )}
    </Box>
  );
};
