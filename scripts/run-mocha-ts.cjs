#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const Module = require('module');

require('ts-node/register/transpile-only');

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
    if (request.endsWith('.js') && (request.startsWith('./') || request.startsWith('../'))) {
        const parentDir = parent && parent.filename ? path.dirname(parent.filename) : process.cwd();
        const tsPath = path.resolve(parentDir, request.slice(0, -3) + '.ts');
        if (fs.existsSync(tsPath)) {
            return tsPath;
        }
    }

    return originalResolveFilename.call(this, request, parent, isMain, options);
};

const Mocha = require('mocha');

function installJestCompatibility(context) {
    context.beforeAll = context.before;
    context.afterAll = context.after;
    context.test = context.it;
    context.jest = {
        fn(implementation) {
            const onceQueue = [];
            const mockFn = function mockFunction(...args) {
                mockFn.mock.calls.push(args);
                if (onceQueue.length > 0) {
                    return onceQueue.shift()(...args);
                }
                return implementation ? implementation(...args) : undefined;
            };

            mockFn.mock = { calls: [] };
            mockFn.mockImplementation = (nextImplementation) => {
                implementation = nextImplementation;
                return mockFn;
            };
            mockFn.mockReturnValue = (value) => mockFn.mockImplementation(() => value);
            mockFn.mockResolvedValue = (value) => mockFn.mockImplementation(() => Promise.resolve(value));
            mockFn.mockReturnValueOnce = (value) => {
                onceQueue.push(() => value);
                return mockFn;
            };
            mockFn.mockResolvedValueOnce = (value) => {
                onceQueue.push(() => Promise.resolve(value));
                return mockFn;
            };

            return mockFn;
        }
    };

    context.expect = (received) => ({
        toBe(expected) {
            if (received !== expected) {
                throw new Error(`Expected ${received} to be ${expected}`);
            }
        },
        toEqual(expected) {
            const receivedJson = JSON.stringify(received);
            const expectedJson = JSON.stringify(expected);
            if (receivedJson !== expectedJson) {
                throw new Error(`Expected ${receivedJson} to equal ${expectedJson}`);
            }
        },
        toBeDefined() {
            if (received === undefined) {
                throw new Error('Expected value to be defined');
            }
        },
        toHaveProperty(property) {
            if (received == null || !(property in received)) {
                throw new Error(`Expected value to have property ${property}`);
            }
        },
        toBeGreaterThan(expected) {
            if (!(received > expected)) {
                throw new Error(`Expected ${received} to be greater than ${expected}`);
            }
        },
        toBeGreaterThanOrEqual(expected) {
            if (!(received >= expected)) {
                throw new Error(`Expected ${received} to be greater than or equal to ${expected}`);
            }
        },
        toBeLessThan(expected) {
            if (!(received < expected)) {
                throw new Error(`Expected ${received} to be less than ${expected}`);
            }
        },
        toBeLessThanOrEqual(expected) {
            if (!(received <= expected)) {
                throw new Error(`Expected ${received} to be less than or equal to ${expected}`);
            }
        }
    });
}

function walk(dir) {
    if (!fs.existsSync(dir)) {
        return [];
    }

    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const resolved = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(resolved) : [resolved];
    });
}

function patternToFiles(pattern) {
    if (!pattern.includes('*')) {
        return fs.existsSync(pattern) ? [pattern] : [];
    }

    const marker = pattern.indexOf('**');
    if (marker === -1) {
        const baseDir = path.dirname(pattern);
        const suffix = path.basename(pattern).replace(/^\*/, '');
        return walk(baseDir).filter((file) => file.endsWith(suffix));
    }

    const baseDir = pattern.slice(0, marker).replace(/[/\\]$/, '') || '.';
    const suffix = pattern.slice(marker + 2).replace(/^[/\\]\*/, '');
    return walk(baseDir).filter((file) => file.endsWith(suffix));
}

const args = process.argv.slice(2);
const patterns = [];
let timeout = 30000;
let forceExit = false;

for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--timeout') {
        timeout = Number(args[++i] || timeout);
    } else if (arg === '--exit') {
        forceExit = true;
    } else {
        patterns.push(arg);
    }
}

const files = [...new Set(patterns.flatMap(patternToFiles))]
    .map((file) => path.resolve(file))
    .sort();

if (files.length === 0) {
    console.error(`No test files matched: ${patterns.join(', ')}`);
    process.exit(1);
}

const mocha = new Mocha({ timeout });
mocha.suite.on('pre-require', installJestCompatibility);
for (const file of files) {
    mocha.addFile(file);
}

mocha.loadFiles();
mocha.run((failures) => {
    const exitCode = failures ? 1 : 0;
    if (forceExit) {
        process.exit(exitCode);
    }
    process.exitCode = exitCode;
});
