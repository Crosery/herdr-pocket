// Metro: resolve the shared wire contract from the monorepo without a workspace install.
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const protocolDir = path.resolve(projectRoot, "../../packages/protocol");

const viewerCoreDir = path.resolve(projectRoot, "../../packages/viewer-core/src");
const config = getDefaultConfig(projectRoot);
config.watchFolders = [...(config.watchFolders ?? []), protocolDir, viewerCoreDir];
config.resolver.extraNodeModules = {
  ...(config.resolver.extraNodeModules ?? {}),
  "@herdr-pocket/protocol": path.join(protocolDir, "src/index.ts"),
};
const upstream = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "@herdr-pocket/protocol") {
    return { type: "sourceFile", filePath: path.join(protocolDir, "src/index.ts") };
  }
  return upstream ? upstream(context, moduleName, platform) : context.resolveRequest(context, moduleName, platform);
};
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, "node_modules")];
config.transformer = {
  ...(config.transformer ?? {}),
  getTransformOptions: async () => ({
    transform: {
      experimentalImportSupport: false,
      inlineRequires: true,
    },
  }),
};

module.exports = config;
