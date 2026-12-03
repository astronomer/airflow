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
import type { IconType } from "react-icons";
import { FaAws } from "react-icons/fa";
import { FiDatabase } from "react-icons/fi";
import {
  SiApachekafka,
  SiDatabricks,
  SiGooglebigquery,
  SiGooglecloudstorage,
  SiMongodb,
  SiMysql,
  SiPostgresql,
  SiRedis,
  SiSnowflake,
} from "react-icons/si";

// Stand-in for the proof of concept. Where the logos should come from (each provider shipping
// its own, or a set kept in the UI) is an open decision; this only shows the result.
const ICON_BY_SCHEME: Record<string, IconType | undefined> = {
  bigquery: SiGooglebigquery,
  databricks: SiDatabricks,
  gs: SiGooglecloudstorage,
  kafka: SiApachekafka,
  mongodb: SiMongodb,
  mysql: SiMysql,
  postgres: SiPostgresql,
  postgresql: SiPostgresql,
  redis: SiRedis,
  s3: FaAws,
  snowflake: SiSnowflake,
};

const getUriScheme = (uri: string | undefined) =>
  /^(?<scheme>[a-z][\d+.a-z-]*):\/\//iu.exec(uri ?? "")?.groups?.scheme?.toLowerCase();

export const StorageIcon = ({ uri }: { readonly uri?: string }) => {
  const scheme = getUriScheme(uri);
  const Icon = (scheme === undefined ? undefined : ICON_BY_SCHEME[scheme]) ?? FiDatabase;

  return <Icon aria-label={scheme} style={{ flexShrink: 0 }} title={scheme} />;
};
