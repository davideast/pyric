import type { ServiceCommandHandler } from '../service-commands.js';
const run: ServiceCommandHandler = async (parsed) => {
  const { runServeSessions } = await import('../serve-sessions.js');
  return runServeSessions(parsed);
};
export default run;
