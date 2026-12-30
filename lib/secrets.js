'use strict';
const { execFileSync } = require('child_process');

const PROJECT_ID = '5598630f-4109-47d9-bbfb-91bac16ac92c';
const ENV = 'prod';
const SECRET_NAME = 'SCREEPS_AUTH_TOKEN';
const INFISICAL_TOKEN_FILE = '/home/TacticalTaco/.infisical-agent/access-token';

let cached = null;

/**
 * Resolve the Screeps token without persisting or printing it.
 * Priority: SCREEPS_TOKEN env -> Infisical CLI lookup via existing access token file.
 */
function getToken() {
  if (cached) return cached;
  if (process.env.SCREEPS_TOKEN) {
    cached = process.env.SCREEPS_TOKEN.trim();
    return cached;
  }
  let infisicalToken;
  try {
    infisicalToken = require('fs').readFileSync(INFISICAL_TOKEN_FILE, 'utf8').trim();
  } catch (err) {
    throw new Error('Screeps token unavailable: cannot read Infisical access token file');
  }
  if (!infisicalToken) throw new Error('Screeps token unavailable: empty Infisical access token');
  let out;
  try {
    out = execFileSync('infisical', [
      'secrets', 'get', SECRET_NAME,
      '--projectId', PROJECT_ID,
      '--env', ENV,
      '--plain', '--silent', '--telemetry=false'
    ], {
      input: '',
      env: { ...process.env, INFISICAL_TOKEN: infisicalToken },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30000
    });
  } catch (err) {
    throw new Error('Screeps token unavailable: Infisical lookup failed');
  }
  const token = String(out || '').trim();
  if (!token) throw new Error('Screeps token unavailable: empty secret value');
  cached = token;
  return cached;
}

module.exports = { getToken };
