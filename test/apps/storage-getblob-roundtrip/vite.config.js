import { pyric } from "@pyric/cli/vite";

const hosted = process.env.STORAGE_GETBLOB_PLANE !== "shared-worker";

export default {
  plugins: [hosted ? pyric({ hosted: true }) : pyric()],
};
