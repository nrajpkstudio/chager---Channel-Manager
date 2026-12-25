module.exports = function (api) {
  api.cache(true)
  return {
    env: { test: { plugins: ['dynamic-import-node'] } },
    presets: [['babel-preset-expo', { jsxImportSource: 'nativewind' }], 'nativewind/babel'],
  }
}
