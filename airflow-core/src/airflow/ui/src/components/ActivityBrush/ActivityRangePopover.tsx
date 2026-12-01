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
import { Button, Flex, HStack, Popover, Portal, Text } from "@chakra-ui/react";
import { useState } from "react";

import { ButtonGroupToggle } from "src/system-components";

import {
  ActivityBrush,
  type ActivityItem,
  type ActivityRange,
  type ActivitySpacing,
} from "./ActivityBrush";

export type ActivityPreset = { readonly label: string; readonly range: ActivityRange | undefined };

type Props = {
  readonly countLabel?: (count: number) => string;
  readonly footer?: string;
  readonly formatTime?: (time: number) => string;
  readonly items: Array<ActivityItem>;
  readonly label: string;
  readonly missingSlots?: Array<number>;
  readonly onRangeChange: (range: ActivityRange | undefined) => void;
  readonly presets?: Array<ActivityPreset>;
  readonly range: ActivityRange | undefined;
  readonly slotSize?: number;
  /** Which spacing modes to offer; the first one is the default. */
  readonly spacings?: Array<{ label: string; value: ActivitySpacing }>;
};

/**
 * A filter-bar button whose sparkline always shows where the current range sits in the
 * wider history. Clicking it opens the full ActivityBrush.
 */
export const ActivityRangePopover = ({
  countLabel = (count) => `${count}`,
  footer,
  formatTime = (time) => new Date(time).toLocaleString(),
  items,
  label,
  missingSlots,
  onRangeChange,
  presets = [],
  range,
  slotSize,
  spacings = [{ label: "By run", value: "index" }],
}: Props) => {
  const [spacing, setSpacing] = useState<ActivitySpacing>(spacings[0]?.value ?? "index");
  const [live, setLive] = useState<ActivityRange | undefined>(undefined);
  const shown = live ?? range;
  const count =
    shown === undefined
      ? items.length
      : items.filter((item) => {
          const pos = spacing === "slot" ? (item.slotTime ?? item.time) : item.time;

          return pos >= shown[0] && pos <= shown[1];
        }).length;

  return (
    <Popover.Root lazyMount positioning={{ placement: "bottom-start" }} unmountOnExit>
      <Popover.Trigger asChild>
        <Button
          borderColor={range ? "blue.solid" : "border"}
          colorPalette="gray"
          gap={2}
          px={2}
          size="sm"
          variant="outline"
        >
          <ActivityBrush height={22} items={items} mini range={range} slotSize={slotSize} spacing={spacing} />
          <Text fontSize="sm" fontWeight="normal">
            {range ? `${label}: ${formatTime(range[0])} → ${formatTime(range[1])}` : label}
          </Text>
          <Text color="fg.muted" fontSize="sm">
            · {countLabel(count)}
          </Text>
        </Button>
      </Popover.Trigger>
      <Portal>
        <Popover.Positioner>
          <Popover.Content width="min(760px, 90vw)">
            <Popover.Body display="flex" flexDirection="column" gap={2} p={3}>
              <HStack flexWrap="wrap" gap={2}>
                {spacings.length > 1 ? (
                  <ButtonGroupToggle onChange={setSpacing} options={spacings} size="xs" value={spacing} />
                ) : undefined}
                {presets.length > 0 ? (
                  <ButtonGroupToggle
                    onChange={(value) => {
                      const preset = presets.find((item) => item.label === value);

                      setLive(undefined);
                      onRangeChange(preset?.range);
                    }}
                    options={presets.map((preset) => ({ label: preset.label, value: preset.label }))}
                    size="xs"
                    value=""
                  />
                ) : undefined}
              </HStack>
              <ActivityBrush
                formatTime={formatTime}
                items={items}
                missingSlots={missingSlots}
                onRangeChange={setLive}
                onRangeCommit={(next) => {
                  setLive(undefined);
                  onRangeChange(next);
                }}
                range={shown ?? (items.length ? [items[0]?.time ?? 0, items.at(-1)?.time ?? 0] : undefined)}
                slotSize={slotSize}
                spacing={spacing}
              />
              <Flex alignItems="center" color="fg.muted" fontSize="sm" justifyContent="space-between">
                <Text>{footer}</Text>
                <Button onClick={() => onRangeChange(undefined)} size="xs" variant="ghost">
                  Clear
                </Button>
              </Flex>
            </Popover.Body>
          </Popover.Content>
        </Popover.Positioner>
      </Portal>
    </Popover.Root>
  );
};
