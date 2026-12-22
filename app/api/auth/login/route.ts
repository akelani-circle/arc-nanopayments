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

import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { credentialsMatch, rejectCrossSite } from "@/lib/auth";
import {
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  createSessionToken,
  getSessionSecret,
} from "@/lib/session";

export async function POST(req: NextRequest) {
  const denied = rejectCrossSite(req);
  if (denied) return denied;

  const body = await req.json().catch(() => null);
  const email: unknown = body?.email;
  const password: unknown = body?.password;

  if (
    typeof email !== "string" ||
    typeof password !== "string" ||
    !credentialsMatch(email, password)
  ) {
    return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
  }

  const secret = getSessionSecret();
  if (!secret) {
    return NextResponse.json(
      {
        error:
          "Server is not configured: set SESSION_SECRET (16+ characters) in .env.local. `npm run generate-wallets` adds one.",
      },
      { status: 500 },
    );
  }

  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE, await createSessionToken(secret), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  });

  return NextResponse.json({ success: true });
}
