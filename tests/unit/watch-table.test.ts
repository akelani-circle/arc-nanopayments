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
import type { SupabaseClient } from "@supabase/supabase-js";
import { POLL_INTERVAL_MS, watchTable } from "@/lib/watch-table";

type Item = { id: string; status?: string };
type Result = { data: Item[] | null; error: { message: string } | null };

/** A Supabase client whose loads and Realtime events the test controls. */
function fakeSupabase() {
  const loads: ((result: Result) => void)[] = [];
  let onStatus = (_: string) => {};
  let onEvent = (_: unknown) => {};
  const channel = {
    on: vi.fn((_type: string, _filter: unknown, cb: typeof onEvent) => {
      onEvent = cb;
      return channel;
    }),
    subscribe: vi.fn((cb: typeof onStatus) => {
      onStatus = cb;
      return channel;
    }),
  };
  const removeChannel = vi.fn();
  const client = {
    from: () => ({
      select: () => ({
        order: () => new Promise<Result>((resolve) => loads.push(resolve)),
      }),
    }),
    channel: () => channel,
    removeChannel,
  } as unknown as SupabaseClient;

  return {
    client,
    channel,
    removeChannel,
    loadCount: () => loads.length,
    async finishLoad(rows: Item[] | null, error: Result["error"] = null) {
      loads.at(-1)!({ data: rows, error });
      await vi.advanceTimersByTimeAsync(0);
    },
    status: (status: string) => onStatus(status),
    event: (eventType: string, row: Item) =>
      onEvent({ eventType, new: eventType === "DELETE" ? {} : row, old: { id: row.id } }),
  };
}

let db: ReturnType<typeof fakeSupabase>;
let onRows: ReturnType<typeof vi.fn<(rows: Item[]) => void>>;
let stop: () => void;

const a = { id: "a" };
const b = { id: "b" };
const nextPoll = () => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

beforeEach(() => {
  vi.useFakeTimers();
  db = fakeSupabase();
  onRows = vi.fn();
  stop = watchTable<Item>(db.client, "items", onRows);
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("watchTable", () => {
  it("loads right away, without waiting for Realtime", async () => {
    await db.finishLoad([a]);
    expect(onRows).toHaveBeenLastCalledWith([a]);
  });

  it("polls while Realtime is not connected", async () => {
    await db.finishLoad([a]);
    await nextPoll();
    expect(db.loadCount()).toBe(2);
    await db.finishLoad([b, a]);
    expect(onRows).toHaveBeenLastCalledWith([b, a]);

    db.status("CHANNEL_ERROR");
    await nextPoll();
    expect(db.loadCount()).toBe(3);
  });

  it("never overlaps loads when one is slow", async () => {
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5);
    expect(db.loadCount()).toBe(1);
  });

  it("reloads once on connecting, then stops polling", async () => {
    await db.finishLoad([a]);
    db.status("SUBSCRIBED");
    expect(db.loadCount()).toBe(2);
    await db.finishLoad([b, a]);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 10);
    expect(db.loadCount()).toBe(2);
  });

  it("loads again when Realtime connects in the middle of a load", async () => {
    db.status("SUBSCRIBED");
    expect(db.loadCount()).toBe(1);
    await db.finishLoad([a]);
    expect(db.loadCount()).toBe(2);
    await db.finishLoad([b, a]);
    expect(onRows).toHaveBeenLastCalledWith([b, a]);
  });

  it.each(["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"])(
    "resumes polling after %s, and stops again on reconnecting",
    async (lost) => {
      await db.finishLoad([a]);
      db.status("SUBSCRIBED");
      await db.finishLoad([a]);

      db.status(lost);
      expect(db.loadCount()).toBe(3);
      await db.finishLoad([a]);
      await nextPoll();
      expect(db.loadCount()).toBe(4);
      await db.finishLoad([a]);

      db.status("SUBSCRIBED");
      expect(db.loadCount()).toBe(5);
      await db.finishLoad([a]);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 10);
      expect(db.loadCount()).toBe(5);
    },
  );

  it("applies inserts, updates and deletes, ignoring a repeated insert", async () => {
    await db.finishLoad([a]);
    db.event("INSERT", b);
    db.event("INSERT", b);
    expect(onRows).toHaveBeenLastCalledWith([b, a]);
    db.event("UPDATE", { id: "a", status: "confirmed" });
    expect(onRows).toHaveBeenLastCalledWith([b, { id: "a", status: "confirmed" }]);
    db.event("DELETE", b);
    expect(onRows).toHaveBeenLastCalledWith([{ id: "a", status: "confirmed" }]);
  });

  it("keeps changes that arrive while a load is running", async () => {
    await db.finishLoad([a, b]);
    db.status("SUBSCRIBED");
    db.event("INSERT", { id: "c" });
    db.event("UPDATE", { id: "a", status: "confirmed" });
    db.event("DELETE", b);
    await db.finishLoad([a, b]); // Read before those changes.
    expect(onRows).toHaveBeenLastCalledWith([{ id: "c" }, { id: "a", status: "confirmed" }]);
  });

  it("drops rows that were deleted while disconnected", async () => {
    await db.finishLoad([a, b]);
    await nextPoll();
    await db.finishLoad([a]);
    expect(onRows).toHaveBeenLastCalledWith([a]);
  });

  it("keeps the rows after a failed load and retries, even when connected", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.finishLoad([a]);
    db.status("SUBSCRIBED");
    await db.finishLoad(null, { message: "offline" });
    expect(onRows).toHaveBeenLastCalledWith([a]);
    expect(log).toHaveBeenCalled();
    await nextPoll();
    expect(db.loadCount()).toBe(3);
  });

  it("does nothing more once stopped", async () => {
    stop();
    await db.finishLoad([a]);
    db.status("CLOSED");
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(onRows).not.toHaveBeenCalled();
    expect(db.loadCount()).toBe(1);
    expect(db.removeChannel).toHaveBeenCalledWith(db.channel);
  });
});
