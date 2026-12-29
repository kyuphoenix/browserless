import { expect } from 'chai';

import {
  STEALTH_BLINK_FEATURES,
  stealthArgs,
  withMergedBlinkFeatures,
} from './stealth-args.js';
import {
  SOLVER_DISABLED_FEATURES,
  SOLVER_ENABLED_FEATURES,
  SOLVER_GL_ARGS,
} from '../chrome-flags.js';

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

    it('never emits duplicate values', () => {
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
    it('matches the cloudflare-solver clean launch baseline', () => {
      const args = stealthArgs();
      expect(args).to.include('--ignore-gpu-blocklist');
      for (const arg of SOLVER_GL_ARGS) expect(args).to.include(arg);

      // solver 默认不加这些；它们会改变指纹或直接触发 600010。
      expect(args).to.not.include('--enable-unsafe-swiftshader');
      expect(args.filter((arg) => arg.startsWith('--lang='))).to.be.empty;
      expect(args.filter((arg) => arg.startsWith('--accept-lang='))).to.be.empty;
      expect(args.filter((arg) => arg.startsWith('--disable-blink-features='))).to.be.empty;

      // feature flags are emitted by the launch paths (single-valued flags must
      // be merged with the launcher's own list before launch).
      expect(SOLVER_DISABLED_FEATURES).to.include('RenderDocument');
      expect(SOLVER_ENABLED_FEATURES).to.include('PdfOopif');
    });

    it('does not request a language or AutomationControlled bypass', () => {
      expect(STEALTH_BLINK_FEATURES).to.be.empty;
    });
  });
});
