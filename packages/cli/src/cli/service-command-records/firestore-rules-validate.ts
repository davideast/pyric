import type { ServiceCommandHandler } from '../service-commands.js';
const run: ServiceCommandHandler = async (parsed) => {
  const { runRulesValidate } = await import('../rules.js');
  return runRulesValidate(parsed);
};
export default run;
