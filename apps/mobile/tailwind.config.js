module.exports = {
  blocklist: ['filter', 'block', 'tabular-nums'],
  content: ['./app/**/*.{ts,tsx}', './src/**/*.{ts,tsx}'],
  presets: [require('nativewind/preset')],
  theme: {
    extend: {
      colors: {
        ink: '#192B2A',
        muted: '#60716F',
        canvas: '#FAFAFA',
        teal: '#12675D',
        line: '#DDE4E2',
        mist: '#E8F3EF',
        clay: '#9D4434',
      },
    },
  },
}
