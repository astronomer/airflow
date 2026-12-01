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
import type { FlexProps } from "@chakra-ui/react";

import type { DependencyStatus } from "./useDependencyTimings";

/**
 * Matches the Dag header's asset-condition popover: no fill, a heavy state-colored border once
 * there is an event / run, and a plain thin border while still waiting.
 */
export const depStatusStyles = (status?: DependencyStatus, isSelected?: boolean): Partial<FlexProps> => {
  if (status === undefined || isSelected) {
    return {};
  }
  if (status === "happened" || status === "running" || status === "failed") {
    const palette = status === "happened" ? "success" : status;

    return { borderColor: `${palette}.solid`, borderWidth: 3 };
  }

  return { borderColor: "border.emphasized", borderWidth: 1 };
};
