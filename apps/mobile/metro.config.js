// Learn more: https://docs.expo.dev/guides/customizing-metro
const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');
const config = getDefaultConfig(__dirname);

// The browser preview (npx expo start --web) swaps native maps for a placeholder.
const resolve = config.resolver.resolveRequest;
config.resolver.resolveRequest = (ctx, name, platform) => {
  if (platform === 'web' && name === 'react-native-maps') return { type: 'sourceFile', filePath: path.join(__dirname, 'src/web-maps-shim.tsx') };
  return (resolve ?? ctx.resolveRequest)(ctx, name, platform);
};
module.exports = config;
