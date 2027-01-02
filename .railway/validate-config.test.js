'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { validateRailwayConfig } = require('./validate-config');

function writeTempConfigPair(t, overrides = {}) {
  // Place temp dir inside .railway/ so Node resolves "railway/iac" from repo node_modules.
  const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-railway-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const jsonConfig = {
    build: {
      buildCommand: overrides.jsonBuildCommand ?? 'cd server && npm ci --include=dev && npm run build',
    },
    deploy: {
      preDeployCommand: overrides.jsonPreDeployCommand ?? ["sh -c 'cd server && npx drizzle-kit push'"],
      startCommand: overrides.jsonStartCommand ?? 'cd server && npm start',
      healthcheckPath: overrides.jsonHealthcheckPath ?? '/health',
    },
  };

  const tsContent = `import { defineRailway, project, service } from "railway/iac";

export default defineRailway(() => {
  const apap = service("apap", {
    build: { buildCommand: ${JSON.stringify(overrides.tsBuildCommand ?? 'cd server && npm ci --include=dev && npm run build')} },
    start: ${JSON.stringify(overrides.tsStartCommand ?? 'cd server && npm start')},
    healthcheck: ${JSON.stringify(overrides.tsHealthcheckPath ?? '/health')},
    preDeploy: ${JSON.stringify(overrides.tsPreDeployCommand ?? "sh -c 'cd server && npx drizzle-kit push'")},
  });

  return project("test-project", {
    resources: [apap],
  });
});
`;

  const jsonPath = path.join(dir, 'railway.json');
  const tsPath = path.join(dir, 'railway.ts');
  fs.writeFileSync(jsonPath, JSON.stringify(jsonConfig, null, 2));
  fs.writeFileSync(tsPath, tsContent);

  return { jsonPath, tsPath };
}

test('current repository railway.json and .railway/railway.ts are consistent', async () => {
  const config = await validateRailwayConfig();
  assert.equal(typeof config.buildCommand, 'string');
  assert.ok(config.buildCommand.length > 0);
  assert.ok(Array.isArray(config.preDeployCommand) && config.preDeployCommand.length > 0);
  assert.equal(typeof config.startCommand, 'string');
  assert.ok(config.startCommand.length > 0);
  assert.equal(typeof config.healthcheckPath, 'string');
  assert.ok(config.healthcheckPath.startsWith('/'));
});

test('fails when buildCommand mismatches between railway.json and .railway/railway.ts', async (t) => {
  const paths = writeTempConfigPair(t, {
    jsonBuildCommand: 'cd server && npm ci && npm run build',
  });

  await assert.rejects(
    () => validateRailwayConfig(paths),
    /buildCommand \(mismatch\)/,
  );
});

test('fails when preDeployCommand mismatches between railway.json and .railway/railway.ts', async (t) => {
  const paths = writeTempConfigPair(t, {
    tsPreDeployCommand: "sh -c 'cd server && npm run db:migrateprod'",
  });

  await assert.rejects(
    () => validateRailwayConfig(paths),
    /preDeployCommand \(mismatch\)/,
  );
});

test('fails when startCommand mismatches between railway.json and .railway/railway.ts', async (t) => {
  const paths = writeTempConfigPair(t, {
    jsonStartCommand: 'cd server/dist && npm start',
  });

  await assert.rejects(
    () => validateRailwayConfig(paths),
    /startCommand \(mismatch\)/,
  );
});

test('fails when healthcheckPath mismatches between railway.json and .railway/railway.ts', async (t) => {
  const paths = writeTempConfigPair(t, {
    tsHealthcheckPath: '/health/ready',
  });

  await assert.rejects(
    () => validateRailwayConfig(paths),
    /healthcheckPath \(mismatch\)/,
  );
});
