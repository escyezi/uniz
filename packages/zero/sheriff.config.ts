import { noDependencies, type SheriffConfig } from "@sheriff-arch/sheriff-core";

export const config: SheriffConfig = {
  version: 1,
  entryFile: "src/index.ts",
  autoTagging: false,
  modules: {
    src: "public",
    "src/layer0": "layer:0",
    "src/layer1": "layer:1",
    "src/layer2": "layer:2:facade",
    "src/layer2/_internal": "layer:2:internal",
    "src/layer2/<module>": "layer:2:module",
  },
  depRules: {
    public: ["layer:0", "layer:1", "layer:2:facade"],
    "layer:0": noDependencies,
    "layer:1": ["layer:0"],
    "layer:2:facade": ["layer:2:module"],
    "layer:2:internal": ["layer:0"],
    "layer:2:module": [
      "layer:0",
      "layer:1",
      "layer:2:internal",
      "layer:2:module",
    ],
  },
};
