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
import { Flex, HStack, Text } from "@chakra-ui/react";
import type { NodeProps, Node as NodeType } from "@xyflow/react";

import { StateBadge } from "src/components/StateBadge";

import { NodeWrapper } from "./NodeWrapper";
import { depStatusStyles } from "./depStatusStyles";
import type { CustomNodeProps } from "./reactflowUtils";

/**
 * Generic dependency node (TriggerDagRunOperator and ExternalTaskSensor links, name/uri refs). On a
 * chain it shows the linking task's state, and says when the link is still waiting or only inferred.
 */
export const DefaultNode = ({
  data: { depStatus, height, label, lineage, width },
}: NodeProps<NodeType<CustomNodeProps>>) => (
  <NodeWrapper>
    <Flex
      bg="bg"
      borderRadius={5}
      borderWidth={2}
      cursor="auto"
      flexDirection="column"
      gap={1}
      height={`${height}px`}
      p={2}
      width={`${width}px`}
      {...depStatusStyles(depStatus)}
    >
      <Text>{label}</Text>
      {lineage?.run?.taskState ? (
        <HStack gap={2}>
          <StateBadge fontSize="xs" state={lineage.run.taskState}>
            {lineage.run.taskState}
          </StateBadge>
          {lineage.waiting ? (
            <Text color="fg.muted" fontSize="xs">
              waiting
            </Text>
          ) : undefined}
        </HStack>
      ) : undefined}
      {lineage?.inferred ? (
        <Text color="fg.muted" fontSize="xs" fontStyle="italic">
          matched by logical date
        </Text>
      ) : undefined}
    </Flex>
  </NodeWrapper>
);
