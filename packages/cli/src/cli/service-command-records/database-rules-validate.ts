import type { ServiceCommandHandler } from '../service-commands.js';
const run: ServiceCommandHandler = async (parsed) => {
  const { runDatabaseRulesValidate } = await import('../database-rules.js');
  return runDatabaseRulesValidate(parsed);
};
export default run;
