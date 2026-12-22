/**
 * Copyright 2026 Circle Internet Group, Inc.  All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { browserSupabaseUrl } from "@/lib/supabase/browser-url";
import nextConfig from "@/next.config";

const LOCAL = "http://127.0.0.1:54321";
const HOSTED = "https://abc.supabase.co";
const PREVIEW = "https://abc.preview.studio.arc.io";

describe("browserSupabaseUrl", () => {
  it.each(["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"])(
    "calls a local Supabase directly from %s",
    (page) => {
      expect(browserSupabaseUrl(LOCAL, new URL(page))).toBe(LOCAL);
    },
  );

  it.each([LOCAL, "http://localhost:54321"])(
    "goes through the app when %s is not reachable from the page",
    (url) => {
      expect(browserSupabaseUrl(url, new URL(`${PREVIEW}/dashboard`))).toBe(
        `${PREVIEW}/supabase-proxy`,
      );
    },
  );

  it.each(["http://localhost:3000", PREVIEW])("calls a hosted Supabase directly from %s", (page) => {
    expect(browserSupabaseUrl(HOSTED, new URL(page))).toBe(HOSTED);
  });
});

describe("Supabase rewrites", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("forwards only the data and Realtime APIs of a local Supabase", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", LOCAL);
    expect(await nextConfig.rewrites!()).toEqual([
      {
        source: "/supabase-proxy/:api(rest|realtime)/v1/:path*",
        destination: `${LOCAL}/:api/v1/:path*`,
      },
    ]);
  });

  it.each([HOSTED, "", "your-project-url"])("adds nothing when the URL is %j", async (url) => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", url);
    expect(await nextConfig.rewrites!()).toEqual([]);
  });
});
