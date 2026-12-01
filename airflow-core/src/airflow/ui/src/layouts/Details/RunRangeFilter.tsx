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
import dayjs from "dayjs";
import { useMemo } from "react";
import { useParams, useSearchParams } from "react-router-dom";

import { useDagRunServiceGetDagRuns } from "openapi/queries";
import { ActivityRangePopover, type ActivityItem } from "src/components/ActivityBrush";
import { SearchParamsKeys } from "src/constants/searchParams";

// POC: reads a wide window of runs from the public list endpoint. A dedicated, column-only
// overview endpoint (see the design doc) would replace this.
const OVERVIEW_LIMIT = 300;

export const RunRangeFilter = () => {
  const { dagId = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const { data } = useDagRunServiceGetDagRuns({ dagId, limit: OVERVIEW_LIMIT, orderBy: ["-run_after"] });

  const { items, missingSlots, slotSize } = useMemo(() => {
    const runs = [...(data?.dag_runs ?? [])].reverse();
    const runItems: Array<ActivityItem> = runs.map((run) => ({
      id: run.dag_run_id,
      marker: run.run_type !== "scheduled",
      slotTime: run.partition_date ? dayjs(run.partition_date).valueOf() : undefined,
      state: run.state,
      time: dayjs(run.run_after).valueOf(),
      value: run.duration ?? 0,
    }));
    // Expected slot size: the most common gap between partitions (or between runs).
    const slots = runItems.map((item) => item.slotTime ?? item.time).sort((a, b) => a - b);
    const gaps = slots.slice(1).map((slot, index) => slot - (slots[index] ?? slot)).filter((gap) => gap > 0);
    const counts = new Map<number, number>();

    gaps.forEach((gap) => counts.set(gap, (counts.get(gap) ?? 0) + 1));
    const size = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 3_600_000;
    const have = new Set(slots);
    const missing: Array<number> = [];

    if (slots.length > 1 && (slots.at(-1)! - slots[0]!) / size < 2000) {
      for (let slot = slots[0]!; slot <= slots.at(-1)!; slot += size) {
        if (!have.has(slot)) {
          missing.push(slot);
        }
      }
    }

    return { items: runItems, missingSlots: missing, slotSize: size };
  }, [data]);

  const gte = searchParams.get(SearchParamsKeys.RUN_AFTER_GTE);
  const lte = searchParams.get(SearchParamsKeys.RUN_AFTER_LTE);
  const range: [number, number] | undefined =
    gte !== null || lte !== null
      ? [gte === null ? (items[0]?.time ?? 0) : dayjs(gte).valueOf(), lte === null ? (items.at(-1)?.time ?? 0) : dayjs(lte).valueOf()]
      : undefined;
  const last = items.at(-1)?.time ?? Date.now();

  return (
    <ActivityRangePopover
      countLabel={(count) => `${count} runs`}
      footer={`${items.length} most recent runs · drag the window or its handles`}
      formatTime={(time) => dayjs(time).format("MM/DD HH:mm")}
      items={items}
      label="Run after"
      missingSlots={missingSlots}
      onRangeChange={(next) => {
        if (next) {
          searchParams.set(SearchParamsKeys.RUN_AFTER_GTE, dayjs(next[0]).toISOString());
          searchParams.set(SearchParamsKeys.RUN_AFTER_LTE, dayjs(next[1]).toISOString());
        } else {
          searchParams.delete(SearchParamsKeys.RUN_AFTER_GTE);
          searchParams.delete(SearchParamsKeys.RUN_AFTER_LTE);
        }
        setSearchParams(searchParams);
      }}
      presets={[
        { label: "24h", range: [last - 86_400_000, last] },
        { label: "3d", range: [last - 3 * 86_400_000, last] },
        { label: "All", range: undefined },
      ]}
      range={range}
      slotSize={slotSize}
      spacings={[
        { label: "By run", value: "index" },
        { label: "By time", value: "time" },
        { label: "By partition", value: "slot" },
      ]}
    />
  );
};
