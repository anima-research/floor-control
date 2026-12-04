/**
 * Deterministic stateful property-based fuzzer for FloorBook & FluidFairnessLogic.
 *
 * Zero external dependencies: uses a seeded Mulberry32 PRNG to execute thousands
 * of randomized interleaved protocol operations and asserts ALL 7 FLOOR-RFC-001
 * FloorBook invariants after EVERY single step, plus:
 *   - exact O(1) activeBidByParticipant index coherence against full-book scan,
 *   - bit-for-bit deterministic replay equivalence,
 *   - process-restart epoch-death restoration invariants,
 *   - FluidFairnessLogic anti-starvation & fairness properties,
 *   - high-churn scalability (10,000+ historical bids).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { FloorBook } from '../src/book.js';
import { FloorService } from '../src/service.js';
import { FluidFairnessLogic, ChairedLogic } from '../src/logics.js';
import type { Bid, BidState, Receipt, ReadinessKind } from '../src/types.js';

const ACTIVE_STATES: ReadonlySet<BidState> = new Set(['open', 'granted', 'stale', 'suspended']);
const READINESS_KINDS: readonly ReadinessKind[] = ['intent', 'prepared', 'manual', 'urgent'];

/** Seeded Mulberry32 PRNG (deterministic across all JS runtimes). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, maxExclusive: number): number {
  return Math.floor(rng() * maxExclusive);
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[randInt(rng, items.length)];
}

/**
 * Verifies all 7 FLOOR-RFC-001 FloorBook invariants against the full book state.
 */
function assertBookInvariants(
  book: FloorBook,
  seenReceipts: Map<string, Receipt>,
  seenGrantIds: Set<string>,
  stepLabel: string,
): void {
  const bids = book.listBids();
  const open = book.openBids();
  const live = book.liveGrant;
  const contract = book.currentContract;

  // Invariant 1 & 5: At most one active (open|granted|stale|suspended) bid per participant,
  // and openBids() matches a full linear filter of listBids() in exact insertion order.
  const activeByParticipant = new Map<string, Bid>();
  const expectedOpen: Bid[] = [];
  const grantedBids: Bid[] = [];
  for (const b of bids) {
    if (ACTIVE_STATES.has(b.state)) {
      const prev = activeByParticipant.get(b.participantId);
      assert.equal(
        prev,
        undefined,
        `[${stepLabel}] participant ${b.participantId} has two active bids: ${prev?.bidId} (${prev?.state}) and ${b.bidId} (${b.state})`,
      );
      activeByParticipant.set(b.participantId, b);
    }
    if (b.state === 'open') expectedOpen.push(b);
    if (b.state === 'granted') grantedBids.push(b);
  }
  assert.deepEqual(
    open.map((b) => b.bidId),
    expectedOpen.map((b) => b.bidId),
    `[${stepLabel}] openBids() must match full linear scan in exact order`,
  );

  // Invariant 3: Revoke-before-regrant — at most one live grant and exact 1:1 with granted bid.
  if (live === null) {
    assert.equal(grantedBids.length, 0, `[${stepLabel}] granted bid exists without liveGrant`);
  } else {
    assert.equal(grantedBids.length, 1, `[${stepLabel}] liveGrant requires exactly one granted bid`);
    const gb = grantedBids[0];
    assert.equal(live.bidId, gb.bidId, `[${stepLabel}] liveGrant.bidId matches granted bid`);
    assert.equal(live.participantId, gb.participantId, `[${stepLabel}] liveGrant.participantId matches granted bid`);
    assert.notEqual(live.state, 'terminal', `[${stepLabel}] liveGrant is never terminal`);
    assert.equal(book.receiptFor(live.grantId), undefined, `[${stepLabel}] liveGrant has no terminal receipt yet`);

    // Invariant 2: Positive finite expiry on every live grant.
    assert.ok(Number.isFinite(live.acceptBy), `[${stepLabel}] acceptBy must be finite`);
    assert.ok(Number.isFinite(live.leaseUntil), `[${stepLabel}] leaseUntil must be finite`);
    assert.ok(Number.isFinite(live.speechLeaseMs) && live.speechLeaseMs > 0, `[${stepLabel}] speechLeaseMs must be positive finite`);
    assert.ok(live.acceptBy > live.grantedAt, `[${stepLabel}] acceptBy > grantedAt`);
    assert.ok(live.leaseUntil > live.grantedAt, `[${stepLabel}] leaseUntil > grantedAt`);

    // Invariant 4: Exact revision and current contract binding.
    assert.equal(live.bidRevision, gb.revision, `[${stepLabel}] grant must bind exact bid revision`);
    assert.ok(contract !== null, `[${stepLabel}] liveGrant requires an active contract`);
    assert.equal(live.logicEpoch, contract.logicEpoch, `[${stepLabel}] liveGrant bound to current logicEpoch`);
    assert.equal(live.contractDigest, contract.contractDigest, `[${stepLabel}] liveGrant bound to current contractDigest`);
    assert.equal(live.processEpoch, book.processEpoch, `[${stepLabel}] liveGrant bound to current processEpoch`);
  }

  // Invariant 6: Idempotent immutable terminal receipts for all known grants.
  for (const gid of seenGrantIds) {
    const r = book.receiptFor(gid);
    if (r) {
      const prev = seenReceipts.get(gid);
      if (prev) {
        assert.equal(r, prev, `[${stepLabel}] terminal receipt for ${gid} must be strictly immutable/identical`);
      } else {
        seenReceipts.set(gid, r);
      }
      assert.notEqual(live?.grantId, gid, `[${stepLabel}] terminated grant ${gid} must not be live`);
    }
  }

  // Invariant 7: Monotonic event log sequence numbers and non-decreasing timestamps.
  const log = book.eventLog();
  for (let i = 0; i < log.length; i++) {
    assert.equal(log[i].seq, i + 1, `[${stepLabel}] event seq must be strictly contiguous`);
    if (i > 0) {
      assert.ok(log[i].at >= log[i - 1].at, `[${stepLabel}] event timestamps must be non-decreasing`);
    }
  }
}

/** Runs one full seeded stateful fuzzing session and returns its event log + final bids. */
function runFuzzSession(seed: number, steps: number): { logJson: string; bidsJson: string; opsExecuted: number } {
  const rng = mulberry32(seed);
  const participants = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'];
  const heads = ['head-1', 'head-2', 'head-3', 'head-4'];
  const contracts = [
    new FluidFairnessLogic({ speechLeaseMs: 1_000 }).contract,
    new ChairedLogic('chair-0').contract,
    new FluidFairnessLogic({ speechLeaseMs: 2_500 }).contract,
  ];

  const book = new FloorBook(`room-fuzz-${seed}`, `pe-fuzz-${seed}`);
  let now = 1_000_000;
  let bidSeq = 0;
  const seenReceipts = new Map<string, Receipt>();
  const seenGrantIds = new Set<string>();

  book.activateContract(contracts[0], now);
  assertBookInvariants(book, seenReceipts, seenGrantIds, `seed=${seed} init`);

  for (let step = 0; step < steps; step++) {
    now += randInt(rng, 250); // monotonic explicit clock
    const roll = rng();
    const label = `seed=${seed} step=${step}`;

    if (roll < 0.03) {
      // activateContract (logic swap / epoch bump)
      const prevEpoch = book.currentContract!.logicEpoch;
      const prevLive = book.liveGrant;
      book.activateContract(pick(rng, contracts), now);
      assert.equal(book.currentContract!.logicEpoch, prevEpoch + 1, `[${label}] epoch increments`);
      assert.equal(book.liveGrant, null, `[${label}] epoch death revokes live grant`);
      if (prevLive) {
        assert.equal(book.receiptFor(prevLive.grantId)?.terminal, 'revoked');
      }
    } else if (roll < 0.23) {
      // createBid (fresh or replace; may throw if participant holds granted bid)
      const p = pick(rng, participants);
      const liveBefore = book.liveGrant;
      const bidId = `b-${++bidSeq}`;
      const expiresAt = rng() < 0.35 ? now + 50 + randInt(rng, 1500) : null;
      const heldGrant = liveBefore && liveBefore.participantId === p;
      if (heldGrant) {
        assert.throws(
          () =>
            book.createBid(
              { participantId: p, bidId, readinessKind: pick(rng, READINESS_KINDS), createdAt: now, expiresAt },
              now,
            ),
          /release or decline before rebidding/,
        );
      } else {
        book.createBid(
          { participantId: p, bidId, readinessKind: pick(rng, READINESS_KINDS), createdAt: now, expiresAt },
          now,
        );
      }
      // Invariant 1: a bid never self-grants.
      assert.equal(book.liveGrant, liveBefore, `[${label}] createBid must never alter liveGrant`);
    } else if (roll < 0.33) {
      // amendBid
      const all = book.listBids();
      if (all.length > 0) {
        const target = pick(rng, all);
        const canAmend = target.state === 'open' || target.state === 'stale' || target.state === 'suspended';
        if (canAmend) {
          const prevRev = target.revision;
          const prevCreatedAt = target.createdAt;
          const amended = book.amendBid(
            target.bidId,
            { readinessKind: pick(rng, READINESS_KINDS), subjectRef: `subj-${step}` },
            now,
          );
          assert.equal(amended.revision, prevRev + 1);
          assert.equal(amended.createdAt, prevCreatedAt);
          assert.equal(amended.state, 'open');
        } else {
          assert.throws(() => book.amendBid(target.bidId, { subjectRef: `bad-${step}` }, now));
        }
      }
    } else if (roll < 0.41) {
      // cancelBid (withdrawBid — including on historical terminal bids!)
      const all = book.listBids();
      if (all.length > 0) {
        const target = pick(rng, all);
        if (target.state === 'granted') {
          assert.throws(() => book.cancelBid(target.bidId, now), /cancel the grant/);
        } else {
          book.cancelBid(target.bidId, now);
          assert.equal(target.state, 'cancelled');
        }
      }
    } else if (roll < 0.45) {
      // substituteBid
      const all = book.listBids();
      if (all.length > 0) {
        const target = pick(rng, all);
        if (target.state === 'open' || target.state === 'stale') {
          book.substituteBid(target.bidId, `rec-${step}`, now);
          assert.equal(target.state, 'substituted');
        } else {
          assert.throws(() => book.substituteBid(target.bidId, `rec-${step}`, now));
        }
      }
    } else if (roll < 0.60) {
      // offerGrant (valid + adversarial stale-revision / suspended / double-grant checks)
      const open = book.openBids();
      const all = book.listBids();
      if (book.liveGrant && open.length > 0) {
        // Adversarial revoke-before-regrant check (contract binding checked first)
        const cand = pick(rng, open);
        const cur = book.currentContract!;
        const expectedErr =
          cand.logicEpoch !== cur.logicEpoch || cand.contractDigest !== cur.contractDigest
            ? /previous contract/
            : /revoke-before-regrant/;
        assert.throws(
          () => book.offerGrant(cand.bidId, cand.revision, { acceptBy: now + 500, speechLeaseMs: 1000 }, now),
          expectedErr,
        );
      } else if (!book.liveGrant && open.length > 0) {
        const cand = pick(rng, open);
        const cur = book.currentContract!;
        if (cand.logicEpoch !== cur.logicEpoch || cand.contractDigest !== cur.contractDigest) {
          // A suspended bid from an older contract epoch reactivated via noteHead
          // must still be refused by offerGrant until re-affirmed against the current contract.
          assert.throws(
            () => book.offerGrant(cand.bidId, cand.revision, { acceptBy: now + 500, speechLeaseMs: 1000 }, now),
            /previous contract/,
          );
        } else if (rng() < 0.15) {
          // Adversarial stale revision check
          assert.throws(
            () => book.offerGrant(cand.bidId, cand.revision - 1, { acceptBy: now + 500, speechLeaseMs: 1000 }, now),
            /stale bid revision/,
          );
        } else {
          const g = book.offerGrant(
            cand.bidId,
            cand.revision,
            { acceptBy: now + 200 + randInt(rng, 400), speechLeaseMs: 400 + randInt(rng, 600) },
            now,
          );
          seenGrantIds.add(g.grantId);
        }
      } else if (!book.liveGrant && all.length > 0) {
        // Adversarial offer against a suspended bid emits book/invariant and throws
        const suspended = all.find((b) => b.state === 'suspended');
        if (suspended && rng() < 0.25) {
          assert.throws(
            () => book.offerGrant(suspended.bidId, suspended.revision, { acceptBy: now + 500, speechLeaseMs: 1000 }, now),
            /invariant/,
          );
        }
      }
    } else if (roll < 0.68) {
      // acceptGrant (timely or late)
      const g = book.liveGrant;
      if (g && g.state === 'offered') {
        if (now <= g.acceptBy) {
          const accepted = book.acceptGrant(g.grantId, now);
          assert.equal(accepted.state, 'accepted');
          assert.equal(accepted.leaseUntil, now + accepted.speechLeaseMs);
        } else {
          assert.throws(() => book.acceptGrant(g.grantId, now), /late accept refused/);
          assert.equal(book.receiptFor(g.grantId)?.terminal, 'offer-expired');
        }
      }
    } else if (roll < 0.76) {
      // declineGrant (standard or stale-head suspension)
      const g = book.liveGrant;
      if (g) {
        const staleHead = rng() < 0.5;
        const blockedHead = staleHead ? pick(rng, heads) : undefined;
        const r = book.declineGrant(g.grantId, now, staleHead ? 'stale-head' : 'busy', blockedHead);
        assert.equal(r.terminal, 'declined');
        if (staleHead) {
          const b = book.listBids().find((x) => x.bidId === g.bidId)!;
          assert.equal(b.state, 'suspended');
          assert.equal(b.suspendedOnHead, blockedHead ?? null);
        }
      }
    } else if (roll < 0.81) {
      // noteHead (head advance or idempotent repeat)
      book.noteHead(pick(rng, heads), now);
    } else if (roll < 0.87) {
      // releaseGrant (plus occasional idempotency check on already-terminal grant)
      const g = book.liveGrant;
      if (g) {
        const r1 = book.releaseGrant(g.grantId, now);
        assert.equal(r1.terminal, 'released');
        // Idempotent re-termination check
        const r2 = book.revokeGrant(g.grantId, now, 'duplicate after release');
        assert.equal(r2, r1);
      }
    } else if (roll < 0.91) {
      // revokeGrant or continueGrant
      const g = book.liveGrant;
      if (g) {
        if (rng() < 0.5) {
          const r = book.revokeGrant(g.grantId, now, 'moderator');
          assert.equal(r.terminal, 'revoked');
        } else {
          const extended = book.continueGrant(g.grantId, now + 800, now);
          assert.equal(extended.leaseUntil, now + 800);
        }
      }
    } else if (roll < 0.96) {
      // tick (expire overdue offers, leases, and open bids)
      book.tick(now);
    } else {
      // acknowledged() — strictly non-mutating neutral trace
      const bidsBefore = JSON.stringify(book.listBids());
      const grantBefore = JSON.stringify(book.liveGrant);
      book.acknowledged(`msg-${step}`, pick(rng, participants), now);
      assert.equal(JSON.stringify(book.listBids()), bidsBefore, `[${label}] acknowledged() must not mutate bids`);
      assert.equal(JSON.stringify(book.liveGrant), grantBefore, `[${label}] acknowledged() must not mutate liveGrant`);
    }

    assertBookInvariants(book, seenReceipts, seenGrantIds, label);

    // Periodic process-restart epoch-death restoration check (doesn't alter live book)
    if (step > 0 && step % 250 === 0) {
      const restored = FloorBook.restore(book.roomId, `pe-restored-${seed}-${step}`, book.listBids(), now);
      assert.equal(restored.liveGrant, null, `[${label}] restored book must have no live grant`);
      assert.ok(
        restored.listBids().every((b) => b.state === 'stale'),
        `[${label}] restored durable bids must all arrive stale`,
      );
      restored.activateContract(contracts[0], now);
      assertBookInvariants(restored, new Map(), new Set(), `${label} restored`);
    }
  }

  return {
    logJson: JSON.stringify(book.eventLog()),
    bidsJson: JSON.stringify(book.listBids()),
    opsExecuted: steps,
  };
}

describe('FloorBook deterministic stateful property-based fuzzer', () => {
  it('preserves all 7 FLOOR-RFC-001 invariants across 5 seeds × 1,000 randomized interleaved steps', () => {
    const seeds = [1, 42, 1337, 20260818, 999991];
    let totalSteps = 0;
    for (const seed of seeds) {
      const result = runFuzzSession(seed, 1000);
      totalSteps += result.opsExecuted;
    }
    assert.equal(totalSteps, 5000);
  });

  it('replays bit-for-bit identical event logs and book state across identical seeds', () => {
    const runA = runFuzzSession(314159, 600);
    const runB = runFuzzSession(314159, 600);
    assert.equal(runA.logJson, runB.logJson, 'event logs must replay identically');
    assert.equal(runA.bidsJson, runB.bidsJson, 'final bid state must replay identically');
  });

  it('maintains O(1) activeBidByParticipant coherence under 10,000 sequential create/release/cancel cycles', () => {
    const book = new FloorBook('room-scale', 'pe-scale');
    const contract = new FluidFairnessLogic({ speechLeaseMs: 1_000 }).contract;
    let now = 1_000_000;
    book.activateContract(contract, now);

    const participants = ['p0', 'p1', 'p2', 'p3', 'p4'];
    for (let i = 0; i < 10_000; i++) {
      now += 10;
      const p = participants[i % participants.length];
      const b = book.createBid(
        { participantId: p, bidId: `scale-${i}`, readinessKind: 'prepared', createdAt: now, expiresAt: null },
        now,
      );
      if (i % 3 === 0) {
        const g = book.offerGrant(b.bidId, b.revision, { acceptBy: now + 500, speechLeaseMs: 1000 }, now);
        book.acceptGrant(g.grantId, now + 1);
        book.releaseGrant(g.grantId, now + 2);
      } else {
        book.cancelBid(b.bidId, now + 1);
      }
    }

    assert.equal(book.listBids().length, 10_000);
    assert.equal(book.openBids().length, 0);
    assert.equal(book.liveGrant, null);
    // Cancelling a historical terminal bid must not corrupt a newly created active bid.
    const fresh = book.createBid(
      { participantId: 'p0', bidId: 'fresh-after-10k', readinessKind: 'intent', createdAt: now + 5, expiresAt: null },
      now + 5,
    );
    book.cancelBid('scale-0', now + 6);
    assert.deepEqual(book.openBids().map((b) => b.bidId), [fresh.bidId]);
    // Replacement still resolves in O(1) against the active bid.
    const replaced = book.createBid(
      { participantId: 'p0', bidId: 'fresh-replace', readinessKind: 'urgent', createdAt: now + 7, expiresAt: null },
      now + 7,
    );
    assert.equal(replaced.bidId, fresh.bidId);
    assert.equal(replaced.revision, 2);
  });
});

describe('FluidFairnessLogic anti-starvation property test', () => {
  it('gives every persistently active responsive participant bounded fair turns across 300 randomized rounds', () => {
    const rng = mulberry32(20261204);
    const svc = new FloorService('pe-fairness');
    const logic = new FluidFairnessLogic({ speechLeaseMs: 1_000, acceptTtlMs: { intent: 500, prepared: 500, urgent: 500 } });
    let now = 5_000_000;
    const room = svc.registerRoom('loopback://fair', 'auth:fuzz', logic, now);

    const activeParticipants = ['p1', 'p2', 'p3', 'p4', 'p5'];
    const counts = new Map<string, number>(activeParticipants.map((p) => [p, 0]));
    const lastTurn = new Map<string, number>(activeParticipants.map((p) => [p, -1]));
    let maxGap = 0;
    let bidCounter = 0;

    // Seed all participants with open bids.
    for (const p of activeParticipants) {
      room.book.createBid(
        { participantId: p, bidId: `init-${++bidCounter}`, readinessKind: 'intent', createdAt: ++now, expiresAt: null },
        now,
      );
    }

    const ROUNDS = 300;
    for (let round = 0; round < ROUNDS; round++) {
      now += 10;
      const { grant } = svc.arbitrate(room.roomId, now);
      assert.ok(grant, `round ${round}: expected a grant when all participants have open bids`);
      const holder = grant.participantId;

      // Verify no double-holding while 4 other responsive participants are waiting.
      if (round > 0) {
        const prev = lastTurn.get(holder)!;
        if (prev >= 0) {
          assert.notEqual(prev, round - 1, `round ${round}: ${holder} double-held while others waited`);
          maxGap = Math.max(maxGap, round - prev);
        }
      }
      counts.set(holder, (counts.get(holder) ?? 0) + 1);
      lastTurn.set(holder, round);

      // Participant accepts and releases cleanly, then re-enters the queue.
      svc.accept(room.roomId, grant.grantId, now + 5);
      svc.release(room.roomId, grant.grantId, now + 20);
      now += 25;

      // Occasionally inject an idle-participant bid edit to verify replacement preserves fairness.
      if (rng() < 0.3) {
        const editor = pick(rng, activeParticipants);
        if (editor !== holder) {
          room.book.createBid(
            { participantId: editor, bidId: `edit-${++bidCounter}`, readinessKind: 'prepared', createdAt: now, expiresAt: null },
            now,
          );
        }
      }

      // Holder places a fresh bid after consuming their turn.
      room.book.createBid(
        { participantId: holder, bidId: `rebid-${++bidCounter}`, readinessKind: 'intent', createdAt: now + 1, expiresAt: null },
        now + 1,
      );
    }

    // Exact fairness: 300 rounds across 5 participants => 60 turns each, max gap === 5.
    for (const p of activeParticipants) {
      assert.equal(counts.get(p), ROUNDS / activeParticipants.length, `${p} must receive exact fair share`);
    }
    assert.equal(maxGap, activeParticipants.length, 'inter-grant gap must never exceed N participants');
  });
});
