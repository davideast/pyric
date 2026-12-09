import type { ServiceCommandHandler } from '../service-commands.js';
const run: ServiceCommandHandler = async (parsed) => {
  const { runStorageRulesResolve } = await import('../rules.js');
  return runStorageRulesResolve(parsed);
};
export default run;
