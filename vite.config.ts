import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import legacy from '@vitejs/plugin-legacy';
import cascadeLayers from '@csstools/postcss-cascade-layers';
import isPseudoClass from '@csstools/postcss-is-pseudo-class';
import path from 'path';
import postcss, {type AtRule, type Plugin as PostcssPlugin} from 'postcss';
import {defineConfig, loadEnv} from 'vite';

// Old WebViews shipped on many Android TV devices (Chrome 49+).
const LEGACY_BROWSERS = ['chrome >= 49', 'android >= 5', 'safari >= 10', 'firefox >= 52'];
const LEGACY_CSS_TARGETS = ['chrome49', 'safari10', 'firefox52'];

// Tailwind only applies the `--tw-*` initial values when @property is missing in
// Safari/Firefox; browsers like old Chrome WebView also lack @property.
const alwaysInitTailwindVars: PostcssPlugin = {
  postcssPlugin: 'always-init-tailwind-vars',
  AtRule: {
    layer(atRule: AtRule) {
      if (atRule.params !== 'properties') return;
      atRule.walkAtRules('supports', (supports) => {
        supports.replaceWith(supports.nodes ?? []);
      });
    },
  },
};

// Chrome < 88 does not understand :where(); :is() is expanded by postcss-is-pseudo-class.
const whereToIs: PostcssPlugin = {
  postcssPlugin: 'where-to-is',
  Rule(rule) {
    if (rule.selector.includes(':where(')) {
      rule.selector = rule.selector.replace(/:where\(/g, ':is(');
    }
  },
};

// Lightning CSS cannot lower logical properties whose values contain var(), which
// Tailwind uses everywhere. Logical properties need Chrome 87+; the app is LTR only.
// grid-gap is added for the same reason.
const LOGICAL_PROPS: Record<string, [string, string]> = {
  'padding-inline': ['padding-left', 'padding-right'],
  'padding-block': ['padding-top', 'padding-bottom'],
  'margin-inline': ['margin-left', 'margin-right'],
  'margin-block': ['margin-top', 'margin-bottom'],
  'inset-inline': ['left', 'right'],
  'inset-block': ['top', 'bottom'],
};
const LOGICAL_LONGHANDS: Record<string, string> = {
  'padding-inline-start': 'padding-left',
  'padding-inline-end': 'padding-right',
  'padding-block-start': 'padding-top',
  'padding-block-end': 'padding-bottom',
  'margin-inline-start': 'margin-left',
  'margin-inline-end': 'margin-right',
  'margin-block-start': 'margin-top',
  'margin-block-end': 'margin-bottom',
  'inset-inline-start': 'left',
  'inset-inline-end': 'right',
  'inset-block-start': 'top',
  'inset-block-end': 'bottom',
};
const logicalToPhysical: PostcssPlugin = {
  postcssPlugin: 'logical-to-physical',
  Declaration(decl) {
    const important = decl.important;
    if (decl.prop === 'gap') {
      // Chrome < 66 only knows the prefixed grid-gap.
      decl.cloneBefore({prop: 'grid-gap'});
    } else if (decl.prop === 'inset') {
      const [top, right = top, bottom = top, left = right] = postcss.list.space(decl.value);
      decl.replaceWith(
        Object.entries({top, right, bottom, left}).map(([prop, value]) => postcss.decl({prop, value, important})),
      );
    } else if (LOGICAL_PROPS[decl.prop]) {
      const [start, end = start] = postcss.list.space(decl.value);
      const [startProp, endProp] = LOGICAL_PROPS[decl.prop];
      decl.replaceWith([
        postcss.decl({prop: startProp, value: start, important}),
        postcss.decl({prop: endProp, value: end, important}),
      ]);
    } else if (LOGICAL_LONGHANDS[decl.prop]) {
      decl.prop = LOGICAL_LONGHANDS[decl.prop];
    }
  },
};

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [
      react(),
      tailwindcss(),
      legacy({
        targets: LEGACY_BROWSERS,
        modernPolyfills: true,
      }),
    ],
    css: {
      postcss: {
        plugins: [
          alwaysInitTailwindVars,
          logicalToPhysical,
          whereToIs,
          isPseudoClass({preserve: false}),
          cascadeLayers(),
        ],
      },
    },
    build: {
      cssTarget: LEGACY_CSS_TARGETS,
      cssMinify: 'lightningcss',
    },
    define: {
      'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      proxy: {
        '/api': 'http://localhost:8787',
      },
    },
  };
});
