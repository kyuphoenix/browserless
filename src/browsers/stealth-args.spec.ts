import { expect } from 'chai';

import {
  STEALTH_BLINK_FEATURES,
  acceptLanguage,
  browserLanguage,
  stealthArgs,
  withMergedBlinkFeatures,
} from './stealth-args.js';

describe('stealth-args', () => {
  describe('withMergedBlinkFeatures', () => {
    it('emits a single --disable-blink-features carrying every value', () => {
      const out = withMergedBlinkFeatures(
        ['--window-size=800,600', '--disable-blink-features=CallerFeature'],
        ['AutomationControlled'],
      );
      const flags = out.filter((arg) =>
        arg.startsWith('--disable-blink-features='),
      );
      expect(flags).to.have.lengthOf(1);
      const values = flags[0].slice('--disable-blink-features='.length);
      expect(values.split(',')).to.have.members([
        'CallerFeature',
        'AutomationControlled',
      ]);
      // 不相关的开关原样保留
      expect(out).to.include('--window-size=800,600');
    });

    it('keeps the caller value when it is the only one', () => {
      const out = withMergedBlinkFeatures(
        ['--disable-blink-features=CallerFeature'],
        [],
      );
      expect(out).to.deep.equal(['--disable-blink-features=CallerFeature']);
    });

    it('adds nothing when neither side has values', () => {
      expect(withMergedBlinkFeatures(['--no-first-run'], [])).to.deep.equal([
        '--no-first-run',
      ]);
    });

    it('never emits duplicates', () => {
      const out = withMergedBlinkFeatures(
        [
          '--disable-blink-features=AutomationControlled',
          '--disable-blink-features=AutomationControlled,Other',
        ],
        STEALTH_BLINK_FEATURES,
      );
      const values = out[0]
        .slice('--disable-blink-features='.length)
        .split(',');
      expect(values.length).to.equal(new Set(values).size);
    });
  });

  describe('stealthArgs', () => {
    it('re-enables WebGL and requests a software rasterizer fallback', () => {
      const args = stealthArgs();
      expect(args).to.include('--ignore-gpu-blocklist');
      expect(args).to.include('--enable-unsafe-swiftshader');
    });

    it('defaults the browser language to zh-CN', () => {
      const original = process.env.BLESS_BROWSER_LANG;
      try {
        delete process.env.BLESS_BROWSER_LANG;
        expect(browserLanguage()).to.equal('zh-CN');
        expect(stealthArgs()).to.include('--lang=zh-CN');
      } finally {
        if (original === undefined) {
          delete process.env.BLESS_BROWSER_LANG;
        } else {
          process.env.BLESS_BROWSER_LANG = original;
        }
      }
    });

    it('sets --accept-lang without a q value', () => {
      // --lang 只影响 UI 语言，navigator.language 跟的是 accept-lang；
      // 带 q 值会把 "zh;q=0.9" 原样写进 navigator.languages。
      expect(acceptLanguage('zh-CN')).to.equal('zh-CN,zh');
      expect(acceptLanguage('ja-JP')).to.equal('ja-JP,ja');
      expect(acceptLanguage('de')).to.equal('de');
      expect(stealthArgs()).to.include('--accept-lang=zh-CN,zh');
    });

    it('reads BLESS_BROWSER_LANG', () => {
      const original = process.env.BLESS_BROWSER_LANG;
      try {
        process.env.BLESS_BROWSER_LANG = 'ja-JP';
        expect(stealthArgs()).to.include('--lang=ja-JP');
        expect(stealthArgs()).to.include('--accept-lang=ja-JP,ja');
        // 空串要回落到默认值，不能发出 `--lang=`
        process.env.BLESS_BROWSER_LANG = '   ';
        expect(stealthArgs()).to.include('--lang=zh-CN');
      } finally {
        if (original === undefined) {
          delete process.env.BLESS_BROWSER_LANG;
        } else {
          process.env.BLESS_BROWSER_LANG = original;
        }
      }
    });
  });
});
