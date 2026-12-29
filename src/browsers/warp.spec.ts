import { expect } from 'chai';

import {
  DEFAULT_WARP_PORT,
  warpEnabled,
  warpProxyServer,
  withDefaultWarpProxy,
} from './warp.js';

describe('warp egress args', () => {
  const originalWarp = process.env.WARP;
  const originalWarpExit = process.env.WARP_EXIT;
  const originalPort = process.env.WARP_PORT;

  afterEach(() => {
    if (originalWarp === undefined) delete process.env.WARP;
    else process.env.WARP = originalWarp;
    if (originalWarpExit === undefined) delete process.env.WARP_EXIT;
    else process.env.WARP_EXIT = originalWarpExit;
    if (originalPort === undefined) delete process.env.WARP_PORT;
    else process.env.WARP_PORT = originalPort;
  });

  it('is off unless WARP is explicitly enabled', () => {
    delete process.env.WARP;
    delete process.env.WARP_EXIT;
    expect(warpEnabled()).to.equal(false);
    expect(withDefaultWarpProxy(['--no-first-run'])).to.deep.equal([
      '--no-first-run',
    ]);
  });

  it('injects the local usque proxy when WARP=1', () => {
    process.env.WARP = '1';
    delete process.env.WARP_PORT;
    expect(warpEnabled()).to.equal(true);
    expect(warpProxyServer()).to.equal(
      `http://127.0.0.1:${DEFAULT_WARP_PORT}`,
    );
    expect(withDefaultWarpProxy(['--no-first-run'])).to.deep.equal([
      '--no-first-run',
      '--proxy-server=http://127.0.0.1:33283',
    ]);
  });

  it('honors WARP_PORT and WARP_EXIT alias', () => {
    delete process.env.WARP;
    process.env.WARP_EXIT = 'true';
    process.env.WARP_PORT = '33999';
    expect(warpEnabled()).to.equal(true);
    expect(withDefaultWarpProxy([])).to.deep.equal([
      '--proxy-server=http://127.0.0.1:33999',
    ]);
  });

  it('does not override an explicit caller proxy', () => {
    process.env.WARP = '1';
    expect(
      withDefaultWarpProxy(['--proxy-server=http://10.0.0.2:8080']),
    ).to.deep.equal(['--proxy-server=http://10.0.0.2:8080']);
    expect(
      withDefaultWarpProxy([], { proxy: { server: 'http://10.0.0.2:8080' } }),
    ).to.deep.equal([]);
  });
});
