'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { isDeepStrictEqual } = require('node:util');

const DEFAULT_SERVICE_NAME = 'apap';

function normalizePreDeployCommand(value) {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return [value.trim()];
  }
  return [];
}

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function readRailwayJson(jsonPath) {
  const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  return {
    buildCommand: normalizeString(raw?.build?.buildCommand),
    preDeployCommand: normalizePreDeployCommand(raw?.deploy?.preDeployCommand),
    startCommand: normalizeString(raw?.deploy?.startCommand),
    healthcheckPath: normalizeString(raw?.deploy?.healthcheckPath),
  };
}

async function readRailwayTs(tsPath, serviceName = DEFAULT_SERVICE_NAME) {
  const fileUrl = pathToFileURL(path.resolve(tsPath)).href;
  // Cache-bust dynamic import so tests can evaluate distinct or updated files.
  const mod = await import(`${fileUrl}?t=${Date.now()}-${Math.random()}`);
  const program = mod?.default;
  const project = typeof program === 'function' ? await program() : program;

  if (!project || !Array.isArray(project.resources)) {
    throw new Error(`Invalid Railway IaC export in ${tsPath}: expected project resources array.`);
  }

  const service = project.resources.find(
    (resource) => resource?.type === 'service' && resource?.name === serviceName,
  );

  if (!service) {
    throw new Error(`Service "${serviceName}" not found in ${tsPath}.`);
  }

  return {
    buildCommand: normalizeString(service?.build?.buildCommand),
    preDeployCommand: normalizePreDeployCommand(service?.deploy?.preDeployCommand),
    startCommand: normalizeString(service?.deploy?.startCommand),
    healthcheckPath: normalizeString(service?.deploy?.healthcheckPath),
  };
}

async function validateRailwayConfig({
  jsonPath = path.join(__dirname, '..', 'railway.json'),
  tsPath = path.join(__dirname, 'railway.ts'),
  serviceName = DEFAULT_SERVICE_NAME,
} = {}) {
  const jsonConfig = readRailwayJson(jsonPath);
  const tsConfig = await readRailwayTs(tsPath, serviceName);

  const fields = ['buildCommand', 'preDeployCommand', 'startCommand', 'healthcheckPath'];
  const mismatches = [];

  for (const field of fields) {
    const jsonValue = jsonConfig[field];
    const tsValue = tsConfig[field];
    const isEmpty = Array.isArray(jsonValue) ? jsonValue.length === 0 : !jsonValue;
    const tsEmpty = Array.isArray(tsValue) ? tsValue.length === 0 : !tsValue;

    if (isEmpty || tsEmpty) {
      mismatches.push({
        field,
        reason: 'missing',
        railwayJson: jsonValue,
        railwayTs: tsValue,
      });
    } else if (!isDeepStrictEqual(jsonValue, tsValue)) {
      mismatches.push({
        field,
        reason: 'mismatch',
        railwayJson: jsonValue,
        railwayTs: tsValue,
      });
    }
  }

  if (mismatches.length > 0) {
    const details = mismatches
      .map(
        (m) =>
          `  - ${m.field} (${m.reason}):\n` +
          `      railway.json:        ${JSON.stringify(m.railwayJson)}\n` +
          `      .railway/railway.ts: ${JSON.stringify(m.railwayTs)}`,
      )
      .join('\n');
    throw new Error(`Railway configuration mismatch between railway.json and .railway/railway.ts:\n${details}`);
  }

  return jsonConfig;
}

if (require.main === module) {
  validateRailwayConfig()
    .then((config) => {
      console.log('Railway configuration is consistent:', JSON.stringify(config));
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}

module.exports = {
  readRailwayJson,
  readRailwayTs,
  validateRailwayConfig,
};
