import type { ServiceCommandHandler } from '../service-commands.js';
const run: ServiceCommandHandler = async (parsed) => {
  const { runDatabaseIndexesGenerate } = await import('../database-indexes.js');
  return runDatabaseIndexesGenerate(parsed);
};
export default run;
