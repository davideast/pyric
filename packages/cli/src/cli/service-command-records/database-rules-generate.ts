import type { ServiceCommandHandler } from '../service-commands.js';
const run: ServiceCommandHandler = async (parsed) => {
  const { runDatabaseRulesGenerate } = await import('../database-rules.js');
  return runDatabaseRulesGenerate(parsed);
};
export default run;
