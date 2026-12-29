import { pyric } from "@pyric/cli/vite";

const pluginMax = process.env.PLUGIN_MAX_FRAME_MIB
  ? Number(process.env.PLUGIN_MAX_FRAME_MIB)
  : undefined;

export default {
  plugins: [
    pyric({
      hosted: true,
      ...(pluginMax !== undefined ? { bridge: { maxFrameMiB: pluginMax } } : {}),
    }),
  ],
};
