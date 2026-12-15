import { pyric } from "@pyric/cli/vite";

export default {
  plugins: [pyric({ seed: "./seed.json" })],
};
