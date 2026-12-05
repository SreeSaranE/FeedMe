import assert from 'node:assert/strict';
import test from 'node:test';

import { createFeedToggleQueue } from '../src/features/feeds/toggleQueue.ts';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test('optimistically updates synchronously and keeps confirmed state without flicker', async () => {
  const req = createDeferred();
  const serverState = { f1: true };
  const optimistic = {};
  const observedEffective = [];
  let settledCount = 0;

  const recordEffective = () => {
    observedEffective.push(optimistic.f1 ?? serverState.f1);
  };

  const queue = createFeedToggleQueue({
    updateRemote: () => req.promise,
    getResultEnabled: (res) => res.is_enabled,
    onOptimisticChange: (id, enabled) => {
      if (enabled === undefined) delete optimistic[id];
      else optimistic[id] = enabled;
      recordEffective();
    },
    onConfirmed: (id, res, isSettled) => {
      serverState[id] = res.is_enabled;
      if (isSettled) settledCount += 1;
    },
    onReverted: () => {
      assert.fail('should not revert on success');
    },
  });

  queue.toggle('f1', false, true);
  assert.equal(optimistic.f1, false);
  assert.equal(queue.hasPending('f1'), true);

  req.resolve({ id: 'f1', is_enabled: false });
  await flushMicrotasks();

  assert.equal(serverState.f1, false);
  assert.equal(optimistic.f1, undefined);
  assert.equal(queue.hasPending('f1'), false);
  assert.equal(settledCount, 1);
  assert.deepEqual(observedEffective, [false, false]);
});

test('reverts to previous state and surfaces error when API fails', async () => {
  const req = createDeferred();
  const serverState = { f1: true };
  const optimistic = {};
  const errors = [];

  const queue = createFeedToggleQueue({
    updateRemote: () => req.promise,
    getResultEnabled: (res) => res.is_enabled,
    onOptimisticChange: (id, enabled) => {
      if (enabled === undefined) delete optimistic[id];
      else optimistic[id] = enabled;
    },
    onConfirmed: () => {
      assert.fail('should not confirm on failure');
    },
    onReverted: (id, confirmedEnabled, err) => {
      serverState[id] = confirmedEnabled;
      errors.push(err);
    },
  });

  queue.toggle('f1', false, true);
  assert.equal(optimistic.f1, false);

  const failure = new Error('Network error');
  req.reject(failure);
  await flushMicrotasks();

  assert.equal(optimistic.f1, undefined);
  assert.equal(serverState.f1, true);
  assert.equal(queue.hasPending('f1'), false);
  assert.deepEqual(errors, [failure]);
});

test('serializes rapid toggles on same feed (ON -> OFF -> ON) without out-of-order writes or flicker', async () => {
  const calls = [];
  const serverState = { f1: true };
  const optimistic = {};
  let settledCount = 0;

  const queue = createFeedToggleQueue({
    updateRemote: (id, enabled) => {
      const deferred = createDeferred();
      calls.push({ id, enabled, deferred });
      return deferred.promise;
    },
    getResultEnabled: (res) => res.is_enabled,
    onOptimisticChange: (id, enabled) => {
      if (enabled === undefined) delete optimistic[id];
      else optimistic[id] = enabled;
    },
    onConfirmed: (id, res, isSettled) => {
      serverState[id] = res.is_enabled;
      if (isSettled) settledCount += 1;
    },
    onReverted: () => {
      assert.fail('should not revert');
    },
  });

  queue.toggle('f1', false, true);
  queue.toggle('f1', true, true);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].enabled, false);
  assert.equal(optimistic.f1, true);

  calls[0].deferred.resolve({ is_enabled: false });
  await flushMicrotasks();

  assert.equal(optimistic.f1, true);
  assert.equal(settledCount, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].enabled, true);

  calls[1].deferred.resolve({ is_enabled: true });
  await flushMicrotasks();

  assert.equal(optimistic.f1, undefined);
  assert.equal(serverState.f1, true);
  assert.equal(settledCount, 1);
});

test('coalesces ON -> OFF -> ON -> OFF into a single API request', async () => {
  const calls = [];
  const serverState = { f1: true };
  const optimistic = {};

  const queue = createFeedToggleQueue({
    updateRemote: (_id, enabled) => {
      const deferred = createDeferred();
      calls.push({ enabled, deferred });
      return deferred.promise;
    },
    getResultEnabled: (res) => res.is_enabled,
    onOptimisticChange: (id, enabled) => {
      if (enabled === undefined) delete optimistic[id];
      else optimistic[id] = enabled;
    },
    onConfirmed: (id, res) => {
      serverState[id] = res.is_enabled;
    },
    onReverted: () => {
      assert.fail('should not revert');
    },
  });

  queue.toggle('f1', false, true);
  queue.toggle('f1', true, true);
  queue.toggle('f1', false, true);

  assert.equal(calls.length, 1);
  assert.equal(optimistic.f1, false);

  calls[0].deferred.resolve({ is_enabled: false });
  await flushMicrotasks();

  assert.equal(calls.length, 1);
  assert.equal(optimistic.f1, undefined);
  assert.equal(serverState.f1, false);
});

test('reverts to last confirmed backend state if follow-up rapid toggle fails', async () => {
  const calls = [];
  const serverState = { f1: true };
  const optimistic = {};
  const revertedTo = [];

  const queue = createFeedToggleQueue({
    updateRemote: (_id, enabled) => {
      const deferred = createDeferred();
      calls.push({ enabled, deferred });
      return deferred.promise;
    },
    getResultEnabled: (res) => res.is_enabled,
    onOptimisticChange: (id, enabled) => {
      if (enabled === undefined) delete optimistic[id];
      else optimistic[id] = enabled;
    },
    onConfirmed: (id, res) => {
      serverState[id] = res.is_enabled;
    },
    onReverted: (id, confirmedEnabled) => {
      serverState[id] = confirmedEnabled;
      revertedTo.push(confirmedEnabled);
    },
  });

  queue.toggle('f1', false, true);
  queue.toggle('f1', true, true);

  calls[0].deferred.resolve({ is_enabled: false });
  await flushMicrotasks();

  assert.equal(calls.length, 2);
  calls[1].deferred.reject(new Error('Server 500'));
  await flushMicrotasks();

  assert.equal(optimistic.f1, undefined);
  assert.equal(serverState.f1, false);
  assert.deepEqual(revertedTo, [false]);
});

test('keeps second feed optimistic while first feed settles and background refetch returns stale data', async () => {
  const reqA = createDeferred();
  const reqB = createDeferred();
  const serverState = { a: true, b: true };
  const optimistic = {};

  const queue = createFeedToggleQueue({
    updateRemote: (id) => (id === 'a' ? reqA.promise : reqB.promise),
    getResultEnabled: (res) => res.is_enabled,
    onOptimisticChange: (id, enabled) => {
      if (enabled === undefined) delete optimistic[id];
      else optimistic[id] = enabled;
    },
    onConfirmed: (id, res) => {
      serverState[id] = res.is_enabled;
    },
    onReverted: () => {
      assert.fail('should not revert');
    },
  });

  queue.toggle('a', false, true);
  queue.toggle('b', false, true);

  reqA.resolve({ is_enabled: false });
  await flushMicrotasks();

  // Simulate background sync refetch returning stale b: true while reqB is still in flight.
  serverState.a = false;
  serverState.b = true;

  assert.equal(optimistic.a ?? serverState.a, false);
  assert.equal(optimistic.b ?? serverState.b, false);

  reqB.resolve({ is_enabled: false });
  await flushMicrotasks();

  assert.equal(optimistic.b, undefined);
  assert.equal(serverState.b, false);
});
