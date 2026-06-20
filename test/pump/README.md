# Pump.fun Arbitrage Bot Test Suite

This directory contains comprehensive tests for the pump.fun arbitrage bot components.

## Test Files

### 1. BondingCurveCalculator.test.ts
Unit tests for bonding curve mathematics and calculations.

**Test Coverage:**
- `calculateState` - Tests state calculation at various liquidity levels
- `calculateBuyAmount` - Tests token purchase calculations with fees
- `calculateSellAmount` - Tests token sale calculations with fees
- `calculateOptimalTradeSize` - Tests optimal sizing with slippage constraints
- `isNearGraduation` - Tests graduation threshold detection
- `calculateSolToGraduation` - Tests remaining SOL calculations
- `estimateTimeToGraduation` - Tests time estimation based on volume

**Test Cases:** 60+ tests covering normal operations and edge cases

### 2. GraduationMonitor.test.ts
Tests for monitoring token graduations from pump.fun to Raydium.

**Test Coverage:**
- WebSocket connection management
- Event parsing and detection
- Token discovery and monitoring
- Raydium pool detection
- Arbitrage opportunity calculation
- Error handling and recovery

**Test Cases:** 40+ tests with mocked WebSocket and API responses

### 3. ArbitrageDetector.test.ts
Tests for detecting and analyzing arbitrage opportunities.

**Test Coverage:**
- Price monitoring across platforms
- Opportunity detection logic
- Fee calculations (pump.fun, Raydium, cross-chain)
- Optimal trade sizing
- Gas estimation
- Confidence scoring
- Execution plan generation
- Opportunity filtering and ranking

**Test Cases:** 50+ tests covering all arbitrage scenarios

### 4. integration.test.ts
End-to-end integration tests for the complete bot system.

**Test Coverage:**
- Bot initialization and configuration
- Component startup and shutdown
- Complete graduation flow
- Arbitrage opportunity handling
- Error recovery scenarios
- Statistics tracking
- Wallet balance management
- Trade simulation
- Multi-component coordination

**Test Cases:** 30+ integration tests

## Prerequisites

Install dependencies:
```bash
npm install
```

Required packages:
- `@solana/web3.js` - Solana blockchain interaction
- `@coral-xyz/anchor` - Solana program framework
- `axios` - HTTP client for API calls
- `mocha` - Test framework
- `chai` - Assertion library
- `sinon` - Mocking and stubbing
- `ts-node` - TypeScript execution
- `@types/mocha`, `@types/chai`, `@types/sinon` - Type definitions

## Running Tests

### Run all pump.fun tests:
```bash
npm run pump:test
```

### Run specific test suites:
```bash
# Unit tests only (BondingCurveCalculator)
npm run pump:test:unit

# Integration tests only
npm run pump:test:integration

# Individual test files
npx mocha --require ts-node/register test/pump/BondingCurveCalculator.test.ts --timeout 30000
npx mocha --require ts-node/register test/pump/GraduationMonitor.test.ts --timeout 30000
npx mocha --require ts-node/register test/pump/ArbitrageDetector.test.ts --timeout 30000
npx mocha --require ts-node/register test/pump/integration.test.ts --timeout 60000
```

### Run with coverage:
```bash
npx nyc --reporter=html --reporter=text npm run pump:test
```

### Run specific test cases:
```bash
# Run only tests matching a pattern
npx mocha --require ts-node/register test/pump/**/*.test.ts --grep "calculateBuyAmount"

# Run only tests in a describe block
npx mocha --require ts-node/register test/pump/**/*.test.ts --grep "BondingCurveCalculator"
```

## Test Structure

Each test file follows this structure:

```typescript
import { expect } from 'chai';
import { describe, it, beforeEach, afterEach } from 'mocha';
import * as sinon from 'sinon';

describe('Component Name', () => {
  let component: Component;
  let mockDependency: sinon.SinonStub;

  beforeEach(() => {
    // Setup before each test
    mockDependency = sinon.stub();
    component = new Component();
  });

  afterEach(() => {
    // Cleanup after each test
    sinon.restore();
  });

  describe('method name', () => {
    it('should do something', () => {
      const result = component.method();
      expect(result).to.equal(expectedValue);
    });

    it('should handle edge case', () => {
      // Test edge case
    });
  });
});
```

## Mocking Strategy

### Solana Connection
```typescript
const connectionStub = sinon.createStubInstance(Connection);
connectionStub.getBalance.resolves(1000000000); // 1 SOL
connectionStub.onLogs.returns(12345); // Subscription ID
```

### API Calls (axios)
```typescript
const axiosStub = sinon.stub(axios, 'get');
axiosStub.resolves({
  data: {
    // Mock response data
  }
});
```

### File System
```typescript
const fsStub = sinon.stub(fs, 'readFileSync');
fsStub.returns(JSON.stringify(mockData));
```

### WebSocket Events
```typescript
const mockLogs: Logs = {
  signature: 'sig123',
  logs: ['Program log: graduation event'],
  err: null
};
```

## Test Data

### Mock Bonding Curve State
```typescript
const mockState: BondingCurveState = {
  realSolReserves: 50,
  realTokenReserves: 400_000_000,
  virtualSolReserves: 80,
  virtualTokenReserves: 1_473_000_000,
  tokenSupply: 393_100_000,
  marketCapSol: 21.3,
  currentPriceSol: 0.0000543,
  progressToGraduation: 58.8
};
```

### Mock Arbitrage Opportunity
```typescript
const mockOpportunity: ArbitrageOpportunity = {
  type: 'pump_to_raydium',
  tokenMint: 'mint123',
  buyFrom: 'pump.fun',
  sellTo: 'raydium',
  buyPrice: 0.0001,
  sellPrice: 0.00012,
  optimalAmount: 1,
  estimatedProfit: 0.02,
  profitPercentage: 5,
  gasEstimate: 0.001,
  netProfit: 0.019,
  confidence: 80,
  expiresAt: new Date(Date.now() + 30000)
};
```

## Common Test Patterns

### Testing Event Emissions
```typescript
it('should emit event', (done) => {
  component.on('eventName', (data) => {
    expect(data).to.not.be.undefined;
    done();
  });

  component.triggerEvent();
});
```

### Testing Async Operations
```typescript
it('should handle async operation', async () => {
  const result = await component.asyncMethod();
  expect(result).to.be.true;
});
```

### Testing Error Handling
```typescript
it('should handle errors gracefully', async () => {
  mockDependency.rejects(new Error('Test error'));

  await component.methodThatMightFail();

  expect(component.state).to.be.ok;
});
```

### Testing Retries
```typescript
it('should retry on failure', async () => {
  mockDependency.onFirstCall().rejects(new Error('Fail'));
  mockDependency.onSecondCall().resolves({ success: true });

  const result = await component.retryableMethod();

  expect(mockDependency.callCount).to.equal(2);
  expect(result.success).to.be.true;
});
```

## Debugging Tests

### Run with detailed output:
```bash
npx mocha --require ts-node/register test/pump/**/*.test.ts --reporter spec
```

### Run in debug mode:
```bash
node --inspect-brk ./node_modules/.bin/mocha --require ts-node/register test/pump/**/*.test.ts
```

### Add debug logging:
```typescript
it('should debug test', () => {
  console.log('Debug info:', someVariable);
  // Test code
});
```

## Best Practices

1. **Isolation**: Each test should be independent and not rely on other tests
2. **Cleanup**: Always restore stubs and clear state in `afterEach`
3. **Descriptive Names**: Use clear, descriptive test names that explain what is being tested
4. **Edge Cases**: Test both normal operations and edge cases (0, negative, null, undefined, max values)
5. **Async Handling**: Use `async/await` for async tests, ensure promises are properly awaited
6. **Mocking**: Mock external dependencies (RPC, APIs, file system) to ensure tests are fast and reliable
7. **Assertions**: Use specific assertions (`expect(x).to.equal(y)` rather than `expect(x).to.be.ok`)
8. **Coverage**: Aim for >80% code coverage on critical paths

## Continuous Integration

These tests are designed to run in CI/CD pipelines:

```yaml
# .github/workflows/test.yml
- name: Run Pump.fun Tests
  run: npm run pump:test
```

## Test Coverage Goals

- **BondingCurveCalculator**: 100% (pure functions, no external dependencies)
- **GraduationMonitor**: 85% (excludes WebSocket internals)
- **ArbitrageDetector**: 85% (excludes network calls)
- **Integration**: 75% (end-to-end scenarios)

## Troubleshooting

### "Cannot find module @solana/web3.js"
Run `npm install` to install dependencies.

### "Timeout of 30000ms exceeded"
Increase timeout in test or use `--timeout 60000` flag.

### "Stub not working"
Ensure `sinon.restore()` is called in `afterEach`.

### "Connection refused"
Tests should not make real network calls. Verify all external dependencies are mocked.

## Contributing

When adding new tests:

1. Follow the existing test structure
2. Add descriptive test names
3. Include both positive and negative test cases
4. Mock all external dependencies
5. Update this README with new test coverage
6. Ensure all tests pass before submitting

## Resources

- [Mocha Documentation](https://mochajs.org/)
- [Chai Assertion Library](https://www.chaijs.com/)
- [Sinon Mocking Library](https://sinonjs.org/)
- [Solana Web3.js](https://solana-labs.github.io/solana-web3.js/)
- [Pump.fun Documentation](https://docs.pump.fun/)
