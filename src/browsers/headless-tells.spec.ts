import { expect } from 'chai';

import {
  POINTER_BLINK_SETTINGS,
  headlessTells,
  headlessUserAgent,
  isHeadlessPlaywrightLaunch,
  isHeadlessPuppeteerLaunch,
  mergeIgnoreDefaultArgs,
  parseHeadlessTells,
  withMergedBlinkSettings,
} from './headless-tells.js';

describe('headless-tells', () => {
  describe('parseHeadlessTells', () => {
    it('defaults to all tells on when unset or empty', () => {
      for (const raw of [undefined, '', '  ', '1', 'all', 'true', 'ON']) {
        expect(parseHeadlessTells(raw), String(raw)).to.deep.equal({
          audio: true,
          gpu: true,
          pointer: true,
          screen: true,
          scrollbars: true,
          ua: true,
        });
      }
    });

    it('turns every tell off for falsy values', () => {
      for (const raw of ['0', 'off', 'false', 'no']) {
        expect(parseHeadlessTells(raw), raw).to.deep.equal({
          audio: false,
          gpu: false,
          pointer: false,
          screen: false,
          scrollbars: false,
          ua: false,
        });
      }
    });

    it('enables only the listed components for a comma list', () => {
      expect(parseHeadlessTells('ua,screen')).to.deep.equal({
        audio: false,
        gpu: false,
        pointer: false,
        screen: true,
        scrollbars: false,
        ua: true,
      });
      expect(parseHeadlessTells('pointer, scrollbars ,mute')).to.deep.equal({
        audio: true,
        gpu: false,
        pointer: true,
        screen: false,
        scrollbars: true,
        ua: false,
      });
      expect(parseHeadlessTells('gpu,gl')).to.deep.equal({
        audio: false,
        gpu: true,
        pointer: false,
        screen: false,
        scrollbars: false,
        ua: false,
      });
    });

    it('reads BLESS_HEADLESS_TELLS', () => {
      const original = process.env.BLESS_HEADLESS_TELLS;
      try {
        process.env.BLESS_HEADLESS_TELLS = 'ua';
        expect(headlessTells().ua).to.equal(true);
        expect(headlessTells().pointer).to.equal(false);
        process.env.BLESS_HEADLESS_TELLS = '0';
        expect(headlessTells().ua).to.equal(false);
      } finally {
        if (original === undefined) delete process.env.BLESS_HEADLESS_TELLS;
        else process.env.BLESS_HEADLESS_TELLS = original;
      }
    });
  });

  describe('withMergedBlinkSettings', () => {
    it('emits a single --blink-settings with every pair', () => {
      const out = withMergedBlinkSettings(
        [
          '--window-size=800,600',
          '--blink-settings=primaryPointerType=2,existingOnly=1',
        ],
        POINTER_BLINK_SETTINGS,
      );
      const flags = out.filter((arg) =>
        arg.startsWith('--blink-settings='),
      );
      expect(flags).to.have.lengthOf(1);
      expect(flags[0]).to.include('primaryPointerType=4');
      expect(flags[0]).to.include('primaryHoverType=2');
      expect(flags[0]).to.include('availablePointerTypes=4');
      expect(flags[0]).to.include('availableHoverTypes=2');
      expect(flags[0]).to.include('existingOnly=1');
      expect(out).to.include('--window-size=800,600');
    });

    it('leaves unrelated args untouched when there is nothing to merge', () => {
      expect(withMergedBlinkSettings(['--no-first-run'], [])).to.deep.equal([
        '--no-first-run',
      ]);
    });

    it('lets the extra values override caller values', () => {
      const out = withMergedBlinkSettings(
        ['--blink-settings=primaryPointerType=2'],
        ['primaryPointerType=4'],
      );
      expect(out).to.deep.equal(['--blink-settings=primaryPointerType=4']);
    });
  });

  describe('isHeadlessPuppeteerLaunch', () => {
    it('treats an unspecified headless as headless (puppeteer default)', () => {
      expect(isHeadlessPuppeteerLaunch({})).to.equal(true);
    });

    it('honors explicit choices and headless args', () => {
      expect(isHeadlessPuppeteerLaunch({ headless: false })).to.equal(false);
      expect(isHeadlessPuppeteerLaunch({ headless: true })).to.equal(true);
      expect(isHeadlessPuppeteerLaunch({ headless: 'shell' })).to.equal(true);
      expect(
        isHeadlessPuppeteerLaunch({ args: ['--headless=new'] }),
      ).to.equal(true);
      expect(
        isHeadlessPuppeteerLaunch({ args: ['--headless=new'], devtools: true }),
      ).to.equal(true);
    });

    it('treats devtools and ignoreDefaultArgs=true as headed when unspecified', () => {
      expect(isHeadlessPuppeteerLaunch({ devtools: true })).to.equal(false);
      expect(
        isHeadlessPuppeteerLaunch({ ignoreDefaultArgs: true }),
      ).to.equal(false);
    });
  });

  describe('isHeadlessPlaywrightLaunch', () => {
    it('detects headless from the option or the args', () => {
      expect(isHeadlessPlaywrightLaunch({})).to.equal(false);
      expect(isHeadlessPlaywrightLaunch({ headless: true })).to.equal(true);
      expect(isHeadlessPlaywrightLaunch({ headless: false })).to.equal(false);
      expect(
        isHeadlessPlaywrightLaunch({ args: ['--headless=new'] }),
      ).to.equal(true);
    });
  });

  describe('mergeIgnoreDefaultArgs', () => {
    it('returns the extra list when nothing was set', () => {
      expect(mergeIgnoreDefaultArgs(undefined, ['--hide-scrollbars'])).to.deep.equal([
        '--hide-scrollbars',
      ]);
    });

    it('keeps existing caller entries and dedupes', () => {
      expect(
        mergeIgnoreDefaultArgs(['--foo', '--hide-scrollbars'], [
          '--hide-scrollbars',
          '--mute-audio',
        ]),
      ).to.deep.equal(['--foo', '--hide-scrollbars', '--mute-audio']);
    });

    it('never converts ignore-all (true) into an array', () => {
      expect(mergeIgnoreDefaultArgs(true, ['--hide-scrollbars'])).to.equal(true);
    });

    it('returns the original when there is nothing extra', () => {
      expect(mergeIgnoreDefaultArgs(undefined, [])).to.equal(undefined);
      expect(mergeIgnoreDefaultArgs(['--foo'], [])).to.deep.equal(['--foo']);
    });
  });

  describe('headlessUserAgent', () => {
    it('returns null instead of hanging when the binary cannot be spawned', async () => {
      expect(
        await headlessUserAgent('/nonexistent/bless-no-such-chrome'),
      ).to.equal(null);
    });
  });
});
