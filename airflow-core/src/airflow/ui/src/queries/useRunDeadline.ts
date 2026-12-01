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

import { useDeadlinesServiceGetDeadlines } from "openapi/queries";

const CLOSE_MIN_MS = 5 * 60 * 1000;
const CLOSE_FRACTION = 0.1;

export type RunDeadline = {
  readonly name?: string;
  /** missed: passed while running, or flagged missed; close: running and near; upcoming: running,
   *  not near; met: the run finished before it. */
  readonly status: "close" | "met" | "missed" | "upcoming";
  readonly time: number;
};

/**
 * POC: the deadline that matters for one Dag run: the earliest missed one, else the earliest. Airflow
 * sets deadlines per run, not per task. "Close" means within 10% of the run's elapsed time or 5 minutes.
 */
export const useRunDeadline = ({
  dagId,
  runEnd,
  runId,
  runStart,
  runState,
}: {
  readonly dagId: string;
  readonly runEnd?: string | null;
  readonly runId?: string;
  readonly runStart?: string | null;
  readonly runState?: string | null;
}): RunDeadline | undefined => {
  const isRunning = runState === "running" || runState === "queued";
  const { data } = useDeadlinesServiceGetDeadlines(
    { dagId, dagRunId: runId ?? "", limit: 10, orderBy: ["deadline_time"] },
    undefined,
    { enabled: Boolean(runId), refetchInterval: isRunning ? 15_000 : false },
  );
  const deadlines = data?.deadlines ?? [];
  const deadline = deadlines.find((item) => item.missed) ?? deadlines[0];

  if (deadline === undefined) {
    return undefined;
  }
  const time = dayjs(deadline.deadline_time).valueOf();
  const now = Date.now();
  const end = runEnd ? dayjs(runEnd).valueOf() : now;
  const start = runStart ? dayjs(runStart).valueOf() : now;
  const name = deadline.alert_name ?? undefined;

  if (deadline.missed || end > time) {
    return { name, status: "missed", time };
  }
  if (!isRunning) {
    return { name, status: "met", time };
  }

  return {
    name,
    status: time - now <= Math.max(CLOSE_MIN_MS, CLOSE_FRACTION * (now - start)) ? "close" : "upcoming",
    time,
  };
};

export const deadlineColor = (status: RunDeadline["status"]) =>
  status === "missed" ? "fg.error" : status === "close" ? "fg.warning" : "fg.muted";
