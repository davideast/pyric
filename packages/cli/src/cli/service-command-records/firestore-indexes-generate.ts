import type { ServiceCommandHandler } from '../service-commands.js';
const run: ServiceCommandHandler = async (parsed) => {
  const { runFirestoreIndexesGenerate } = await import('../firestore-indexes.js');
  return runFirestoreIndexesGenerate(parsed);
};
export default run;
