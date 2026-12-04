export default {
  stories: ['../stories/**/*.stories.js'],
  framework: '@storybook/html-vite',
  // No production build step: these assets are the same vendored files served
  // by GitHub Pages. Stories never register the app's service worker.
  staticDirs: [{ from: '../vendor', to: '/vendor' }],
  core: { disableTelemetry: true },
};
