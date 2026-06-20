import { expect } from "chai";
import { CircuitBreaker } from "../../src/utils/CircuitBreaker";

describe("Safety: CircuitBreaker triggers and cooldown", () => {
  it("trips after threshold and recovers after timeout", async () => {
    const cb = new CircuitBreaker({ maxFailures: 3, resetTimeoutMs: 50, cooldownPeriodMs: 10 });
    expect(cb.isTripped()).to.be.false;
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.isTripped()).to.be.true;
    // Wait for reset timeout
    await new Promise(r => setTimeout(r, 60));
    expect(cb.isTripped()).to.be.false;
  });
});

