const { transform } = require('jest-expo/jest-preset');
const tsTransform = '\\.[jt]sx?$';
const [transformer, options] = transform[tsTransform];

module.exports = {
  preset: 'jest-expo',
  // Let tests supply public Expo configuration at runtime instead of baking it into Babel's cache.
  transform: {
    [tsTransform]: [transformer, { ...options, caller: { ...options.caller, preserveEnvVars: true } }],
  },
  testMatch: ['**/src/**/*.test.ts', '**/src/**/*.test.tsx', '**/App.test.tsx'],
  clearMocks: true,
};
