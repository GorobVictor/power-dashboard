import assert from "node:assert/strict";
import test from "node:test";
import { nextPollAt, observePing, type PowerStatus } from "../src/server/power/monitor.ts";

test("polling is scheduled every second without waiting again after a slow probe", () => {
  assert.equal(nextPollAt(10_000, 10_100, 1_000), 11_000);
  assert.equal(nextPollAt(10_000, 11_100, 1_000), 11_100);
  assert.equal(nextPollAt(11_100, 11_200, 1_000), 12_100);
});

test("only three consecutive misses confirm an outage, dated to the first miss", () => {
  let status: PowerStatus | undefined = "online";
  let missedPings: ReturnType<typeof observePing>["missedPings"] = null;
  function probe(result: boolean | null, milliseconds: number) {
    const observation = observePing(status, missedPings, result, new Date(milliseconds));
    status = observation.status;
    missedPings = observation.missedPings;
    return [status, observation.eventAt.getTime()];
  }

  assert.deepEqual(probe(false, 1_000), ["online", 1_000]);
  assert.deepEqual(probe(true, 2_000), ["online", 2_000]);
  assert.deepEqual(probe(false, 3_000), ["online", 3_000]);
  assert.deepEqual(probe(false, 4_000), ["online", 4_000]);
  assert.deepEqual(probe(true, 5_000), ["online", 5_000]);
  assert.deepEqual(probe(false, 6_000), ["online", 6_000]);
  assert.deepEqual(probe(false, 7_000), ["online", 7_000]);
  assert.deepEqual(probe(false, 8_000), ["offline", 6_000]);
  assert.deepEqual(probe(false, 9_000), ["offline", 9_000]);
  assert.deepEqual(probe(true, 10_000), ["online", 10_000]);
});

test("a ping error interrupts the sequence of missed replies", () => {
  const first = observePing("online", null, false, new Date(1_000));
  const error = observePing(first.status, first.missedPings, null, new Date(2_000));
  assert.equal(error.status, "unknown");
  assert.equal(error.missedPings, null);
  const afterError = observePing(error.status, error.missedPings, false, new Date(3_000));
  assert.equal(afterError.status, "unknown");
  assert.deepEqual(afterError.missedPings, { count: 1, firstAt: new Date(3_000) });
});
