import { pyric } from '@pyric/cli/vite';

export default {
  plugins: [pyric({ hosted: process.env.SCENARIO_HOSTED === '1' })],
};
