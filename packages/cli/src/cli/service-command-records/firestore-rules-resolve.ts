import type { ServiceCommandHandler } from '../service-commands.js';
const run: ServiceCommandHandler = async (parsed) => {
  const { runRulesResolve } = await import('../rules.js');
  return runRulesResolve(parsed);
};
export default run;
