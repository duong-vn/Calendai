import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';

const eslintConfig = [
  ...nextCoreWebVitals,
  {
    ignores: ['mobile/**', '.claude/**'],
  },
  {
    // Next 16's eslint-plugin-react-hooks@7 enables React Compiler rules by default;
    // keep classic rules-of-hooks & exhaustive-deps active while deferring compiler-only rules.
    rules: {
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/refs': 'off',
      'react-hooks/preserve-manual-memoization': 'off',
    },
  },
];

export default eslintConfig;
