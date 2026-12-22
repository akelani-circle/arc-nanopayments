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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = vi.hoisted(() => ({ set: vi.fn(), delete: vi.fn(), get: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => cookieStore }));

import { NextRequest } from "next/server";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/session";

const SECRET = "a-secret-that-is-long-enough";

const request = (path: string, body?: unknown, headers?: Record<string, string>) =>
  new NextRequest(`http://localhost/api/auth/${path}`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
  });

const signIn = (email: unknown, password: unknown) =>
  login(request("login", { email, password }));

async function expectInvalidCredentials(response: Response) {
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "Invalid credentials" });
}

beforeEach(() => {
  cookieStore.set.mockReset();
  cookieStore.delete.mockReset();
  vi.stubEnv("SESSION_SECRET", SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/auth/login", () => {
  it("rejects wrong credentials without setting a cookie", async () => {
    await expectInvalidCredentials(await signIn("admin@example.com", "wrong"));
    await expectInvalidCredentials(await signIn("someone@else.com", "123456"));
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("issues a signed, httpOnly session cookie", async () => {
    expect((await signIn("admin@example.com", "123456")).status).toBe(200);

    const [name, value, options] = cookieStore.set.mock.calls[0];
    expect(name).toBe(SESSION_COOKIE);
    expect(value).not.toBe("authenticated");
    expect(await verifySessionToken(value, SECRET)).toBe(true);
    expect(options).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
  });

  it("honours ADMIN_EMAIL and ADMIN_PASSWORD overrides", async () => {
    vi.stubEnv("ADMIN_EMAIL", "boss@example.com");
    vi.stubEnv("ADMIN_PASSWORD", "correct horse battery");

    await expectInvalidCredentials(await signIn("admin@example.com", "123456"));
    expect((await signIn("boss@example.com", "correct horse battery")).status).toBe(200);
  });

  it("refuses to issue a session when SESSION_SECRET is missing", async () => {
    vi.stubEnv("SESSION_SECRET", "");
    const response = await signIn("admin@example.com", "123456");
    expect(response.status).toBe(500);
    expect((await response.json()).error).toMatch(/SESSION_SECRET/);
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("does not reveal the missing configuration to someone with bad credentials", async () => {
    vi.stubEnv("SESSION_SECRET", "");
    await expectInvalidCredentials(await signIn("admin@example.com", "nope"));
  });

  it("rejects non-string fields and malformed bodies", async () => {
    await expectInvalidCredentials(await signIn(["admin@example.com"], "123456"));
    await expectInvalidCredentials(await login(request("login", "null")));
    await expectInvalidCredentials(await login(request("login", "not json")));
  });

  it("refuses requests from another site", async () => {
    const response = await login(
      request(
        "login",
        { email: "admin@example.com", password: "123456" },
        { "sec-fetch-site": "cross-site" },
      ),
    );
    expect(response.status).toBe(403);
    expect(cookieStore.set).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/logout", () => {
  it("clears the session cookie and redirects home", async () => {
    const response = await logout(request("logout"));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/");
    expect(cookieStore.delete).toHaveBeenCalledWith(SESSION_COOKIE);
  });

  it("refuses requests from another site", async () => {
    const response = await logout(request("logout", undefined, { "sec-fetch-site": "cross-site" }));
    expect(response.status).toBe(403);
    expect(cookieStore.delete).not.toHaveBeenCalled();
  });
});
