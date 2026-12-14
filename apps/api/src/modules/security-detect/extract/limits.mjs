// Limits shared by every container and stream of one document. Exceeding a limit rejects the
// whole document: a partial read of a bomb would only report what the attacker chose to show.
export class Refused extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

export const limitsExceeded = () => new Refused('limitsExceeded');

// What one part may cost, in steps: past it the part is left as it was read so far.
class Meter {
  over = false;

  constructor(steps,onSpent) {
    this.left = steps;
    this.onSpent = onSpent;
  }

  spend(steps) {
    this.left -= steps;
    this.onSpent(steps);
    if (this.left<0) this.over = true;
  }
}

export class Budget {
  entries = 0;
  inflated = 0;
  steps = 0;

  constructor(limits) {
    this.maxEntries = limits.maxEntries ?? 2000;
    this.maxInflated = limits.maxInflated ?? 100_000_000;
    this.maxEntryInflated = limits.maxEntryInflated ?? 40_000_000;
    this.maxRatio = limits.maxRatio ?? 200;
    this.ratioFloor = limits.ratioFloor ?? 4_000_000;
    this.maxDepth = limits.maxDepth ?? 3;
    this.maxSteps = limits.maxSteps ?? 40_000_000;
    this.stepsPerByte = limits.stepsPerByte ?? 32;
  }

  part() {
    if (++this.entries>this.maxEntries) throw limitsExceeded();
  }

  // Reading an honest part takes steps in proportion to its size.
  meter(bytes) {
    return new Meter(Math.min(bytes*this.stepsPerByte,this.maxSteps-this.steps),steps=>{ this.steps += steps; });
  }

  // Remaining inflated bytes for one part, never more than the per-part limit.
  allowance() {
    return Math.max(0,Math.min(this.maxEntryInflated,this.maxInflated-this.inflated));
  }

  inflate(bytes,compressed,ratio=true) {
    this.inflated += bytes;
    if (this.inflated>this.maxInflated) throw limitsExceeded();
    if (ratio && bytes>this.ratioFloor && compressed>0 && bytes/compressed>this.maxRatio) throw limitsExceeded();
  }
}
