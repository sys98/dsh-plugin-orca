import assert from 'node:assert/strict'
import test from 'node:test'
import {
  API_MOBILE_PAIR_PATH,
  API_RESTART_PATH,
  API_STATUS_PATH,
  DEFAULT_PLUGIN_CONFIG,
  PANEL_ID,
  PLUGIN_ID,
  ROUTE_PREFIX,
  WS_PROXY_PATH
} from '../src/contracts.ts'

test('contracts expose consistent route prefix and defaults', () => {
  assert.equal(PLUGIN_ID, 'dsh-plugin-orca-host')
  assert.equal(PANEL_ID, 'orca-workbench')
  assert.equal(ROUTE_PREFIX, '/orca-host')
  assert.equal(WS_PROXY_PATH, '/orca-host/ws')
  assert.equal(API_STATUS_PATH, '/orca-host/api/status')
  assert.equal(API_MOBILE_PAIR_PATH, '/orca-host/api/mobile-pair')
  assert.equal(API_RESTART_PATH, '/orca-host/api/restart')
  assert.equal(DEFAULT_PLUGIN_CONFIG.networkMode, 'lan')
  assert.equal(DEFAULT_PLUGIN_CONFIG.runtimeSource, 'auto')
})
