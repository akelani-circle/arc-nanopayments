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

import type { SupabaseClient } from "@supabase/supabase-js";

export const POLL_INTERVAL_MS = 3_000;

type Row = { id: string };
type Change<T> =
  | { type: "INSERT" | "UPDATE"; row: T }
  | { type: "DELETE"; row: Row };

function applyChange<T extends Row>(rows: T[], change: Change<T>): T[] {
  const { type, row } = change;
  switch (type) {
    case "INSERT":
      return rows.some((r) => r.id === row.id) ? rows : [row, ...rows];
    case "UPDATE":
      return rows.map((r) => (r.id === row.id ? row : r));
    case "DELETE":
      return rows.filter((r) => r.id !== row.id);
  }
}

/**
 * Keeps `onRows` up to date with every row of `table`, newest first.
 *
 * Rows load right away. Realtime then delivers the changes, and while it is not
 * connected (some hosts block websockets) the table is polled instead. Each time
 * Realtime connects, the rows load once more to pick up anything missed.
 *
 * Returns a function that stops watching.
 */
export function watchTable<T extends Row>(
  supabase: SupabaseClient,
  table: string,
  onRows: (rows: T[]) => void,
): () => void {
  let rows: T[] = [];
  let live = false;
  let stopped = false;
  let loading = false;
  let loadAgain = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Changes received during a load, which its result may not include yet.
  let changesDuringLoad: Change<T>[] = [];

  async function load() {
    if (loading) {
      loadAgain = true;
      return;
    }
    clearTimeout(timer);
    loading = true;

    let failed: boolean;
    do {
      loadAgain = false;
      changesDuringLoad = [];

      const { data, error } = await supabase
        .from(table)
        .select("*")
        .order("created_at", { ascending: false });
      if (stopped) return;

      failed = error !== null;
      if (error) {
        console.error(`Failed to fetch ${table}:`, error.message);
      } else {
        rows = changesDuringLoad.reduce(applyChange<T>, data as T[]);
      }
      onRows(rows);
    } while (loadAgain);

    loading = false;
    if (!live || failed) timer = setTimeout(load, POLL_INTERVAL_MS);
  }

  function onChange(change: Change<T>) {
    if (loading) changesDuringLoad.push(change);
    rows = applyChange(rows, change);
    onRows(rows);
  }

  const channel = supabase
    .channel(`${table}-realtime`, {
      // Report SUBSCRIBED only once changes are really being delivered.
      config: { postgres_changes_options: { wait: true } },
    })
    .on<T>("postgres_changes", { event: "*", schema: "public", table }, (payload) => {
      onChange(
        payload.eventType === "DELETE"
          ? { type: "DELETE", row: payload.old as Row }
          : { type: payload.eventType, row: payload.new },
      );
    })
    .subscribe((status) => {
      if (stopped) return;
      const wasLive = live;
      live = status === "SUBSCRIBED";
      if (live || wasLive) void load();
    });

  void load();

  return () => {
    stopped = true;
    clearTimeout(timer);
    void supabase.removeChannel(channel);
  };
}
